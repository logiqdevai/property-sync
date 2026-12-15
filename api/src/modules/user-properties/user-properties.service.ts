import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { sameLocationInputs } from './services/resolve-estateweb-location-job.service';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '@/core/databases/prisma/prisma.service';
import {
  CHECK_ESTATEWEB_REMOVAL_QUEUE,
  FIX_ESTATEWEB_REMOVAL_QUEUE,
  CONTENT_PRODUCTION_QUEUE,
  COPY_NORMALIZED_IMAGES_QUEUE,
  CREATE_INTEGRATION_IMAGES_QUEUE,
  CRM_CLIENT_NOTES_SYNC_QUEUE,
  DELETE_INTEGRATION_IMAGES_QUEUE,
  REORDER_INTEGRATION_IMAGES_QUEUE,
  DELETE_INTEGRATION_IMAGE_IDS_QUEUE,
  ESTATEWEB_SITES_UPDATE_QUEUE,
  GEOCODE_MISSING_COORDINATES_QUEUE,
  MIGRATE_INTEGRATION_IMAGES_QUEUE,
  PUSH_TO_CMS_QUEUE,
  RENORMALIZATION_QUEUE,
  RESOLVE_ESTATEWEB_LOCATION_QUEUE,
  SALES_PRICE_UPDATE_QUEUE,
  WATERMARK_REMOVAL_QUEUE,
} from '@/core/queues/queues.constants';
import { GeocodeCoordinatesJobData } from './interfaces/geocode-coordinates-job.interface';
import {
  ResolveEstateWebLocationEntityType,
  ResolveEstateWebLocationJobData,
} from './interfaces/resolve-estateweb-location-job.interface';
import {
  CheckEstateWebRemovalJobData,
  CheckEstateWebRemovalJobResult,
} from './interfaces/check-estateweb-removal-job.interface';
import {
  FixEstateWebRemovalJobData,
  FixEstateWebRemovalJobResult,
} from './interfaces/fix-estateweb-removal-job.interface';
import { DewatermarkOrchestratorService } from '@/integrations/dewatermark/services/dewatermark-orchestrator.service';
import { EstateWebCmsSyncAdapter } from '@/integrations/estateweb/services/estateweb-cms-sync-adapter.service';
import { EstateWebIntegrationResolverService } from '@/integrations/estateweb/services/estateweb-integration-resolver.service';
import { CmsSyncAdapterFactory } from '@/modules/cms-sync/services/cms-sync-adapter.factory';
import { CmsSyncOrchestratorService } from '@/modules/cms-sync/services/cms-sync-orchestrator.service';
import { ContentProductionService } from '@/modules/content-publishing/services/content-production.service';
import { ContentPublishingConfigService } from '@/modules/content-publishing/services/content-publishing-config.service';
import { ContentPublishingConfigWithRelations } from '@/modules/content-publishing/interfaces/content-publishing.interface';
import { GcsFolders } from '@/shared/config/gcs-folders';
import {
  UserPropertyMapQueryType,
  UserPropertyQueryType,
} from './dto/user-property-query.schema';
import { AdminUserPropertyQueryType } from './dto/admin-user-property-query.schema';
import { UpdateUserPropertyDto } from './dto/update-user-property.dto';
import {
  ContentLanguage,
  ContentType,
  DescriptionProductionStrategy,
  IntegrationType,
  JobStatus,
  Prisma,
  Property,
  PropertyLocalizedContent,
  PropertyStatus,
  TitleProductionStrategy,
  UserProperty,
} from 'generated/prisma';
import {
  listingTypeFromEstateWebScopeId,
  resolveEstateWebScopeId,
} from '@/integrations/estateweb/utils/estateweb-catalog.util';
import { isEstateWebListingTypeAllowed } from '@/integrations/estateweb/utils/estateweb-integration-settings.util';
import { resolveCanonicalOrCrmPriceStart } from '@/modules/user-integrations/utils/sales-pricing.util';
import { serializePropertyForApi } from '@/modules/properties/utils/property-api-response.util';
import { buildHistoryChangeFilter } from '@/modules/properties/utils/property-change-filter.util';
import {
  resolveSourceAgency,
  resolveSourceUrl,
  sourceAgencySummarySelect,
} from '@/modules/properties/utils/resolve-agency-name.util';
import {
  PROPERTY_MAP_MARKERS_HARD_CAP,
  toPropertyMapMarker,
} from '@/shared/utils/property-map-marker.util';
import {
  syncEstateWebFeaturesInCmsFields,
  upsertEstateWebEnergyClassInCmsFields,
  upsertEstateWebRoadTypeInCmsFields,
} from '@/modules/properties/utils/property-cms-field-mapper.util';
import {
  applyUserEditedFields,
  detectUserEditedFields,
  mergeUserEditedFields,
} from './utils/user-edited-fields.util';
import {
  applyTextTruncatePieces,
  buildLocalizedTruncateUpdates,
  didTextTruncateChange,
  normalizeTextTruncatePieces,
  normalizeTruncateText,
} from '@/modules/user-tracked-agencies/utils/apply-text-truncate-pieces.util';
import {
  BulkRemoveWatermarkImagesDto,
  RemoveWatermarkImagesDto,
} from './dto/remove-watermark-images.dto';
import { MigrateIntegrationImagesMode } from './dto/migrate-integration-images.dto';
import { EstateWebIntegrationPropertyImage } from './interfaces/integration-property-image.interface';
import {
  ContentProductionJobData,
  ContentProductionJobResult,
} from './interfaces/content-production-job.interface';
import { WatermarkRemovalJobData } from './interfaces/watermark-removal-job.interface';
import {
  SalesPriceUpdateJobData,
  SalesPriceUpdateJobResult,
} from './interfaces/sales-price-update-job.interface';
import {
  PushToCmsJobData,
  PushToCmsJobResult,
} from './interfaces/push-to-cms-job.interface';
import {
  CrmClientNotesSyncJobData,
  CrmClientNotesSyncJobResult,
} from './interfaces/crm-client-notes-sync-job.interface';
import {
  EstateWebSitesUpdateJobData,
  EstateWebSitesUpdateJobResult,
  EstateWebSitesUpdateSite,
} from './interfaces/estateweb-sites-update-job.interface';
import {
  DeleteIntegrationImagesJobData,
  DeleteIntegrationImagesJobResult,
} from './interfaces/delete-integration-images-job.interface';
import { ReorderIntegrationImagesJobData } from './interfaces/reorder-integration-images-job.interface';
import {
  MigrateIntegrationImagesJobData,
  MigrateIntegrationImagesJobResult,
} from './interfaces/migrate-integration-images-job.interface';
import {
  CreateIntegrationImagesJobData,
  CreateIntegrationImagesJobResult,
} from './interfaces/create-integration-images-job.interface';
import {
  RenormalizationJobData,
  RenormalizationJobResult,
} from './interfaces/renormalization-job.interface';
import {
  CopyNormalizedImagesJobData,
  CopyNormalizedImagesJobResult,
} from './interfaces/copy-normalized-images-job.interface';
import { WatermarkRemovalService } from './services/watermark-removal.service';
import { UserPropertyImagesCurationService } from './services/user-property-images-curation.service';
import {
  computeCuratedImages,
  computeResetImages,
} from './utils/curated-images.util';
import {
  extractIntegrationImageIds,
  resolveIntegrationImageProcessUrl,
} from './utils/integration-property-images.util';
import { buildUserPropertySearchOr } from './utils/user-property-search.util';
import {
  extractEmbeddedSourceIdentityHash,
  hashSourceIdentity,
  isPropertyImagesGcsUrl,
  normalizeSourceImageIdentity,
} from './utils/duplicate-watermark-detection.util';

export type PropertySyncChangeType = 'created' | 'updated' | 'removed' | 'sold';

export interface SyncForPropertyOptions {
  userTrackedAgencyId?: string;
  sourceAgencyId?: string;
  changeType: PropertySyncChangeType;
  contentHashChanged?: boolean;
}

export interface SyncForPropertyResult {
  user_property_id: string;
  change_type: PropertySyncChangeType;
  user_tracked_agency_id: string;
  content_changed?: boolean;
}

@Injectable()
export class UserPropertiesService {
  private readonly logger = new Logger(UserPropertiesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cmsSyncOrchestratorService: CmsSyncOrchestratorService,
    private readonly cmsSyncAdapterFactory: CmsSyncAdapterFactory,
    private readonly estateWebCmsSyncAdapter: EstateWebCmsSyncAdapter,
    private readonly estateWebIntegrationResolver: EstateWebIntegrationResolverService,
    private readonly dewatermarkOrchestrator: DewatermarkOrchestratorService,
    private readonly watermarkRemovalService: WatermarkRemovalService,
    private readonly contentProductionService: ContentProductionService,
    private readonly contentPublishingConfigService: ContentPublishingConfigService,
    @InjectQueue(WATERMARK_REMOVAL_QUEUE)
    private readonly watermarkRemovalQueue: Queue<WatermarkRemovalJobData>,
    @InjectQueue(CONTENT_PRODUCTION_QUEUE)
    private readonly contentProductionQueue: Queue<ContentProductionJobData>,
    @InjectQueue(SALES_PRICE_UPDATE_QUEUE)
    private readonly salesPriceUpdateQueue: Queue<SalesPriceUpdateJobData>,
    @InjectQueue(PUSH_TO_CMS_QUEUE)
    private readonly pushToCmsQueue: Queue<PushToCmsJobData>,
    @InjectQueue(CRM_CLIENT_NOTES_SYNC_QUEUE)
    private readonly crmClientNotesSyncQueue: Queue<CrmClientNotesSyncJobData>,
    @InjectQueue(ESTATEWEB_SITES_UPDATE_QUEUE)
    private readonly estateWebSitesUpdateQueue: Queue<EstateWebSitesUpdateJobData>,
    @InjectQueue(RENORMALIZATION_QUEUE)
    private readonly renormalizationQueue: Queue<RenormalizationJobData>,
    @InjectQueue(DELETE_INTEGRATION_IMAGES_QUEUE)
    private readonly deleteIntegrationImagesQueue: Queue<DeleteIntegrationImagesJobData>,
    @InjectQueue(REORDER_INTEGRATION_IMAGES_QUEUE)
    private readonly reorderIntegrationImagesQueue: Queue<ReorderIntegrationImagesJobData>,
    @InjectQueue(DELETE_INTEGRATION_IMAGE_IDS_QUEUE)
    private readonly deleteIntegrationImageIdsQueue: Queue<DeleteIntegrationImagesJobData>,
    @InjectQueue(MIGRATE_INTEGRATION_IMAGES_QUEUE)
    private readonly migrateIntegrationImagesQueue: Queue<MigrateIntegrationImagesJobData>,
    @InjectQueue(CREATE_INTEGRATION_IMAGES_QUEUE)
    private readonly createIntegrationImagesQueue: Queue<CreateIntegrationImagesJobData>,
    @InjectQueue(GEOCODE_MISSING_COORDINATES_QUEUE)
    private readonly geocodeCoordinatesQueue: Queue<GeocodeCoordinatesJobData>,
    @InjectQueue(RESOLVE_ESTATEWEB_LOCATION_QUEUE)
    private readonly resolveEstateWebLocationQueue: Queue<ResolveEstateWebLocationJobData>,
    @InjectQueue(CHECK_ESTATEWEB_REMOVAL_QUEUE)
    private readonly checkEstateWebRemovalQueue: Queue<CheckEstateWebRemovalJobData>,
    @InjectQueue(FIX_ESTATEWEB_REMOVAL_QUEUE)
    private readonly fixEstateWebRemovalQueue: Queue<FixEstateWebRemovalJobData>,
    @InjectQueue(COPY_NORMALIZED_IMAGES_QUEUE)
    private readonly copyNormalizedImagesQueue: Queue<CopyNormalizedImagesJobData>,
    private readonly imagesCuration: UserPropertyImagesCurationService,
  ) {}

