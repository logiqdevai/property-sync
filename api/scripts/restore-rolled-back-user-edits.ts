// Restores user edits that a crawl rolled back to the agency's data, from the activity log, and
// marks every deliberate user edit as protected (user_properties.user_edited_fields) so the crawl
// keeps it from now on. Background: until 2026-12-15 a crawl that found a changed listing copied
// the agency's data over the user's own edits (AGENT-LOG.md, "user edits survive re-crawls").
//
// For every user property it takes the user's LATEST saved value per field
// (activity_logs action "user_property.update"), then:
//   - value still in place            -> only protected
//   - value replaced by a later crawl -> restored + protected; pending_crm_update set when the
//                                        property is linked to the CRM, so the user pushes it
// Skipped on purpose:
//   - title / description (not restored for now; not protected either), prices, currency, status
//     (always follow the agency)
//   - features the user did not really change: the edit form shows features as the EstateWeb names
//     from cms_fields and saves them back, so any save turned English source names into Greek ones.
//     A features save only counts when the saved set differs from what the form showed.
//   - a location the user later re-resolved with the bulk "resolve locations" action
//   - a value that changed without a crawl after the edit (unknown cause; listed, left alone)
//
// USAGE (from api/; .env.staging is the live DB):
//   npx dotenv -e .env.staging -- node -r tsconfig-paths/register -r ts-node/register scripts/restore-rolled-back-user-edits.ts [--apply] [--report=<csv path>]
// Without --apply nothing is written. With --apply every changed property is also written to the
// activity log (action user_property.restore_user_edits, method SYSTEM, full before/after).

import { promises as fs } from 'fs';
import { PrismaClient, Prisma } from '../src/generated/prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  extractEstateWebEnergyClassId,
  extractEstateWebFeatureNames,
  extractEstateWebRoadTypeId,
  syncEstateWebFeaturesInCmsFields,
  upsertEstateWebEnergyClassInCmsFields,
  upsertEstateWebRoadTypeInCmsFields,
} from '../src/modules/properties/utils/property-cms-field-mapper.util';
import {
  USER_EDITABLE_COLUMNS,
  mergeUserEditedFields,
} from '../src/modules/user-properties/utils/user-edited-fields.util';
import { recordScriptActivity, ScriptChange } from './lib/script-activity-log';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL as string });
const prisma = new PrismaClient({ adapter });

const APPLY = process.argv.includes('--apply');
const REPORT = process.argv
  .slice(2)
  .find((a) => a.startsWith('--report='))
  ?.slice('--report='.length);

const SKIPPED_COLUMNS = new Set(['title', 'description', 'features']);
const COLUMN_FIELDS = USER_EDITABLE_COLUMNS.filter((f) => !SKIPPED_COLUMNS.has(f));
type Field = string; // a column name, 'features', 'estateweb_energy_class_id' or 'estateweb_road_type_id'

type Edit = { field: Field; value: unknown; at: Date; deliberate: boolean };
type Change = { path: string; from: unknown; to: unknown };

function comparable(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (value instanceof Prisma.Decimal) return String(Number(value.toString()));
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'number') return String(value);
  const asNumber = Number(value);
  if (String(value).trim() !== '' && !Number.isNaN(asNumber) && typeof value !== 'boolean') {
    return String(asNumber);
  }
  return String(value).trim();
}

const featureSet = (names: unknown): string =>
  JSON.stringify(
    [...new Set((Array.isArray(names) ? names : []).map((n) => String(n).trim()))].sort(),
  );

// What the edit form shows as features: EstateWeb names from cms_fields, else the raw column.
const shownFeatures = (row: { cms_fields?: unknown; features?: unknown } | null) =>
  row && Array.isArray(row.cms_fields)
    ? extractEstateWebFeatureNames(row.cms_fields)
    : Array.isArray(row?.features)
      ? (row!.features as string[])
      : [];

const csv = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;

