import { HttpException, Logger, OnModuleInit } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { DelayedError, Job } from 'bullmq';
import { randomUUID } from 'crypto';
import { PrismaService } from '@/core/databases/prisma/prisma.service';
import { CMS_SYNC_QUEUE } from '@/core/queues/queues.constants';
import { CmsSyncJobData } from '@/modules/cms-sync/interfaces/cms-sync-job.interface';
import {
  CmsSyncBatchOperation,
  CmsSyncBatchResult,
  CmsSyncOperationResult,
} from '@/modules/cms-sync/interfaces/cms-sync-batch.interface';
import { CmsSyncAdapterFactory } from '@/modules/cms-sync/services/cms-sync-adapter.factory';
import { CmsSyncRunsService } from '@/modules/cms-sync-runs/cms-sync-runs.service';
import { CrawlRunsService } from '@/modules/crawl-runs/crawl-runs.service';
import { CmsSyncAdapter } from '@/modules/cms-sync/interfaces/cms-sync-adapter.interface';
import {
  CmsSyncStatus,
  JobStatus,
  NotificationSeverity,
  NotificationType,
  UserProperty,
} from 'generated/prisma';
import { NotificationsService } from '@/modules/notifications/notifications.service';
import { EstateWebException } from '@/integrations/estateweb/exceptions/estateweb.exception';
import {
  formatEstateWebError,
  isNotFoundEstateWebError,
} from '@/integrations/estateweb/utils/estateweb-error.util';
import {
  EstateWebPropertyCatalog,
  EstateWebPropertyReconciliationService,
} from '@/integrations/estateweb/services/estateweb-property-reconciliation.service';
import {
  EstateWebListingIdentityUserProperty,
  isEstateWebListingIdentityMismatch,
} from '@/integrations/estateweb/utils/estateweb-listing-identity.util';
import { EstateWebIntegrationResolverService } from '@/integrations/estateweb/services/estateweb-integration-resolver.service';
import { EstateWebPropertyService } from '@/integrations/estateweb/services/estateweb-property.service';
import { EstateWebClientsService } from '@/integrations/estateweb/services/estateweb-clients.service';
import { CmsSyncPushOptions } from '@/modules/cms-sync/interfaces/cms-sync-adapter.interface';

const CMS_SYNC_WORKER_CONCURRENCY = 1;
// BullMQ's default 30s lock can expire mid-batch on large syncs (many properties, each with a
// real HTTP push plus the configured insertion_interval_seconds delay between chunks), which
// makes BullMQ treat the job as stalled and hand it back to the queue while the original
// execution is still running -- the re-entrant execution then reprocesses the same operations
// and double-pushes CREATEs to the CMS. Match the pattern used by the other long-running
// processors (generation.processor.ts, renormalization.processor.ts).
const CMS_SYNC_JOB_LOCK_DURATION_MS = 30 * 60 * 1000;

// One run at a time per CRM account, across every process that consumes the queue
// (concurrency 1 is per process only). On 2026-11-24 two adamktimatiki runs for the
// same EstateWeb account ran side by side: each had loaded its properties and the
// account's listing catalog at its start, so neither saw the other's new listings
// and ~100 listings were created twice. The lock lives in the queue's Redis and is
// kept alive while the run works; a run that finds it taken waits and retries.
const ACCOUNT_LOCK_TTL_MS = 5 * 60 * 1000;
const ACCOUNT_LOCK_RENEW_MS = 60 * 1000;
const ACCOUNT_LOCK_RETRY_DELAY_MS = 30 * 1000;
const RENEW_IF_OWNER_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_IF_OWNER_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

interface StoredPayload {
  user_tracked_agency_id: string;
  user_integration_id?: string;
  source_agency_id: string;
  concurrent_insertions: number;
  insertion_interval_seconds: number;
  user_property_ids: string[];
  operations: CmsSyncBatchOperation[];
}

interface StoredResponse {
  failed_property_ids?: string[];
  skipped_duplicate_property_ids?: string[];
  operation_results?: CmsSyncOperationResult[];
}

