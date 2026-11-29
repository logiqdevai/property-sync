/**
 * WRITES to live EstateWeb ads: replaces every WebP photo of a pushed listing with
 * a JPEG copy, in the same position, then deletes the WebP. The client's EstateWeb
 * websites do not show WebP photos (goldensouth 2026-11-29: 444 ads showed no
 * photos on the sites). New uploads are converted since d0c1fa8; this repairs
 * ads pushed before that.
 *
 * Photos that are not WebP (e.g. ones the client added by hand) are never touched.
 * A WebP is only deleted after its JPEG copy is confirmed on the live ad.
 * The cached gallery (integration_properties.images) keeps each photo's
 * source_image, so later syncs see the photo as already pushed.
 *
 *   cd api
 *   TS_NODE_TRANSPILE_ONLY=1 npx dotenv -e .env.staging -- node -r tsconfig-paths/register -r ts-node/register \
 *     scripts/replace-webp-estateweb-images.ts --dry-run
 *   ... scripts/replace-webp-estateweb-images.ts --crm-ids=69322           # just these ads
 *   ... scripts/replace-webp-estateweb-images.ts --agency=goldensouth      # SourceAgency.name
 *   ... scripts/replace-webp-estateweb-images.ts                           # every affected ad
 */
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigModule } from '../src/shared/config/env/env.module';
import { PrismaModule } from '../src/core/databases/prisma/prisma.module';
import { PrismaService } from '../src/core/databases/prisma/prisma.service';
import { NotificationsModule } from '../src/modules/notifications/notifications.module';
import { EstateWebConfig } from '../src/integrations/estateweb/config/estateweb.config';
import { EstateWebAuthService } from '../src/integrations/estateweb/services/estateweb-auth.service';
import { EstateWebClientService } from '../src/integrations/estateweb/services/estateweb-client.service';
import { EstateWebIntegrationResolverService } from '../src/integrations/estateweb/services/estateweb-integration-resolver.service';
import { EstateWebNotificationService } from '../src/integrations/estateweb/services/estateweb-notification.service';
import { EstateWebPropertyService } from '../src/integrations/estateweb/services/estateweb-property.service';
import { EstateWebSessionService } from '../src/integrations/estateweb/services/estateweb-session.service';
import { buildEstateWebImageUrl } from '../src/integrations/estateweb/utils/estateweb-image-url.util';
import { toEstateWebImageBuffer } from '../src/integrations/estateweb/utils/estateweb-image-format.util';
import { EstateWebPropertyImage } from '../src/integrations/estateweb/interfaces/estateweb-property.interface';

@Module({
  imports: [ConfigModule, PrismaModule, NotificationsModule],
  providers: [
    EstateWebConfig,
    EstateWebNotificationService,
    EstateWebAuthService,
    EstateWebSessionService,
    EstateWebClientService,
    EstateWebIntegrationResolverService,
    EstateWebPropertyService,
  ],
})
class ReplaceWebpModule {}

const args = new Map<string, string>();
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  if (m) args.set(m[1], m[2] ?? 'true');
}
const DRY = args.has('dry-run');
const CONCURRENCY = Number(args.get('concurrency') ?? 3);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isWebpName = (f: string) => /\.webp$/i.test(f);

type CacheEntry = Record<string, unknown> & { id?: number; filename?: string };
type Target = {
  upId: string;
  crmId: number;
  integrationId: string;
  agency: string;
  cacheId: string;
  cache: CacheEntry[];
};

