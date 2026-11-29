import { Injectable, Logger } from '@nestjs/common';
import { resolveEstateWebLocationFromSources } from '@/integrations/estateweb/utils/estateweb-location-lookup.util';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '@/core/databases/prisma/prisma.service';
import { CMS_SYNC_QUEUE } from '@/core/queues/queues.constants';
import { CmsSyncRunsService } from '@/modules/cms-sync-runs/cms-sync-runs.service';
import { EstateWebIntegrationResolverService } from '@/integrations/estateweb/services/estateweb-integration-resolver.service';
import { EstateWebPropertyService } from '@/integrations/estateweb/services/estateweb-property.service';
import { isNotFoundEstateWebError } from '@/integrations/estateweb/utils/estateweb-error.util';
import {
  EstateWebListingIdentityUserProperty,
  isEstateWebListingIdentityMismatch,
} from '@/integrations/estateweb/utils/estateweb-listing-identity.util';
import { ContentProductionService } from '@/modules/content-publishing/services/content-production.service';
import {
  AffectedUserProperty,
  CmsSyncBatch,
  CmsSyncOperationType,
} from '../interfaces/cms-sync-batch.interface';
import { CmsSyncJobData } from '../interfaces/cms-sync-job.interface';
import { CmsSyncBatchService } from './cms-sync-batch.service';
import { IntegrationType, PropertyStatus } from 'generated/prisma';

const DEFAULT_MAX_ATTEMPTS = 3;

interface ProcessTrackerBatchOptions {
  // Bypasses the auto_update_to_crm gate for both CREATE and UPDATE -- used by
  // explicit manual pushes (e.g. "push to CRM" from the Properties page), which
  // should always go through regardless of the tracker's auto-sync setting.
  bypassAutoUpdateGate?: boolean;
  // Filled with the user_property ids that were held back because they have no
  // EstateWeb location, so a manual push can tell the user the real reason
  // instead of guessing.
  heldWithoutLocation?: Set<string>;
}

interface TrackerGroup {
  tracker: {
    id: string;
    user_id: string;
    source_agency_id: string;
    track_new_listings: boolean;
    track_updated_listings: boolean;
    track_removed_listings: boolean;
    auto_update_to_crm: boolean;
    concurrent_insertions: number;
    insertion_interval_seconds: number;
    max_properties: number | null;
  };
  affected: AffectedUserProperty[];
}

@Injectable()
export class CmsSyncOrchestratorService {
  private readonly logger = new Logger(CmsSyncOrchestratorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly batchService: CmsSyncBatchService,
    private readonly cmsSyncRunsService: CmsSyncRunsService,
    private readonly estateWebResolver: EstateWebIntegrationResolverService,
    private readonly estateWebPropertyService: EstateWebPropertyService,
    private readonly contentProductionService: ContentProductionService,
    @InjectQueue(CMS_SYNC_QUEUE)
    private readonly cmsSyncQueue: Queue<CmsSyncJobData>,
  ) {}

  async planAndEnqueueCrawlSync(
    crawlRunId: string,
    affected: AffectedUserProperty[],
    options?: { skipContentProduction?: boolean },
  ): Promise<void> {
    if (affected.length === 0) {
      this.logger.log(
        `Crawl ${crawlRunId}: no affected user properties for CMS sync`,
      );
      return;
    }

    this.logger.log(
      `Crawl ${crawlRunId}: planning CMS sync for ${affected.length} affected user properties`,
    );

    const readyAffected = options?.skipContentProduction
      ? affected
      : await this.filterReadyAfterContentProduction(affected, {
          crawlRunId,
          forceSyncAi: false,
        });

    if (readyAffected.length === 0) {
      this.logger.log(
        `Crawl ${crawlRunId}: all properties pending content AI batch; CMS sync deferred`,
      );
      return;
    }

    const byTracker = await this.groupByTracker(readyAffected);

    for (const trackerGroup of byTracker) {
      await this.processTrackerBatch(crawlRunId, trackerGroup);
    }
  }