async function main() {
  const startedAt = new Date();
  const logged: ScriptChange[] = [];
  const rows = await prisma.$queryRaw<
    { entity_id: string; created_at: Date; changes: Change[]; before: Record<string, unknown> | null }[]
  >`
    select ch.entity_id, l.created_at, ch.changes, ch.before
    from activity_logs l
    join activity_log_changes ch on ch.activity_log_id = l.id
    where l.action = 'user_property.update' and l.outcome = 'SUCCESS'
      and ch.entity_type = 'UserProperty' and ch.operation = 'UPDATE'
    order by l.created_at asc`;

  // Latest edit per (user property, field).
  const latest = new Map<string, Map<Field, Edit>>();
  const put = (id: string, edit: Edit) => {
    if (!latest.has(id)) latest.set(id, new Map());
    latest.get(id)!.set(edit.field, edit);
  };
  for (const row of rows) {
    const changes = Array.isArray(row.changes) ? row.changes : [];
    for (const change of changes) {
      if ((COLUMN_FIELDS as readonly string[]).includes(change.path)) {
        put(row.entity_id, { field: change.path, value: change.to, at: row.created_at, deliberate: true });
      } else if (change.path === 'features') {
        const shown = row.before
          ? shownFeatures(row.before)
          : Array.isArray(change.from)
            ? (change.from as string[])
            : [];
        put(row.entity_id, {
          field: 'features',
          value: Array.isArray(change.to) ? change.to : [],
          at: row.created_at,
          deliberate: featureSet(change.to) !== featureSet(shown),
        });
      } else if (change.path === 'cms_fields') {
        for (const [field, extract] of [
          ['estateweb_energy_class_id', extractEstateWebEnergyClassId],
          ['estateweb_road_type_id', extractEstateWebRoadTypeId],
        ] as const) {
          const before = extract(change.from);
          const after = extract(change.to);
          if (before !== after) {
            put(row.entity_id, { field, value: after, at: row.created_at, deliberate: true });
          }
        }
      }
    }
  }

  // Bulk "resolve locations" runs by the user after their own location pick win.
  const resolveRuns = await prisma.$queryRaw<{ created_at: Date; body: { ids?: string[] } | null }[]>`
    select created_at, request_body as body from activity_logs
    where action = 'user_property.resolve_estateweb_locations' and outcome = 'SUCCESS'`;
  const reResolvedAfter = (id: string, at: Date) =>
    resolveRuns.some((r) => r.created_at > at && (r.body?.ids ?? []).includes(id));

  const ids = [...latest.keys()];
  const props = await prisma.userProperty.findMany({
    where: { id: { in: ids } },
    include: { user: { select: { email: true } } },
  });
  const agencyByCanonical = new Map(
    (
      await prisma.propertySourceLink.findMany({
        where: { property_id: { in: props.map((p) => p.canonical_property_id) } },
        select: { property_id: true, source_property: { select: { source_agency: { select: { name: true } } } } },
      })
    ).map((l) => [l.property_id, l.source_property.source_agency.name]),
  );

  const report: string[] = [
    ['action', 'user', 'agency', 'user_property_id', 'property_code', 'field', 'edited_at', 'user_value', 'current_value', 'note'].join(','),
  ];
  const counts = {
    properties_restored: 0,
    fields_restored: 0,
    properties_protected_only: 0,
    fields_protected: 0,
    features_not_deliberate: 0,
    skipped_no_crawl_after_edit: 0,
    skipped_location_re_resolved: 0,
    restored_by_field: {} as Record<string, number>,
  };

  for (const up of props) {
    const edits = latest.get(up.id)!;
    const agency = agencyByCanonical.get(up.canonical_property_id) ?? '';
    const line = (action: string, e: Edit, current: unknown, note = '') =>
      report.push(
        [action, up.user.email, agency, up.id, up.property_id, e.field, e.at.toISOString(), comparable(e.value), comparable(current), note]
          .map(csv)
          .join(','),
      );

    const protect: Field[] = [];
    const restore = new Map<Field, unknown>();
    const currentCmsEnergy = extractEstateWebEnergyClassId(up.cms_fields);
    const currentCmsRoad = extractEstateWebRoadTypeId(up.cms_fields);

    for (const e of edits.values()) {
      if (e.field === 'features' && !e.deliberate) {
        counts.features_not_deliberate++;
        continue;
      }
      const current =
        e.field === 'features'
          ? shownFeatures(up)
          : e.field === 'estateweb_energy_class_id'
            ? currentCmsEnergy
            : e.field === 'estateweb_road_type_id'
              ? currentCmsRoad
              : (up as unknown as Record<string, unknown>)[e.field];
      const same =
        e.field === 'features'
          ? featureSet(current) === featureSet(e.value)
          : comparable(current) === comparable(e.value);

      if (same) {
        protect.push(e.field);
        continue;
      }
      if (!up.last_synced_at || up.last_synced_at <= e.at) {
        counts.skipped_no_crawl_after_edit++;
        line('skipped', e, current, 'changed without a crawl after the edit');
        continue;
      }
      if (e.field === 'estateweb_location_id' && reResolvedAfter(up.id, e.at)) {
        counts.skipped_location_re_resolved++;
        line('skipped', e, current, 'user re-resolved locations afterwards');
        continue;
      }
      restore.set(e.field, e.value);
      protect.push(e.field);
      line('restore', e, current);
    }

    if (protect.length === 0) continue;
    const userEditedFields = mergeUserEditedFields(up.user_edited_fields, protect);
    const data: Prisma.UserPropertyUpdateInput = { user_edited_fields: userEditedFields };

    if (restore.size > 0) {
      for (const [field, value] of restore) {
        if ((COLUMN_FIELDS as readonly string[]).includes(field)) {
          (data as Record<string, unknown>)[field] = value;
        }
      }
      let cms: unknown = up.cms_fields ?? null;
      let cmsChanged = false;
      if (restore.has('features')) {
        const features = restore.get('features') as string[];
        data.features = features as Prisma.InputJsonValue;
        const typeId = (restore.get('estateweb_type_id') as number | null | undefined) ?? up.estateweb_type_id;
        cms = syncEstateWebFeaturesInCmsFields(cms, features, typeId);
        cmsChanged = true;
      }
      if (restore.has('estateweb_energy_class_id')) {
        cms = upsertEstateWebEnergyClassInCmsFields(cms, restore.get('estateweb_energy_class_id') as number | null);
        cmsChanged = true;
      }
      if (restore.has('estateweb_road_type_id')) {
        cms = upsertEstateWebRoadTypeInCmsFields(cms, restore.get('estateweb_road_type_id') as number | null);
        cmsChanged = true;
      }
      if (cmsChanged) data.cms_fields = cms as Prisma.InputJsonValue;
      data.is_modified = true;
      if (up.integration_property_id) data.pending_crm_update = true;

      counts.properties_restored++;
      counts.fields_restored += restore.size;
      for (const f of restore.keys()) counts.restored_by_field[f] = (counts.restored_by_field[f] ?? 0) + 1;
    } else if (comparable(userEditedFields) === comparable(up.user_edited_fields)) {
      continue; // already protected, nothing to do
    } else {
      counts.properties_protected_only++;
    }
    counts.fields_protected += protect.length;

    if (APPLY) {
      const after = await prisma.userProperty.update({ where: { id: up.id }, data });
      const { user: _user, ...before } = up;
      logged.push({
        entityType: 'UserProperty',
        entityId: up.id,
        userId: up.user_id,
        before,
        after,
      });
    }
  }

  if (APPLY && logged.length > 0) {
    const entries = await recordScriptActivity(prisma, {
      action: 'user_property.restore_user_edits',
      script: 'scripts/restore-rolled-back-user-edits.ts',
      requestBody: {
        note: 'Restored user edits that a crawl rolled back; marked deliberate edits protected (user_edited_fields)',
        properties_restored: counts.properties_restored,
        properties_protected_only: counts.properties_protected_only,
      },
      changes: logged,
      startedAt,
      finishedAt: new Date(),
    });
    console.log(`activity log: ${entries} entr${entries === 1 ? 'y' : 'ies'} for ${logged.length} properties`);
  }

  console.log(JSON.stringify({ mode: APPLY ? 'APPLIED' : 'DRY RUN', ...counts }, null, 2));
  if (REPORT) {
    await fs.writeFile(REPORT, '﻿' + report.join('\n'));
    console.log(`report: ${REPORT}`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