  // Fire-and-forget: queues a single-entity Google-based EstateWeb location
  // resolution job right after a UserProperty is created, so it self-corrects
  // shortly after ingestion. Failure to enqueue must never fail the sync itself.
  private async enqueueResolveEstateWebLocation(
    entityType: ResolveEstateWebLocationEntityType,
    entityId: string,
    userId?: string,
  ): Promise<void> {
    try {
      const jobLog = await this.prisma.jobLog.create({
        data: {
          queue_name: RESOLVE_ESTATEWEB_LOCATION_QUEUE,
          job_name: 'resolve-estateweb-location',
          status: JobStatus.WAITING,
          payload: { entity_type: entityType, entity_id: entityId } as object,
          result: {
            total: 1,
            processed: 0,
            resolved: 0,
            unchanged: 0,
            skipped: 0,
            failed: 0,
          } as object,
        },
      });

      const jobData: ResolveEstateWebLocationJobData = {
        job_log_id: jobLog.id,
        entity_type: entityType,
        entity_id: entityId,
        user_id: userId,
        total: 1,
      };

      await this.resolveEstateWebLocationQueue.add(
        'resolve-estateweb-location',
        jobData,
        {
          jobId: `${jobLog.id}__resolve-estateweb-location`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 200,
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `[enqueueResolveEstateWebLocation] failed to enqueue ${entityType}=${entityId}: ${message}`,
      );
    }
  }

  private async resolveFilterSourceAgencyId(
    userId: string,
    query: Omit<UserPropertyQueryType, 'page' | 'limit'>,
  ): Promise<string | undefined | null> {
    let sourceAgencyId = query.agency_id;

    if (query.user_tracked_agency_id) {
      const tracker = await this.prisma.userTrackedAgency.findFirst({
        where: {
          id: query.user_tracked_agency_id,
          user_id: userId,
        },
        select: { source_agency_id: true },
      });

      if (!tracker) {
        return null;
      }

      sourceAgencyId = tracker.source_agency_id;
    }

    return sourceAgencyId;
  }

  private buildWhere(
    userId: string,
    query: Omit<UserPropertyQueryType, 'page' | 'limit'>,
    sourceAgencyId?: string,
  ): Prisma.UserPropertyWhereInput {
    const historyFilter = buildHistoryChangeFilter({
      change: query.change,
      dateFrom: query.date_from,
      dateTo: query.date_to,
    });
    const hasCanonicalFilter =
      !!sourceAgencyId ||
      query.has_duplicate_group !== undefined ||
      !!historyFilter;
    const priceWhere = this.buildPriceWhere(query);

    return {
      user_id: userId,
      ...(query.status && { status: query.status }),
      ...(query.search && {
        OR: buildUserPropertySearchOr(query.search),
      }),
      ...(query.city && {
        city: { contains: query.city, mode: 'insensitive' },
      }),
      ...(hasCanonicalFilter && {
        canonical_property: {
          ...(sourceAgencyId && {
            source_links: {
              some: {
                source_property: { source_agency_id: sourceAgencyId },
              },
            },
          }),
          ...(query.has_duplicate_group === true && {
            duplicate_group_id: { not: null },
          }),
          ...(query.has_duplicate_group === false && {
            duplicate_group_id: null,
          }),
          ...(historyFilter && { history: historyFilter }),
        },
      }),
      ...(priceWhere !== undefined ? { price: priceWhere } : {}),
      ...(!query.change && (query.date_from || query.date_to)
        ? {
            created_at: {
              ...(query.date_from && { gte: query.date_from }),
              ...(query.date_to && { lte: query.date_to }),
            },
          }
        : {}),
      ...(query.pushed_to_crm === true && {
        integration_property_id: { not: null },
      }),
      ...(query.pushed_to_crm === false && {
        integration_property_id: null,
      }),
      ...(query.pending_crm_update !== undefined && {
        pending_crm_update: query.pending_crm_update,
      }),
      ...(query.clients && { clients: { some: {} } }),
      ...(query.clients === 'delisted' && {
        AND: [
          { status: { in: [PropertyStatus.REMOVED, PropertyStatus.SOLD] } },
        ],
      }),
    };
  }

  // has_price === false ("no price") takes precedence over price_min/price_max --
  // a range filter combined with "must be null" is a contradictory combo the UI
  // shouldn't produce, so we just drop the range instead of building an
  // impossible-to-satisfy Prisma filter.
  private buildPriceWhere(
    query: Pick<
      Omit<UserPropertyQueryType, 'page' | 'limit'>,
      'price_min' | 'price_max' | 'has_price'
    >,
  ): Prisma.UserPropertyWhereInput['price'] | undefined {
    if (query.has_price === false) return null;
    if (
      query.price_min == null &&
      query.price_max == null &&
      query.has_price !== true
    ) {
      return undefined;
    }
    return {
      ...(query.price_min != null && { gte: query.price_min }),
      ...(query.price_max != null && { lte: query.price_max }),
      ...(query.has_price === true && { not: null }),
    };
  }

  async findAll(userId: string, query: UserPropertyQueryType) {
    const sourceAgencyId = await this.resolveFilterSourceAgencyId(
      userId,
      query,
    );

    if (sourceAgencyId === null) {
      return {
        data: [],
        pagination: {
          page: query.page,
          limit: query.limit,
          total: 0,
          total_pages: 0,
          has_next: false,
          has_prev: false,
        },
      };
    }

    const where = this.buildWhere(userId, query, sourceAgencyId);

    const unlimited = query.limit === 0;
    const [items, total, filteredSourceAgency] = await Promise.all([
      this.prisma.userProperty.findMany({
        where,
        ...(unlimited
          ? {}
          : {
              skip: (query.page - 1) * query.limit,
              take: query.limit,
            }),
        orderBy:
          query.has_duplicate_group === true
            ? [
                { canonical_property: { duplicate_group_id: 'asc' } },
                { [query.order_by]: query.order_direction },
              ]
            : { [query.order_by]: query.order_direction },
        include: {
          _count: { select: { clients: true } },
          canonical_property: {
            select: {
              duplicate_group_id: true,
              source_links: {
                select: {
                  is_primary_source: true,
                  source_property: {
                    select: {
                      source_url: true,
                      source_agency: { select: sourceAgencySummarySelect },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.userProperty.count({ where }),
      sourceAgencyId
        ? this.prisma.sourceAgency.findUnique({
            where: { id: sourceAgencyId },
            select: sourceAgencySummarySelect,
          })
        : Promise.resolve(null),
    ]);

    const totalPages = unlimited ? 1 : Math.ceil(total / query.limit);

    return {
      data: items.map(({ canonical_property, _count, ...item }) =>
        serializePropertyForApi({
          ...item,
          clients_count: _count.clients,
          clients_delisted:
            _count.clients > 0 &&
            (item.status === PropertyStatus.REMOVED ||
              item.status === PropertyStatus.SOLD),
          duplicate_group_id: canonical_property.duplicate_group_id,
          source_agency:
            filteredSourceAgency ??
            resolveSourceAgency(canonical_property.source_links),
          source_url: resolveSourceUrl(canonical_property.source_links),
        }),
      ),
      pagination: {
        page: unlimited ? 1 : query.page,
        limit: query.limit,
        total,
        total_pages: totalPages,
        has_next: unlimited ? false : query.page < totalPages,
        has_prev: unlimited ? false : query.page > 1,
      },
    };
  }

  async count(userId: string, query: UserPropertyQueryType) {
    const sourceAgencyId = await this.resolveFilterSourceAgencyId(
      userId,
      query,
    );

    if (sourceAgencyId === null) {
      return { total: 0 };
    }

    const total = await this.prisma.userProperty.count({
      where: this.buildWhere(userId, query, sourceAgencyId),
    });
    return { total };
  }

  async findAllForMap(userId: string, query: UserPropertyMapQueryType) {
    const sourceAgencyId = await this.resolveFilterSourceAgencyId(
      userId,
      query,
    );

    if (sourceAgencyId === null) {
      return { data: [], total: 0, capped: false };
    }

    const where: Prisma.UserPropertyWhereInput = {
      ...this.buildWhere(userId, query, sourceAgencyId),
      latitude: { not: null },
      longitude: { not: null },
    };

    const [rows, total, filteredSourceAgency] = await Promise.all([
      this.prisma.userProperty.findMany({
        where,
        select: {
          id: true,
          title: true,
          price: true,
          currency: true,
          city: true,
          status: true,
          latitude: true,
          longitude: true,
          images: true,
          canonical_property: {
            select: {
              source_links: {
                select: {
                  is_primary_source: true,
                  source_property: {
                    select: {
                      source_agency: { select: sourceAgencySummarySelect },
                    },
                  },
                },
              },
            },
          },
        },
        take: PROPERTY_MAP_MARKERS_HARD_CAP,
        orderBy: { updated_at: 'desc' },
      }),
      this.prisma.userProperty.count({ where }),
      sourceAgencyId
        ? this.prisma.sourceAgency.findUnique({
            where: { id: sourceAgencyId },
            select: sourceAgencySummarySelect,
          })
        : Promise.resolve(null),
    ]);

    return {
      data: rows.map(({ canonical_property, ...row }) =>
        toPropertyMapMarker({
          ...row,
          agency_name:
            filteredSourceAgency?.name ??
            resolveSourceAgency(canonical_property.source_links)?.name ??
            null,
        }),
      ),
      total,
      capped: total > PROPERTY_MAP_MARKERS_HARD_CAP,
    };
  }

  // The "Localized content" UI shows one title+description per output
  // language, but production doesn't always write a row keyed by that exact
  // language: a TRANSLATE description can be pivoted through another
  // language (config.outputs[].description_content_language) to reuse one
  // already-translated text across several output languages instead of
  // re-translating it per language, and an ORIGINAL strategy never writes a
  // row at all -- it means "use the property's own title/description
  // directly". Resolve both cases the same way content-resolution.service.ts
  // does for the EstateWeb ad payload, so what the dashboard displays always
  // matches what actually gets synced/shown, instead of only ever showing
  // real data for languages whose strategy happens to write to their own
  // language slot.
  private resolveLocalizedContentsForDisplay(
    userProperty: {
      id: string;
      title: string;
      description: string | null;
    },
    rawRows: PropertyLocalizedContent[],
    config: ContentPublishingConfigWithRelations | null,
  ): PropertyLocalizedContent[] {
    if (!config || !config.outputs.length) return rawRows;

    const byKey = new Map(
      rawRows.map((row) => [`${row.content_type}:${row.language}`, row]),
    );

    const resolveRow = (
      contentType: ContentType,
      outputLanguage: ContentLanguage,
      strategy: TitleProductionStrategy | DescriptionProductionStrategy,
      lookupLanguage: ContentLanguage,
      original: string | null,
    ): PropertyLocalizedContent | null => {
      if (strategy === 'ORIGINAL') {
        if (!original?.trim()) return null;
        const existing = byKey.get(`${contentType}:${lookupLanguage}`);
        return {
          id: existing?.id ?? `original-${contentType}-${outputLanguage}`,
          user_property_id: userProperty.id,
          content_type: contentType,
          language: outputLanguage,
          production: 'ORIGINAL',
          text: original,
          is_stale: false,
          created_at: existing?.created_at ?? new Date(),
          updated_at: existing?.updated_at ?? new Date(),
        };
      }
      const localizedRow = byKey.get(`${contentType}:${lookupLanguage}`);
      if (!localizedRow?.text?.trim()) return null;
      return { ...localizedRow, language: outputLanguage };
    };

    const resolved: PropertyLocalizedContent[] = [];
    for (const output of config.outputs) {
      const titleRow = resolveRow(
        ContentType.TITLE,
        output.language,
        output.title_strategy,
        output.language,
        userProperty.title,
      );
      if (titleRow) resolved.push(titleRow);

      const descriptionLanguage: ContentLanguage =
        output.description_content_language ?? output.language;
      const descriptionRow = resolveRow(
        ContentType.DESCRIPTION,
        output.language,
        output.description_strategy,
        descriptionLanguage,
        userProperty.description,
      );
      if (descriptionRow) resolved.push(descriptionRow);
    }

    return resolved;
  }

  async findOne(userId: string, id: string) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      include: {
        integration_properties: {
          orderBy: { updated_at: 'desc' },
          take: 1,
        },
        localized_contents: {
          orderBy: [{ language: 'asc' }, { content_type: 'asc' }],
        },
        canonical_property: {
          include: {
            source_links: {
              include: {
                source_property: {
                  select: {
                    id: true,
                    source_url: true,
                    property_id: true,
                    internal_id: true,
                    raw_title: true,
                    raw_description: true,
                    raw_price: true,
                    raw_location: true,
                    raw_property_type: true,
                    raw_listing_type: true,
                    raw_sqm: true,
                    raw_bedrooms: true,
                    raw_bathrooms: true,
                    last_seen_at: true,
                    status: true,
                    source_agency_id: true,
                    source_agency: {
                      select: { id: true, name: true },
                    },
                  },
                },
              },
            },
            history: {
              orderBy: { created_at: 'desc' },
            },
          },
        },
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    const {
      canonical_property,
      integration_properties,
      localized_contents,
      ...rest
    } = userProperty;
    const integrationProperty = integration_properties[0] ?? null;

    const sourceAgencyId =
      canonical_property.source_links.find((link) => link.is_primary_source)
        ?.source_property.source_agency_id ??
      canonical_property.source_links[0]?.source_property.source_agency_id ??
      null;
    const tracker = sourceAgencyId
      ? await this.prisma.userTrackedAgency.findUnique({
          where: {
            user_id_source_agency_id: {
              user_id: userId,
              source_agency_id: sourceAgencyId,
            },
          },
          select: {
            id: true,
            text_truncate_pieces: true,
            max_image_count: true,
            integration_link: {
              select: {
                user_integration: {
                  select: { email: true },
                },
              },
            },
          },
        })
      : null;

    const contentConfig = tracker
      ? await this.contentPublishingConfigService.getByTrackerId(tracker.id)
      : null;

    const excludedIdentities = new Set(
      (await this.imagesCuration.loadExcludedSourceImages(rest.id)).map(
        normalizeSourceImageIdentity,
      ),
    );
    const trackedImageCount = this.toImageUrls(rest.images).filter(
      (url) => !excludedIdentities.has(normalizeSourceImageIdentity(url)),
    ).length;

    const canonicalImageUrls = Array.isArray(canonical_property.images)
      ? canonical_property.images.filter(
          (url): url is string => typeof url === 'string' && url.length > 0,
        )
      : [];

    return serializePropertyForApi({
      ...rest,
      image_limit: tracker?.max_image_count ?? null,
      tracked_image_count: trackedImageCount,
      duplicate_group_id: canonical_property.duplicate_group_id,
      source_agency: resolveSourceAgency(canonical_property.source_links),
      source_links: canonical_property.source_links,
      history: canonical_property.history,
      // The full normalized scrape result, before any per-tracker
      // max_image_count trim is applied to this UserProperty's own `images`.
      canonical_images: canonicalImageUrls,
      canonical_source_hashes: canonicalImageUrls.map((url) =>
        hashSourceIdentity(normalizeSourceImageIdentity(url)),
      ),
      localized_contents: this.resolveLocalizedContentsForDisplay(
        { id: rest.id, title: rest.title, description: rest.description },
        localized_contents,
        contentConfig,
      ),
      text_truncate_pieces: tracker?.text_truncate_pieces ?? [],
      integration_email:
        tracker?.integration_link?.user_integration?.email ?? null,
      integration_property: integrationProperty
        ? {
            id: integrationProperty.id,
            user_id: integrationProperty.user_id,
            user_integration_settings_id:
              integrationProperty.user_integration_settings_id,
            user_property_id: integrationProperty.user_property_id,
            images: integrationProperty.images,
            sites: integrationProperty.sites,
            ads: integrationProperty.ads,
            excluded_source_images: integrationProperty.excluded_source_images,
            created_at: integrationProperty.created_at,
            updated_at: integrationProperty.updated_at,
          }
        : null,
    });
  }

  async getImageJobStatus(
    userId: string | null,
    userPropertyId: string,
    jobLogId: string,
  ) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id: userPropertyId, ...(userId ? { user_id: userId } : {}) },
      select: { id: true },
    });
    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }
    const jobLog = await this.prisma.jobLog.findUnique({
      where: { id: jobLogId },
      select: {
        id: true,
        status: true,
        error_message: true,
        finished_at: true,
        payload: true,
      },
    });
    const payload = (jobLog?.payload ?? {}) as {
      user_property_id?: string;
      user_property_ids?: string[];
    };
    const propertyIds =
      payload.user_property_ids ??
      (payload.user_property_id ? [payload.user_property_id] : []);
    if (!jobLog || !propertyIds.includes(userPropertyId)) {
      throw new NotFoundException('Job not found');
    }
    return {
      id: jobLog.id,
      status: jobLog.status,
      error_message: jobLog.error_message,
      finished_at: jobLog.finished_at,
    };
  }

  async update(userId: string, id: string, dto: UpdateUserPropertyDto) {
    const existing = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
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

    if (!existing) {
      throw new NotFoundException('Property not found');
    }

    const sourceAgencyId =
      existing.canonical_property.source_links[0]?.source_property
        .source_agency_id;
    let pendingCrmUpdate = existing.pending_crm_update;

    if (
      existing.integration_property_id &&
      sourceAgencyId &&
      !pendingCrmUpdate
    ) {
      const tracker = await this.prisma.userTrackedAgency.findUnique({
        where: {
          user_id_source_agency_id: {
            user_id: userId,
            source_agency_id: sourceAgencyId,
          },
        },
        select: { auto_update_to_crm: true, enabled: true },
      });

      if (tracker?.enabled && !tracker.auto_update_to_crm) {
        pendingCrmUpdate = true;
      }
    }

    if (dto.status !== undefined && dto.status !== existing.status) {
      await this.rearmClientAlerts([id], dto.status);
    }

    const contentChanged =
      (dto.title !== undefined && dto.title !== existing.title) ||
      (dto.description !== undefined &&
        dto.description !== existing.description);

    const data = this.buildUserPropertyUpdateData(
      dto,
      pendingCrmUpdate,
      existing.cms_fields,
      existing.estateweb_type_id,
    );
    // Remember what the user changed by hand so the next crawl keeps it
    // (prices and status are not recorded: they always follow the agency).
    const editedNow = detectUserEditedFields(
      existing as unknown as Record<string, unknown>,
      data as Record<string, unknown>,
      {
        estateweb_energy_class_id: dto.estateweb_energy_class_id,
        estateweb_road_type_id: dto.estateweb_road_type_id,
      },
    );
    if (editedNow.length > 0) {
      data.user_edited_fields = mergeUserEditedFields(
        existing.user_edited_fields,
        editedNow,
      );
    }

    const updated = serializePropertyForApi(
      await this.prisma.userProperty.update({ where: { id }, data }),
    );

    if (contentChanged) {
      const propertyId = id;
      setImmediate(async () => {
        try {
          await this.contentProductionService.markStale(propertyId);
          await this.contentProductionService.produceForProperty(propertyId, {
            forceSyncAi: true,
          });
        } catch {}
      });
    }

    return updated;
  }

  /**
   * A property moving to REMOVED/SOLD (by hand or by a crawl) must alert again, even if an earlier
   * removal of the same property was already dismissed.
   */
  private async rearmClientAlerts(ids: string[], status: PropertyStatus) {
    if (status !== PropertyStatus.REMOVED && status !== PropertyStatus.SOLD) {
      return;
    }
    await this.prisma.userPropertyClient.updateMany({
      where: { user_property_id: { in: ids } },
      data: { delisted_at: new Date(), delisted_ack_at: null },
    });
  }

  async updateStatusMany(
    userId: string,
    ids: string[],
    status: PropertyStatus,
  ) {
    const uniqueIds = [...new Set(ids)];
    const owned = await this.prisma.userProperty.findMany({
      where: { user_id: userId, id: { in: uniqueIds } },
      select: {
        id: true,
        integration_property_id: true,
        pending_crm_update: true,
        canonical_property: {
          select: {
            source_links: {
              take: 1,
              select: {
                source_property: { select: { source_agency_id: true } },
              },
            },
          },
        },
      },
    });

    if (owned.length !== uniqueIds.length) {
      throw new NotFoundException('One or more properties not found');
    }

    const agencyIds = [
      ...new Set(
        owned
          .map(
            (property) =>
              property.canonical_property.source_links[0]?.source_property
                .source_agency_id,
          )
          .filter((agencyId): agencyId is string => !!agencyId),
      ),
    ];

    const trackers =
      agencyIds.length > 0
        ? await this.prisma.userTrackedAgency.findMany({
            where: {
              user_id: userId,
              source_agency_id: { in: agencyIds },
            },
            select: {
              source_agency_id: true,
              auto_update_to_crm: true,
              enabled: true,
            },
          })
        : [];

    const trackerByAgency = new Map(
      trackers.map((tracker) => [tracker.source_agency_id, tracker]),
    );

    await this.rearmClientAlerts(uniqueIds, status);

    const withPendingCrmUpdate: string[] = [];
    const withoutPendingCrmUpdate: string[] = [];

    for (const property of owned) {
      let pendingCrmUpdate = property.pending_crm_update;
      const sourceAgencyId =
        property.canonical_property.source_links[0]?.source_property
          .source_agency_id;

      if (
        property.integration_property_id &&
        sourceAgencyId &&
        !pendingCrmUpdate
      ) {
        const tracker = trackerByAgency.get(sourceAgencyId);
        if (tracker?.enabled && !tracker.auto_update_to_crm) {
          pendingCrmUpdate = true;
        }
      }

      if (pendingCrmUpdate && !property.pending_crm_update) {
        withPendingCrmUpdate.push(property.id);
      } else {
        withoutPendingCrmUpdate.push(property.id);
      }
    }

    await Promise.all([
      withPendingCrmUpdate.length > 0
        ? this.prisma.userProperty.updateMany({
            where: { user_id: userId, id: { in: withPendingCrmUpdate } },
            data: {
              status,
              is_modified: true,
              pending_crm_update: true,
            },
          })
        : Promise.resolve(),
      withoutPendingCrmUpdate.length > 0
        ? this.prisma.userProperty.updateMany({
            where: {
              user_id: userId,
              id: { in: withoutPendingCrmUpdate },
            },
            data: {
              status,
              is_modified: true,
            },
          })
        : Promise.resolve(),
    ]);

    return {
      updated: uniqueIds.length,
      status,
    };
  }

  private buildUserPropertyUpdateData(
    dto: UpdateUserPropertyDto,
    pendingCrmUpdate: boolean,
    existingCmsFields: unknown,
    existingPropertyTypeId?: number | null,
  ): Prisma.UserPropertyUpdateInput {
    const {
      estateweb_energy_class_id,
      estateweb_road_type_id,
      ...rest
    } = dto;
    const data: Prisma.UserPropertyUpdateInput = {
      ...rest,
      is_modified: true,
      pending_crm_update: pendingCrmUpdate,
    };

    if (dto.estateweb_scope_id != null) {
      data.listing_type = listingTypeFromEstateWebScopeId(dto.estateweb_scope_id);
    } else if (dto.listing_type != null && dto.estateweb_scope_id === undefined) {
      const scopeId = resolveEstateWebScopeId(dto.listing_type, null);
      if (scopeId != null) {
        data.estateweb_scope_id = scopeId;
      }
    }

    const propertyTypeId =
      dto.estateweb_type_id ?? existingPropertyTypeId ?? null;
    let cmsFields = existingCmsFields;
    let cmsFieldsChanged = false;

    if (estateweb_energy_class_id !== undefined) {
      cmsFields = upsertEstateWebEnergyClassInCmsFields(
        cmsFields,
        estateweb_energy_class_id,
      );
      cmsFieldsChanged = true;
    }
    if (estateweb_road_type_id !== undefined) {
      cmsFields = upsertEstateWebRoadTypeInCmsFields(
        cmsFields,
        estateweb_road_type_id,
      );
      cmsFieldsChanged = true;
    }
    if (dto.features !== undefined) {
      cmsFields = syncEstateWebFeaturesInCmsFields(
        cmsFields,
        dto.features,
        propertyTypeId,
      );
      cmsFieldsChanged = true;
    }

    if (cmsFieldsChanged) {
      data.cms_fields = cmsFields as unknown as Prisma.InputJsonValue;
    }

    return data;
  }

  async pushToCrm(userId: string, ids: string | string[]) {
    const idList = [...new Set(Array.isArray(ids) ? ids : [ids])];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const owned = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true },
    });

    if (owned.length === 0) {
      throw new NotFoundException('Property not found');
    }

    // A single property (the ':id/push-to-cms' route, and the properties
    // detail/list pages' individual push button) pushes fast enough to run
    // inline and hand back the updated property, which is what those callers
    // expect. Anything larger runs in the background instead -- per property
    // this does several sequential translation/AI/EstateWeb-verification
    // network calls, so doing that inline for a big selection blocked the
    // request for minutes and risked a proxy timeout.
    if (idList.length === 1) {
      try {
        const result =
          await this.cmsSyncOrchestratorService.planAndEnqueueManualPropertyUpdate(
            userId,
            idList,
            { skipOwnershipCheck: true },
          );

        if (result.queued === 1) {
          return serializePropertyForApi(
            await this.prisma.userProperty.findFirstOrThrow({
              where: { id: idList[0], user_id: userId },
            }),
          );
        }

        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new BadRequestException(message);
      }
    }

    const ownedIdSet = new Set(owned.map((row) => row.id));
    const ownedIds = idList.filter((id) => ownedIdSet.has(id));
    const notOwnedFailed = idList
      .filter((id) => !ownedIdSet.has(id))
      .map((id) => ({ user_property_id: id, error: 'Property not found' }));

    const initialResult: PushToCmsJobResult = {
      total: ownedIds.length,
      processed: 0,
      queued: 0,
      failed: notOwnedFailed.length,
      items: notOwnedFailed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [`enqueued user=${userId} properties=${ownedIds.length}`],
    };

    const payload = {
      user_id: userId,
      user_property_ids: ownedIds,
      total: ownedIds.length,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: PUSH_TO_CMS_QUEUE,
        job_name: 'push-to-cms',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[pushToCrm] queued job_log=${jobLog.id} user=${userId} ids=${ownedIds.length}`,
    );

    await this.pushToCmsQueue.addBulk(
      ownedIds.map((userPropertyId) => {
        const jobData: PushToCmsJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: ownedIds.length,
        };
        return {
          name: 'push-to-cms',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: ownedIds.length,
      message:
        'CMS push started in the background (up to 5 properties in parallel). Track progress in Job queue.',
      failed: notOwnedFailed,
    };
  }

  async produceContent(
    userId: string,
    ids: string[],
    options: {
      runTranslations?: boolean;
      runAiTitles?: boolean;
      useAiBatch?: boolean;
      regenerate?: boolean;
      pushToCrm?: boolean;
    },
  ) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const runTranslations = options.runTranslations ?? true;
    const runAiTitles = options.runAiTitles ?? true;
    // CRM sync is a separate, dedicated action (pushToCrm()/push-to-cms
    // button) -- defaulting this to true made "Produce content" fail a
    // property outright (cms_failed) just because it wasn't linked to a CMS
    // property yet, even though its translations/titles were produced fine.
    const pushToCrm = options.pushToCrm ?? false;
    const useAiBatch = options.useAiBatch ?? false;
    const regenerate = options.regenerate ?? true;

    if (!runTranslations && !runAiTitles) {
      throw new BadRequestException(
        'Select at least translations or AI titles',
      );
    }

    const owned = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true },
    });

    if (owned.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const ownedIds = owned.map((row) => row.id);
    const ownedSet = new Set(ownedIds);
    const notOwnedFailed = idList
      .filter((id) => !ownedSet.has(id))
      .map((id) => ({
        user_property_id: id,
        error: 'Property not found',
      }));

    const initialResult: ContentProductionJobResult = {
      total: ownedIds.length,
      processed: 0,
      ready: 0,
      pending_batch: 0,
      failed: notOwnedFailed.length,
      cms_pushed: 0,
      cms_failed: 0,
      translations_written: 0,
      titles_written: 0,
      items: notOwnedFailed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [
        `enqueued user=${userId} properties=${ownedIds.length} translations=${runTranslations} ai=${runAiTitles} batch=${useAiBatch} regenerate=${regenerate} pushToCrm=${pushToCrm}`,
      ],
    };

    const payload = {
      user_id: userId,
      user_property_ids: ownedIds,
      run_translations: runTranslations,
      run_ai_titles: runAiTitles,
      use_ai_batch: useAiBatch,
      regenerate,
      push_to_crm: pushToCrm,
      total: ownedIds.length,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: CONTENT_PRODUCTION_QUEUE,
        job_name: 'produce-content',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    // Group by agency (same tracker+config resolution produceForUserProperties
    // uses internally) so one BullMQ job -- and one OpenAI title batch -- covers
    // a whole agency's worth of properties instead of fanning out one job (and
    // one OpenAI batch) per property.
    const groupedIds =
      await this.contentProductionService.groupUserPropertyIdsByAgency(ownedIds);

    await this.contentProductionQueue.addBulk(
      groupedIds.map((groupIds, index) => {
        const jobData: ContentProductionJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_ids: groupIds,
          run_translations: runTranslations,
          run_ai_titles: runAiTitles,
          use_ai_batch: useAiBatch,
          regenerate,
          push_to_crm: pushToCrm,
          total: ownedIds.length,
        };
        return {
          name: 'produce-content',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__group_${index}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: ownedIds.length,
      message: `Content production started in the background (${groupedIds.length} agency batch${groupedIds.length === 1 ? '' : 'es'}). Track progress in Job queue.`,
      skipped: notOwnedFailed,
    };
  }

  // Step 1 of the admin "REMOVED/SOLD locally but still live on EstateWeb"
  // remediation (see commit d4247ab regression). Read-only: enqueues one
  // background job per candidate property to do a live GET and report which
  // ones EstateWeb still shows as published on at least one site, so an
  // admin can eyeball/copy the exact ids before running fixEstateWebRemoval
  // (step 2) on them. Runs as a job (like resolveEstateWebLocations) rather
  // than inline -- one live GET per property means even a moderate selection
  // would otherwise risk a request timeout, and this gives the UI a real
  // processed/total progress bar instead of a blocking spinner.
  async checkEstateWebRemoval(userId: string, ids: string[]) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true, status: true, integration_property_id: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const byId = new Map(properties.map((property) => [property.id, property]));
    const enqueueIds: string[] = [];
    const skipped: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      const property = byId.get(id);
      if (!property) {
        skipped.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }
      if (
        property.status !== PropertyStatus.REMOVED &&
        property.status !== PropertyStatus.SOLD
      ) {
        skipped.push({
          user_property_id: id,
          error: `Property status is ${property.status}, not REMOVED/SOLD`,
        });
        continue;
      }
      if (!property.integration_property_id) {
        skipped.push({
          user_property_id: id,
          error: 'Property is not linked to EstateWeb CMS',
        });
        continue;
      }
      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      const firstError = skipped[0]?.error ?? 'Nothing eligible to check';
      throw new BadRequestException(
        skipped.length === 1
          ? firstError
          : `None of the ${idList.length} properties are eligible to check. ${firstError}`,
      );
    }

    const initialResult: CheckEstateWebRemovalJobResult = {
      total: enqueueIds.length,
      processed: 0,
      still_live: 0,
      unpublished: 0,
      skipped: 0,
      failed: 0,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: CHECK_ESTATEWEB_REMOVAL_QUEUE,
        job_name: 'check-estateweb-removal',
        status: JobStatus.WAITING,
        payload: {
          user_id: userId,
          user_property_ids: enqueueIds,
          total: enqueueIds.length,
        } as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[checkEstateWebRemoval] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.checkEstateWebRemovalQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: CheckEstateWebRemovalJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: enqueueIds.length,
        };
        return {
          name: 'check-estateweb-removal',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      skipped,
      message:
        'EstateWeb removal check started in the background. Track progress here or in Job queue.',
    };
  }

  // Step 2: re-runs the (now-fixed) pushRemove unpublish for each selected
  // property and reports whether EstateWeb actually cleared its sites
  // afterward. Runs as a background job (like checkEstateWebRemoval /
  // resolveEstateWebLocations) rather than inline -- pushRemove does 2 GETs +
  // 1 PATCH per property, so any batch beyond a couple of properties risked a
  // request timeout running synchronously. No selection-size cap: the queue
  // just works through however many are enqueued.
  async fixEstateWebRemoval(userId: string, ids: string[]) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true, status: true, integration_property_id: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const byId = new Map(properties.map((property) => [property.id, property]));
    const enqueueIds: string[] = [];
    const skipped: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      const property = byId.get(id);
      if (!property) {
        skipped.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }
      if (
        property.status !== PropertyStatus.REMOVED &&
        property.status !== PropertyStatus.SOLD
      ) {
        skipped.push({
          user_property_id: id,
          error: `Property status is ${property.status}, not REMOVED/SOLD`,
        });
        continue;
      }
      if (!property.integration_property_id) {
        skipped.push({
          user_property_id: id,
          error: 'Property is not linked to EstateWeb CMS',
        });
        continue;
      }
      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      const firstError = skipped[0]?.error ?? 'Nothing eligible to fix';
      throw new BadRequestException(
        skipped.length === 1
          ? firstError
          : `None of the ${idList.length} properties are eligible to fix. ${firstError}`,
      );
    }

    const initialResult: FixEstateWebRemovalJobResult = {
      total: enqueueIds.length,
      processed: 0,
      fixed: 0,
      skipped: 0,
      failed: 0,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: FIX_ESTATEWEB_REMOVAL_QUEUE,
        job_name: 'fix-estateweb-removal',
        status: JobStatus.WAITING,
        payload: {
          user_id: userId,
          user_property_ids: enqueueIds,
          total: enqueueIds.length,
        } as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[fixEstateWebRemoval] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.fixEstateWebRemovalQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: FixEstateWebRemovalJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: enqueueIds.length,
        };
        return {
          name: 'fix-estateweb-removal',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      skipped,
      message:
        'EstateWeb removal fix started in the background. Track progress here or in Job queue.',
    };
  }

  async updateEstateWebSites(
    userId: string,
    ids: string[],
    sites: Array<{
      selected: boolean;
      name: string;
      agent_site_id: number;
      show_on_slider: 0 | 1;
      show_on_first_page: 0 | 1;
      show_on_relative_pages: 0 | 1;
    }>,
  ) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const selectedSites: EstateWebSitesUpdateSite[] = sites
      .filter((site) => site.selected)
      .map((site) => ({
        selected: true as const,
        name: site.name,
        agent_site_id: site.agent_site_id,
        show_on_slider: site.show_on_slider,
        show_on_first_page: site.show_on_first_page,
        show_on_relative_pages: site.show_on_relative_pages,
      }));

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true, integration_property_id: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const byId = new Map(properties.map((property) => [property.id, property]));
    const enqueueIds: string[] = [];
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      const property = byId.get(id);
      if (!property) {
        failed.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }

      if (!property.integration_property_id) {
        failed.push({
          user_property_id: id,
          error: 'Property is not linked to EstateWeb CMS',
        });
        continue;
      }

      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      const firstError = failed[0]?.error ?? 'No properties could be updated';
      throw new BadRequestException(
        failed.length === 1
          ? firstError
          : `None of the ${idList.length} properties could be updated. ${firstError}`,
      );
    }

    const initialResult: EstateWebSitesUpdateJobResult = {
      total: enqueueIds.length,
      processed: 0,
      updated: 0,
      failed: failed.length,
      items: failed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [
        `enqueued user=${userId} properties=${enqueueIds.length} sites=${selectedSites.length}`,
      ],
    };

    const payload = {
      user_id: userId,
      user_property_ids: enqueueIds,
      total: enqueueIds.length,
      sites: selectedSites,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: ESTATEWEB_SITES_UPDATE_QUEUE,
        job_name: 'update-estateweb-sites',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[updateEstateWebSites] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.estateWebSitesUpdateQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: EstateWebSitesUpdateJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: enqueueIds.length,
          sites: selectedSites,
        };
        return {
          name: 'update-estateweb-sites',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      failed,
      message:
        'EstateWeb sites update started in the background. Track progress in Job queue.',
    };
  }

  async syncCrmClientNotes(userId: string, ids: string[]) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true, integration_property_id: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const byId = new Map(properties.map((property) => [property.id, property]));
    const enqueueIds: string[] = [];
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      const property = byId.get(id);
      if (!property) {
        failed.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }

      if (!property.integration_property_id) {
        failed.push({
          user_property_id: id,
          error: 'Property is not linked to EstateWeb CMS',
        });
        continue;
      }

      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      const firstError = failed[0]?.error ?? 'No properties could be updated';
      throw new BadRequestException(
        failed.length === 1
          ? firstError
          : `None of the ${idList.length} properties could be updated. ${firstError}`,
      );
    }

    const initialResult: CrmClientNotesSyncJobResult = {
      total: enqueueIds.length,
      processed: 0,
      updated: 0,
      failed: failed.length,
      items: failed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [`enqueued user=${userId} properties=${enqueueIds.length}`],
    };

    const payload = {
      user_id: userId,
      user_property_ids: enqueueIds,
      total: enqueueIds.length,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: CRM_CLIENT_NOTES_SYNC_QUEUE,
        job_name: 'sync-crm-client-notes',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[syncCrmClientNotes] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.crmClientNotesSyncQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: CrmClientNotesSyncJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: enqueueIds.length,
        };
        return {
          name: 'sync-crm-client-notes',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      failed,
      message:
        'CRM client notes sync started in the background. Track progress in Job queue.',
    };
  }

  async updateSalesPricesOnCrm(userId: string, ids: string[]) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true, integration_property_id: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const byId = new Map(properties.map((property) => [property.id, property]));
    const enqueueIds: string[] = [];
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      const property = byId.get(id);
      if (!property) {
        failed.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }

      if (!property.integration_property_id) {
        failed.push({
          user_property_id: id,
          error: 'Property is not linked to EstateWeb CMS',
        });
        continue;
      }

      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      const firstError = failed[0]?.error ?? 'No properties could be updated';
      throw new BadRequestException(
        failed.length === 1
          ? firstError
          : `None of the ${idList.length} properties could be updated. ${firstError}`,
      );
    }

    const initialResult: SalesPriceUpdateJobResult = {
      total: enqueueIds.length,
      processed: 0,
      updated: 0,
      failed: failed.length,
      items: failed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [`enqueued user=${userId} properties=${enqueueIds.length}`],
    };

    const payload = {
      user_id: userId,
      user_property_ids: enqueueIds,
      total: enqueueIds.length,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: SALES_PRICE_UPDATE_QUEUE,
        job_name: 'update-sales-price',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[updateSalesPricesOnCrm] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.salesPriceUpdateQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: SalesPriceUpdateJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: enqueueIds.length,
        };
        return {
          name: 'update-sales-price',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      failed,
      message:
        'Sales price update started in the background. Track progress in Job queue.',
    };
  }

  async countMissingCoordinates(userId: string) {
    const count = await this.prisma.userProperty.count({
      where: {
        user_id: userId,
        OR: [{ latitude: null }, { longitude: null }],
      },
    });
    return { count };
  }

  async geocodeMissingCoordinates(userId: string) {
    const properties = await this.prisma.userProperty.findMany({
      where: {
        user_id: userId,
        OR: [{ latitude: null }, { longitude: null }],
      },
      select: { id: true },
    });

    if (properties.length === 0) {
      throw new BadRequestException('No properties are missing coordinates');
    }

    const enqueueIds = properties.map((property) => property.id);

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: GEOCODE_MISSING_COORDINATES_QUEUE,
        job_name: 'geocode-missing-coordinates',
        status: JobStatus.WAITING,
        payload: {
          user_id: userId,
          ids: enqueueIds,
          total: enqueueIds.length,
        } as object,
        result: {
          total: enqueueIds.length,
          processed: 0,
          geocoded: 0,
          failed: 0,
        } as object,
      },
    });

    this.logger.log(
      `[geocodeMissingCoordinates] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.geocodeCoordinatesQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: GeocodeCoordinatesJobData = {
          job_log_id: jobLog.id,
          entity_type: 'user_property',
          entity_id: userPropertyId,
          user_id: userId,
          total: enqueueIds.length,
        };
        return {
          name: 'geocode-missing-coordinates',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      message:
        'Geocoding started in the background. Track progress in Job queue.',
    };
  }

  async resolveEstateWebLocations(userId: string, ids: string[]) {
    const properties = await this.prisma.userProperty.findMany({
      where: { user_id: userId, id: { in: ids } },
      select: { id: true },
    });

    if (properties.length === 0) {
      throw new BadRequestException('No saved properties to resolve');
    }

    const enqueueIds = properties.map((property) => property.id);

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: RESOLVE_ESTATEWEB_LOCATION_QUEUE,
        job_name: 'resolve-estateweb-location',
        status: JobStatus.WAITING,
        payload: {
          user_id: userId,
          ids: enqueueIds,
          total: enqueueIds.length,
        } as object,
        result: {
          total: enqueueIds.length,
          processed: 0,
          resolved: 0,
          unchanged: 0,
          skipped: 0,
          failed: 0,
        } as object,
      },
    });

    this.logger.log(
      `[resolveEstateWebLocations] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.resolveEstateWebLocationQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: ResolveEstateWebLocationJobData = {
          job_log_id: jobLog.id,
          entity_type: 'user_property',
          entity_id: userPropertyId,
          user_id: userId,
          total: enqueueIds.length,
        };
        return {
          name: 'resolve-estateweb-location',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      message:
        'EstateWeb location resolution started in the background. Track progress in Job queue.',
    };
  }

  async renormalizeProperties(userId: string, ids: string[]) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const foundIds = new Set(properties.map((property) => property.id));
    const enqueueIds: string[] = [];
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      if (!foundIds.has(id)) {
        failed.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }
      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      throw new BadRequestException(
        failed[0]?.error ?? 'No properties could be renormalized',
      );
    }

    const initialResult: RenormalizationJobResult = {
      total: enqueueIds.length,
      processed: 0,
      normalized: 0,
      failed: failed.length,
      items: failed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [`enqueued user=${userId} properties=${enqueueIds.length}`],
    };

    const payload = {
      user_id: userId,
      user_property_ids: enqueueIds,
      total: enqueueIds.length,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: RENORMALIZATION_QUEUE,
        job_name: 'renormalize-property',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[renormalizeProperties] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.renormalizationQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: RenormalizationJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: enqueueIds.length,
        };
        return {
          name: 'renormalize-property',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      failed,
      message:
        'Renormalization started in the background. Track progress in Job queue.',
    };
  }

  async bulkDeleteIntegrationImages(userId: string, ids: string[]) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true, integration_property_id: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const byId = new Map(properties.map((property) => [property.id, property]));
    const enqueueIds: string[] = [];
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      const property = byId.get(id);
      if (!property) {
        failed.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }

      if (!property.integration_property_id) {
        failed.push({
          user_property_id: id,
          error: 'Property is not linked to a CMS',
        });
        continue;
      }

      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      const firstError = failed[0]?.error ?? 'No properties could be updated';
      throw new BadRequestException(
        failed.length === 1
          ? firstError
          : `None of the ${idList.length} properties could be updated. ${firstError}`,
      );
    }

    const initialResult: DeleteIntegrationImagesJobResult = {
      total: enqueueIds.length,
      processed: 0,
      deleted: 0,
      skipped: 0,
      failed: failed.length,
      items: failed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [`enqueued user=${userId} properties=${enqueueIds.length}`],
    };

    const payload = {
      user_id: userId,
      user_property_ids: enqueueIds,
      total: enqueueIds.length,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: DELETE_INTEGRATION_IMAGES_QUEUE,
        job_name: 'delete-integration-images',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[bulkDeleteIntegrationImages] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.deleteIntegrationImagesQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: DeleteIntegrationImagesJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: enqueueIds.length,
        };
        return {
          name: 'delete-integration-images',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      failed,
      message:
        'CMS image delete started in the background. Track progress in Job queue.',
    };
  }

  async deleteAllIntegrationImagesForUserProperty(
    userId: string,
    userPropertyId: string,
  ): Promise<{ deleted_count: number }> {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id: userPropertyId, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        integration_properties: {
          where: { user_id: userId },
          select: { images: true },
          take: 1,
        },
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }

    const { integrationType } =
      await this.resolveCmsIntegrationForProperty(userProperty);

    const imageIds = extractIntegrationImageIds(
      userProperty.integration_properties[0]?.images,
      integrationType,
    );

    if (imageIds.length === 0) {
      return { deleted_count: 0 };
    }

    await this.runDeleteIntegrationImages(userProperty, imageIds);
    return { deleted_count: imageIds.length };
  }

  async bulkMigrateIntegrationImages(
    userId: string,
    ids: string[],
    mode: MigrateIntegrationImagesMode,
  ) {
    const idList = [...new Set(ids.filter(Boolean))];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true, integration_property_id: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    const byId = new Map(properties.map((property) => [property.id, property]));
    const enqueueIds: string[] = [];
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      const property = byId.get(id);
      if (!property) {
        failed.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }

      if (!property.integration_property_id) {
        failed.push({
          user_property_id: id,
          error: 'Property is not linked to a CMS',
        });
        continue;
      }

      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      const firstError = failed[0]?.error ?? 'No properties could be updated';
      throw new BadRequestException(
        failed.length === 1
          ? firstError
          : `None of the ${idList.length} properties could be updated. ${firstError}`,
      );
    }

    const initialResult: MigrateIntegrationImagesJobResult = {
      total: enqueueIds.length,
      processed: 0,
      migrated: 0,
      skipped: 0,
      failed: failed.length,
      items: failed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [
        `enqueued user=${userId} mode=${mode} properties=${enqueueIds.length}`,
      ],
    };

    const payload = {
      user_id: userId,
      user_property_ids: enqueueIds,
      mode,
      total: enqueueIds.length,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: MIGRATE_INTEGRATION_IMAGES_QUEUE,
        job_name: 'migrate-integration-images',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[bulkMigrateIntegrationImages] queued job_log=${jobLog.id} user=${userId} mode=${mode} ids=${enqueueIds.length}`,
    );

    await this.migrateIntegrationImagesQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: MigrateIntegrationImagesJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          mode,
          total: enqueueIds.length,
        };
        return {
          name: 'migrate-integration-images',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      failed,
      message:
        'CMS image migrate started in the background. Track progress in Job queue.',
    };
  }

  async migrateIntegrationImagesForUserProperty(
    userId: string,
    userPropertyId: string,
    mode: MigrateIntegrationImagesMode,
  ): Promise<void> {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id: userPropertyId, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        images: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    await this.runMigrateIntegrationImages(userProperty, mode);
  }

  async migrateIntegrationImages(
    userId: string,
    id: string,
    mode: MigrateIntegrationImagesMode,
  ) {
    await this.migrateIntegrationImagesForUserProperty(userId, id, mode);
    return this.findOne(userId, id);
  }

  async adminMigrateIntegrationImages(
    id: string,
    mode: MigrateIntegrationImagesMode,
  ) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        images: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    await this.runMigrateIntegrationImages(userProperty, mode);
    return this.adminFindOne(id);
  }

  async deleteIntegrationImages(
    userId: string,
    id: string,
    imageIds: number[],
  ) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    return this.enqueueIntegrationImageDelete(userProperty, imageIds);
  }

  async deleteIntegrationImagesForJob(
    userId: string,
    userPropertyId: string,
    imageIds: number[],
  ): Promise<{ deleted_count: number }> {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id: userPropertyId, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });
    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }
    await this.runDeleteIntegrationImages(userProperty, imageIds);
    return {
      deleted_count: new Set(
        imageIds.filter((id) => Number.isFinite(id) && id > 0),
      ).size,
    };
  }

  private async enqueueIntegrationImageDelete(
    userProperty: {
      id: string;
      user_id: string;
      integration_property_id: string | null;
    },
    imageIds: number[],
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }
    const uniqueIds = [
      ...new Set(imageIds.filter((id) => Number.isFinite(id) && id > 0)),
    ];
    if (uniqueIds.length === 0) {
      throw new BadRequestException('No valid image ids provided');
    }
    const payload = {
      user_id: userProperty.user_id,
      user_property_ids: [userProperty.id],
      image_ids: uniqueIds,
      total: 1,
    };
    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: DELETE_INTEGRATION_IMAGE_IDS_QUEUE,
        job_name: 'delete-integration-images',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: {
          total: 1,
          processed: 0,
          deleted: 0,
          skipped: 0,
          failed: 0,
          items: [],
          logs: [
            `enqueued user=${userProperty.user_id} property=${userProperty.id} images=${uniqueIds.length}`,
          ],
        } as object,
      },
    });
    const jobData: DeleteIntegrationImagesJobData = {
      job_log_id: jobLog.id,
      user_id: userProperty.user_id,
      user_property_id: userProperty.id,
      image_ids: uniqueIds,
      total: 1,
    };
    await this.deleteIntegrationImageIdsQueue.add('delete-integration-images', jobData, {
      jobId: `${jobLog.id}__${userProperty.id}`,
      attempts: 3,
      backoff: { type: 'exponential' as const, delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    });
    return {
      job_log_id: jobLog.id,
      message:
        'CMS image delete started in the background. Track progress in Job queue.',
    };
  }

  async adminDeleteIntegrationImages(id: string, imageIds: number[]) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    return this.enqueueIntegrationImageDelete(userProperty, imageIds);
  }

  async adminCreateIntegrationImages(id: string, imageIndexes: number[]) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        images: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    await this.runCreateIntegrationImages(userProperty, imageIndexes);
    return this.adminFindOne(id);
  }

  async createIntegrationImages(
    userId: string,
    id: string,
    imageIndexes: number[],
  ) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        images: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    await this.runCreateIntegrationImages(userProperty, imageIndexes);
    return this.findOne(userId, id);
  }

  // Copies a selection of images from the canonical Property's full normalized
  // scrape (the "Normalized" tab) onto this UserProperty's own tracked `images`
  // -- which a tracker's max_image_count would otherwise have trimmed them out
  // of -- and uploads the same selection to the linked CRM.
  // Validates and resolves the selection synchronously (so a bad request fails
  // fast), then hands the slow part -- optional per-image Dewatermark calls and
  // the CRM upload -- to a background job, so the admin isn't stuck waiting on
  // this request while working through other images or properties.
  async enqueueCopyNormalizedImages(
    userId: string,
    id: string,
    imageIndexes: number[],
    removeWatermark = false,
  ): Promise<{ job_log_id: string; message: string }> {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        images: true,
        canonical_property: { select: { images: true } },
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }

    if (removeWatermark) {
      const dewatermarkIntegration =
        await this.dewatermarkOrchestrator.findActiveForUser(userId);
      if (!dewatermarkIntegration) {
        throw new BadRequestException(
          'No active Dewatermark integration configured for this user',
        );
      }
    }

    const normalizedImages = Array.isArray(
      userProperty.canonical_property.images,
    )
      ? userProperty.canonical_property.images.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
      : [];

    const uniqueIndexes = [
      ...new Set(
        imageIndexes.filter(
          (index) =>
            Number.isInteger(index) &&
            index >= 0 &&
            index < normalizedImages.length,
        ),
      ),
    ].sort((a, b) => a - b);

    if (uniqueIndexes.length === 0) {
      throw new BadRequestException(
        'No valid normalized image indexes provided',
      );
    }

    // Photos the user deleted from the CRM don't count as tracked (older
    // properties may still list them locally).
    const excludedIdentities = new Set(
      (await this.imagesCuration.loadExcludedSourceImages(userProperty.id)).map(
        normalizeSourceImageIdentity,
      ),
    );
    const existingImages = this.toImageUrls(userProperty.images).filter(
      (url) => !excludedIdentities.has(normalizeSourceImageIdentity(url)),
    );
    const existingIdentities = new Set(
      existingImages.map(normalizeSourceImageIdentity),
    );

    const sourceUrls: string[] = [];
    for (const index of uniqueIndexes) {
      const url = normalizedImages[index];
      const identity = normalizeSourceImageIdentity(url);
      if (existingIdentities.has(identity)) continue;
      existingIdentities.add(identity);
      sourceUrls.push(url);
    }

    if (sourceUrls.length === 0) {
      throw new BadRequestException(
        'Selected images are already tracked for this property',
      );
    }

    // The agency's "images to keep" is a hard maximum, hand-picked or not.
    // Checked before any paid Dewatermark call.
    const cap = await this.imagesCuration.resolveImageCap(userProperty.id);
    if (cap != null && existingImages.length + sourceUrls.length > cap) {
      const tooMany = existingImages.length + sourceUrls.length - cap;
      throw new BadRequestException(
        `This agency keeps at most ${cap} photo${cap === 1 ? '' : 's'} per property and this one already has ${existingImages.length}. Delete ${tooMany} photo${tooMany === 1 ? '' : 's'} from the CRM images first, then copy again.`,
      );
    }

    const initialResult: CopyNormalizedImagesJobResult = {
      total: sourceUrls.length,
      processed: 0,
      copied: 0,
      failed: 0,
      items: [],
      logs: [
        `enqueued images=${sourceUrls.length} remove_watermark=${removeWatermark}`,
      ],
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: COPY_NORMALIZED_IMAGES_QUEUE,
        job_name: 'copy-normalized-images',
        status: JobStatus.WAITING,
        payload: {
          user_property_id: userProperty.id,
          total: sourceUrls.length,
          remove_watermark: removeWatermark,
        } as object,
        result: initialResult as object,
      },
    });

    const jobData: CopyNormalizedImagesJobData = {
      job_log_id: jobLog.id,
      user_id: userId,
      user_property_id: userProperty.id,
      source_urls: sourceUrls,
      remove_watermark: removeWatermark,
    };

    await this.copyNormalizedImagesQueue.add('copy-normalized-images', jobData, {
      jobId: jobLog.id,
      attempts: 2,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    });

    return {
      job_log_id: jobLog.id,
      message: removeWatermark
        ? 'Watermark removal and copy to tracked images has started in the background. Track progress in Job queue.'
        : 'Copying images to tracked images and the CMS has started in the background. Track progress in Job queue.',
    };
  }

  // Called by CopyNormalizedImagesJobService once it has the final set of
  // image urls for a copy job (after any Dewatermark step). Reloads the
  // property fresh since time has passed since enqueueCopyNormalizedImages()
  // validated the selection, then pushes to the CRM and appends locally --
  // mirrors the synchronous copyNormalizedImages() flow this replaced.
  async finalizeCopyNormalizedImages(params: {
    userPropertyId: string;
    finalImageUrls: string[];
  }): Promise<void> {
    const userProperty = await this.prisma.userProperty.findUnique({
      where: { id: params.userPropertyId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        images: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    // Our list is saved (and pinned as hand-edited) BEFORE the upload: a CRM
    // push running in between makes the CRM equal our list, so it must
    // already contain the new photos or it would delete them again.
    await this.imagesCuration.unexcludeSourceImages(
      userProperty.id,
      params.finalImageUrls,
    );
    const excludedIdentities = new Set(
      (await this.imagesCuration.loadExcludedSourceImages(userProperty.id)).map(
        normalizeSourceImageIdentity,
      ),
    );
    const existingImages = this.toImageUrls(userProperty.images).filter(
      (url) => !excludedIdentities.has(normalizeSourceImageIdentity(url)),
    );
    await this.imagesCuration.saveCuratedImages(userProperty.id, [
      ...existingImages,
      ...params.finalImageUrls,
    ]);

    await this.pushIntegrationImages(userProperty, params.finalImageUrls);
  }

  // Pushes every scraped Property.images entry (no per-image selection) --
  // used by the quick "Push images to CRM" action on the properties list
  // and detail pages, as opposed to createIntegrationImages() which uploads
  // an explicit, user-picked subset from the image gallery. Returns false
  // when the property has no scraped images to push.
  async createAllIntegrationImagesForUserProperty(
    userId: string,
    userPropertyId: string,
  ): Promise<boolean> {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id: userPropertyId, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        images: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    const propertyImages = Array.isArray(userProperty.images)
      ? userProperty.images.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
      : [];

    if (propertyImages.length === 0) {
      return false;
    }

    const allIndexes = propertyImages.map((_, index) => index);
    await this.runCreateIntegrationImages(userProperty, allIndexes);
    return true;
  }

  async pushImagesToCrm(userId: string, ids: string | string[]) {
    const idList = [...new Set(Array.isArray(ids) ? ids : [ids])];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: idList }, user_id: userId },
      select: { id: true, integration_property_id: true, images: true },
    });

    if (properties.length === 0) {
      throw new NotFoundException('Property not found');
    }

    // Same rationale as pushToCrm(): a single property uploads fast enough to
    // run inline and hand back the updated property; a larger selection is
    // enqueued in the background to avoid blocking the request.
    if (idList.length === 1) {
      try {
        const created = await this.createAllIntegrationImagesForUserProperty(
          userId,
          idList[0],
        );
        if (!created) {
          throw new BadRequestException(
            'Property has no scraped images to push',
          );
        }
        return this.findOne(userId, idList[0]);
      } catch (error) {
        if (error instanceof BadRequestException) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new BadRequestException(message);
      }
    }

    const byId = new Map(properties.map((property) => [property.id, property]));
    const enqueueIds: string[] = [];
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      const property = byId.get(id);
      if (!property) {
        failed.push({ user_property_id: id, error: 'Property not found' });
        continue;
      }

      if (!property.integration_property_id) {
        failed.push({
          user_property_id: id,
          error: 'Property is not linked to a CMS',
        });
        continue;
      }

      const hasImages =
        Array.isArray(property.images) &&
        property.images.some(
          (item) => typeof item === 'string' && item.length > 0,
        );
      if (!hasImages) {
        failed.push({
          user_property_id: id,
          error: 'Property has no scraped images to push',
        });
        continue;
      }

      enqueueIds.push(id);
    }

    if (enqueueIds.length === 0) {
      const firstError = failed[0]?.error ?? 'No properties could be updated';
      throw new BadRequestException(
        failed.length === 1
          ? firstError
          : `None of the ${idList.length} properties could be updated. ${firstError}`,
      );
    }

    const initialResult: CreateIntegrationImagesJobResult = {
      total: enqueueIds.length,
      processed: 0,
      created: 0,
      skipped: 0,
      failed: failed.length,
      items: failed.map((row) => ({
        user_property_id: row.user_property_id,
        status: 'failed' as const,
        error: row.error,
      })),
      logs: [
        `enqueued user=${userId} properties=${enqueueIds.length}`,
      ],
    };

    const payload = {
      user_id: userId,
      user_property_ids: enqueueIds,
      total: enqueueIds.length,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: CREATE_INTEGRATION_IMAGES_QUEUE,
        job_name: 'create-integration-images',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: initialResult as object,
      },
    });

    this.logger.log(
      `[pushImagesToCrm] queued job_log=${jobLog.id} user=${userId} ids=${enqueueIds.length}`,
    );

    await this.createIntegrationImagesQueue.addBulk(
      enqueueIds.map((userPropertyId) => {
        const jobData: CreateIntegrationImagesJobData = {
          job_log_id: jobLog.id,
          user_id: userId,
          user_property_id: userPropertyId,
          total: enqueueIds.length,
        };
        return {
          name: 'create-integration-images',
          data: jobData,
          opts: {
            jobId: `${jobLog.id}__${userPropertyId}`,
            attempts: 3,
            backoff: { type: 'exponential' as const, delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 200,
          },
        };
      }),
    );

    return {
      job_log_id: jobLog.id,
      enqueued: enqueueIds.length,
      failed,
      message:
        'Image push to CMS started in the background. Track progress in Job queue.',
    };
  }

  async updateIntegrationImages(
    userId: string,
    id: string,
    imageIds: number[],
    options: {
      show_on_site: boolean;
      show_on_groups: boolean;
      show_on_foreign_agents: boolean;
    },
  ) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    await this.runUpdateIntegrationImages(userProperty, imageIds, options);
    return this.findOne(userId, id);
  }

  async reorderIntegrationImages(
    userId: string,
    id: string,
    imageIds: number[],
  ) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    return this.enqueueIntegrationImageReorder(userProperty, imageIds);
  }

  async reorderIntegrationImagesForJob(
    userId: string,
    userPropertyId: string,
    imageIds: number[],
  ): Promise<void> {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id: userPropertyId, user_id: userId },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });
    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }
    await this.runReorderIntegrationImages(userProperty, imageIds);
  }

  private async enqueueIntegrationImageReorder(
    userProperty: {
      id: string;
      user_id: string;
      integration_property_id: string | null;
    },
    imageIds: number[],
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }
    const uniqueIds = [
      ...new Set(imageIds.filter((id) => Number.isFinite(id) && id > 0)),
    ];
    if (uniqueIds.length === 0) {
      throw new BadRequestException('No valid image ids provided');
    }
    const payload = {
      user_id: userProperty.user_id,
      user_property_ids: [userProperty.id],
      image_ids: uniqueIds,
      total: 1,
    };
    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: REORDER_INTEGRATION_IMAGES_QUEUE,
        job_name: 'reorder-integration-images',
        status: JobStatus.WAITING,
        payload: payload as object,
        result: {
          total: 1,
          processed: 0,
          deleted: 0,
          skipped: 0,
          failed: 0,
          items: [],
          logs: [
            `enqueued user=${userProperty.user_id} property=${userProperty.id} images=${uniqueIds.length}`,
          ],
        } as object,
      },
    });
    const jobData: ReorderIntegrationImagesJobData = {
      job_log_id: jobLog.id,
      user_id: userProperty.user_id,
      user_property_id: userProperty.id,
      image_ids: uniqueIds,
      total: 1,
    };
    await this.reorderIntegrationImagesQueue.add('reorder-integration-images', jobData, {
      jobId: `${jobLog.id}__${userProperty.id}`,
      attempts: 3,
      backoff: { type: 'exponential' as const, delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    });
    return {
      job_log_id: jobLog.id,
      message:
        'Image order is being saved in the background. Track progress in Job queue.',
    };
  }

  // "Reset photos to automatic": undoes hand-editing. The property goes back
  // to the source gallery cut to the cap (reusing already-paid clean copies),
  // forgets deleted photos and upload failures, and the CRM is made to match
  // right away.
  async resetImagesToAutomatic(userId: string | null, id: string) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, ...(userId ? { user_id: userId } : {}) },
      select: {
        id: true,
        user_id: true,
        images: true,
        canonical_property_id: true,
        integration_property_id: true,
        canonical_property: { select: { images: true } },
      },
    });
    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    const cap = await this.imagesCuration.resolveImageCap(userProperty.id);
    const images = computeResetImages({
      existing: this.toImageUrls(userProperty.images),
      canonical: this.toImageUrls(userProperty.canonical_property.images),
      maxImageCount: cap,
      isProcessed: isPropertyImagesGcsUrl,
      embeddedHashOf: extractEmbeddedSourceIdentityHash,
      hashOfSource: (url) => hashSourceIdentity(normalizeSourceImageIdentity(url)),
    });

    await this.prisma.$transaction([
      this.prisma.userProperty.update({
        where: { id: userProperty.id },
        data: {
          images: images.length
            ? (images as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
          images_curated_at: null,
          images_curated_cap: null,
          images_curated_source_seen: Prisma.JsonNull,
        },
      }),
      this.prisma.integrationProperty.updateMany({
        where: { user_property_id: userProperty.id },
        data: {
          excluded_source_images: Prisma.JsonNull,
          image_upload_failures: Prisma.JsonNull,
        },
      }),
    ]);

    if (userProperty.integration_property_id && images.length > 0) {
      try {
        const { userIntegrationId, integrationType } =
          await this.resolveCmsIntegrationForProperty(userProperty);
        if (integrationType === IntegrationType.ESTATEWEB) {
          await this.estateWebCmsSyncAdapter.reconcileImages({
            userIntegrationId,
            userPropertyId: userProperty.id,
            crmPropertyId: userProperty.integration_property_id,
            desiredImages: images,
          });
        }
      } catch (error) {
        // Our own list is already reset; the next CRM push applies it.
        this.logger.warn(
          `resetImagesToAutomatic: CRM sync failed for user_property=${userProperty.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return userId ? this.findOne(userId, id) : this.adminFindOne(id);
  }

  async adminUpdateIntegrationImages(
    id: string,
    imageIds: number[],
    options: {
      show_on_site: boolean;
      show_on_groups: boolean;
      show_on_foreign_agents: boolean;
    },
  ) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    await this.runUpdateIntegrationImages(userProperty, imageIds, options);
    return this.adminFindOne(id);
  }

  async enqueueRemoveWatermarkImages(
    userId: string,
    id: string,
    dto: RemoveWatermarkImagesDto,
  ) {
    const userProperty = await this.findUserPropertyForWatermarkEnqueue(
      id,
      userId,
    );
    return this.runEnqueueRemoveWatermarkImages(userProperty, dto);
  }

  async enqueueRemoveWatermarkImagesBulk(
    userId: string,
    dto: BulkRemoveWatermarkImagesDto,
  ) {
    const idList = [...new Set(dto.ids)];
    if (idList.length === 0) {
      throw new BadRequestException('No properties selected');
    }

    const jobLogIds: string[] = [];
    const failed: Array<{ user_property_id: string; error: string }> = [];

    for (const id of idList) {
      try {
        const result = await this.enqueueRemoveWatermarkImages(userId, id, {
          image_count: dto.image_count,
          replace_crm_images: dto.replace_crm_images,
        });
        jobLogIds.push(result.job_log_id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.push({ user_property_id: id, error: message });
      }
    }

    if (jobLogIds.length === 0) {
      const firstError = failed[0]?.error ?? 'No watermark jobs could be started';
      throw new BadRequestException(
        failed.length === 1
          ? firstError
          : `None of the ${idList.length} properties could start watermark removal. ${firstError}`,
      );
    }

    if (idList.length === 1 && jobLogIds.length === 1) {
      return {
        job_log_id: jobLogIds[0],
        message:
          'Watermark removal has started and is being processed in the background.',
      };
    }

    return {
      job_log_ids: jobLogIds,
      enqueued: jobLogIds.length,
      failed,
      message: `Watermark removal started for ${jobLogIds.length} of ${idList.length} properties.`,
    };
  }

  async adminEnqueueRemoveWatermarkImages(
    id: string,
    dto: RemoveWatermarkImagesDto,
  ) {
    const userProperty = await this.findUserPropertyForWatermarkEnqueue(id);
    return this.runEnqueueRemoveWatermarkImages(userProperty, dto);
  }

  private async findUserPropertyForWatermarkEnqueue(
    id: string,
    userId?: string,
  ) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: userId ? { id, user_id: userId } : { id },
      select: {
        id: true,
        user_id: true,
        canonical_property_id: true,
        integration_property_id: true,
        integration_properties: {
          orderBy: { updated_at: 'desc' },
          take: 1,
          select: { images: true },
        },
      },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    return userProperty;
  }

  private async runEnqueueRemoveWatermarkImages(
    userProperty: {
      id: string;
      user_id: string;
      canonical_property_id: string;
      integration_property_id: string | null;
      integration_properties: { images: unknown }[];
    },
    dto: RemoveWatermarkImagesDto,
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }

    const { userIntegrationId, integrationType } =
      await this.resolveCmsIntegrationForProperty(userProperty);

    if (integrationType !== IntegrationType.ESTATEWEB) {
      throw new BadRequestException(
        'Watermark removal is only supported for EstateWeb',
      );
    }

    const dewatermarkIntegration =
      await this.dewatermarkOrchestrator.findActiveForUser(userProperty.user_id);
    if (!dewatermarkIntegration) {
      throw new BadRequestException(
        'No active Dewatermark integration configured for this user',
      );
    }

    const integrationImages = this.watermarkRemovalService.parseIntegrationImages(
      userProperty.integration_properties[0]?.images,
      integrationType,
    );
    const parsedImageIds = this.resolveWatermarkImageIds(dto, integrationImages);
    this.assertWatermarkImageSelection(parsedImageIds, integrationImages);

    const jobData: WatermarkRemovalJobData = {
      job_log_id: '',
      user_id: userProperty.user_id,
      user_property_id: userProperty.id,
      user_integration_id: userIntegrationId,
      crm_property_id: userProperty.integration_property_id,
      image_ids: parsedImageIds.map(String),
      replace_crm_images: dto.replace_crm_images,
    };

    const jobLog = await this.prisma.jobLog.create({
      data: {
        queue_name: WATERMARK_REMOVAL_QUEUE,
        job_name: 'remove-watermark',
        status: JobStatus.WAITING,
        payload: jobData as object,
      },
    });

    jobData.job_log_id = jobLog.id;

    await this.prisma.jobLog.update({
      where: { id: jobLog.id },
      data: { payload: jobData as object },
    });

    await this.watermarkRemovalQueue.add('remove-watermark', jobData, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 200,
    });

    return {
      job_log_id: jobLog.id,
      message:
        'Watermark removal has started and is being processed in the background.',
    };
  }

  private resolveWatermarkImageIds(
    dto: RemoveWatermarkImagesDto,
    integrationImages: EstateWebIntegrationPropertyImage[],
  ): number[] {
    if (dto.image_count != null) {
      return this.resolveWatermarkImageIdsFromCount(
        dto.image_count,
        integrationImages,
      );
    }

    if (!dto.image_ids || dto.image_ids.length === 0) {
      throw new BadRequestException('Provide image_ids or image_count');
    }

    return this.parseWatermarkImageIds(dto.image_ids);
  }

  private resolveWatermarkImageIdsFromCount(
    imageCount: number,
    integrationImages: EstateWebIntegrationPropertyImage[],
  ): number[] {
    const limit = Math.max(0, Math.floor(imageCount));
    if (limit === 0) {
      throw new BadRequestException('image_count must be at least 1');
    }

    const selected = integrationImages
      .slice(0, limit)
      .filter((image) => Boolean(resolveIntegrationImageProcessUrl(image)))
      .map((image) => image.id);

    if (selected.length === 0) {
      throw new BadRequestException(
        'No processable images found in the selected range',
      );
    }

    return selected;
  }

  private parseWatermarkImageIds(imageIds: string[]): number[] {
    const uniqueIds = [
      ...new Set(
        imageIds
          .map((id) => Number(id.trim()))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ];

    if (uniqueIds.length === 0) {
      throw new BadRequestException('No valid image ids provided');
    }

    return uniqueIds;
  }

  private assertWatermarkImageSelection(
    imageIds: number[],
    integrationImages: EstateWebIntegrationPropertyImage[],
  ): void {
    for (const imageId of imageIds) {
      const image = integrationImages.find((item) => item.id === imageId);
      if (!image) {
        throw new BadRequestException(
          `Image ${imageId} was not found on this property`,
        );
      }
      if (!resolveIntegrationImageProcessUrl(image)) {
        throw new BadRequestException(
          `Image ${imageId} does not have a source image or url to process`,
        );
      }
    }
  }

  private async runCreateIntegrationImages(
    userProperty: {
      id: string;
      user_id: string;
      canonical_property_id: string;
      integration_property_id: string | null;
      images: unknown;
    },
    imageIndexes: number[],
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }

    const propertyImages = Array.isArray(userProperty.images)
      ? userProperty.images.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
      : [];

    const uniqueIndexes = [
      ...new Set(
        imageIndexes.filter(
          (index) =>
            Number.isInteger(index) &&
            index >= 0 &&
            index < propertyImages.length,
        ),
      ),
    ].sort((a, b) => a - b);

    if (uniqueIndexes.length === 0) {
      throw new BadRequestException(
        'No valid Property.images indexes provided',
      );
    }

    const sourceImageUrls = uniqueIndexes.map(
      (index) => propertyImages[index],
    );

    await this.pushIntegrationImages(userProperty, sourceImageUrls);
  }

  // Shared by runCreateIntegrationImages() (uploads a selection already in
  // UserProperty.images) and copyNormalizedImages() (uploads a selection from
  // the canonical Property.images before it's even saved onto UserProperty) --
  // the CRM only needs the raw URLs, not where they came from.
  private async pushIntegrationImages(
    userProperty: {
      id: string;
      user_id: string;
      canonical_property_id: string;
      integration_property_id: string | null;
    },
    sourceImageUrls: string[],
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }

    const { userIntegrationId, integrationType } =
      await this.resolveCmsIntegrationForProperty(userProperty);

    try {
      const adapter = this.cmsSyncAdapterFactory.getAdapter(integrationType);
      await adapter.createImages({
        userIntegrationId,
        crmPropertyId: userProperty.integration_property_id,
        userPropertyId: userProperty.id,
        sourceImageUrls,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(message);
    }
  }

  private async runDeleteIntegrationImages(
    userProperty: {
      id: string;
      user_id: string;
      canonical_property_id: string;
      integration_property_id: string | null;
    },
    imageIds: number[],
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }

    const uniqueIds = [
      ...new Set(
        imageIds.filter((id) => Number.isFinite(id) && id > 0),
      ),
    ];
    if (uniqueIds.length === 0) {
      throw new BadRequestException('No valid image ids provided');
    }

    const { userIntegrationId, integrationType } =
      await this.resolveCmsIntegrationForProperty(userProperty);

    // Read what the deleted CRM images are *before* deleting (the delete
    // refreshes the cache and forgets them).
    const removedIdentities = await this.resolveRemovedImageIdentities(
      userProperty.id,
      uniqueIds,
    );

    try {
      const adapter = this.cmsSyncAdapterFactory.getAdapter(integrationType);
      await adapter.deleteImages({
        userIntegrationId,
        crmPropertyId: userProperty.integration_property_id,
        userPropertyId: userProperty.id,
        imageIds: uniqueIds,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(message);
    }

    // The deleted photos leave this property's own selection too; otherwise
    // they'd sit in UserProperty.images, the next crawl would treat the
    // selection as unchanged, and copying in replacements would count them
    // against the cap.
    if (removedIdentities.size > 0) {
      const current = await this.prisma.userProperty.findUnique({
        where: { id: userProperty.id },
        select: { images: true },
      });
      const remaining = this.toImageUrls(current?.images).filter(
        (url) => !removedIdentities.has(normalizeSourceImageIdentity(url)),
      );
      await this.imagesCuration.saveCuratedImages(userProperty.id, remaining);
    }
  }

  // Source identities of the CRM images being deleted that no OTHER image on
  // the listing still shows -- deleting a duplicate copy must not remove the
  // photo itself.
  private async resolveRemovedImageIdentities(
    userPropertyId: string,
    deletedIds: number[],
  ): Promise<Set<string>> {
    const rows = await this.prisma.integrationProperty.findMany({
      where: { user_property_id: userPropertyId },
      select: { images: true },
    });
    const sourceById = new Map<number, string>();
    for (const row of rows) {
      if (!Array.isArray(row.images)) continue;
      for (const item of row.images as Array<{ id?: unknown; source_image?: unknown }>) {
        if (typeof item?.id === 'number' && typeof item.source_image === 'string') {
          sourceById.set(item.id, item.source_image);
        }
      }
    }
    const deleted = new Set(deletedIds);
    const stillShown = new Set(
      [...sourceById.entries()]
        .filter(([id]) => !deleted.has(id))
        .map(([, url]) => normalizeSourceImageIdentity(url)),
    );
    const removed = new Set<string>();
    for (const id of deletedIds) {
      const url = sourceById.get(id);
      if (!url) continue;
      const identity = normalizeSourceImageIdentity(url);
      if (!stillShown.has(identity)) removed.add(identity);
    }
    return removed;
  }

  private async runReorderIntegrationImages(
    userProperty: {
      id: string;
      user_id: string;
      canonical_property_id: string;
      integration_property_id: string | null;
    },
    imageIds: number[],
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }

    const uniqueIds = [
      ...new Set(imageIds.filter((id) => Number.isInteger(id) && id > 0)),
    ];
    if (uniqueIds.length === 0) {
      throw new BadRequestException('No valid image ids provided');
    }

    const { userIntegrationId, integrationType } =
      await this.resolveCmsIntegrationForProperty(userProperty);

    if (integrationType !== IntegrationType.ESTATEWEB) {
      throw new BadRequestException(
        'Image reordering is only supported for EstateWeb',
      );
    }

    try {
      const adapter = this.cmsSyncAdapterFactory.getAdapter(integrationType);
      await adapter.reorderImages({
        userIntegrationId,
        crmPropertyId: userProperty.integration_property_id,
        userPropertyId: userProperty.id,
        imageIds: uniqueIds,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(message);
    }

    // Our own list follows the new order, or the next CRM push (which makes
    // the CRM order equal UserProperty.images) would undo the reorder.
    await this.applyCrmOrderToOwnImages(userProperty.id, uniqueIds);
  }

  private async applyCrmOrderToOwnImages(
    userPropertyId: string,
    orderedCrmIds: number[],
  ): Promise<void> {
    const [current, rows] = await Promise.all([
      this.prisma.userProperty.findUnique({
        where: { id: userPropertyId },
        select: { images: true },
      }),
      this.prisma.integrationProperty.findMany({
        where: { user_property_id: userPropertyId },
        select: { images: true },
      }),
    ]);
    const sourceById = new Map<number, string>();
    for (const row of rows) {
      if (!Array.isArray(row.images)) continue;
      for (const item of row.images as Array<{ id?: unknown; source_image?: unknown }>) {
        if (typeof item?.id === 'number' && typeof item.source_image === 'string') {
          sourceById.set(item.id, item.source_image);
        }
      }
    }

    const local = this.toImageUrls(current?.images);
    const used = new Set<number>();
    const reordered: string[] = [];
    for (const crmId of orderedCrmIds) {
      const source = sourceById.get(crmId);
      if (!source) continue;
      const identity = normalizeSourceImageIdentity(source);
      const index = local.findIndex(
        (url, i) => !used.has(i) && normalizeSourceImageIdentity(url) === identity,
      );
      if (index < 0) continue;
      used.add(index);
      reordered.push(local[index]);
    }
    local.forEach((url, i) => {
      if (!used.has(i)) reordered.push(url);
    });

    if (reordered.join('\n') === local.join('\n')) return;
    await this.imagesCuration.saveCuratedImages(userPropertyId, reordered);
  }

  private async runUpdateIntegrationImages(
    userProperty: {
      id: string;
      user_id: string;
      canonical_property_id: string;
      integration_property_id: string | null;
    },
    imageIds: number[],
    options: {
      show_on_site: boolean;
      show_on_groups: boolean;
      show_on_foreign_agents: boolean;
    },
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException('Property is not linked to a CMS');
    }

    const uniqueIds = [
      ...new Set(
        imageIds.filter((id) => Number.isFinite(id) && id > 0),
      ),
    ];
    if (uniqueIds.length === 0) {
      throw new BadRequestException('No valid image ids provided');
    }

    const { userIntegrationId, integrationType } =
      await this.resolveCmsIntegrationForProperty(userProperty);

    if (integrationType !== IntegrationType.ESTATEWEB) {
      throw new BadRequestException(
        'Image visibility options are only supported for EstateWeb',
      );
    }

    try {
      const adapter = this.cmsSyncAdapterFactory.getAdapter(integrationType);
      await adapter.updateImages({
        userIntegrationId,
        crmPropertyId: userProperty.integration_property_id,
        userPropertyId: userProperty.id,
        imageIds: uniqueIds,
        show_on_site: options.show_on_site,
        show_on_groups: options.show_on_groups,
        show_on_foreign_agents: options.show_on_foreign_agents,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(message);
    }
  }

  private async resolveCmsIntegrationForProperty(userProperty: {
    user_id: string;
    canonical_property_id: string;
  }): Promise<{
    userIntegrationId: string;
    integrationType: IntegrationType;
  }> {
    const sourceAgencyId = await this.resolveSourceAgencyId(
      userProperty.canonical_property_id,
    );

    if (!sourceAgencyId) {
      throw new BadRequestException(
        'Property has no source agency; cannot resolve linked CMS',
      );
    }

    let userIntegrationId: string;
    try {
      const resolved =
        await this.estateWebIntegrationResolver.resolveForTrackedAgency(
          userProperty.user_id,
          sourceAgencyId,
        );
      userIntegrationId = resolved.userIntegrationId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(
        message ||
          'No CMS linked to this tracked agency. Connect and link an integration first.',
      );
    }

    const integration = await this.prisma.userIntegration.findUnique({
      where: { id: userIntegrationId },
      select: {
        integration_target: {
          select: { integration_type: true },
        },
      },
    });

    if (!integration) {
      throw new BadRequestException('CMS integration connection not found');
    }

    return {
      userIntegrationId,
      integrationType: integration.integration_target.integration_type,
    };
  }

  private async runMigrateIntegrationImages(
    userProperty: {
      id: string;
      user_id: string;
      canonical_property_id: string;
      integration_property_id: string | null;
      images: unknown;
    },
    mode: MigrateIntegrationImagesMode,
  ) {
    if (!userProperty.integration_property_id) {
      throw new BadRequestException(
        'Property is not linked to EstateWeb CMS',
      );
    }

    const { userIntegrationId } =
      await this.resolveCmsIntegrationForProperty(userProperty);

    try {
      if (mode === MigrateIntegrationImagesMode.REMAP_SOURCES) {
        await this.estateWebCmsSyncAdapter.syncOrRepairIntegrationPropertyImages(
          {
            userIntegrationId,
            userPropertyId: userProperty.id,
            estateWebPropertyId: userProperty.integration_property_id,
            sourceImages: userProperty.images,
          },
        );
        return;
      }

      await this.estateWebCmsSyncAdapter.syncIntegrationPropertyImages({
        userIntegrationId,
        userPropertyId: userProperty.id,
        estateWebPropertyId: userProperty.integration_property_id,
        preserveExistingSourceImages: false,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(message);
    }
  }

  async resync(userId: string, id: string) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      include: { canonical_property: true },
    });

    if (!userProperty) {
      throw new NotFoundException('Property not found');
    }

    const sourceAgencyId = await this.resolveSourceAgencyId(
      userProperty.canonical_property_id,
    );
    const tracker = sourceAgencyId
      ? await this.prisma.userTrackedAgency.findUnique({
          where: {
            user_id_source_agency_id: {
              user_id: userId,
              source_agency_id: sourceAgencyId,
            },
          },
          select: { text_truncate_pieces: true, max_image_count: true },
        })
      : null;

    return serializePropertyForApi(
      await this.prisma.userProperty.update({
        where: { id },
        data: {
          ...this.mapFromCanonical(
            userProperty.canonical_property,
            tracker?.text_truncate_pieces,
            userProperty,
            tracker?.max_image_count,
          ),
          is_modified: false,
          // Back to the agency's data: nothing stays protected from crawls.
          user_edited_fields: [],
          last_synced_at: new Date(),
        },
      }),
    );
  }

  async remove(userId: string, id: string) {
    const property = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      select: {
        id: true,
        duplicate_group_id: true,
        canonical_property: { select: { duplicate_group_id: true } },
      },
    });

    if (!property) {
      throw new ForbiddenException('Property not found');
    }

    const groupId =
      property.canonical_property.duplicate_group_id ??
      property.duplicate_group_id;

    await this.prisma.userProperty.delete({ where: { id } });

    if (groupId) {
      await this.clearSingletonUserDuplicateGroups(userId, [groupId]);
    }
  }

  async removeMany(userId: string, ids: string[]) {
    const uniqueIds = [...new Set(ids)];
    const owned = await this.prisma.userProperty.findMany({
      where: { user_id: userId, id: { in: uniqueIds } },
      select: {
        id: true,
        duplicate_group_id: true,
        canonical_property: { select: { duplicate_group_id: true } },
      },
    });

    if (owned.length !== uniqueIds.length) {
      throw new NotFoundException('One or more properties not found');
    }

    const groupIds = owned
      .map(
        (property) =>
          property.canonical_property.duplicate_group_id ??
          property.duplicate_group_id,
      )
      .filter((groupId): groupId is string => !!groupId);

    await this.prisma.userProperty.deleteMany({
      where: { user_id: userId, id: { in: uniqueIds } },
    });

    await this.clearSingletonUserDuplicateGroups(userId, groupIds);

    return { deleted: uniqueIds.length };
  }

  async truncateDescriptions(
    userId: string,
    ids: string[],
    texts: string[],
    replacement?: string,
  ) {
    const pieces = normalizeTextTruncatePieces(texts);
    if (pieces.length === 0) {
      throw new BadRequestException('Truncate text is required');
    }

    const replaceWith = replacement ?? '';
    const persistPieces = replaceWith.length === 0;

    const uniqueIds = [...new Set(ids)];
    const properties = await this.prisma.userProperty.findMany({
      where: { user_id: userId, id: { in: uniqueIds } },
      select: {
        id: true,
        title: true,
        description: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });

    if (properties.length !== uniqueIds.length) {
      throw new NotFoundException('One or more properties not found');
    }

    const localizedRows = await this.prisma.propertyLocalizedContent.findMany({
      where: { user_property_id: { in: uniqueIds } },
      select: { id: true, user_property_id: true, text: true },
    });

    const propertyUpdates = properties.flatMap((property) => {
      const titleChanged = didTextTruncateChange(
        property.title,
        pieces,
        replaceWith,
      );
      const descriptionChanged = didTextTruncateChange(
        property.description,
        pieces,
        replaceWith,
      );
      if (!titleChanged && !descriptionChanged) {
        return [];
      }

      const nextTitle = titleChanged
        ? (applyTextTruncatePieces(property.title, pieces, replaceWith) ??
          normalizeTruncateText(property.title))
        : property.title;
      const nextDescription = descriptionChanged
        ? applyTextTruncatePieces(property.description, pieces, replaceWith)
        : property.description;

      return [
        {
          id: property.id,
          title: nextTitle,
          description: nextDescription,
        },
      ];
    });

    const localizedUpdates = buildLocalizedTruncateUpdates(
      localizedRows,
      pieces,
      replaceWith,
    );

    const canonicalPropertyIds = [
      ...new Set(properties.map((property) => property.canonical_property_id)),
    ];

    await this.prisma.$transaction(
      async (tx) => {
        if (propertyUpdates.length > 0) {
          await Promise.all(
            propertyUpdates.map((update) =>
              tx.userProperty.update({
                where: { id: update.id },
                data: {
                  title: update.title,
                  description: update.description,
                },
              }),
            ),
          );
        }

        if (localizedUpdates.length > 0) {
          await Promise.all(
            localizedUpdates.map((update) =>
              tx.propertyLocalizedContent.update({
                where: { id: update.id },
                data: { text: update.text, is_stale: false },
              }),
            ),
          );
        }

        if (!persistPieces) return;

        const links = await tx.propertySourceLink.findMany({
          where: { property_id: { in: canonicalPropertyIds } },
          select: {
            source_property: { select: { source_agency_id: true } },
          },
        });

        const sourceAgencyIds = [
          ...new Set(
            links
              .map((link) => link.source_property.source_agency_id)
              .filter((agencyId): agencyId is string => Boolean(agencyId)),
          ),
        ];

        if (sourceAgencyIds.length === 0) return;

        const trackers = await tx.userTrackedAgency.findMany({
          where: {
            user_id: userId,
            source_agency_id: { in: sourceAgencyIds },
          },
          select: { id: true, text_truncate_pieces: true },
        });

        const trackerUpdates = trackers.flatMap((tracker) => {
          const nextPieces = normalizeTextTruncatePieces([
            ...tracker.text_truncate_pieces,
            ...pieces,
          ]);
          if (
            nextPieces.length === tracker.text_truncate_pieces.length &&
            nextPieces.every(
              (piece, index) => piece === tracker.text_truncate_pieces[index],
            )
          ) {
            return [];
          }

          return [{ id: tracker.id, text_truncate_pieces: nextPieces }];
        });

        if (trackerUpdates.length === 0) return;

        await Promise.all(
          trackerUpdates.map((update) =>
            tx.userTrackedAgency.update({
              where: { id: update.id },
              data: { text_truncate_pieces: update.text_truncate_pieces },
            }),
          ),
        );
      },
      { timeout: 30_000 },
    );

    const propertyChangedIds = propertyUpdates.map((update) => update.id);
    const localizedChangedIds = [
      ...new Set(localizedUpdates.map((update) => update.user_property_id)),
    ];
    const changedIds = [
      ...new Set([...propertyChangedIds, ...localizedChangedIds]),
    ];
    // Only listings whose text actually changed AND that already exist in the
    // CRM are pushed. Never CREATE new CRM listings or re-push untouched ones.
    const inCrm = new Set(
      properties.filter((p) => p.integration_property_id).map((p) => p.id),
    );
    const pushIds = changedIds.filter((id) => inCrm.has(id));

    let queued = 0;
    if (pushIds.length > 0) {
      const result =
        await this.cmsSyncOrchestratorService.planAndEnqueueManualPropertyUpdate(
          userId,
          pushIds,
          { skipContentProduction: true },
        );
      queued = result.queued;
    }

    return {
      updated: changedIds.length,
      total: uniqueIds.length,
      queued,
    };
  }

  async splitMany(userId: string, ids: string[]) {
    const uniqueIds = [...new Set(ids)];
    const properties = await this.prisma.userProperty.findMany({
      where: { user_id: userId, id: { in: uniqueIds } },
      select: {
        id: true,
        duplicate_group_id: true,
        canonical_property_id: true,
        canonical_property: { select: { duplicate_group_id: true } },
      },
    });

    if (properties.length !== uniqueIds.length) {
      throw new NotFoundException('One or more properties not found');
    }

    const grouped = properties.filter(
      (property) =>
        property.canonical_property.duplicate_group_id ??
        property.duplicate_group_id,
    );

    if (grouped.length === 0) {
      throw new BadRequestException(
        'None of the selected properties are in a duplicate group',
      );
    }

    const userPropertyIds = grouped.map((property) => property.id);
    const canonicalIds = [
      ...new Set(grouped.map((property) => property.canonical_property_id)),
    ];
    const groupIds = grouped
      .map(
        (property) =>
          property.canonical_property.duplicate_group_id ??
          property.duplicate_group_id,
      )
      .filter((groupId): groupId is string => !!groupId);

    await this.prisma.$transaction([
      this.prisma.property.updateMany({
        where: { id: { in: canonicalIds } },
        data: { duplicate_group_id: null },
      }),
      this.prisma.userProperty.updateMany({
        where: {
          OR: [
            { id: { in: userPropertyIds } },
            { canonical_property_id: { in: canonicalIds } },
          ],
        },
        data: { duplicate_group_id: null },
      }),
    ]);

    await this.clearSingletonUserDuplicateGroups(userId, groupIds);

    return { split: grouped.length };
  }

  async dedupeGroups(userId: string, ids: string[]) {
    const uniqueIds = [...new Set(ids)];
    const properties = await this.prisma.userProperty.findMany({
      where: { user_id: userId, id: { in: uniqueIds } },
      select: {
        id: true,
        duplicate_group_id: true,
        canonical_property: { select: { duplicate_group_id: true } },
      },
    });

    if (properties.length !== uniqueIds.length) {
      throw new NotFoundException('One or more properties not found');
    }

    const byGroup = new Map<string, string[]>();
    for (const property of properties) {
      const groupId =
        property.canonical_property.duplicate_group_id ??
        property.duplicate_group_id;
      if (!groupId) continue;
      const members = byGroup.get(groupId) ?? [];
      members.push(property.id);
      byGroup.set(groupId, members);
    }

    const keepIds: string[] = [];
    const deleteIds: string[] = [];
    const affectedGroupIds: string[] = [];

    for (const [groupId, members] of byGroup) {
      if (members.length < 2) continue;
      const sorted = [...members].sort();
      keepIds.push(sorted[0]);
      deleteIds.push(...sorted.slice(1));
      affectedGroupIds.push(groupId);
    }

    if (deleteIds.length === 0) {
      throw new BadRequestException(
        'Select at least two properties from the same duplicate group',
      );
    }

    await this.prisma.userProperty.deleteMany({
      where: { user_id: userId, id: { in: deleteIds } },
    });

    await this.clearSingletonUserDuplicateGroups(userId, affectedGroupIds);

    return { deleted: deleteIds.length, kept: keepIds };
  }

  private async clearSingletonUserDuplicateGroups(
    userId: string,
    groupIds: string[],
  ) {
    const uniqueGroupIds = [...new Set(groupIds.filter(Boolean))];

    for (const groupId of uniqueGroupIds) {
      const remaining = await this.prisma.userProperty.findMany({
        where: {
          user_id: userId,
          OR: [
            { duplicate_group_id: groupId },
            { canonical_property: { duplicate_group_id: groupId } },
          ],
        },
        select: { id: true },
      });

      if (remaining.length !== 1) continue;

      await this.prisma.userProperty.update({
        where: { id: remaining[0].id },
        data: { duplicate_group_id: null },
      });

      const canonicalRemaining = await this.prisma.property.count({
        where: { duplicate_group_id: groupId },
      });

      if (canonicalRemaining === 1) {
        await this.prisma.$transaction([
          this.prisma.property.updateMany({
            where: { duplicate_group_id: groupId },
            data: { duplicate_group_id: null },
          }),
          this.prisma.userProperty.updateMany({
            where: { duplicate_group_id: groupId },
            data: { duplicate_group_id: null },
          }),
        ]);
      }
    }
  }

  async syncForProperty(
    propertyId: string,
    options: SyncForPropertyOptions,
  ): Promise<SyncForPropertyResult[]> {
    const property = await this.prisma.property.findUnique({
      where: { id: propertyId },
    });

    if (!property) return [];

    const sourceAgencyId =
      options.sourceAgencyId ?? (await this.resolveSourceAgencyId(propertyId));

    if (!sourceAgencyId) return [];

    const trackers = options.userTrackedAgencyId
      ? await this.prisma.userTrackedAgency.findMany({
          where: {
            id: options.userTrackedAgencyId,
            enabled: true,
          },
        })
      : await this.prisma.userTrackedAgency.findMany({
          where: {
            source_agency_id: sourceAgencyId,
            enabled: true,
          },
        });

    const results: SyncForPropertyResult[] = [];
    const estateWebSettingsByUserId =
      await this.loadEstateWebSettingsByUserIds(
        trackers.map((tracker) => tracker.user_id),
      );

    for (const tracker of trackers) {
      if (options.changeType === 'created' && !tracker.track_new_listings) {
        continue;
      }

      if (options.changeType === 'updated' && !tracker.track_updated_listings) {
        continue;
      }

      if (
        (options.changeType === 'removed' || options.changeType === 'sold') &&
        !tracker.track_removed_listings
      ) {
        continue;
      }

      const existing = await this.prisma.userProperty.findUnique({
        where: {
          user_id_canonical_property_id: {
            user_id: tracker.user_id,
            canonical_property_id: propertyId,
          },
        },
      });

      const canonicalFields = this.mapFromCanonical(
        property,
        tracker.text_truncate_pieces,
        existing ?? undefined,
        tracker.max_image_count,
      );
      const listingTypeAllowed = isEstateWebListingTypeAllowed(
        estateWebSettingsByUserId.get(tracker.user_id),
        property.listing_type,
      );

      if (options.changeType === 'created') {
        if (existing || !listingTypeAllowed) continue;
        const created = await this.prisma.userProperty.create({
          data: {
            user_id: tracker.user_id,
            canonical_property_id: propertyId,
            ...canonicalFields,
          },
        });
        await this.watermarkRemovalService.applyTrackerWatermarkPipeline({
          userPropertyId: created.id,
          userId: tracker.user_id,
          userTrackedAgencyId: tracker.id,
          removeWatermark: tracker.remove_watermark,
          watermarkManualSelection: tracker.watermark_manual_selection,
          watermarkImageCount: tracker.watermark_image_count,
        });
        // Same location inputs as the canonical Property => it inherits the canonical's
        // resolved id (already copied by mapFromCanonical, or propagated when the canonical's
        // own job finishes), so a second resolution for the same listing would be wasted.
        // ...but only if it actually has an id. When the canonical was still unresolved at
        // creation time (its async job races this create, or was skipped/propagated before this
        // row existed) the copy stays null forever and every CRM push fails with "location id is
        // required" -- so a row without an id always gets its own job (it short-circuits to the
        // canonical's answer in processUserProperty when the inputs match, so it is cheap).
        if (
          created.estateweb_location_id == null ||
          !sameLocationInputs(created, property)
        ) {
          await this.enqueueResolveEstateWebLocation(
            'user_property',
            created.id,
            tracker.user_id,
          );
        }
        await this.reattachClients(
          tracker.user_id,
          created.id,
          sourceAgencyId,
          created.property_id,
          tracker.id,
        );
        results.push({
          user_property_id: created.id,
          change_type: 'created',
          user_tracked_agency_id: tracker.id,
        });
        continue;
      }

      if (options.changeType === 'removed' || options.changeType === 'sold') {
        if (!existing) continue;
        await this.prisma.userProperty.update({
          where: { id: existing.id },
          data: {
            status:
              options.changeType === 'sold'
                ? PropertyStatus.SOLD
                : PropertyStatus.REMOVED,
            last_synced_at: new Date(),
          },
        });
        // Clients the user showed this property to must be told it is gone (popup on login).
        await this.prisma.userPropertyClient.updateMany({
          where: { user_property_id: existing.id },
          data: { delisted_at: new Date(), delisted_ack_at: null },
        });
        results.push({
          user_property_id: existing.id,
          change_type: options.changeType,
          user_tracked_agency_id: tracker.id,
        });
        continue;
      }

      if (!existing) {
        if (!tracker.track_new_listings || !listingTypeAllowed) continue;
        const created = await this.prisma.userProperty.create({
          data: {
            user_id: tracker.user_id,
            canonical_property_id: propertyId,
            ...canonicalFields,
          },
        });
        await this.watermarkRemovalService.applyTrackerWatermarkPipeline({
          userPropertyId: created.id,
          userId: tracker.user_id,
          userTrackedAgencyId: tracker.id,
          removeWatermark: tracker.remove_watermark,
          watermarkManualSelection: tracker.watermark_manual_selection,
          watermarkImageCount: tracker.watermark_image_count,
        });
        // Same location inputs as the canonical Property => it inherits the canonical's
        // resolved id (already copied by mapFromCanonical, or propagated when the canonical's
        // own job finishes), so a second resolution for the same listing would be wasted.
        // ...but only if it actually has an id. When the canonical was still unresolved at
        // creation time (its async job races this create, or was skipped/propagated before this
        // row existed) the copy stays null forever and every CRM push fails with "location id is
        // required" -- so a row without an id always gets its own job (it short-circuits to the
        // canonical's answer in processUserProperty when the inputs match, so it is cheap).
        if (
          created.estateweb_location_id == null ||
          !sameLocationInputs(created, property)
        ) {
          await this.enqueueResolveEstateWebLocation(
            'user_property',
            created.id,
            tracker.user_id,
          );
        }
        await this.reattachClients(
          tracker.user_id,
          created.id,
          sourceAgencyId,
          created.property_id,
          tracker.id,
        );
        results.push({
          user_property_id: created.id,
          change_type: 'created',
          user_tracked_agency_id: tracker.id,
        });
        continue;
      }

      // The canonical Property always carries the raw source image URLs
      // (mapFromCanonical pulls straight from the latest scrape). Once the
      // watermark pipeline replaces an image with a GCS-hosted, processed
      // copy, that replacement must survive future syncs -- otherwise every
      // crawl re-introduces the raw URL, looks like a fresh "image change",
      // and gets re-billed to Dewatermark for an image that was already
      // processed. Keep already-processed URLs in place; only positions that
      // still hold a non-GCS (unprocessed) URL take the fresh scrape value.
      // A hand-edited property keeps the user's own selection (see
      // computeCuratedImages) instead of being rebuilt from the source.
      const isCurated = existing.images_curated_at != null;
      const curated = isCurated
        ? computeCuratedImages({
            curated: this.toImageUrls(existing.images),
            canonical: this.toImageUrls(property.images),
            excluded: await this.imagesCuration.loadExcludedSourceImages(existing.id),
            maxImageCount: tracker.max_image_count,
            curatedCap: existing.images_curated_cap,
            normalize: normalizeSourceImageIdentity,
            seenSource: this.toImageUrlsOrNull(existing.images_curated_source_seen),
            sourceShrunk: await this.imagesCuration.isSourceGalleryShrunk(
              propertyId,
              property.images,
              tracker.max_image_count,
            ),
            processedSourceHash: extractEmbeddedSourceIdentityHash,
            hashOfIdentity: hashSourceIdentity,
          })
        : null;
      // Fields the user edited by hand keep the user's value; everything else
      // (always including prices and status) follows the agency.
      const crawlFields = applyUserEditedFields(canonicalFields, existing);
      const effectiveFields = {
        ...crawlFields,
        images: curated
          ? curated.images.length > 0
            ? (curated.images as Prisma.JsonValue)
            : Prisma.JsonNull
          : this.mergeImagesPreservingProcessed(
              existing.images,
              canonicalFields.images,
              tracker.max_image_count === 0,
            ),
      };

      if (!this.hasUserPropertyFieldChanges(existing, effectiveFields)) {
        continue;
      }

      // Only true when a position that was already visible to the user
      // actually changed content. Raising the tracker's max_image_count
      // widens the truncation window and makes previously-hidden (but
      // already-existing) canonical images appear at new positions --
      // that's not a new photo, and must not silently re-bill the whole
      // back catalog to Dewatermark the next time this agency's cron crawl
      // runs. See docs/CLIENT-ISSUES-2026-10-01.md #1.
      // Never for a hand-edited selection: the user manages those photos
      // (including any dewatermarking) themselves, and a cap change shifting
      // their list must not silently spend credits.
      const imagesContentChangedInOverlap =
        !isCurated &&
        this.imagesOverlapChanged(existing.images, effectiveFields.images);
      // A pure max_image_count change (no overlap change, no pipeline run) still
      // means the locally-stored image LIST differs from what was last pushed to
      // the CRM -- e.g. raising 8 -> 10 exposes 2 more images, or lowering 8 -> 5
      // drops 3. That must still reach the CRM even when the source listing's own
      // content_hash didn't change, or the CRM silently keeps serving the stale
      // image set forever. See docs/CLIENT-ISSUES-2026-10-01.md #1 follow-up.
      const imagesListChanged =
        this.normalizeComparableValue(existing.images as Prisma.JsonValue) !==
        this.normalizeComparableValue(
          effectiveFields.images as Prisma.JsonValue,
        );
      const contentChanged =
        this.normalizeComparableValue(existing.title) !==
          this.normalizeComparableValue(effectiveFields.title) ||
        this.normalizeComparableValue(existing.description) !==
          this.normalizeComparableValue(effectiveFields.description);

      await this.prisma.userProperty.update({
        where: { id: existing.id },
        data: {
          ...effectiveFields,
          city: effectiveFields.city ?? existing.city,
          district: effectiveFields.district ?? existing.district,
          estateweb_location_id:
            effectiveFields.estateweb_location_id ??
            existing.estateweb_location_id,
          estateweb_type_id:
            effectiveFields.estateweb_type_id ?? existing.estateweb_type_id,
          ...(curated
            ? {
                images_curated_cap: curated.curatedCap,
                images_curated_source_seen:
                  curated.seenSource as unknown as Prisma.InputJsonValue,
              }
            : {}),
        },
      });

      // Only worth a fresh Google check when there was no id yet, the location text
      // itself actually changed on this sync (e.g. per-user truncation makes this
      // row's own city/district differ from the canonical property's), or
      // coordinates just became available for the first time -- see the matching
      // gate (and root cause #13) in property-normalization.service.ts.
      const gotCoordinatesForTheFirstTime =
        existing.latitude == null &&
        existing.longitude == null &&
        effectiveFields.latitude != null &&
        effectiveFields.longitude != null;
      if (
        existing.estateweb_location_id == null ||
        effectiveFields.city !== existing.city ||
        effectiveFields.district !== existing.district ||
        gotCoordinatesForTheFirstTime
      ) {
        await this.enqueueResolveEstateWebLocation(
          'user_property',
          existing.id,
          tracker.user_id,
        );
      }

      const watermarkPipelineChangedImages = imagesContentChangedInOverlap
        ? await this.watermarkRemovalService.applyTrackerWatermarkPipeline({
            userPropertyId: existing.id,
            userId: tracker.user_id,
            userTrackedAgencyId: tracker.id,
            removeWatermark: tracker.remove_watermark,
            watermarkManualSelection: tracker.watermark_manual_selection,
            watermarkImageCount: tracker.watermark_image_count,
          })
        : false;

      const statusChanged = existing.status !== canonicalFields.status;

      // A watermark-pipeline change is paid for (Dewatermark credits) and must
      // reach the CRM regardless of cms_update_on_hash_only -- that gate exists
      // to skip pushes when the SOURCE listing's own content didn't change, not
      // to silently swallow a local image replacement we already billed for.
      // Same reasoning for imagesListChanged: an image-count setting change is a
      // real, user-intended difference in what should be live, not noise.
      if (
        !statusChanged &&
        !watermarkPipelineChangedImages &&
        !imagesListChanged &&
        tracker.cms_update_on_hash_only &&
        options.contentHashChanged === false
      ) {
        continue;
      }

      results.push({
        user_property_id: existing.id,
        change_type: 'updated',
        user_tracked_agency_id: tracker.id,
        content_changed: contentChanged,
      });
    }

    return results;
  }

  private hasUserPropertyFieldChanges(
    existing: UserProperty,
    next: ReturnType<UserPropertiesService['mapFromCanonical']>,
  ): boolean {
    const keys = [
      'property_id',
      'internal_id',
      'title',
      'description',
      'listing_type',
      'property_type',
      'status',
      'price',
      'city',
      'latitude',
      'longitude',
      'square_meters',
      'bedrooms',
      'bathrooms',
      'floor',
      'construction_year',
      'renovation_year',
      'estateweb_type_id',
      'estateweb_location_id',
      'cms_fields',
      'cms_metadata',
      'distance_airport',
      'distance_port',
      'distance_beach',
      'price_start',
      'price_web',
      'features',
      'images',
      'normalized_data',
      'duplicate_group_id',
    ] as const;

    for (const key of keys) {
      if (
        this.normalizeComparableValue(existing[key]) !==
        this.normalizeComparableValue(next[key])
      ) {
        return true;
      }
    }

    return false;
  }

  private normalizeComparableValue(value: unknown): string {
    if (
      value === null ||
      value === undefined ||
      value === Prisma.JsonNull ||
      value === Prisma.DbNull
    ) {
      return '';
    }
    if (value instanceof Prisma.Decimal) {
      return value.toString();
    }
    if (typeof value === 'object') {
      return JSON.stringify(value);
    }
    return String(value);
  }

  private async loadEstateWebSettingsByUserIds(
    userIds: string[],
  ): Promise<Map<string, Prisma.JsonValue | null>> {
    const uniqueUserIds = [...new Set(userIds.filter(Boolean))];
    if (uniqueUserIds.length === 0) {
      return new Map();
    }

    const rows = await this.prisma.userIntegrationSettings.findMany({
      where: {
        user_id: { in: uniqueUserIds },
        integration_target: { integration_type: IntegrationType.ESTATEWEB },
      },
      select: { user_id: true, settings: true },
    });

    return new Map(rows.map((row) => [row.user_id, row.settings]));
  }

  // Compares only the index range both arrays share (0..min(lengthA, lengthB)),
  // so growing or shrinking the array purely via a max_image_count change --
  // which only adds/removes trailing positions -- never counts as a change by
  // itself. A real difference inside the shared window (a source photo that
  // was actually swapped) still counts.
  private imagesOverlapChanged(
    existingImages: unknown,
    nextImages: unknown,
  ): boolean {
    if (!Array.isArray(existingImages) || !Array.isArray(nextImages)) {
      return (
        this.normalizeComparableValue(existingImages as Prisma.JsonValue) !==
        this.normalizeComparableValue(nextImages as Prisma.JsonValue)
      );
    }
    const overlapLength = Math.min(existingImages.length, nextImages.length);
    for (let index = 0; index < overlapLength; index++) {
      if (existingImages[index] !== nextImages[index]) return true;
    }
    return false;
  }

  // The exact image list syncForProperty would store for this property on its
  // next crawl: the canonical gallery cut to the tracker's cap, with any
  // already-processed (paid) GCS copy kept in its slot. Used by the CRM image
  // sync so it targets the same list the crawl converges on.
  computeTrackedImages(params: {
    userProperty: {
      images: unknown;
      images_curated_at: Date | null;
      images_curated_cap: number | null;
      images_curated_source_seen?: unknown;
    };
    canonicalImages: Prisma.JsonValue | null | undefined;
    maxImageCount: number | null | undefined;
    excludedImages: string[];
    sourceShrunk?: boolean;
  }): { images: string[]; curatedCap?: number | null; seenSource?: string[] } {
    const maxImageCount = params.maxImageCount ?? null;
    if (params.userProperty.images_curated_at != null) {
      return computeCuratedImages({
        curated: this.toImageUrls(params.userProperty.images),
        canonical: this.toImageUrls(params.canonicalImages),
        excluded: params.excludedImages,
        maxImageCount,
        curatedCap: params.userProperty.images_curated_cap,
        normalize: normalizeSourceImageIdentity,
        seenSource: this.toImageUrlsOrNull(
          params.userProperty.images_curated_source_seen,
        ),
        sourceShrunk: params.sourceShrunk ?? false,
        processedSourceHash: extractEmbeddedSourceIdentityHash,
        hashOfIdentity: hashSourceIdentity,
      });
    }
    const merged = this.mergeImagesPreservingProcessed(
      params.userProperty.images,
      this.truncateImages(params.canonicalImages, maxImageCount) ?? undefined,
      maxImageCount === 0,
    );
    return { images: this.toImageUrls(merged) };
  }

  private toImageUrlsOrNull(value: unknown): string[] | null {
    return Array.isArray(value) ? this.toImageUrls(value) : null;
  }

  private toImageUrls(value: unknown): string[] {
    return Array.isArray(value)
      ? value.filter((url): url is string => typeof url === 'string' && url.length > 0)
      : [];
  }

  private mergeImagesPreservingProcessed(
    existingImages: unknown,
    nextImages: Prisma.JsonValue | typeof Prisma.JsonNull | undefined,
    forceEmpty = false,
  ): Prisma.JsonValue | typeof Prisma.JsonNull | undefined {
    const isProcessed = (url: unknown): url is string =>
      typeof url === 'string' &&
      url.includes(`/${GcsFolders.propertyImages}/`);

    // The tracker's image cap is explicitly 0 -- the user wants zero images,
    // full stop. Skip the "scrape came back empty" protection below, which
    // exists to guard against unintentional data loss (a source hiccup), not
    // an intentional setting -- otherwise already-processed images would
    // never actually clear once max_image_count is set to 0.
    if (forceEmpty) {
      return Prisma.JsonNull;
    }

    // The source lost all its photos: drop the stale raw URLs (e.g. a placeholder
    // banner) but keep GCS-processed copies -- those were paid for and may be
    // what's live in the CRM, so a scrape that comes back empty must not erase them.
    const nextIsEmpty =
      nextImages === undefined ||
      nextImages === Prisma.JsonNull ||
      (Array.isArray(nextImages) && nextImages.length === 0);
    if (nextIsEmpty) {
      if (!Array.isArray(existingImages)) return nextImages;
      const kept = existingImages.filter(isProcessed);
      return kept.length > 0 ? kept : Prisma.JsonNull;
    }

    if (!Array.isArray(nextImages) || !Array.isArray(existingImages)) {
      return nextImages;
    }

    return nextImages.map((url, index) => {
      const existingUrl = existingImages[index];
      return isProcessed(existingUrl) ? existingUrl : url;
    });
  }

  private truncateImages(
    images: Prisma.JsonValue | null | undefined,
    maxImageCount?: number | null,
  ): Prisma.JsonValue | null | undefined {
    if (maxImageCount == null || !Array.isArray(images)) return images;
    return images.slice(0, Math.max(0, maxImageCount));
  }

  private mapFromCanonical(
    property: Property,
    textTruncatePieces?: string[],
    existing?: Pick<UserProperty, 'price_start'> | null,
    maxImageCount?: number | null,
  ) {
    return {
      property_id: property.property_id,
      internal_id: property.internal_id,
      title:
        applyTextTruncatePieces(property.title, textTruncatePieces) ??
        property.title,
      description: applyTextTruncatePieces(
        property.description,
        textTruncatePieces,
      ),
      listing_type: property.listing_type,
      property_type: property.property_type,
      status: property.status,
      price: property.price,
      currency: property.currency,
      city: property.city,
      district: property.district,
      address: property.address,
      postal_code: property.postal_code,
      country: property.country,
      latitude: property.latitude,
      longitude: property.longitude,
      square_meters: property.square_meters,
      bedrooms: property.bedrooms,
      bathrooms: property.bathrooms,
      floor: property.floor,
      construction_year: property.construction_year,
      renovation_year: property.renovation_year,
      estateweb_type_id: property.estateweb_type_id,
      estateweb_location_id: property.estateweb_location_id,
      cms_fields: property.cms_fields ?? undefined,
      cms_metadata: property.cms_metadata ?? undefined,
      video_url: property.video_url,
      distance_airport: property.distance_airport,
      distance_port: property.distance_port,
      distance_beach: property.distance_beach,
      // Validate against `price_web` (the live, crawl-tracked price), not
      // the frozen `price` — otherwise a markup computed off a stale higher
      // price keeps looking "valid" forever once the real price drops.
      price_start: resolveCanonicalOrCrmPriceStart(
        property.price_start,
        existing?.price_start,
        property.price_web,
      ),
      price_web: property.price_web,
      features: property.features ?? undefined,
      // JsonNull (not undefined) so a source that loses all its photos clears
      // them here too -- `undefined` means "leave untouched" to Prisma and would
      // keep stale images (e.g. a placeholder banner) on the user property forever.
      images:
        this.truncateImages(property.images, maxImageCount) ??
        Prisma.JsonNull,
      normalized_data: property.normalized_data ?? undefined,
      duplicate_group_id: property.duplicate_group_id,
      last_synced_at: new Date(),
      is_modified: false,
    };
  }

  private async resolveSourceAgencyId(
    propertyId: string,
  ): Promise<string | null> {
    const link = await this.prisma.propertySourceLink.findFirst({
      where: { property_id: propertyId },
      include: {
        source_property: { select: { source_agency_id: true } },
      },
    });

    return link?.source_property.source_agency_id ?? null;
  }

  /**
   * Re-links "clients shown" history to a freshly (re)created UserProperty. Rows survive a purged
   * property/office (user_property_id and tracker FK are SetNull) and are matched by the stable
   * identity snapshot: user + source agency + agency property id.
   */
  private async reattachClients(
    userId: string,
    userPropertyId: string,
    sourceAgencyId: string,
    propertyId: string,
    userTrackedAgencyId: string,
  ) {
    await this.prisma.userPropertyClient.updateMany({
      where: {
        user_id: userId,
        user_property_id: null,
        source_agency_id: sourceAgencyId,
        property_id: propertyId,
      },
      data: {
        user_property_id: userPropertyId,
        user_tracked_agency_id: userTrackedAgencyId,
        delisted_at: null,
        delisted_ack_at: null,
      },
    });
  }

  private async assertOwned(userId: string, id: string) {
    const userProperty = await this.prisma.userProperty.findFirst({
      where: { id, user_id: userId },
      select: { id: true },
    });

    if (!userProperty) {
      throw new ForbiddenException('Property not found');
    }
  }

  private buildAdminWhere(
    query: AdminUserPropertyQueryType,
  ): Prisma.UserPropertyWhereInput {
    const historyFilter = buildHistoryChangeFilter({
      change: query.change,
      dateFrom: query.date_from,
      dateTo: query.date_to,
    });
    const hasCanonicalFilter =
      !!query.agency_id ||
      query.has_duplicate_group !== undefined ||
      !!historyFilter;

    return {
      ...(query.user_id && { user_id: query.user_id }),
      ...(query.status && { status: query.status }),
      ...(query.listing_type && { listing_type: query.listing_type }),
      ...(query.property_type && { property_type: query.property_type }),
      ...(query.search && {
        OR: buildUserPropertySearchOr(query.search, {
          includeUserEmail: true,
        }),
      }),
      ...(hasCanonicalFilter && {
        canonical_property: {
          ...(query.agency_id && {
            source_links: {
              some: {
                source_property: { source_agency_id: query.agency_id },
              },
            },
          }),
          ...(query.has_duplicate_group === true && {
            duplicate_group_id: { not: null },
          }),
          ...(query.has_duplicate_group === false && {
            duplicate_group_id: null,
          }),
          ...(historyFilter && { history: historyFilter }),
        },
      }),
      ...(!query.change && (query.date_from || query.date_to)
        ? {
            created_at: {
              ...(query.date_from && { gte: query.date_from }),
              ...(query.date_to && { lte: query.date_to }),
            },
          }
        : {}),
      ...(query.pushed_to_crm === true && {
        integration_property_id: { not: null },
      }),
      ...(query.pushed_to_crm === false && {
        integration_property_id: null,
      }),
      ...(query.pending_crm_update !== undefined && {
        pending_crm_update: query.pending_crm_update,
      }),
    };
  }

  async adminFindAll(query: AdminUserPropertyQueryType) {
    const where = this.buildAdminWhere(query);
    const unlimited = query.limit === 0;

    const [items, total, filteredSourceAgency] = await Promise.all([
      this.prisma.userProperty.findMany({
        where,
        ...(unlimited
          ? {}
          : {
              skip: (query.page - 1) * query.limit,
              take: query.limit,
            }),
        orderBy:
          query.has_duplicate_group === true
            ? [
                { canonical_property: { duplicate_group_id: 'asc' } },
                { [query.order_by]: query.order_direction },
              ]
            : { [query.order_by]: query.order_direction },
        include: {
          user: { select: { id: true, email: true } },
          canonical_property: {
            select: {
              duplicate_group_id: true,
              source_links: {
                select: {
                  is_primary_source: true,
                  source_property: {
                    select: {
                      source_url: true,
                      source_agency: { select: sourceAgencySummarySelect },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      this.prisma.userProperty.count({ where }),
      query.agency_id
        ? this.prisma.sourceAgency.findUnique({
            where: { id: query.agency_id },
            select: sourceAgencySummarySelect,
          })
        : Promise.resolve(null),
    ]);

    const totalPages = unlimited ? 1 : Math.ceil(total / query.limit);

    return {
      data: items.map(({ canonical_property, user, ...item }) =>
        serializePropertyForApi({
          ...item,
          user,
          duplicate_group_id: canonical_property.duplicate_group_id,
          source_agency:
            filteredSourceAgency ??
            resolveSourceAgency(canonical_property.source_links),
          source_url: resolveSourceUrl(canonical_property.source_links),
        }),
      ),
      pagination: {
        page: unlimited ? 1 : query.page,
        limit: query.limit,
        total,
        total_pages: totalPages,
        has_next: unlimited ? false : query.page < totalPages,
        has_prev: unlimited ? false : query.page > 1,
      },
    };
  }

  async adminCount(query: AdminUserPropertyQueryType) {
    const total = await this.prisma.userProperty.count({
      where: this.buildAdminWhere(query),
    });
    return { total };
  }

  async adminFindOne(id: string) {
    const userProperty = await this.prisma.userProperty.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, email: true, role: true } },
        integration_properties: {
          orderBy: { updated_at: 'desc' },
        },
        localized_contents: {
          orderBy: [{ language: 'asc' }, { content_type: 'asc' }],
        },
        canonical_property: {
          include: {
            source_links: {
              include: {
                source_property: {
                  select: {
                    id: true,
                    source_url: true,
                    property_id: true,
                    internal_id: true,
                    raw_title: true,
                    raw_description: true,
                    raw_price: true,
                    raw_location: true,
                    raw_property_type: true,
                    raw_listing_type: true,
                    raw_sqm: true,
                    raw_bedrooms: true,
                    raw_bathrooms: true,
                    last_seen_at: true,
                    status: true,
                    source_agency_id: true,
                    source_agency: {
                      select: { id: true, name: true },
                    },
                  },
                },
              },
            },
            history: {
              orderBy: { created_at: 'desc' },
            },
          },
        },
      },
    });

    if (!userProperty) {
      throw new NotFoundException('User property not found');
    }

    const {
      canonical_property,
      user,
      integration_properties,
      localized_contents,
      ...rest
    } = userProperty;
    const integrationProperty =
      integration_properties.find((row) => row.user_id === userProperty.user_id) ??
      null;

    const sourceAgencyId =
      canonical_property.source_links.find((link) => link.is_primary_source)
        ?.source_property.source_agency_id ??
      canonical_property.source_links[0]?.source_property.source_agency_id ??
      null;
    const tracker = sourceAgencyId
      ? await this.prisma.userTrackedAgency.findUnique({
          where: {
            user_id_source_agency_id: {
              user_id: userProperty.user_id,
              source_agency_id: sourceAgencyId,
            },
          },
          select: {
            id: true,
            integration_link: {
              select: {
                user_integration: {
                  select: { email: true },
                },
              },
            },
          },
        })
      : null;

    const contentConfig = tracker
      ? await this.contentPublishingConfigService.getByTrackerId(tracker.id)
      : null;

    return serializePropertyForApi({
      ...rest,
      user,
      duplicate_group_id: canonical_property.duplicate_group_id,
      source_agency: resolveSourceAgency(canonical_property.source_links),
      source_links: canonical_property.source_links,
      history: canonical_property.history,
      localized_contents: this.resolveLocalizedContentsForDisplay(
        { id: rest.id, title: rest.title, description: rest.description },
        localized_contents,
        contentConfig,
      ),
      integration_email:
        tracker?.integration_link?.user_integration?.email ?? null,
      integration_property: integrationProperty
        ? {
            id: integrationProperty.id,
            user_id: integrationProperty.user_id,
            user_integration_settings_id:
              integrationProperty.user_integration_settings_id,
            user_property_id: integrationProperty.user_property_id,
            images: integrationProperty.images,
            sites: integrationProperty.sites,
            ads: integrationProperty.ads,
            excluded_source_images: integrationProperty.excluded_source_images,
            created_at: integrationProperty.created_at,
            updated_at: integrationProperty.updated_at,
          }
        : null,
    });
  }

  async adminRemove(id: string) {
    const property = await this.prisma.userProperty.findUnique({
      where: { id },
      select: {
        id: true,
        user_id: true,
        duplicate_group_id: true,
        canonical_property: { select: { duplicate_group_id: true } },
      },
    });

    if (!property) {
      throw new NotFoundException('User property not found');
    }

    const groupId =
      property.canonical_property.duplicate_group_id ??
      property.duplicate_group_id;

    await this.prisma.userProperty.delete({ where: { id } });

    if (groupId) {
      await this.clearSingletonUserDuplicateGroups(property.user_id, [
        groupId,
      ]);
    }
  }

  async adminRemoveMany(ids: string[]) {
    const uniqueIds = [...new Set(ids)];
    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        user_id: true,
        duplicate_group_id: true,
        canonical_property: { select: { duplicate_group_id: true } },
      },
    });

    if (properties.length !== uniqueIds.length) {
      throw new NotFoundException('One or more user properties not found');
    }

    await this.prisma.userProperty.deleteMany({
      where: { id: { in: uniqueIds } },
    });

    const groupsByUser = new Map<string, string[]>();
    for (const property of properties) {
      const groupId =
        property.canonical_property.duplicate_group_id ??
        property.duplicate_group_id;
      if (!groupId) continue;
      const groupIds = groupsByUser.get(property.user_id) ?? [];
      groupIds.push(groupId);
      groupsByUser.set(property.user_id, groupIds);
    }

    await Promise.all(
      [...groupsByUser.entries()].map(([userId, groupIds]) =>
        this.clearSingletonUserDuplicateGroups(userId, groupIds),
      ),
    );

    return { deleted: uniqueIds.length };
  }

  async adminTruncateDescriptions(
    ids: string[],
    texts: string[],
    replacement?: string,
  ) {
    const pieces = normalizeTextTruncatePieces(texts);
    if (pieces.length === 0) {
      throw new BadRequestException('Truncate text is required');
    }

    const replaceWith = replacement ?? '';
    const persistPieces = replaceWith.length === 0;

    const uniqueIds = [...new Set(ids)];
    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        user_id: true,
        title: true,
        description: true,
        canonical_property_id: true,
        integration_property_id: true,
      },
    });

    if (properties.length !== uniqueIds.length) {
      throw new NotFoundException('One or more user properties not found');
    }

    const localizedRows = await this.prisma.propertyLocalizedContent.findMany({
      where: { user_property_id: { in: uniqueIds } },
      select: { id: true, user_property_id: true, text: true },
    });

    const propertyUpdates = properties.flatMap((property) => {
      const titleChanged = didTextTruncateChange(
        property.title,
        pieces,
        replaceWith,
      );
      const descriptionChanged = didTextTruncateChange(
        property.description,
        pieces,
        replaceWith,
      );
      if (!titleChanged && !descriptionChanged) {
        return [];
      }

      const nextTitle = titleChanged
        ? (applyTextTruncatePieces(property.title, pieces, replaceWith) ??
          normalizeTruncateText(property.title))
        : property.title;
      const nextDescription = descriptionChanged
        ? applyTextTruncatePieces(property.description, pieces, replaceWith)
        : property.description;

      return [
        {
          id: property.id,
          title: nextTitle,
          description: nextDescription,
        },
      ];
    });

    const localizedUpdates = buildLocalizedTruncateUpdates(
      localizedRows,
      pieces,
      replaceWith,
    );

    const canonicalPropertyIds = [
      ...new Set(properties.map((property) => property.canonical_property_id)),
    ];
    const userIds = [...new Set(properties.map((property) => property.user_id))];

    await this.prisma.$transaction(
      async (tx) => {
        if (propertyUpdates.length > 0) {
          await Promise.all(
            propertyUpdates.map((update) =>
              tx.userProperty.update({
                where: { id: update.id },
                data: {
                  title: update.title,
                  description: update.description,
                },
              }),
            ),
          );
        }

        if (localizedUpdates.length > 0) {
          await Promise.all(
            localizedUpdates.map((update) =>
              tx.propertyLocalizedContent.update({
                where: { id: update.id },
                data: { text: update.text, is_stale: false },
              }),
            ),
          );
        }

        if (!persistPieces) return;

        const links = await tx.propertySourceLink.findMany({
          where: { property_id: { in: canonicalPropertyIds } },
          select: {
            source_property: { select: { source_agency_id: true } },
          },
        });

        const sourceAgencyIds = [
          ...new Set(
            links
              .map((link) => link.source_property.source_agency_id)
              .filter((agencyId): agencyId is string => Boolean(agencyId)),
          ),
        ];

        if (sourceAgencyIds.length === 0) return;

        const trackers = await tx.userTrackedAgency.findMany({
          where: {
            user_id: { in: userIds },
            source_agency_id: { in: sourceAgencyIds },
          },
          select: { id: true, text_truncate_pieces: true },
        });

        const trackerUpdates = trackers.flatMap((tracker) => {
          const nextPieces = normalizeTextTruncatePieces([
            ...tracker.text_truncate_pieces,
            ...pieces,
          ]);
          if (
            nextPieces.length === tracker.text_truncate_pieces.length &&
            nextPieces.every(
              (piece, index) => piece === tracker.text_truncate_pieces[index],
            )
          ) {
            return [];
          }

          return [{ id: tracker.id, text_truncate_pieces: nextPieces }];
        });

        if (trackerUpdates.length === 0) return;

        await Promise.all(
          trackerUpdates.map((update) =>
            tx.userTrackedAgency.update({
              where: { id: update.id },
              data: { text_truncate_pieces: update.text_truncate_pieces },
            }),
          ),
        );
      },
      { timeout: 30_000 },
    );

    const propertyChangedIds = propertyUpdates.map((update) => update.id);
    const localizedChangedIds = [
      ...new Set(localizedUpdates.map((update) => update.user_property_id)),
    ];
    const changedIds = [
      ...new Set([...propertyChangedIds, ...localizedChangedIds]),
    ];
    // Only changed listings that already exist in the CRM are pushed.
    const pushIds = changedIds.filter((id) =>
      properties.some((p) => p.id === id && p.integration_property_id),
    );
    const pushByUser = new Map<string, string[]>();
    for (const property of properties) {
      if (!pushIds.includes(property.id)) continue;
      const list = pushByUser.get(property.user_id) ?? [];
      list.push(property.id);
      pushByUser.set(property.user_id, list);
    }

    let queued = 0;
    for (const [ownerId, ownerIds] of pushByUser) {
      const result =
        await this.cmsSyncOrchestratorService.planAndEnqueueManualPropertyUpdate(
          ownerId,
          ownerIds,
          { skipContentProduction: true },
        );
      queued += result.queued;
    }

    return { updated: changedIds.length, total: uniqueIds.length, queued };
  }

  async adminSplitMany(ids: string[]) {
    const uniqueIds = [...new Set(ids)];
    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        user_id: true,
        duplicate_group_id: true,
        canonical_property_id: true,
        canonical_property: { select: { duplicate_group_id: true } },
      },
    });

    if (properties.length !== uniqueIds.length) {
      throw new NotFoundException('One or more user properties not found');
    }

    const grouped = properties.filter(
      (property) =>
        property.canonical_property.duplicate_group_id ??
        property.duplicate_group_id,
    );

    if (grouped.length === 0) {
      throw new BadRequestException(
        'None of the selected properties are in a duplicate group',
      );
    }

    const userPropertyIds = grouped.map((property) => property.id);
    const canonicalIds = [
      ...new Set(grouped.map((property) => property.canonical_property_id)),
    ];

    await this.prisma.$transaction([
      this.prisma.property.updateMany({
        where: { id: { in: canonicalIds } },
        data: { duplicate_group_id: null },
      }),
      this.prisma.userProperty.updateMany({
        where: {
          OR: [
            { id: { in: userPropertyIds } },
            { canonical_property_id: { in: canonicalIds } },
          ],
        },
        data: { duplicate_group_id: null },
      }),
    ]);

    const groupsByUser = new Map<string, string[]>();
    for (const property of grouped) {
      const groupId =
        property.canonical_property.duplicate_group_id ??
        property.duplicate_group_id;
      if (!groupId) continue;
      const groupIds = groupsByUser.get(property.user_id) ?? [];
      groupIds.push(groupId);
      groupsByUser.set(property.user_id, groupIds);
    }

    await Promise.all(
      [...groupsByUser.entries()].map(([userId, groupIds]) =>
        this.clearSingletonUserDuplicateGroups(userId, groupIds),
      ),
    );

    return { split: grouped.length };
  }

  async adminDedupeGroups(ids: string[]) {
    const uniqueIds = [...new Set(ids)];
    const properties = await this.prisma.userProperty.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        user_id: true,
        duplicate_group_id: true,
        canonical_property: { select: { duplicate_group_id: true } },
      },
    });

    if (properties.length !== uniqueIds.length) {
      throw new NotFoundException('One or more user properties not found');
    }

    const byGroup = new Map<string, string[]>();
    for (const property of properties) {
      const groupId =
        property.canonical_property.duplicate_group_id ??
        property.duplicate_group_id;
      if (!groupId) continue;
      const members = byGroup.get(groupId) ?? [];
      members.push(property.id);
      byGroup.set(groupId, members);
    }

    const keepIds: string[] = [];
    const deleteIds: string[] = [];
    const affectedByUser = new Map<string, string[]>();

    for (const [groupId, members] of byGroup) {
      if (members.length < 2) continue;
      const sorted = [...members].sort();
      keepIds.push(sorted[0]);
      deleteIds.push(...sorted.slice(1));

      for (const id of members) {
        const property = properties.find((item) => item.id === id);
        if (!property) continue;
        const groupIds = affectedByUser.get(property.user_id) ?? [];
        groupIds.push(groupId);
        affectedByUser.set(property.user_id, groupIds);
      }
    }

    if (deleteIds.length === 0) {
      throw new BadRequestException(
        'Select at least two properties from the same duplicate group',
      );
    }

    await this.prisma.userProperty.deleteMany({
      where: { id: { in: deleteIds } },
    });

    await Promise.all(
      [...affectedByUser.entries()].map(([userId, groupIds]) =>
        this.clearSingletonUserDuplicateGroups(userId, groupIds),
      ),
    );

    return { deleted: deleteIds.length, kept: keepIds };
  }
}