  async planAndEnqueueTitleBatchReady(
    crawlRunId: string | null,
    readyIds: string[],
    changeTypesByPropertyId: Record<string, string>,
  ): Promise<void> {
    if (!readyIds.length) return;

    const affected: AffectedUserProperty[] = readyIds.map((id) => ({
      user_property_id: id,
      change_type: this.toOperationType(changeTypesByPropertyId[id]),
    }));

    if (crawlRunId) {
      await this.planAndEnqueueCrawlSync(crawlRunId, affected, {
        skipContentProduction: true,
      });
      return;
    }

    // Not tied to a crawl run (e.g. content produced outside a crawl), but
    // this is still an automatic continuation of the content pipeline (an AI
    // title batch finishing) -- NOT a user-initiated "Push to CRM" click. Go
    // through the same tracker-grouped path planAndEnqueueCrawlSync uses so
    // the auto_update_to_crm gate is respected (held-back properties get
    // pending_crm_update instead of being pushed immediately). Do NOT route
    // this through planAndEnqueueManualPropertyUpdate -- it unconditionally
    // bypasses that gate, which previously caused every property to be
    // pushed to the CMS regardless of the tracker's auto-update setting.
    const byTracker = await this.groupByTracker(affected);
    for (const trackerGroup of byTracker) {
      await this.processTrackerBatch(null, trackerGroup);
    }
  }

  async planAndEnqueueBackfill(userTrackedAgencyId: string): Promise<void> {
    const tracker = await this.prisma.userTrackedAgency.findUnique({
      where: { id: userTrackedAgencyId },
      include: {
        integration_link: {
          include: {
            user_integration: {
              include: { integration_target: true },
            },
          },
        },
      },
    });

    if (!tracker) {
      throw new Error(`Tracker ${userTrackedAgencyId} not found`);
    }
    if (!tracker.enabled) return;
    if (!tracker.track_new_listings) return;

    const link = tracker.integration_link;
    if (!link) return;

    const integration = link.user_integration;
    if (!integration.is_active) return;
    if (!integration.integration_target.is_enabled) return;
    if (
      integration.integration_target.integration_type !==
      IntegrationType.ESTATEWEB
    )
      return;

    const userProperties = await this.prisma.userProperty.findMany({
      where: {
        user_id: tracker.user_id,
        status: { not: PropertyStatus.REMOVED },
      },
      include: {
        canonical_property: {
          include: {
            source_links: {
              include: {
                source_property: { select: { source_agency_id: true } },
              },
            },
          },
        },
      },
    });

    const filtered = userProperties.filter((up) =>
      up.canonical_property.source_links.some(
        (sl) =>
          sl.source_property.source_agency_id === tracker.source_agency_id,
      ),
    );

    if (filtered.length === 0) {
      this.logger.log(
        `Backfill ${userTrackedAgencyId}: no active user properties for CMS sync`,
      );
      return;
    }

    const affected: AffectedUserProperty[] = filtered.map((up) => ({
      user_property_id: up.id,
      change_type: 'CREATE',
      user_property: up,
    }));

    const readyAffected = await this.filterReadyAfterContentProduction(
      affected,
      {
        crawlRunId: null,
        forceSyncAi: false,
      },
    );

    if (readyAffected.length === 0) {
      this.logger.log(
        `Backfill ${userTrackedAgencyId}: all properties pending content AI batch; CMS sync deferred`,
      );
      return;
    }

    const trackerGroup: TrackerGroup = {
      tracker: {
        id: tracker.id,
        user_id: tracker.user_id,
        source_agency_id: tracker.source_agency_id,
        track_new_listings: tracker.track_new_listings,
        track_updated_listings: tracker.track_updated_listings,
        track_removed_listings: tracker.track_removed_listings,
        auto_update_to_crm: tracker.auto_update_to_crm,
        concurrent_insertions: tracker.concurrent_insertions,
        insertion_interval_seconds: tracker.insertion_interval_seconds,
        max_properties: tracker.max_properties,
      },
      affected: readyAffected,
    };

    await this.processTrackerBatch(null, trackerGroup);

    this.logger.log(
      `Backfill ${userTrackedAgencyId}: enqueued CMS sync for ${readyAffected.length} property(s)`,
    );
  }