async function main() {
  const app = await NestFactory.createApplicationContext(ReplaceWebpModule, {
    logger: ['error'],
  });
  const prisma = app.get(PrismaService);
  const svc = app.get(EstateWebPropertyService);

  const crmIds = args.get('crm-ids')?.split(',').map((s) => s.trim());
  const agency = args.get('agency');

  // Every pushed listing whose cached gallery has a WebP photo, with the
  // integration of the tracker that owns it.
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      up_id: string;
      crm_id: string;
      integration_id: string;
      agency: string;
      cache_id: string;
      images: CacheEntry[];
    }>
  >(
    `select distinct on (up.id) up.id up_id, up.integration_property_id crm_id,
            il.user_integration_id integration_id, a.name agency, ip.id cache_id, ip.images
       from user_properties up
       join integration_properties ip on ip.user_property_id = up.id
       join property_source_links l on l.property_id = up.canonical_property_id
       join source_properties sp on sp.id = l.source_property_id
       join source_agencies a on a.id = sp.source_agency_id
       join user_tracked_agencies t on t.source_agency_id = a.id and t.user_id = up.user_id
       join user_tracked_agency_integration_links il on il.user_tracked_agency_id = t.id
      where up.integration_property_id is not null
        and up.status <> 'REMOVED'
        and ip.images::text ilike '%.webp%'
        ${agency ? `and a.name = $1` : ''}
      order by up.id`,
    ...(agency ? [agency] : []),
  );
  let targets: Target[] = rows.map((r) => ({
    upId: r.up_id,
    crmId: Number(r.crm_id),
    integrationId: r.integration_id,
    agency: r.agency,
    cacheId: r.cache_id,
    cache: Array.isArray(r.images) ? r.images : [],
  }));
  if (crmIds) targets = targets.filter((t) => crmIds.includes(String(t.crmId)));
  console.log(`targets=${targets.length}${DRY ? ' (dry run)' : ''}`);

  const totals = { ads: 0, converted: 0, failed: 0, adsFailed: 0, skipped: 0 };

  const processOne = async (t: Target) => {
    const tag = `${t.agency} ad=${t.crmId}`;
    try {
      const live = ((await svc.getProperty(t.integrationId, t.crmId)) as {
        images?: EstateWebPropertyImage[];
      }).images ?? [];
      const webps = live.filter((img) => isWebpName(img.filename));
      if (webps.length === 0) {
        totals.skipped++;
        console.log(`${tag} no webp on the live ad (cache only)`);
        await refreshCache(t, live, new Map());
        return;
      }
      if (DRY) {
        console.log(`${tag} would convert ${webps.length}/${live.length}`);
        totals.converted += webps.length;
        return;
      }

      // 1) upload a JPEG copy of each WebP, appended at the end for now.
      const newNameByOldId = new Map<number, string>();
      let z = live.length;
      for (const img of webps) {
        try {
          const url = img.url || buildEstateWebImageUrl({ path: img.path, filename: img.filename });
          const res = await fetch(url);
          if (!res.ok) throw new Error(`download ${res.status}`);
          const jpeg = await toEstateWebImageBuffer(Buffer.from(await res.arrayBuffer()));
          if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('not converted to jpeg');
          const filename = `${t.crmId}-${Date.now()}${String(z).padStart(3, '0')}${Math.floor(Math.random() * 900 + 100)}.jpg`;
          await svc.uploadPropertyImage(
            t.integrationId,
            t.crmId,
            jpeg,
            {
              filename,
              show_on_site: img.show_on_site ? 1 : 0,
              show_on_groups: img.show_on_groups ? 1 : 0,
              show_on_foreign_agents: img.show_on_foreign_agents ? 1 : 0,
              zindex: ++z,
            },
            'image/jpeg',
          );
          newNameByOldId.set(img.id, filename);
        } catch (e) {
          totals.failed++;
          console.log(`${tag} image ${img.id} FAILED ${(e as Error).message.slice(0, 120)}`);
        }
      }

      // 2) confirm the copies are on the live ad.
      const after = ((await svc.getProperty(t.integrationId, t.crmId)) as {
        images?: EstateWebPropertyImage[];
      }).images ?? [];
      const byName = new Map(after.map((img) => [img.filename, img]));
      const newByOldId = new Map<number, EstateWebPropertyImage>();
      for (const [oldId, name] of newNameByOldId) {
        const fresh = byName.get(name);
        if (fresh) newByOldId.set(oldId, fresh);
        else {
          totals.failed++;
          console.log(`${tag} copy ${name} not found on the ad -- keeping webp ${oldId}`);
        }
      }

      // 3) delete only the WebPs whose copy is confirmed.
      for (const oldId of newByOldId.keys()) {
        await svc.deletePropertyImage(t.integrationId, oldId);
      }

      // 4) put every photo back in its original position.
      // Original order with each WebP swapped for its copy, then anything else
      // now on the ad (e.g. a photo added meanwhile) at the end.
      const mapped = live.map((img) => newByOldId.get(img.id)?.id ?? img.id);
      const mappedSet = new Set(mapped);
      const extras = after
        .map((img) => img.id)
        .filter((id) => !mappedSet.has(id) && !newByOldId.has(id));
      const remaining = new Set(
        after.map((img) => img.id).filter((id) => !newByOldId.has(id)),
      );
      const data = [...mapped, ...extras]
        .filter((id) => remaining.has(id))
        .map((id, i) => ({ id, zindex: i + 1 }));
      if (data.length) {
        await svc.reorderPropertyImages(t.integrationId, t.crmId, { data });
      }

      const final = ((await svc.getProperty(t.integrationId, t.crmId)) as {
        images?: EstateWebPropertyImage[];
      }).images ?? [];
      await refreshCache(t, final, newByOldId);

      totals.ads++;
      totals.converted += newByOldId.size;
      const left = final.filter((img) => isWebpName(img.filename)).length;
      console.log(
        `${tag} converted ${newByOldId.size}/${webps.length} photos=${final.length} (was ${live.length})${left ? ` webp_left=${left}` : ''}`,
      );
      if (final.length !== live.length) {
        console.log(`${tag} WARNING photo count changed ${live.length} -> ${final.length}`);
      }
    } catch (e) {
      totals.adsFailed++;
      console.log(`${tag} ERROR ${(e as Error).message.slice(0, 160)}`);
    }
  };

  // Rebuild the cached gallery from the live ad, carrying each photo's
  // source_image over (a converted photo inherits its WebP's source_image).
  const refreshCache = async (
    t: Target,
    live: EstateWebPropertyImage[],
    newByOldId: Map<number, EstateWebPropertyImage>,
  ) => {
    const sourceById = new Map<number, unknown>();
    for (const c of t.cache) if (typeof c.id === 'number') sourceById.set(c.id, c.source_image);
    for (const [oldId, fresh] of newByOldId) sourceById.set(fresh.id, sourceById.get(oldId));
    const images = live.map((img) => {
      const source_image = sourceById.get(img.id);
      return {
        id: img.id,
        url: img.url || buildEstateWebImageUrl({ path: img.path, filename: img.filename }),
        path: img.path,
        filename: img.filename,
        show_on_site: img.show_on_site,
        show_on_groups: img.show_on_groups,
        show_on_foreign_agents: img.show_on_foreign_agents,
        ...(source_image ? { source_image } : {}),
      };
    });
    await prisma.integrationProperty.update({
      where: { id: t.cacheId },
      data: { images },
    });
  };

  const queue = [...targets];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        await processOne(t);
        await sleep(200);
      }
    }),
  );

  console.log(
    `SUMMARY ads_done=${totals.ads} photos_converted=${totals.converted} photo_failures=${totals.failed} ads_failed=${totals.adsFailed} cache_only=${totals.skipped}`,
  );
  await app.close();
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
