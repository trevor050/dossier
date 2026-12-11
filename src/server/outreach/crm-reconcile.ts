import { inTransaction, type Db } from '../db.js';
import {
  appendEvent,
  conversation,
  findSend,
  nativeSources,
  patchSend,
  timestamp,
  type State,
  ProspectInputError,
} from './prospect-state.js';
import { stageOutcomes, upsertSends, type ImportResult, type SendRow } from './sends.js';
import type { CrmSendRecord } from './crm.js';

export const attioEnabled = () => process.env.DOSSIER_ATTIO?.trim().toLowerCase() !== 'off';
/** Canonical patches are also used by diff-attio. Attribute clocks are independent. */
export function recordState(r: CrmSendRecord): State {
  const p: State = { email: r.email, wave: r.campaign, external_id: r.externalId };
  const map: Record<string, unknown> = {
    name: r.name,
    title: r.title,
    org: r.org,
    arm: r.arm,
    sender: r.sender,
    stage: r.stage,
    hook: r.hook,
    lead_number: r.leadNumber ?? r.order,
    next_step: r.nextStep,
    waiting_on: r.waitingOn,
    reply_type: r.replyType,
  };
  for (const [k, v] of Object.entries(map)) if (v !== undefined) p[k] = v;
  for (const [k, v] of Object.entries({
    sent_at: r.sent,
    planned_at: r.planned,
    replied_at: r.repliedAt,
    touch_2_due: r.touch2Due,
  }))
    if (v !== undefined) p[k] = timestamp(v);
  Object.assign(p, stageOutcomes(r.stage));
  return p;
}
const comparable = (key: string, value: unknown) =>
  key.endsWith('_at') || key === 'touch_2_due'
    ? timestamp(value)
    : key === 'stage'
      ? String(value ?? '')
          .toLowerCase()
          .replace(/\(.*?\)/g, '')
          .replace(/[^a-z0-9]/g, '')
      : (value ?? null);
export const sameField = (key: string, a: unknown, b: unknown) =>
  JSON.stringify(comparable(key, a)) === JSON.stringify(comparable(key, b));
export async function nativeClocks(db: Db, siteId: string, sendId: number): Promise<Map<string, number>> {
  const { rows } = await db.query<{ field: string; at: Date | string }>(
    `SELECT field,MAX(e.at) AS at FROM prospect_events e CROSS JOIN LATERAL jsonb_object_keys(e.value) field
 WHERE site_id=$1 AND send_id=$2 AND source=ANY($3::text[]) GROUP BY field`,
    [siteId, sendId, nativeSources],
  );
  return new Map(rows.map((r) => [r.field, new Date(r.at).getTime()]));
}
export type DriftRow = {
  send_id: number;
  external_id: string;
  fields: string[];
  differences: Record<string, { dossier: unknown; attio: unknown }>;
};
export async function diffAttio(db: Db, siteId: string, records: CrmSendRecord[]) {
  const rows: DriftRow[] = [];
  let missing = 0;
  for (const r of records) {
    const row =
      (await findSend(db, siteId, { external_id: r.externalId })) ??
      (await findSend(db, siteId, { email: r.email, wave: r.campaign }));
    if (!row) {
      missing++;
      continue;
    }
    const differences: DriftRow['differences'] = {};
    for (const [k, v] of Object.entries(recordState(r)))
      if (!sameField(k, row[k], v)) differences[k] = { dossier: row[k] ?? null, attio: v };
    if (Object.keys(differences).length)
      rows.push({ send_id: Number(row.id), external_id: r.externalId, fields: Object.keys(differences), differences });
  }
  return { entries: records.length, missing, differing: rows.length, rows };
}
async function candidate(db: Db, siteId: string, r: CrmSendRecord, lock = false) {
  const exact = await findSend(db, siteId, { external_id: r.externalId }, lock);
  if (exact) return exact;
  try {
    const row = await findSend(db, siteId, { email: r.email, wave: r.campaign }, lock);
    return row?.external_id && row.external_id !== r.externalId ? undefined : row;
  } catch (e) {
    if (e instanceof ProspectInputError && e.status === 409) return undefined;
    throw e;
  }
}
/** Legacy manifest adoption stays in upsertSends. Protected native fields are restored before
 * commit, including stage-derived flags and waiting clocks, so no reader sees the stale state. */