  async linkAndBackfill(
    userIntegrationId: string,
    userTrackedAgencyId: string,
    options?: { testConnection?: boolean },
  ): Promise<void> {
    const integration = await this.prisma.userIntegration.findUnique({
      where: { id: userIntegrationId },
      include: { integration_target: true },
    });
    if (!integration?.is_active) {
      throw new Error('Integration not found or inactive');
    }
    if (!integration.integration_target.is_enabled) {
      throw new Error('Integration target is disabled');
    }
    if (
      integration.integration_target.integration_type !==
      IntegrationType.ESTATEWEB
    ) {
      throw new Error('Only EstateWeb integrations support CMS sync');
    }

    const tracker = await this.prisma.userTrackedAgency.findUnique({
      where: { id: userTrackedAgencyId },
    });
    if (!tracker?.enabled) {
      throw new Error('Tracked agency not found or disabled');
    }
    if (tracker.user_id !== integration.user_id) {
      throw new Error(
        'Tracked agency and integration belong to different users',
      );
    }

    await this.prisma.userTrackedAgencyIntegrationLink.upsert({
      where: { user_tracked_agency_id: userTrackedAgencyId },
      create: {
        user_tracked_agency_id: userTrackedAgencyId,
        user_integration_id: userIntegrationId,
      },
      update: { user_integration_id: userIntegrationId },
    });

    if (options?.testConnection !== false) {
      await this.estateWebResolver.testConnection(
        userIntegrationId,
        integration.user_id,
      );
    }

    await this.planAndEnqueueBackfill(userTrackedAgencyId);
  }

  private async groupByTracker(
    affected: AffectedUserProperty[],
  ): Promise<TrackerGroup[]> {
    const userPropertyIds = affected.map((a) => a.user_property_id);
    const rows = await this.prisma.userProperty.findMany({
      where: { id: { in: userPropertyIds } },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
      },
    });

    const userIdByPropertyId = new Map(rows.map((r) => [r.id, r.user_id]));
    const canonicalIdByPropertyId = new Map(
      rows.map((r) => [r.id, r.canonical_property_id]),
    );

    const canonicalIds = [...new Set(canonicalIdByPropertyId.values())];
    const trackers = await this.prisma.userTrackedAgency.findMany({
      where: {
        user_id: { in: [...new Set(userIdByPropertyId.values())] },
        enabled: true,
      },
      include: {
        integration_link: {
          include: {
            user_integration: {
              include: {
                integration_target: true,
              },
            },
          },
        },
      },
    });

    const trackerByUserAgency = new Map(
      trackers.map((t) => [`${t.user_id}:${t.source_agency_id}`, t]),
    );

    const sourceAgencyByCanonicalId = new Map<string, string>();
    const canonicalProperties = await this.prisma.property.findMany({
      where: { id: { in: canonicalIds } },
      include: {
        source_links: {
          include: { source_property: { select: { source_agency_id: true } } },
        },
      },
    });
    for (const canonical of canonicalProperties) {
      const primary = canonical.source_links[0];
      if (primary) {
        sourceAgencyByCanonicalId.set(
          canonical.id,
          primary.source_property.source_agency_id,
        );
      }
    }

    const grouped = new Map<string, TrackerGroup>();

    for (const item of affected) {
      const userId = userIdByPropertyId.get(item.user_property_id);
      const canonicalId = canonicalIdByPropertyId.get(item.user_property_id);
      const sourceAgencyId = canonicalId
        ? sourceAgencyByCanonicalId.get(canonicalId)
        : undefined;

      if (!userId || !sourceAgencyId) continue;

      const tracker = trackerByUserAgency.get(`${userId}:${sourceAgencyId}`);
      if (!tracker) continue;

      const link = tracker.integration_link;
      if (!link) continue;

      const integration = link.user_integration;
      if (!integration.is_active) continue;
      if (!integration.integration_target.is_enabled) continue;
      if (
        integration.integration_target.integration_type !==
        IntegrationType.ESTATEWEB
      )
        continue;

      const group = grouped.get(tracker.id) ?? {
        tracker: {
          id: tracker.id,
          user_id: tracker.user_id,
          source_agency_id: tracker.source_agency_id,
          track_new_listings: tracker.track_new_listings,
          track_updated_listings: tracker.track_updated_listings,
          track_removed_listings: tracker.track_removed_listings,
          auto_update_to_crm: tracker.auto_update_to_crm,
          concurrent_insertions: tracker.concurrent_insertions,
          insertion_interval_seconds: tracker.insertion_interval_seconds,
          max_properties: tracker.max_properties,
        },
        affected: [],
      };

      group.affected.push(item);
      grouped.set(tracker.id, group);
    }

