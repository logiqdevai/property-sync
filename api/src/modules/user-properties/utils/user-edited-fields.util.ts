import {
  extractEstateWebEnergyClassId,
  extractEstateWebRoadTypeId,
  syncEstateWebFeaturesInCmsFields,
  upsertEstateWebEnergyClassInCmsFields,
  upsertEstateWebRoadTypeInCmsFields,
} from '@/modules/properties/utils/property-cms-field-mapper.util';

// Fields a user edit protects from the next crawl. Plain column names; the crawl
// (mapFromCanonical) writes each of these straight from the agency's listing.
// Deliberately absent: price, price_start, price_web, currency (prices always follow
// the agency), status (listing lifecycle is crawl-driven) and integration_property_id
// (not crawl data).
export const USER_EDITABLE_COLUMNS = [
  'property_id',
  'internal_id',
  'title',
  'description',
  'listing_type',
  'property_type',
  'city',
  'district',
  'address',
  'postal_code',
  'country',
  'latitude',
  'longitude',
  'square_meters',
  'bedrooms',
  'bathrooms',
  'floor',
  'features',
  'construction_year',
  'renovation_year',
  'estateweb_type_id',
  'estateweb_location_id',
  'video_url',
  'distance_airport',
  'distance_port',
  'distance_beach',
] as const;

// Stored inside cms_fields rather than in their own column.
export const USER_EDITABLE_CMS_FIELDS = [
  'estateweb_energy_class_id',
  'estateweb_road_type_id',
] as const;

const EDITABLE_COLUMN_SET = new Set<string>(USER_EDITABLE_COLUMNS);

function comparable(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    // Prisma.Decimal (and anything else with a meaningful toString) vs plain number
    if ('toFixed' in (value as object) && typeof (value as { toString: unknown }).toString === 'function') {
      return String(Number((value as { toString(): string }).toString()));
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'number') return String(Number(value));
  return String(value);
}

/**
 * The fields this edit actually changes, to add to the property's user_edited_fields.
 * `next` is the column data about to be written (after listing_type/scope resolution);
 * `cmsValues` carries the energy class / road type the user sent, if any.
 */
export function detectUserEditedFields(
  existing: Record<string, unknown> & { cms_fields?: unknown },
  next: Record<string, unknown>,
  cmsValues: {
    estateweb_energy_class_id?: number | null;
    estateweb_road_type_id?: number | null;
  },
): string[] {
  const edited: string[] = [];
  for (const key of USER_EDITABLE_COLUMNS) {
    if (next[key] === undefined) continue;
    if (comparable(existing[key]) !== comparable(next[key])) edited.push(key);
  }
  if (
    cmsValues.estateweb_energy_class_id !== undefined &&
    (cmsValues.estateweb_energy_class_id ?? null) !==
      extractEstateWebEnergyClassId(existing.cms_fields)
  ) {
    edited.push('estateweb_energy_class_id');
  }
  if (
    cmsValues.estateweb_road_type_id !== undefined &&
    (cmsValues.estateweb_road_type_id ?? null) !==
      extractEstateWebRoadTypeId(existing.cms_fields)
  ) {
    edited.push('estateweb_road_type_id');
  }
  return edited;
}

export function mergeUserEditedFields(
  current: readonly string[] | null | undefined,
  added: readonly string[],
): string[] {
  return [...new Set([...(current ?? []), ...added])];
}

/**
 * The crawl's fields for an existing user property, with every field the user edited
 * by hand put back to the user's value. cms_fields keeps the agency's entries except
 * the user's features / energy class / road type.
 */
export function applyUserEditedFields<T extends Record<string, unknown>>(
  crawlFields: T,
  existing: Record<string, unknown> & {
    cms_fields?: unknown;
    user_edited_fields?: readonly string[] | null;
  },
): T {
  const edited = new Set(existing.user_edited_fields ?? []);
  if (edited.size === 0) return crawlFields;

  const result: Record<string, unknown> = { ...crawlFields };
  for (const key of edited) {
    if (EDITABLE_COLUMN_SET.has(key) && key in result) {
      result[key] = existing[key];
    }
  }

  const keepsCms =
    edited.has('features') ||
    edited.has('estateweb_energy_class_id') ||
    edited.has('estateweb_road_type_id');
  if (keepsCms) {
    let cms: unknown = result.cms_fields ?? null;
    if (edited.has('features')) {
      cms = syncEstateWebFeaturesInCmsFields(
        cms,
        Array.isArray(existing.features) ? (existing.features as string[]) : [],
        (result.estateweb_type_id as number | null | undefined) ?? null,
      );
    }
    if (edited.has('estateweb_energy_class_id')) {
      cms = upsertEstateWebEnergyClassInCmsFields(
        cms,
        extractEstateWebEnergyClassId(existing.cms_fields),
      );
    }
    if (edited.has('estateweb_road_type_id')) {
      cms = upsertEstateWebRoadTypeInCmsFields(
        cms,
        extractEstateWebRoadTypeId(existing.cms_fields),
      );
    }
    result.cms_fields = cms;
  }

  return result as T;
}
