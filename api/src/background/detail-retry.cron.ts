import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '@/core/databases/prisma/prisma.service';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import {
  CrawlRunsService,
  MAX_DETAIL_RETRIES,
} from '@/modules/crawl-runs/crawl-runs.service';
import {
  CrawlRunStatus,
  NotificationSeverity,
  NotificationType,
  Prisma,
} from 'generated/prisma';

// A crawl that ran out of time before opening every detail page is flagged
// `detail_retry_pending` by CrawlProcessor. This cron re-runs the scraper with
// "reuse detail data" so only the still-missing listings are fetched, at most
// MAX_DETAIL_RETRIES times in a row. A retry can't start while the previous run
// is still normalizing (CrawlRunsService.enqueue refuses), so it waits for that.
const REUSE_DETAIL_HOURS = 48;
// Give up (and tell the admin) if a retry couldn't be started within a day.
const PENDING_EXPIRY_MS = 24 * 60 * 60_000;

@Injectable()
export class DetailRetryCron {
  private readonly logger = new Logger(DetailRetryCron.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crawlRunsService: CrawlRunsService,
    private readonly notificationsService: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async retryIncompleteCrawls(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const pending = await this.prisma.crawlRun.findMany({
        where: {
          status: CrawlRunStatus.SUCCESS,
          metadata: { path: ['detail_retry_pending'], equals: true },
        },
        select: {
          id: true,
          source_agency_id: true,
          scraper_id: true,
          user_tracked_agency_id: true,
          finished_at: true,
          metadata: true,
        },
        take: 50,
      });

      for (const run of pending) {
        const meta = (run.metadata ?? {}) as Record<string, unknown>;
        const normalization = meta.normalization_status;
        const attempt =
          typeof meta.detail_retry_attempt === 'number'
            ? meta.detail_retry_attempt
            : 0;
        const expired =
          !!run.finished_at &&
          Date.now() - run.finished_at.getTime() > PENDING_EXPIRY_MS;

        if (expired) {
          await this.clearPending(run.id, meta);
          this.notifyGaveUp(run, meta, attempt);
          continue;
        }

        // normalization_status is written right after the crawl finalizes and
        // is 'running' until its chunks/batch are done.
        if (normalization !== 'completed' && normalization !== 'failed') {
          continue;
        }

        // Claim before enqueueing so two ticks can't both start a retry.
        const claimed = await this.prisma.crawlRun.updateMany({
          where: {
            id: run.id,
            metadata: { path: ['detail_retry_pending'], equals: true },
          },
          data: {
            metadata: {
              ...meta,
              detail_retry_pending: false,
            } as Prisma.InputJsonValue,
          },
        });
        if (claimed.count === 0) continue;

        try {
          await this.crawlRunsService.enqueue(
            run.source_agency_id,
            run.scraper_id ?? undefined,
            run.user_tracked_agency_id ?? undefined,
            undefined,
            {
              reuseDetailHours: REUSE_DETAIL_HOURS,
              detailRetryAttempt: attempt + 1,
              detailRetryOf: run.id,
            },
          );
          this.logger.log(
            `detail retry ${attempt + 1}/${MAX_DETAIL_RETRIES} queued for agency ${run.source_agency_id} (continues run ${run.id})`,
          );
        } catch (error) {
          // Agency is busy (another crawl running/normalizing): try again next tick.
          await this.prisma.crawlRun.update({
            where: { id: run.id },
            data: {
              metadata: {
                ...meta,
                detail_retry_pending: true,
              } as Prisma.InputJsonValue,
            },
          });
          this.logger.warn(
            `detail retry for run ${run.id} deferred: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async clearPending(
    runId: string,
    meta: Record<string, unknown>,
  ): Promise<void> {
    await this.prisma.crawlRun.update({
      where: { id: runId },
      data: {
        metadata: {
          ...meta,
          detail_retry_pending: false,
        } as Prisma.InputJsonValue,
      },
    });
  }

  private notifyGaveUp(
    run: {
      id: string;
      source_agency_id: string;
      scraper_id: string | null;
    },
    meta: Record<string, unknown>,
    attempt: number,
  ): void {
    const summary = (meta.detail_summary ?? {}) as Record<string, unknown>;
    this.notificationsService.create({
      type: NotificationType.PROPERTY_REMOVAL_SPIKE,
      severity: NotificationSeverity.WARNING,
      title: 'Crawl ran out of time before reading every detail page',
      message: `${summary.not_reached ?? 'Some'} of ${summary.total ?? 'the'} listings were not opened before the crawl deadline, and the automatic retry could not be started (the agency stayed busy for 24h${attempt > 0 ? `, after ${attempt} earlier retries` : ''}). Re-run the scraper with "reuse detail data" enabled to fetch only what is still missing.`,
      source_agency_id: run.source_agency_id,
      scraper_id: run.scraper_id ?? undefined,
      crawl_run_id: run.id,
    });
  }
}