    return [...grouped.values()];
  }

  async planAndEnqueueManualPropertyUpdate(
    userId: string,
    userPropertyIds: string | string[],
    options?: {
      skipContentProduction?: boolean;
      forceSyncAi?: boolean;
      // Skip the "does this EstateWeb listing's stored code still match our
      // record" verification and trust userProperty.integration_property_id
      // as-is. Only safe for a human-initiated single/bulk "Push to CRM"
      // click, where a stale link fails loudly (an EstateWeb update against
      // a bad id errors, visible in cms_sync_runs) and the user is right
      // there to notice and re-link -- NOT for unattended flows (crawl-driven
      // sync, title-batch continuation, admin bulk edits across many users),
      // where skipping this check risks a silent duplicate create going
      // unnoticed, which is exactly the bug this check was added to prevent
      // (see git history: 94104f6, b4e3660).
      skipOwnershipCheck?: boolean;
    },
  ): Promise<{
    queued: number;
    batches_enqueued: number;
    failed: Array<{ user_property_id: string; error: string }>;
  }> {
    const ids = [
      ...new Set(
        Array.isArray(userPropertyIds) ? userPropertyIds : [userPropertyIds],
      ),
    ];
    if (ids.length === 0) {
      throw new Error('No properties selected');
    }

    const userProperties = await this.prisma.userProperty.findMany({
      where: { id: { in: ids }, user_id: userId },
      include: {
        canonical_property: {
          include: {
            source_links: {
              include: {
                source_property: { select: { source_agency_id: true } },
              },
            },
          },
        },
      },
    });

    const foundIds = new Set(userProperties.map((p) => p.id));
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of ids) {
      if (!foundIds.has(id)) {
        failed.push({ user_property_id: id, error: 'Property not found' });
      }
    }

    let eligibleProperties = userProperties;
    if (!options?.skipContentProduction) {
      const changeTypesByPropertyId = Object.fromEntries(
        userProperties.map((property) => [
          property.id,
          property.integration_property_id ? 'UPDATE' : 'CREATE',
        ]),
      );
      const produced =
        await this.contentProductionService.produceForUserProperties(
          userProperties.map((property) => property.id),
          {
            forceSyncAi: options?.forceSyncAi ?? true,
            changeTypesByPropertyId,
          },
        );
      const readySet = new Set(produced.readyIds);
      for (const id of produced.pendingBatchIds) {
        failed.push({
          user_property_id: id,
          error:
            'Content AI batch pending; CMS sync deferred until batch completes',
        });
      }
      // produced.failed carries the REAL reason a property didn't become
      // ready (AI title generation failure, missing publishing config,
      // etc.) -- surface it instead of letting the property silently vanish
      // from eligibleProperties and falling through to the generic "No
      // properties could be pushed" message below, which was hiding exactly
      // this kind of failure.
      for (const item of produced.failed) {
        failed.push({
          user_property_id: item.user_property_id,
          error: `Content production failed: ${item.error}`,
        });
      }
      eligibleProperties = userProperties.filter((property) =>
        readySet.has(property.id),
      );
    }

    const byTracker = new Map<
      string,
      {
        tracker: TrackerGroup['tracker'] & {
          integration_link: {
            user_integration_id: string;
            user_integration: {
              is_active: boolean;
              integration_target: {
                is_enabled: boolean;
                integration_type: IntegrationType;
              };
            };
          } | null;
        };
        affected: AffectedUserProperty[];
      }
    >();

    for (const userProperty of eligibleProperties) {
      const sourceAgencyId =
        userProperty.canonical_property.source_links[0]?.source_property
          .source_agency_id;

      if (!sourceAgencyId) {
        failed.push({
          user_property_id: userProperty.id,
          error: 'Property has no source agency',
        });
        continue;
      }

      const operation: CmsSyncOperationType =
        userProperty.integration_property_id ? 'UPDATE' : 'CREATE';

      let entry = byTracker.get(sourceAgencyId);
      if (!entry) {
        const tracker = await this.prisma.userTrackedAgency.findUnique({
          where: {
            user_id_source_agency_id: {
              user_id: userId,
              source_agency_id: sourceAgencyId,
            },
          },
          include: {
            integration_link: {
              include: {
                user_integration: {
                  include: { integration_target: true },
                },
              },
            },
          },
        });

        if (!tracker?.enabled) {
          failed.push({
            user_property_id: userProperty.id,
            error: 'Agency is not being tracked',
          });
          continue;
        }

        entry = {
          tracker: {
            id: tracker.id,
            user_id: tracker.user_id,
            source_agency_id: tracker.source_agency_id,
            track_new_listings: true,
            track_updated_listings: true,
            track_removed_listings: tracker.track_removed_listings,
            auto_update_to_crm: tracker.auto_update_to_crm,
            concurrent_insertions: tracker.concurrent_insertions,
            insertion_interval_seconds: tracker.insertion_interval_seconds,
            max_properties: tracker.max_properties,
            integration_link: tracker.integration_link,
          },
          affected: [],
        };
        byTracker.set(sourceAgencyId, entry);
      }

      let resolvedOperation = operation;
      const link = entry.tracker.integration_link;
      if (
        !options?.skipOwnershipCheck &&
        resolvedOperation === 'UPDATE' &&
        userProperty.integration_property_id &&
        link
      ) {
        let belongsToLinkedAccount: boolean;
        try {
          belongsToLinkedAccount = await this.listingBelongsToLinkedIntegration(
            link.user_integration_id,
            userProperty.integration_property_id,
            userProperty,
          );
        } catch (error) {
          failed.push({
            user_property_id: userProperty.id,
            error: `Failed to verify EstateWeb listing ownership: ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }

        if (!belongsToLinkedAccount) {
          await this.prisma.userProperty.update({
            where: { id: userProperty.id },
            data: { integration_property_id: null },
          });
          userProperty.integration_property_id = null;
          resolvedOperation = 'CREATE';
        }
      }

      if (
        resolvedOperation === 'CREATE' &&
        userProperty.status === PropertyStatus.REMOVED
      ) {
        failed.push({
          user_property_id: userProperty.id,
          error: 'Cannot push a removed property that is not in the CMS',
        });
        continue;
      }

      entry.affected.push({
        user_property_id: userProperty.id,
        change_type: resolvedOperation,
        user_property: userProperty,
        skip_ownership_check: !!options?.skipOwnershipCheck,
      });
    }

    let queued = 0;
    let batchesEnqueued = 0;

    for (const entry of byTracker.values()) {
      const link = entry.tracker.integration_link;
      if (!link) {
        for (const item of entry.affected) {
          failed.push({
            user_property_id: item.user_property_id,
            error:
              'No EstateWeb CMS linked to this tracked agency. Connect and link an integration first.',
          });
        }
        continue;
      }

      const integration = link.user_integration;
      if (!integration.is_active) {
        for (const item of entry.affected) {
          failed.push({
            user_property_id: item.user_property_id,
            error: 'Linked EstateWeb integration is inactive',
          });
        }
        continue;
      }
      if (!integration.integration_target.is_enabled) {
        for (const item of entry.affected) {
          failed.push({
            user_property_id: item.user_property_id,
            error: 'EstateWeb integration target is disabled',
          });
        }
        continue;
      }
      if (
        integration.integration_target.integration_type !==
        IntegrationType.ESTATEWEB
      ) {
        for (const item of entry.affected) {
          failed.push({
            user_property_id: item.user_property_id,
            error: 'Only EstateWeb CMS push is supported',
          });
        }
        continue;
      }

      const heldWithoutLocation = new Set<string>();
      const enqueued = await this.processTrackerBatch(
        null,
        {
          tracker: {
            id: entry.tracker.id,
            user_id: entry.tracker.user_id,
            source_agency_id: entry.tracker.source_agency_id,
            track_new_listings: entry.tracker.track_new_listings,
            track_updated_listings: entry.tracker.track_updated_listings,
            track_removed_listings: entry.tracker.track_removed_listings,
            auto_update_to_crm: entry.tracker.auto_update_to_crm,
            concurrent_insertions: entry.tracker.concurrent_insertions,
            insertion_interval_seconds:
              entry.tracker.insertion_interval_seconds,
            max_properties: entry.tracker.max_properties,
          },
          affected: entry.affected,
        },
        {
          bypassAutoUpdateGate: true,
          heldWithoutLocation,
        },
      );

      const pushable: typeof entry.affected = [];
      for (const item of entry.affected) {
        if (heldWithoutLocation.has(item.user_property_id)) {
          failed.push({
            user_property_id: item.user_property_id,
            error:
              'Property was not pushed. No EstateWeb location: the property has no resolvable city/district. Set a location on the property and try again.',
          });
        } else {
          pushable.push(item);
        }
      }

      if (!enqueued) {
        for (const item of pushable) {
          failed.push({
            user_property_id: item.user_property_id,
            error:
              item.change_type === 'CREATE'
                ? 'Property was not pushed. Max CMS property limit may be reached.'
                : 'Property was not pushed. The sync batch produced no operations.',
          });
        }
        continue;
      }

      queued += pushable.length;
      batchesEnqueued += 1;
    }

    if (queued === 0) {
      const firstError = failed[0]?.error ?? 'No properties could be pushed';
      throw new Error(
        failed.length === 1
          ? firstError
          : `None of the ${ids.length} properties could be pushed. ${firstError}`,
      );
    }

    return {
      queued,
      batches_enqueued: batchesEnqueued,
      failed,
    };
  }

  // The EstateWeb adapter rejects any push without a location id, so such a property can only
  // fail (and, before this gate, left the whole run stuck PENDING). Keep it held for review
  // instead of queueing a doomed operation; it is released once a location is resolved/set.
  private async excludeWithoutEstateWebLocation<
    T extends { user_property_id: string },
  >(affected: T[], logLabel: string): Promise<T[]> {
    if (affected.length === 0) return affected;
    const rows = await this.prisma.userProperty.findMany({
      where: { id: { in: affected.map((a) => a.user_property_id) } },
      select: {
        id: true,
        estateweb_location_id: true,
        city: true,
        district: true,
        title: true,
        description: true,
      },
    });
    const missing = new Set(
      rows
        .filter(
          (r) =>
            !r.estateweb_location_id &&
            !resolveEstateWebLocationFromSources({
              city: r.city,
              district: r.district,
              title: r.title,
              description: r.description,
            }),
        )
        .map((r) => r.id),
    );
    if (missing.size === 0) return affected;
    this.logger.warn(
      `${logLabel}: holding ${missing.size} propert(ies) without an EstateWeb location id: ${[...missing].join(', ')}`,
    );
    await this.prisma.userProperty.updateMany({
      where: { id: { in: [...missing] } },
      data: { pending_crm_update: true },
    });
    return affected.filter((a) => !missing.has(a.user_property_id));
  }

  private async processTrackerBatch(
    crawlRunId: string | null,
    trackerGroup: TrackerGroup,
    options?: ProcessTrackerBatchOptions,
  ): Promise<boolean> {
    const tracker = trackerGroup.tracker;
    const logLabel = crawlRunId
      ? `Crawl ${crawlRunId}`
      : `Tracker ${tracker.id} (no crawl)`;

    const heldBack = trackerGroup.affected.filter(
      (a) =>
        !tracker.auto_update_to_crm &&
        !options?.bypassAutoUpdateGate &&
        ((a.change_type === 'UPDATE' && tracker.track_updated_listings) ||
          (a.change_type === 'CREATE' && tracker.track_new_listings)),
    );

    if (heldBack.length > 0) {
      await this.prisma.userProperty.updateMany({
        where: {
          id: { in: heldBack.map((a) => a.user_property_id) },
        },
        data: { pending_crm_update: true },
      });
    }

    const enabled = trackerGroup.affected.filter((a) =>
      this.isChangeTypeEnabled(a.change_type, tracker, options),
    );
    const filtered = await this.excludeWithoutEstateWebLocation(
      enabled,
      logLabel,
    );
    if (options?.heldWithoutLocation) {
      const kept = new Set(filtered.map((a) => a.user_property_id));
      for (const a of enabled) {
        if (!kept.has(a.user_property_id)) {
          options.heldWithoutLocation.add(a.user_property_id);
        }
      }
    }

    if (filtered.length === 0) {
      this.logger.log(
        `${logLabel}: tracker ${tracker.id} has no CMS operations`,
      );
      return false;
    }

    const integration = await this.resolveLinkedIntegration(tracker.id);
    if (!integration) {
      return false;
    }

    const builtBatch = await this.batchService.buildBatch({
      crawl_run_id: crawlRunId,
      user_integration_id: integration.userIntegrationId,
      user_tracked_agency_id: tracker.id,
      source_agency_id: tracker.source_agency_id,
      concurrent_insertions: tracker.concurrent_insertions,
      insertion_interval_seconds: tracker.insertion_interval_seconds,
      max_properties: tracker.max_properties,
      affected: filtered,
    });
    const batch: CmsSyncBatch = builtBatch;

    if (batch.operations.length === 0) {
      return false;
    }

    const cmsSyncRun = await this.cmsSyncRunsService.createBatch({
      crawlRunId,
      userIntegrationId: integration.userIntegrationId,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      payload: this.serializeBatchPayload(batch),
    });

    const jobEnqueued = await this.enqueueCmsSyncJob({
      cmsSyncRunId: cmsSyncRun.id,
      userTrackedAgencyId: tracker.id,
      userIntegrationId: integration.userIntegrationId,
      crawlRunId,
    });

    if (jobEnqueued) {
      this.logger.log(
        `${logLabel}: enqueued CMS sync run ${cmsSyncRun.id} for tracker ${tracker.id} with ${batch.operations.length} operation(s)`,
      );
    } else {
      this.logger.log(
        `${logLabel}: CMS sync run ${cmsSyncRun.id} for tracker ${tracker.id} already queued/active; skipped duplicate enqueue`,
      );
    }

    return true;
  }

  // `createBatch` upserts the same CmsSyncRun row for repeated calls with the same
  // (crawl_run_id, user_integration_id) -- e.g. content becoming CMS-ready in multiple waves for
  // one crawl -- so without this guard each wave would add its own BullMQ job and the worker
  // would reprocess the same operations more than once, double-pushing CREATEs to the CMS (each
  // execution re-reads the row fresh, so a job that's still waiting/active will pick up the
  // latest payload on its own -- adding another job for it only duplicates the work).
  private async enqueueCmsSyncJob(params: {
    cmsSyncRunId: string;
    userTrackedAgencyId: string;
    userIntegrationId: string;
    crawlRunId: string | null;
  }): Promise<boolean> {
    // BullMQ rejects a custom jobId containing a colon unless it splits into
    // exactly 3 parts (its own internal repeatable-job format) — a plain
    // `cms-sync:${uuid}` has exactly one colon and is always rejected with
    // "Custom Id cannot contain :". Use a dash instead.
    const jobId = `cms-sync-${params.cmsSyncRunId}`;
    const existing = await this.cmsSyncQueue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'active' || state === 'waiting' || state === 'delayed') {
        return false;
      }
      await existing.remove().catch(() => undefined);
    }

    await this.cmsSyncQueue.add(
      'cms-sync',
      {
        cms_sync_run_id: params.cmsSyncRunId,
        user_tracked_agency_id: params.userTrackedAgencyId,
        user_integration_id: params.userIntegrationId,
        crawl_run_id: params.crawlRunId,
      },
      {
        jobId,
        attempts: DEFAULT_MAX_ATTEMPTS,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
    return true;
  }

  private async resolveLinkedIntegration(userTrackedAgencyId: string): Promise<{
    userIntegrationId: string;
    integrationType: IntegrationType;
  } | null> {
    const link = await this.prisma.userTrackedAgencyIntegrationLink.findUnique({
      where: { user_tracked_agency_id: userTrackedAgencyId },
      include: {
        user_integration: {
          include: { integration_target: true },
        },
      },
    });

    if (!link) return null;

    return {
      userIntegrationId: link.user_integration_id,
      integrationType:
        link.user_integration.integration_target.integration_type,
    };
  }

  private isChangeTypeEnabled(
    changeType: CmsSyncOperationType,
    tracker: TrackerGroup['tracker'],
    options?: ProcessTrackerBatchOptions,
  ): boolean {
    switch (changeType) {
      case 'CREATE':
        if (!tracker.track_new_listings) return false;
        if (options?.bypassAutoUpdateGate) return true;
        return tracker.auto_update_to_crm;
      case 'UPDATE':
        if (!tracker.track_updated_listings) return false;
        if (options?.bypassAutoUpdateGate) return true;
        return tracker.auto_update_to_crm;
      case 'REMOVE':
        return tracker.track_removed_listings;
    }
  }

  private async listingBelongsToLinkedIntegration(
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

  private serializeBatchPayload(batch: CmsSyncBatch): Record<string, unknown> {
    return {
      user_tracked_agency_id: batch.user_tracked_agency_id,
      user_integration_id: batch.user_integration_id,
      source_agency_id: batch.source_agency_id,
      concurrent_insertions: batch.concurrent_insertions,
      insertion_interval_seconds: batch.insertion_interval_seconds,
      user_property_ids: batch.user_property_ids,
      operations: batch.operations.map((op) => ({
        user_property_id: op.user_property_id,
        operation: op.operation,
        duplicate_group_id: op.duplicate_group_id,
        is_representative: op.is_representative,
        skipped_sibling_ids: op.skipped_sibling_ids,
        skip_ownership_check: op.skip_ownership_check,
      })),
    };
  }

  private async filterReadyAfterContentProduction(
    affected: AffectedUserProperty[],
    options: { crawlRunId: string | null; forceSyncAi: boolean },
  ): Promise<AffectedUserProperty[]> {
    const removable = affected.filter((item) => item.change_type === 'REMOVE');
    const contentAffected = affected.filter(
      (item) => item.change_type !== 'REMOVE',
    );

    if (!contentAffected.length) {
      return removable;
    }

    const changeTypesByPropertyId = Object.fromEntries(
      contentAffected.map((item) => [item.user_property_id, item.change_type]),
    );

    // A crawl can fix title/description without any of the cached AI/translated
    // PropertyLocalizedContent rows being regenerated (they're only produced once and
    // reused via TRANSLATE/AI strategies) -- mark them stale so this batch regenerates
    // them from the corrected source instead of silently keeping a translation of the
    // old text forever.
    const contentChangedIds = contentAffected
      .filter((item) => item.content_changed)
      .map((item) => item.user_property_id);
    if (contentChangedIds.length) {
      await this.contentProductionService.markStaleForUserProperties(
        contentChangedIds,
      );
    }

    const produced =
      await this.contentProductionService.produceForUserProperties(
        contentAffected.map((item) => item.user_property_id),
        {
          crawlRunId: options.crawlRunId,
          forceSyncAi: options.forceSyncAi,
          changeTypesByPropertyId,
        },
      );

    if (produced.pendingBatchIds.length) {
      this.logger.log(
        `Content AI batch pending for ${produced.pendingBatchIds.length} properties; CMS sync deferred for those`,
      );
    }

    const readySet = new Set(produced.readyIds);
    return [
      ...removable,
      ...contentAffected.filter((item) => readySet.has(item.user_property_id)),
    ];
  }

  private toOperationType(value: string | undefined): CmsSyncOperationType {
    if (value === 'CREATE' || value === 'UPDATE' || value === 'REMOVE') {
      return value;
    }
    return 'UPDATE';
  }
}