export async function reconcileAttio(
  db: Db,
  siteId: string,
  source: string,
  records: CrmSendRecord[],
  links: 'mint' | 'existing' = 'existing',
  onDrift?: (row: Omit<DriftRow, 'differences'>) => void,
): Promise<ImportResult> {
  const total: ImportResult = {
    rows: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    adopted: 0,
    skipped: [],
    warnings: [],
    campaigns: [],
    links: [],
  };
  for (const [index, r] of records.entries()) {
    const out = await inTransaction(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`prospect:${siteId}`]);
      if (!r.email)
        return {
          result: await upsertSends(tx, siteId, source, [{ ...r, line: index + 1 }], { outcomes: 'sticky', links }),
          drift: null,
        };
      const before = await candidate(tx, siteId, r, true);
      const clocks = before ? await nativeClocks(tx, siteId, Number(before.id)) : new Map<string, number>();
      const sourcePatch = recordState(r),
        protectedFields: string[] = [];
      for (const [k, nativeAt] of clocks) {
        const remoteAt = Date.parse(r.fieldTimes?.[k] ?? '');
        if (!Number.isFinite(remoteAt) || nativeAt >= remoteAt) protectedFields.push(k);
      }
      if (protectedFields.includes('stage'))
        for (const k of Object.keys(stageOutcomes(r.stage))) if (!protectedFields.includes(k)) protectedFields.push(k);
      // Native stage ownership covers its implied outcome flags; other flags remain sticky.
      const result = await upsertSends(
        tx,
        siteId,
        before?.external_id === r.externalId ? String(before.manifest) : source,
        [{ ...r, line: index + 1 }],
        { outcomes: 'sticky', links },
      );
      const row = await candidate(tx, siteId, r, true);
      if (!row) return { result, drift: null };
      const patch: State = {};
      for (const k of ['lead_number', 'touch_2_due']) if (k in sourcePatch) patch[k] = sourcePatch[k];
      const driftFields: string[] = [];
      if (before) {
        for (const k of protectedFields) {
          if (k in sourcePatch && !sameField(k, before[k], sourcePatch[k])) driftFields.push(k);
          if (k === 'wave') patch.campaign_id = before.campaign_id;
          else if (k in before) patch[k] = before[k];
          if (k === 'lead_number') patch.send_order = before.send_order;
          if (k === 'waiting_on') for (const f of ['waiting_period_at', 'waiting_task_epoch']) patch[f] = before[f];
          if (k === 'next_step') patch.next_step_updated_at = before.next_step_updated_at;
        }
        // The connector owns its comments; native notes and imported full notes remain in the projection.
        const notes = new Map<string, unknown>();
        for (const n of [
          ...((row.crm_notes as SendRow['crm_notes']) ?? []),
          ...((before.crm_notes as SendRow['crm_notes']) ?? []).filter((n) => n.id.startsWith('event:')),
        ])
          notes.set(n.source_id ?? n.id, n);
        patch.crm_notes = [...notes.values()]
          .sort((a: any, b: any) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
          .slice(-50);
      }
      const current = { ...row, ...patch };
      // Historical erroneous cold instructions are retained in the event payload, never live state.
      if (!conversation(current)) {
        patch.next_step = null;
        patch.waiting_on = null;
        patch.waiting_period_at = null;
      }
      await patchSend(tx, siteId, Number(row.id), patch);
      for (const note of r.crmNotes ?? []) {
        if (!note.text) continue;
        const parsed = Date.parse(note.at ?? '');
        await appendEvent(
          tx,
          siteId,
          Number(row.id),
          { actor: note.author || 'Attio sync', source: 'attio-import' },
          'note',
          Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString(),
          { source_id: note.id },
          note.text,
          `attio-comment:${row.id}:${note.id}`,
        );
      }

      const after = { ...row, ...patch },
        changes: State = {};
      for (const [k, v] of Object.entries(sourcePatch))
        if (!protectedFields.includes(k) && (!before || !sameField(k, before[k], after[k]))) changes[k] = v;
      if (Object.keys(changes).length || r.importHistory)
        await appendEvent(
          tx,
          siteId,
          Number(row.id),
          { actor: r.importActor ?? 'Attio sync', source: 'attio-import' },
          'import',
          r.importAt ??
            Object.values(r.fieldTimes ?? {})
              .filter((x): x is string => !!x && Number.isFinite(Date.parse(x)))
              .sort((a, b) => Date.parse(a) - Date.parse(b))
              .at(-1) ??
            new Date().toISOString(),
          { ...changes, ...(r.importHistory ? { snapshot: r.importHistory } : {}) },
          null,
          r.importKey ?? null,
        );
      return {
        result,
        drift: driftFields.length ? { send_id: Number(row.id), external_id: r.externalId, fields: driftFields } : null,
      };
    });
    for (const k of ['rows', 'created', 'updated', 'unchanged'] as const) total[k] += out.result[k];
    total.adopted = (total.adopted ?? 0) + (out.result.adopted ?? 0);
    total.skipped.push(...out.result.skipped);
    total.warnings.push(...out.result.warnings);
    total.links.push(...out.result.links);
    total.campaigns = [...new Set([...total.campaigns, ...out.result.campaigns])];
    if (out.drift) onDrift?.(out.drift);
  }
  return total;
}
