// Writes a script's data changes to the activity log (activity_logs + activity_log_changes) the
// same way the app's ActivityLogInterceptor does for a request: full before/after snapshots,
// computed field diff, redaction. Scripts write with plain Prisma, so without this their changes
// never show up on the admin activity page. Method "SYSTEM", no actor (as translation.failed).

import { ActivityOutcome, Prisma, PrismaClient } from '../../src/generated/prisma';
import { MAX_SNAPSHOT_ENTITIES } from '../../src/modules/activity-logs/constants/activity-log.constants';
import { computeChanges, inferOperation } from '../../src/modules/activity-logs/utils/diff.util';
import { sanitizeForLog } from '../../src/modules/activity-logs/utils/redact.util';

export type ScriptChange = {
  entityType: string;
  entityId: string;
  /** The user whose data this is; entries are grouped per user. */
  userId: string | null;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
};

const toJson = (value: unknown) =>
  value === undefined || value === null
    ? Prisma.JsonNull
    : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue);

/**
 * One activity_logs entry per user and per MAX_SNAPSHOT_ENTITIES changes (the app's own cap),
 * all sharing one request_id so the run can be found as a whole.
 */
export async function recordScriptActivity(
  prisma: PrismaClient,
  params: {
    action: string; // e.g. "user_property.restore_user_edits"
    script: string; // e.g. "scripts/restore-rolled-back-user-edits.ts"
    requestBody?: Record<string, unknown>;
    changes: ScriptChange[];
    startedAt: Date;
    finishedAt: Date;
  },
): Promise<number> {
  const requestId = `script-${params.startedAt.getTime()}`;
  const byUser = new Map<string | null, ScriptChange[]>();
  for (const change of params.changes) {
    if (!byUser.has(change.userId)) byUser.set(change.userId, []);
    byUser.get(change.userId)!.push(change);
  }

  let entries = 0;
  for (const [userId, changes] of byUser) {
    for (let i = 0; i < changes.length; i += MAX_SNAPSHOT_ENTITIES) {
      const chunk = changes.slice(i, i + MAX_SNAPSHOT_ENTITIES);
      await prisma.activityLog.create({
        data: {
          request_id: requestId,
          action: params.action,
          category: params.action.split('.')[0],
          method: 'SYSTEM',
          route: params.script,
          path: params.script,
          status_code: null,
          outcome: ActivityOutcome.SUCCESS,
          duration_ms: params.finishedAt.getTime() - params.startedAt.getTime(),
          actor_id: null,
          actor_email: null,
          actor_role: null,
          effective_user_id: userId,
          is_impersonated: false,
          request_body: toJson(params.requestBody),
          affected_count: chunk.length,
          created_at: params.finishedAt,
          changes: {
            createMany: {
              data: chunk.map((change) => {
                const diff = computeChanges(change.before, change.after);
                return {
                  entity_type: change.entityType,
                  entity_id: change.entityId,
                  operation: inferOperation(change.before, change.after, diff),
                  before: toJson(sanitizeForLog(change.before)),
                  after: toJson(sanitizeForLog(change.after)),
                  changes: toJson(sanitizeForLog(diff)) as Prisma.InputJsonValue,
                  created_at: params.finishedAt,
                };
              }),
            },
          },
        },
      });
      entries++;
    }
  }
  return entries;
}
