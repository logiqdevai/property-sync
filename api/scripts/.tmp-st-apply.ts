// TEMP (delete after use). stathopoulosmesitiko: new ScraperVersion with a config patch, and/or
// queue one admin-confirmed crawl (skip_spike_check), exactly like ScrapersService.runNow +
// CrawlRunsService.enqueue. Usage: --patch=<json file> [--note=...] [--run] [--dry-run]
import * as fs from 'fs';
import { PrismaClient, Prisma } from '../src/generated/prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { recordScriptActivity } from './lib/script-activity-log';

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const flag = (n: string) => process.argv.includes(`--${n}`);
const DRY = flag('dry-run');
const AGENCY = 'stathopoulosmesitiko';
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

(async () => {
  const startedAt = new Date();
  const agency = await prisma.sourceAgency.findFirstOrThrow({ where: { name: AGENCY } });
  const scraper = await prisma.scraper.findFirstOrThrow({
    where: { source_agency_id: agency.id },
    include: { active_version: true },
  });
  const changes: Parameters<typeof recordScriptActivity>[1]['changes'] = [];

  const patchFile = arg('patch');
  if (patchFile) {
    const patch = JSON.parse(fs.readFileSync(patchFile, 'utf8'));
    const old = scraper.active_version!.config as Record<string, any>;
    const config = {
      ...old,
      ...(patch.top ?? {}),
      detail_page: { ...(old.detail_page ?? {}), ...(patch.detail_page ?? {}) },
    };
    for (const k of patch.remove_detail ?? []) delete config.detail_page[k];
    const next = (scraper.version_count ?? 0) + 1;
    console.log(`scraper ${scraper.id} v${scraper.active_version!.version} -> v${next}`);
    console.log('old pagination', JSON.stringify(old.pagination), 'new', JSON.stringify(config.pagination));
    console.log('old detail id', old.detail_page?.external_id_source, old.detail_page?.external_id_selector);
    console.log('new detail id', JSON.stringify({ s: config.detail_page.external_id_source, sel: config.detail_page.external_id_selector, a: config.detail_page.external_id_attribute, p: config.detail_page.external_id_pattern }));
    if (!DRY) {
      const notes = `${scraper.active_version!.notes ?? ''}\n\nv${next} (${startedAt.toISOString().slice(0, 10)}): ${arg('note') ?? ''}`.trim();
      const version = await prisma.$transaction(async (tx) => {
        const v = await tx.scraperVersion.create({
          data: { scraper_id: scraper.id, version: next, config: config as Prisma.InputJsonValue, created_by: 'USER', notes },
        });
        await tx.scraper.update({ where: { id: scraper.id }, data: { active_version_id: v.id, version_count: next } });
        return v;
      });
      changes.push({ entityType: 'ScraperVersion', entityId: version.id, userId: null, before: {}, after: { scraper_id: scraper.id, version: next, config } });
      changes.push({ entityType: 'Scraper', entityId: scraper.id, userId: null, before: { active_version_id: scraper.active_version_id, version_count: scraper.version_count }, after: { active_version_id: version.id, version_count: next } });
      console.log('written version', version.id);
    }
  }

  if (flag('run')) {
    const active = await prisma.crawlRun.findFirst({ where: { source_agency_id: agency.id, status: { in: ['QUEUED', 'RUNNING'] } } });
    const normalizing = await prisma.crawlRun.findFirst({ where: { source_agency_id: agency.id, metadata: { path: ['normalization_status'], equals: 'running' } } });
    if (active || normalizing) throw new Error(`busy: ${active?.id ?? normalizing?.id}`);
    const tracker = await prisma.userTrackedAgency.findFirst({ where: { source_agency_id: agency.id, enabled: true }, orderBy: { created_at: 'desc' } });
    console.log('confirmed crawl for tracker', tracker?.id, 'scraper status', scraper.status);
    if (!DRY) {
      const run = await prisma.crawlRun.create({
        data: { source_agency_id: agency.id, scraper_id: scraper.id, user_tracked_agency_id: tracker?.id ?? null, status: 'QUEUED', metadata: { skip_spike_check: true } },
      });
      const connection = new IORedis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
      const queue = new Queue('crawl', { connection });
      await queue.add('crawl', { crawlRunId: run.id }, { attempts: 3, backoff: { type: 'exponential', delay: 60_000 } });
      await queue.close(); connection.disconnect();
      changes.push({ entityType: 'CrawlRun', entityId: run.id, userId: null, before: {}, after: { status: 'QUEUED', skip_spike_check: true, scraper_id: scraper.id } });
      console.log('queued crawl run', run.id);
    }
  }

  if (!DRY && changes.length) {
    await recordScriptActivity(prisma as any, {
      action: 'scraper.fix_stathopoulosmesitiko',
      script: 'scripts/.tmp-st-apply.ts',
      requestBody: { patch: patchFile ? JSON.parse(fs.readFileSync(patchFile, 'utf8')) : null, run: flag('run') },
      changes, startedAt, finishedAt: new Date(),
    });
  }
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