@Processor(CMS_SYNC_QUEUE, {
  concurrency: CMS_SYNC_WORKER_CONCURRENCY,
  lockDuration: CMS_SYNC_JOB_LOCK_DURATION_MS,
})
export class CmsSyncProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(CmsSyncProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly adapterFactory: CmsSyncAdapterFactory,
    private readonly cmsSyncRunsService: CmsSyncRunsService,
    private readonly crawlRunsService: CrawlRunsService,
    private readonly notificationsService: NotificationsService,
    private readonly estateWebPropertyReconciliationService: EstateWebPropertyReconciliationService,
    private readonly estateWebIntegrationResolver: EstateWebIntegrationResolverService,
    private readonly estateWebPropertyService: EstateWebPropertyService,
    private readonly estateWebClientsService: EstateWebClientsService,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    this.worker.concurrency = CMS_SYNC_WORKER_CONCURRENCY;
  }

  async process(job: Job<CmsSyncJobData>, token?: string): Promise<void> {
    const { cms_sync_run_id } = job.data;
    this.logger.log(`CMS sync job received: ${cms_sync_run_id}`);

    const release = await this.acquireAccountLock(job, token);
    try {
      await this.processLocked(job);
    } finally {
      await release();
    }
  }

  // Returns a release function; throws DelayedError (job re-queued, no attempt used)
  // when another run holds this CRM account.
  private async acquireAccountLock(
    job: Job<CmsSyncJobData>,
    token: string | undefined,
  ): Promise<() => Promise<void>> {
    const noop = async () => {};
    const { cms_sync_run_id } = job.data;
    let accountId: string;
    try {
      const run = await this.prisma.cmsSyncRun.findUnique({
        where: { id: cms_sync_run_id },
        select: { payload: true },
      });
      const trackerId = (run?.payload as unknown as StoredPayload | null)
        ?.user_tracked_agency_id;
      if (!trackerId) return noop;
      accountId = (
        await this.estateWebIntegrationResolver.resolveForUserTrackedAgencyId(
          trackerId,
        )
      ).userIntegrationId;
    } catch {
      // processBatchJob reports the same resolution error properly.
      return noop;
    }

    const redis = await this.worker.client;
    const key = `cms-sync-account-lock:${accountId}`;
    const owner = `${cms_sync_run_id}/${randomUUID()}`;
    const acquired = await redis.set(
      key,
      owner,
      'PX',
      ACCOUNT_LOCK_TTL_MS,
      'NX',
    );
    if (acquired !== 'OK') {
      if (!token) {
        this.logger.warn(
          `CmsSyncRun ${cms_sync_run_id}: account ${accountId} is busy but the job has no token to delay it; running anyway`,
        );
        return noop;
      }
      this.logger.log(
        `CmsSyncRun ${cms_sync_run_id}: another run is pushing to account ${accountId}; retrying in ${ACCOUNT_LOCK_RETRY_DELAY_MS / 1000}s`,
      );
      await job.moveToDelayed(Date.now() + ACCOUNT_LOCK_RETRY_DELAY_MS, token);
      throw new DelayedError();
    }

    const renew = setInterval(() => {
      redis
        .eval(RENEW_IF_OWNER_LUA, 1, key, owner, String(ACCOUNT_LOCK_TTL_MS))
        .catch((e: unknown) =>
          this.logger.warn(
            `CmsSyncRun ${cms_sync_run_id}: account lock renew failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
    }, ACCOUNT_LOCK_RENEW_MS);
    return async () => {
      clearInterval(renew);
      await redis
        .eval(RELEASE_IF_OWNER_LUA, 1, key, owner)
        .catch(() => undefined);
    };
  }

  private async processLocked(job: Job<CmsSyncJobData>): Promise<void> {
    const { cms_sync_run_id } = job.data;
    const logId = await this.markJobActive(job);
    const startedAt = new Date();

    try {
      await this.processBatchJob(job);
      await this.markJobCompleted(logId, startedAt);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`CMS sync job ${cms_sync_run_id} failed: ${message}`);
      await this.markJobFailed(logId, startedAt, message, error);
      // A throw before updateBatchResult (e.g. a validation error) would otherwise leave the
      // run PENDING forever once BullMQ gives up (removeOnFail drops the job).
      const maxAttempts = job.opts.attempts ?? 1;
      if (job.attemptsMade + 1 >= maxAttempts) {
        await this.prisma.cmsSyncRun
          .updateMany({
            where: { id: cms_sync_run_id, status: CmsSyncStatus.PENDING },
            data: {
              status: CmsSyncStatus.FAILED,
              error_message: message.slice(0, 1000),
              finished_at: new Date(),
            },
          })
          .catch((e) =>
            this.logger.warn(
              `Could not mark CmsSyncRun ${cms_sync_run_id} FAILED: ${e instanceof Error ? e.message : String(e)}`,
            ),
          );
      }
      throw error;
    }
  }

  private async processBatchJob(job: Job<CmsSyncJobData>): Promise<void> {
    const { cms_sync_run_id, crawl_run_id } = job.data;

    const syncRun = await this.cmsSyncRunsService.findOneById(cms_sync_run_id);
    const payload = (syncRun.payload ?? {}) as unknown as StoredPayload;
    const previousResponse = (syncRun.response ??
      {}) as unknown as StoredResponse;
    const sourceAgencyId =
      syncRun.crawl_run?.source_agency_id ?? payload.source_agency_id;
    const scraperId = syncRun.crawl_run?.scraper_id ?? undefined;
    const agencyName = await this.resolveAgencyName(
      sourceAgencyId,
      syncRun.crawl_run?.source_agency?.name,
    );

    const attempt = Math.max(syncRun.attempt, job.attemptsMade + 1);
    await this.cmsSyncRunsService.markAttemptStarted(cms_sync_run_id, attempt);

    // Whether this run should only reprocess previously-failed operations must not depend
    // on `attempt`/`job.attemptsMade` -- a manually re-queued job (JobsService.retry()) is a
    // brand-new BullMQ job with attemptsMade reset to 0, so comparing against those counters
    // can miscompute "not a retry" for a run that already has real failures on record, and
    // silently resend every previously-successful operation (duplicate CREATEs on the CMS).
    // A previously-persisted `failed_property_ids` list is sufficient proof this run has
    // already executed at least once -- it can only be populated by a completed attempt.
    const isRetry = (previousResponse.failed_property_ids?.length ?? 0) > 0;
    const operations = isRetry
      ? this.filterFailedOperations(payload.operations, previousResponse)
      : payload.operations;

    if (operations.length === 0) {
      await this.cmsSyncRunsService.updateBatchResult(cms_sync_run_id, {
        total_created: syncRun.total_created,
        total_updated: syncRun.total_updated,
        total_removed: syncRun.total_removed,
        total_linked: syncRun.total_linked,
        total_failed: 0,
        response: {
          ...previousResponse,
          failed_property_ids: [],
        },
        status: CmsSyncStatus.SUCCESS,
      });
      if (crawl_run_id) {
        await this.crawlRunsService.recalculateCmsSyncTotals(crawl_run_id);
      }
      this.notifySyncCompleted({
        cmsSyncRunId: cms_sync_run_id,
        crawlRunId: crawl_run_id,
        sourceAgencyId,
        scraperId,
        agencyName,
        created: syncRun.total_created,
        updated: syncRun.total_updated,
        removed: syncRun.total_removed,
        linked: syncRun.total_linked,
      });
      return;
    }

    const linkedIntegration =
      await this.estateWebIntegrationResolver.resolveForUserTrackedAgencyId(
        payload.user_tracked_agency_id,
      );
    const userIntegrationId = linkedIntegration.userIntegrationId;

    const adapter = this.adapterFactory.getAdapter(
      linkedIntegration.integrationType,
    );

    const userProperties = await this.loadUserProperties(
      operations.map((op) => op.user_property_id),
    );
    const tracker = await this.prisma.userTrackedAgency.findUnique({
      where: { id: payload.user_tracked_agency_id },
      include: { integration_link: true },
    });

    let propertyNote: string | undefined;
    try {
      propertyNote =
        await this.estateWebClientsService.resolvePropertyNoteFromClient(
          tracker?.user_id,
          tracker?.integration_link?.integration_client_id,
        );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to fetch CRM client last name for user=${tracker?.user_id ?? 'n/a'} client=${tracker?.integration_link?.integration_client_id ?? 'n/a'}: ${message}`,
      );
    }

    const result = await this.executeOperations(
      cms_sync_run_id,
      adapter,
      userIntegrationId,
      operations,
      userProperties,
      tracker?.concurrent_insertions ?? 1,
      tracker?.insertion_interval_seconds ?? 1,
      crawl_run_id,
      (tracker?.remove_watermark ?? false) &&
        (tracker?.watermark_manual_selection ?? false),
      propertyNote,
    );

    // The user cancelled the run while it was executing: keep the CANCELLED
    // status (do not overwrite it with SUCCESS/FAILED) and do not retry.
    if (await this.isRunCancelled(cms_sync_run_id)) {
      this.logger.warn(
        `CmsSyncRun ${cms_sync_run_id} was cancelled mid-run; stopped after ${result.responses.length} of ${operations.length} operation(s)`,
      );
      return;
    }

    const mergedResult = this.mergeWithPreviousResult(previousResponse, result);
    const status =
      mergedResult.failed > 0 ? CmsSyncStatus.FAILED : CmsSyncStatus.SUCCESS;
    const failureSummary = this.formatFailureSummary(mergedResult.responses);

    if (mergedResult.failed > 0) {
      this.logger.error(
        `CmsSyncRun ${cms_sync_run_id}: ${mergedResult.failed} property push(es) failed. ${failureSummary}`,
      );
      for (const op of mergedResult.responses.filter((r) => !r.success)) {
        this.logger.error(
          `CmsSyncRun ${cms_sync_run_id} op failure: property=${op.user_property_id} operation=${op.operation} error=${op.error ?? 'unknown'}`,
        );
      }
    }

    await this.cmsSyncRunsService.updateBatchResult(cms_sync_run_id, {
      total_created: mergedResult.created,
      total_updated: mergedResult.updated,
      total_removed: mergedResult.removed,
      total_linked: mergedResult.linked,
      total_failed: mergedResult.failed,
      response: {
        failed_property_ids: mergedResult.failed_property_ids,
        skipped_duplicate_property_ids:
          mergedResult.skipped_duplicate_property_ids,
        operation_results: mergedResult.responses,
      },
      status,
      error_message: mergedResult.failed > 0 ? failureSummary : null,
    });

    if (crawl_run_id) {
      await this.crawlRunsService.recalculateCmsSyncTotals(crawl_run_id);
    }

    if (mergedResult.failed > 0) {
      if (attempt >= (syncRun.max_attempts ?? 3)) {
        this.notificationsService.create({
          type: NotificationType.CMS_SYNC_FAILURE,
          severity: NotificationSeverity.CRITICAL,
          title: `CMS sync batch failed — ${agencyName}`,
          message: `CmsSyncRun ${cms_sync_run_id} for ${agencyName} exhausted all retries. ${failureSummary}`,
          crawl_run_id: crawl_run_id,
          source_agency_id: sourceAgencyId,
          scraper_id: scraperId,
        });
      } else {
        throw new Error(
          `CmsSyncRun ${cms_sync_run_id}: ${mergedResult.failed} property push(es) failed; scheduling retry. ${failureSummary}`,
        );
      }
      return;
    }

    this.notifySyncCompleted({
      cmsSyncRunId: cms_sync_run_id,
      crawlRunId: crawl_run_id,
      sourceAgencyId,
      scraperId,
      agencyName,
      created: mergedResult.created,
      updated: mergedResult.updated,
      removed: mergedResult.removed,
      linked: mergedResult.linked,
    });
  }

  private async resolveAgencyName(
    sourceAgencyId: string | undefined,
    knownName?: string | null,
  ): Promise<string> {
    if (knownName) return knownName;
    if (!sourceAgencyId) return 'Unknown agency';

    const agency = await this.prisma.sourceAgency.findUnique({
      where: { id: sourceAgencyId },
      select: { name: true },
    });
    return agency?.name ?? 'Unknown agency';
  }

  private notifySyncCompleted(params: {
    cmsSyncRunId: string;
    crawlRunId: string | null;
    sourceAgencyId?: string;
    scraperId?: string;
    agencyName: string;
    created: number;
    updated: number;
    removed: number;
    linked: number;
  }): void {
    const {
      cmsSyncRunId,
      crawlRunId,
      sourceAgencyId,
      scraperId,
      agencyName,
      created,
      updated,
      removed,
      linked,
    } = params;
    this.notificationsService.create({
      type: NotificationType.CMS_SYNC_SUCCESS,
      severity: NotificationSeverity.INFO,
      title: `CMS sync completed — ${agencyName}`,
      message: `CmsSyncRun ${cmsSyncRunId} for ${agencyName} completed. Created ${created}, updated ${updated}, linked ${linked}, removed ${removed}.`,
      crawl_run_id: crawlRunId,
      source_agency_id: sourceAgencyId,
      scraper_id: scraperId,
    });
  }

  private async isRunCancelled(cmsSyncRunId: string): Promise<boolean> {
    const run = await this.prisma.cmsSyncRun.findUnique({
      where: { id: cmsSyncRunId },
      select: { status: true },
    });
    return run?.status === CmsSyncStatus.CANCELLED;
  }

  private async executeOperations(
    cmsSyncRunId: string,
    adapter: CmsSyncAdapter,
    userIntegrationId: string,
    operations: CmsSyncBatchOperation[],
    userProperties: Map<string, UserProperty>,
    concurrentInsertions: number,
    insertionIntervalSeconds: number,
    crawlRunId: string | null,
    watermarkManualSelection: boolean,
    propertyNote?: string,
  ): Promise<CmsSyncBatchResult> {
    const result: CmsSyncBatchResult = {
      created: 0,
      updated: 0,
      removed: 0,
      linked: 0,
      failed: 0,
      failed_property_ids: [],
      skipped_duplicate_property_ids: [],
      responses: [],
    };

    const sleepMs = insertionIntervalSeconds * 1000;
    // Loaded on the first CREATE, not only when the batch was queued with one: an
    // UPDATE whose listing is gone or not ours also falls back to a CREATE, and
    // without a catalog that CREATE is refused ("catalog unavailable").
    let catalogPromise: Promise<EstateWebPropertyCatalog | null> | null = null;
    const reconciliationCatalog = () =>
      (catalogPromise ??=
        this.estateWebPropertyReconciliationService.loadCatalog(
          userIntegrationId,
        ));

    for (let i = 0; i < operations.length; i += concurrentInsertions) {
      // Cancelling a run in the UI only flips its DB row; without this check a
      // running batch keeps pushing every remaining listing to the CRM.
      if (await this.isRunCancelled(cmsSyncRunId)) break;

      const chunk = operations.slice(i, i + concurrentInsertions);

      const chunkResults = await Promise.all(
        chunk.map((op) =>
          this.executeSingleOperation(
            adapter,
            userIntegrationId,
            op,
            userProperties,
            reconciliationCatalog,
            crawlRunId,
            watermarkManualSelection,
            propertyNote,
          ),
        ),
      );

      for (const opResult of chunkResults) {
        this.aggregateResult(result, opResult);
      }

      if (i + concurrentInsertions < operations.length && sleepMs > 0) {
        await this.sleep(sleepMs);
      }
    }

    return result;
  }

  private async executeSingleOperation(
    adapter: CmsSyncAdapter,
    userIntegrationId: string,
    operation: CmsSyncBatchOperation,
    userProperties: Map<string, UserProperty>,
    catalogSource:
      | EstateWebPropertyCatalog
      | null
      | (() => Promise<EstateWebPropertyCatalog | null>),
    crawlRunId: string | null,
    watermarkManualSelection: boolean,
    propertyNote?: string,
  ): Promise<CmsSyncOperationResult> {
    const userProperty = userProperties.get(operation.user_property_id);
    if (!userProperty) {
      return {
        user_property_id: operation.user_property_id,
        operation: operation.operation,
        success: false,
        property_title: null,
        error: 'User property not found',
      };
    }

    const propertyTitle = userProperty.title;

    // userProperties was loaded when the run started; a long run must not trust
    // that snapshot's link, or a property linked since (by another run, a manual
    // push) is created a second time.
    const fresh = await this.prisma.userProperty.findUnique({
      where: { id: userProperty.id },
      select: { integration_property_id: true },
    });
    if (fresh) {
      userProperty.integration_property_id = fresh.integration_property_id;
    }

    this.logger.log(
      `CMS sync op start: property=${operation.user_property_id} operation=${operation.operation} integration=${userIntegrationId} type_id=${userProperty.estateweb_type_id ?? 'null'} location_id=${userProperty.estateweb_location_id ?? 'null'}`,
    );

    const pushOptions: CmsSyncPushOptions = {
      watermarkManualSelection,
      ...(propertyNote ? { propertyNote } : {}),
    };

    // The batch payload freezes the operation type when the batch is built. By the time
    // it runs (a retry after a partial CREATE, a second run queued for the same
    // property, a manual re-queue) the property may already be linked to a CRM
    // listing -- a CREATE then would add another copy, so run it as an UPDATE instead
    // (which still verifies the linked listing is really ours before touching it).
    let operationType = operation.operation;
    if (operationType === 'CREATE' && userProperty.integration_property_id) {
      this.logger.warn(
        `CMS sync op: property=${operation.user_property_id} queued as CREATE but already linked to integration_property_id=${userProperty.integration_property_id}; running as UPDATE to avoid a duplicate`,
      );
      operationType = 'UPDATE';
    }

    // Mirror of the downgrade above: the batch froze this as an UPDATE, but the link is
    // gone by the time it runs (a previous attempt cleared it after finding the listing
    // wasn't ours and then failed to create). Retrying as an UPDATE can never succeed.
    if (operationType === 'UPDATE' && !userProperty.integration_property_id) {
      this.logger.warn(
        `CMS sync op: property=${operation.user_property_id} queued as UPDATE but has no integration_property_id; running as CREATE`,
      );
      operationType = 'CREATE';
    }

    // CREATE runs from two places: a queued CREATE, and an UPDATE whose linked listing
    // turned out not to be ours (or has no link at all). Both must reconcile against the
    // account's existing EstateWeb listings first, or a blind POST can duplicate one.
    const runCreate = async (): Promise<CmsSyncOperationResult> => {
      const reconciliationCatalog =
        typeof catalogSource === 'function'
          ? await catalogSource()
          : catalogSource;
      if (!reconciliationCatalog) {
        return {
          user_property_id: operation.user_property_id,
          operation: 'CREATE',
          success: false,
          property_title: propertyTitle,
          error:
            'EstateWeb reconciliation catalog unavailable; refusing CREATE to avoid duplicates. Ensure the linked EstateWeb integration can list properties.',
        };
      }

      const reconciled =
        await this.estateWebPropertyReconciliationService.reconcileCreate(
          userProperty,
          reconciliationCatalog,
          crawlRunId,
        );

      if (reconciled.matched && reconciled.integrationPropertyId) {
        const integrationPropertyId = reconciled.integrationPropertyId;

        await this.stampIntegrationPropertyId(
          operation.user_property_id,
          operation.duplicate_group_id,
          userProperty.user_id,
          integrationPropertyId,
        );

        if (reconciled.shouldUpdate) {
          await adapter.pushUpdate(
            userIntegrationId,
            integrationPropertyId,
            userProperty,
            { ...pushOptions, reconciledLink: true },
          );
          this.logger.log(
            `CMS sync op success: property=${operation.user_property_id} operation=CREATE reconciled=UPDATE integration_property_id=${integrationPropertyId}`,
          );
          return {
            user_property_id: operation.user_property_id,
            operation: 'UPDATE',
            success: true,
            property_title: propertyTitle,
            integration_property_id: integrationPropertyId,
            reconciled: true,
          };
        }

        await this.backfillImagesCache(
          adapter,
          userIntegrationId,
          integrationPropertyId,
          userProperty,
          true,
        );

        this.logger.log(
          `CMS sync op success: property=${operation.user_property_id} operation=CREATE reconciled=LINK integration_property_id=${integrationPropertyId}`,
        );
        return {
          user_property_id: operation.user_property_id,
          operation: 'CREATE',
          success: true,
          property_title: propertyTitle,
          integration_property_id: integrationPropertyId,
          reconciled: true,
          skipped_push: true,
        };
      }

      const createResult = await adapter.pushCreate(
        userIntegrationId,
        userProperty,
        pushOptions,
      );
      await this.stampIntegrationPropertyId(
        operation.user_property_id,
        operation.duplicate_group_id,
        userProperty.user_id,
        createResult.integration_property_id,
      );
      this.logger.log(
        `CMS sync op success: property=${operation.user_property_id} operation=CREATE integration_property_id=${createResult.integration_property_id}`,
      );
      return {
        user_property_id: operation.user_property_id,
        operation: 'CREATE',
        success: true,
        property_title: propertyTitle,
        integration_property_id: createResult.integration_property_id,
      };
    };

    try {
      switch (operationType) {
        case 'CREATE':
          return runCreate();
        case 'UPDATE': {
          const integrationId = userProperty.integration_property_id;
          if (!integrationId) {
            throw new Error('No integration property id for update');
          }

          const belongsToLinkedAccount = operation.skip_ownership_check
            ? true
            : await this.listingBelongsToIntegration(
                userIntegrationId,
                integrationId,
                userProperty,
              );

          if (!belongsToLinkedAccount) {
            await this.clearIntegrationPropertyId(operation.user_property_id);
            userProperty.integration_property_id = null;
            return runCreate();
          }

          try {
            await adapter.pushUpdate(
              userIntegrationId,
              integrationId,
              userProperty,
              pushOptions,
            );
          } catch (error) {
            // The ownership check can be skipped (reconciled/manual links), so a listing
            // deleted in the CRM only surfaces here as a 404 on the PATCH. Confirm it is
            // really gone, then drop the dead link and re-create instead of failing every
            // retry (samson-homes 2026-11-15: PATCH /api/property/47075 -> 404).
            if (
              !isNotFoundEstateWebError(error) ||
              (await this.listingBelongsToIntegration(
                userIntegrationId,
                integrationId,
                userProperty,
              ))
            ) {
              throw error;
            }
            await this.clearIntegrationPropertyId(operation.user_property_id);
            userProperty.integration_property_id = null;
            return runCreate();
          }
          await this.stampIntegrationPropertyId(
            operation.user_property_id,
            operation.duplicate_group_id,
            userProperty.user_id,
            integrationId,
          );
          this.logger.log(
            `CMS sync op success: property=${operation.user_property_id} operation=UPDATE integration_property_id=${integrationId}`,
          );
          return {
            user_property_id: operation.user_property_id,
            operation: 'UPDATE',
            success: true,
            property_title: propertyTitle,
            integration_property_id: integrationId,
          };
        }
        case 'REMOVE': {
          const integrationId = userProperty.integration_property_id;
          if (!integrationId) {
            return {
              user_property_id: operation.user_property_id,
              operation: 'REMOVE',
              success: false,
              property_title: propertyTitle,
              error: 'No integration property id for remove',
            };
          }
          // The agency can list one property twice (two posts, one code), or a
          // listing's old link can linger next to its new one: both of our rows
          // then share this CRM listing. Unpublishing it for the row that went
          // away would take down the copy that is still live (samoshouse Λ-484,
          // 2026-12-14). Unlink this row only and leave the listing up.
          const stillUsedBy = await this.prisma.userProperty.findFirst({
            where: {
              id: { not: userProperty.id },
              user_id: userProperty.user_id,
              integration_property_id: integrationId,
              status: { not: 'REMOVED' },
            },
            select: { id: true },
          });
          if (stillUsedBy) {
            await this.prisma.userProperty.update({
              where: { id: userProperty.id },
              data: { integration_property_id: null },
            });
            this.logger.warn(
              `CMS sync op: property=${operation.user_property_id} REMOVE skipped: listing ${integrationId} is still used by live property ${stillUsedBy.id}; unlinked this one only`,
            );
            return {
              user_property_id: operation.user_property_id,
              operation: 'REMOVE',
              success: true,
              property_title: propertyTitle,
              integration_property_id: integrationId,
              skipped_push: true,
            };
          }
          await adapter.pushRemove(
            userIntegrationId,
            integrationId,
            userProperty,
          );
          this.logger.log(
            `CMS sync op success: property=${operation.user_property_id} operation=REMOVE integration_property_id=${integrationId}`,
          );
          return {
            user_property_id: operation.user_property_id,
            operation: 'REMOVE',
            success: true,
            property_title: propertyTitle,
            integration_property_id: integrationId,
          };
        }
      }
    } catch (error) {
      const message = this.extractErrorMessage(error);
      this.logger.error(
        `CMS sync op failed: property=${operation.user_property_id} operation=${operation.operation} error=${message}`,
        error instanceof Error ? error.stack : undefined,
      );
      return {
        user_property_id: operation.user_property_id,
        operation: operation.operation,
        success: false,
        property_title: propertyTitle,
        error: message,
      };
    }
  }

  private formatFailureSummary(responses: CmsSyncOperationResult[]): string {
    const failures = responses.filter((op) => !op.success);
    if (failures.length === 0) {
      return 'Some properties failed to sync';
    }

    return failures
      .map(
        (op) =>
          `${op.user_property_id}[${op.operation}]: ${op.error ?? 'unknown error'}`,
      )
      .join(' | ');
  }

  private extractErrorMessage(error: unknown): string {
    if (error instanceof EstateWebException) {
      return `${error.code}: ${formatEstateWebError(error)}`;
    }

    if (error instanceof HttpException) {
      const response = error.getResponse();
      if (typeof response === 'string') {
        return response;
      }
      if (
        typeof response === 'object' &&
        response !== null &&
        'message' in response
      ) {
        const message = (response as { message?: unknown }).message;
        if (typeof message === 'string') return message;
        if (Array.isArray(message)) return message.join(', ');
      }
      return error.message;
    }

    if (error instanceof Error) {
      return error.message;
    }

    return String(error);
  }

  private async listingBelongsToIntegration(
    userIntegrationId: string,
    integrationPropertyId: string,
    userProperty: EstateWebListingIdentityUserProperty,
  ): Promise<boolean> {
    try {
      const listing = await this.estateWebPropertyService.getProperty(
        userIntegrationId,
        integrationPropertyId,
      );
      // The listing still exists under this id -- that's the actual proof of
      // ownership. A mismatched `code` string is NOT used to second-guess that:
      // our own internal_id/property_id (and thus the code we'd compute) can
      // legitimately change over time as scraping/normalization improves, with
      // no corresponding change on the CRM side. Only a clear identity conflict
      // (different scope/address/price/sqm) means this id now points at a
      // different real-world listing (see isEstateWebListingIdentityMismatch).
      return !isEstateWebListingIdentityMismatch(userProperty, listing, {
        trustCodeMatch: true,
      });
    } catch (error) {
      if (isNotFoundEstateWebError(error)) {
        return false;
      }
      throw error;
    }
  }

  private async clearIntegrationPropertyId(
    userPropertyId: string,
  ): Promise<void> {
    await this.prisma.userProperty.update({
      where: { id: userPropertyId },
      data: { integration_property_id: null },
    });
  }

  private async backfillImagesCache(
    adapter: CmsSyncAdapter,
    userIntegrationId: string,
    integrationPropertyId: string,
    userProperty: { id: string; images: unknown },
    reconciledLink = false,
  ): Promise<void> {
    try {
      await adapter.ensureImagesCached?.({
        userIntegrationId,
        crmPropertyId: integrationPropertyId,
        userPropertyId: userProperty.id,
        sourceImages: userProperty.images,
        reconciledLink,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to backfill cached images: property=${userProperty.id} integration_property_id=${integrationPropertyId} error=${this.extractErrorMessage(error)}`,
      );
    }
  }

  private async stampIntegrationPropertyId(
    userPropertyId: string,
    _duplicateGroupId: string | null,
    userId: string,
    integrationPropertyId: string,
  ): Promise<void> {
    await this.prisma.userProperty.updateMany({
      where: { user_id: userId, id: userPropertyId },
      data: {
        integration_property_id: integrationPropertyId,
        pending_crm_update: false,
      },
    });
  }

  private async loadUserProperties(
    ids: string[],
  ): Promise<Map<string, UserProperty>> {
    const rows = await this.prisma.userProperty.findMany({
      where: { id: { in: [...new Set(ids)] } },
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  private filterFailedOperations(
    operations: CmsSyncBatchOperation[],
    previousResponse: StoredResponse,
  ): CmsSyncBatchOperation[] {
    const failedIds = new Set(previousResponse.failed_property_ids ?? []);
    return operations.filter((op) => failedIds.has(op.user_property_id));
  }

  private mergeWithPreviousResult(
    previousResponse: StoredResponse,
    currentResult: CmsSyncBatchResult,
  ): CmsSyncBatchResult {
    const previousResults = (previousResponse.operation_results ?? []).filter(
      (op) => op.success,
    );
    const mergedResponses = [...previousResults, ...currentResult.responses];

    const successCounts = previousResults.reduce(
      (acc, op) => {
        if (op.skipped_push) {
          acc.linked++;
          return acc;
        }
        if (op.operation === 'CREATE') acc.created++;
        if (op.operation === 'UPDATE') acc.updated++;
        if (op.operation === 'REMOVE') acc.removed++;
        return acc;
      },
      { created: 0, updated: 0, removed: 0, linked: 0 },
    );

    const failedIds = currentResult.responses
      .filter((op) => !op.success)
      .map((op) => op.user_property_id);

    const skippedIds = new Set([
      ...(previousResponse.skipped_duplicate_property_ids ?? []),
      ...currentResult.skipped_duplicate_property_ids,
    ]);

    return {
      created: successCounts.created + currentResult.created,
      updated: successCounts.updated + currentResult.updated,
      removed: successCounts.removed + currentResult.removed,
      linked: successCounts.linked + currentResult.linked,
      failed: failedIds.length,
      failed_property_ids: failedIds,
      skipped_duplicate_property_ids: [...skippedIds],
      responses: mergedResponses,
    };
  }

  private aggregateResult(
    result: CmsSyncBatchResult,
    opResult: CmsSyncOperationResult,
  ): void {
    result.responses.push(opResult);

    if (!opResult.success) {
      result.failed++;
      result.failed_property_ids.push(opResult.user_property_id);
      return;
    }

    if (opResult.skipped_push) {
      result.linked++;
      return;
    }

    switch (opResult.operation) {
      case 'CREATE':
        result.created++;
        break;
      case 'UPDATE':
        result.updated++;
        break;
      case 'REMOVE':
        result.removed++;
        break;
    }
  }

  private async markJobActive(job: Job<CmsSyncJobData>): Promise<string> {
    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: CMS_SYNC_QUEUE,
        job_id: job.id ?? null,
        job_name: job.name ?? 'cms-sync',
        status: JobStatus.ACTIVE,
        attempt: job.attemptsMade + 1,
        max_attempts: job.opts.attempts ?? null,
        crawl_run_id: job.data.crawl_run_id,
        payload: job.data as object,
        started_at: new Date(),
      },
    });
    return jobLog.id;
  }

  private async markJobCompleted(
    logId: string,
    startedAt: Date,
  ): Promise<void> {
    const finishedAt = new Date();
    await this.prisma.jobLog.update({
      where: { id: logId },
      data: {
        status: JobStatus.COMPLETED,
        finished_at: finishedAt,
        duration_ms: finishedAt.getTime() - startedAt.getTime(),
      },
    });
  }

  private async markJobFailed(
    logId: string,
    startedAt: Date,
    message: string,
    error: unknown,
  ): Promise<void> {
    const finishedAt = new Date();
    const stack = error instanceof Error ? error.stack : null;
    await this.prisma.jobLog.update({
      where: { id: logId },
      data: {
        status: JobStatus.FAILED,
        finished_at: finishedAt,
        duration_ms: finishedAt.getTime() - startedAt.getTime(),
        error_message: message,
        stack_trace: stack ?? null,
      },
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
