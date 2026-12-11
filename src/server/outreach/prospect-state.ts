/** All native CRM writes share this transaction boundary. Values in the audit log are field patches,
 * so ownership is per field, not per row. Source and actor come from the caller's trusted context. */
import { inTransaction, type Db } from '../db.js';
import type { Site } from '../sites.js';
import { invalidateOutreach } from './model.js';
import { STAGE_OUTCOMES, stageOutcomes, upsertSends, type SendRow } from './sends.js';
import { normalizeWaitingOn, waitingFields } from './waiting.js';

export type CrmSource = 'cli' | 'api' | 'm365' | 'attio-import';
export type CrmContext = { actor: string; source: CrmSource };
export class ProspectInputError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
export const nativeSources = ['cli', 'api', 'm365'];
export type State = Record<string, unknown>;
const TEXT: Record<string, number> = {
  email: 320,
  wave: 120,
  name: 240,
  title: 240,
  org: 240,
  arm: 120,
  sender: 320,
  stage: 60,
  next_step: 4000,
  lead_number: 120,
  hook: 4000,
  external_id: 240,
  reply_type: 120,
};
const DATES = ['sent_at', 'planned_at', 'replied_at', 'touch_2_due'];
const FLAGS = ['replied', 'door1', 'door2', 'call_booked', 'bounced', 'opted_out', 'excluded'];
const FIELDS = new Set([...Object.keys(TEXT), ...DATES, ...FLAGS, 'waiting_on']);
const stageKey = (s: unknown) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/[^a-z0-9]/g, '');
export const conversation = (row: State) =>
  !!(
    row.replied ||
    row.door1 ||
    row.door2 ||
    row.call_booked ||
    row.replied_at ||
    stageOutcomes(String(row.stage ?? '')).replied
  );
export const timestamp = (v: unknown) =>
  v instanceof Date ? v.toISOString() : v == null ? null : new Date(String(v)).toISOString();
export function eventTime(value: unknown = undefined): string {
  const d = value === undefined ? new Date() : new Date(String(value));
  if (!Number.isFinite(d.getTime())) throw new ProspectInputError('at must be an ISO timestamp');
  if (d.getTime() > Date.now() + 60_000) throw new ProspectInputError('at cannot be in the future');
  return d.toISOString();
}
export function validatePatch(body: State): State {
  const patch: State = {};
  for (const [key, value] of Object.entries(body)) {
    if (!FIELDS.has(key)) {
      if (!['send_id', 'id', 'at', 'text', 'request_id'].includes(key))
        throw new ProspectInputError(`Unknown field: ${key}`);
      continue;
    }
    if (key === 'waiting_on') {
      if (value !== null && !normalizeWaitingOn(value))
        throw new ProspectInputError('waiting_on must be Us, Prospect, Nobody, or null');
      patch[key] = normalizeWaitingOn(value);
    } else if (FLAGS.includes(key)) {
      if (typeof value !== 'boolean') throw new ProspectInputError(`${key} must be boolean`);
      patch[key] = value;
    } else if (DATES.includes(key)) {
      if (value === null) patch[key] = null;
      else {
        const d = new Date(String(value));
        if (!Number.isFinite(d.getTime())) throw new ProspectInputError(`${key} must be an ISO timestamp or null`);
        patch[key] = d.toISOString();
      }
    } else {
      if (value === null && ['next_step', 'external_id'].includes(key)) {
        patch[key] = null;
        continue;
      }
      if (typeof value !== 'string' || value.length > TEXT[key]!)
        throw new ProspectInputError(`${key} must be text (max ${TEXT[key]})`);
      patch[key] = value.trim();
    }
  }
  if ('email' in patch) {
    patch.email = String(patch.email).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(patch.email))) throw new ProspectInputError('email is invalid');
  }
  if ('wave' in patch && !patch.wave) throw new ProspectInputError('wave is required');
  if ('external_id' in patch && !patch.external_id)
    throw new ProspectInputError('external_id must be nonempty when supplied');
  if ('stage' in patch && !Object.hasOwn(STAGE_OUTCOMES, stageKey(patch.stage)))
    throw new ProspectInputError(`Unknown stage. Allowed: ${Object.keys(STAGE_OUTCOMES).join(', ')}`);
  return patch;
}
/** Lookup is site-scoped even for a globally unique send id. Lock identity before creating rows. */
export async function findSend(db: Db, siteId: string, selector: State, lock = false): Promise<State | undefined> {
  const id = selector.send_id ?? selector.id;
  if (id !== undefined && (!Number.isSafeInteger(Number(id)) || Number(id) <= 0))
    throw new ProspectInputError('send_id must be a positive integer');
  if (id === undefined && !selector.external_id && (!selector.email || !selector.wave))
    throw new ProspectInputError('Provide send_id, external_id, or email + wave');
  const { rows } = await db.query(
    `SELECT s.*,c.name AS wave FROM sends s LEFT JOIN campaigns c ON c.id=s.campaign_id AND c.site_id=s.site_id
 WHERE s.site_id=$1 AND s.superseded_by IS NULL AND ${id !== undefined ? 's.id=$2' : selector.external_id ? 's.external_id=$2' : 'lower(s.email)=lower($2) AND lower(c.name)=lower($3)'}
 ORDER BY s.id LIMIT 2 ${lock ? 'FOR UPDATE OF s' : ''}`,
    [
      siteId,
      ...(id !== undefined
        ? [Number(id)]
        : selector.external_id
          ? [selector.external_id]
          : [selector.email, selector.wave]),
    ],
  );
  if (rows.length > 1) throw new ProspectInputError('Multiple sends match; use send_id or external_id', 409);
  return rows[0];
}
export async function appendEvent(
  db: Db,
  siteId: string,
  sendId: number | null,
  context: CrmContext,
  kind: string,
  at: string,
  value: State = {},
  text: string | null = null,
  key: string | null = null,
  personKey: string | null = null,
): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO prospect_events(site_id,send_id,at,actor,kind,value,text,source,dedupe_key,person_key)
 VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10) ON CONFLICT(site_id,dedupe_key) DO NOTHING RETURNING id`,
    [siteId, sendId, at, context.actor, kind, JSON.stringify(value), text, context.source, key, personKey],
  );
  return rows[0] ? String(rows[0].id) : null;
}
export async function patchSend(db: Db, siteId: string, id: number, patch: State): Promise<void> {
  const entries = Object.entries(patch);
  if (!entries.length) return;
  // Column names are an internal allowlist. Never interpolate an unvalidated body key.
  const allowed = new Set([
    ...FIELDS,
    'campaign_id',
    'send_order',
    'next_step_updated_at',
    'waiting_period_at',
    'waiting_task_epoch',
    'crm_notes',
    'native_updated_at',
  ]);
  if (entries.some(([k]) => !allowed.has(k) || k === 'wave')) throw new Error('Invalid internal prospect field');
  await db.query(
    `UPDATE sends SET ${entries.map(([k], i) => `${k}=$${i + 3}${k === 'crm_notes' ? '::jsonb' : ''}`).join(',')},updated_at=NOW() WHERE site_id=$1 AND id=$2`,
    [siteId, id, ...entries.map(([k, v]) => (k === 'crm_notes' ? JSON.stringify(v) : v))],
  );
}
export async function addNote(
  db: Db,
  siteId: string,
  row: State,
  context: CrmContext,
  text: string,
  at: string,
  key: string | null = null,
  sourceId: string | null = null,
): Promise<string | null> {
  const id = await appendEvent(
    db,
    siteId,
    Number(row.id),
    context,
    'note',
    at,
    sourceId ? { source_id: sourceId } : {},
    text,
    key,
  );
  if (!id) return null;
  const notes = Array.isArray(row.crm_notes) ? row.crm_notes : [];
  const merged = [
    ...notes,
    {
      id: sourceId ?? `event:${id}`,
      ...(sourceId ? { source_id: sourceId } : {}),
      at,
      author: context.actor,
      text: text.slice(0, 2000),
      resolved: false,
    },
  ]
    .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')) || String(a.id).localeCompare(String(b.id)))
    .slice(-50);
  await patchSend(db, siteId, Number(row.id), { crm_notes: merged });
  row.crm_notes = merged;
  return id;
}
/** Native commands may update a send from any historical source without changing its tracking code. */
export async function writeProspect(
  db: Db,
  site: Site,
  command: 'upsert' | 'set' | 'note',
  body: State,
  context: CrmContext,
) {
  const at = eventTime(body.at),
    patch = command === 'note' ? {} : validatePatch(body);
  if (command === 'note' && (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 16000))
    throw new ProspectInputError('text is required (max 16000 characters)');
  if (!context.actor.trim() || context.actor.length > 240)
    throw new ProspectInputError('actor is required (max 240 characters)');
  const result = await inTransaction(db, async (tx) => {
    // All writers, including imports, take this site-local lock, then lock the selected row.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`prospect:${site.id}`]);
    let row = await findSend(tx, site.id, body, true),
      created = false;
    if (!row && body.send_id === undefined && body.id === undefined && body.external_id && body.email && body.wave)
      row = await findSend(tx, site.id, { email: body.email, wave: body.wave }, true);
    if (row && 'external_id' in patch && row.external_id && patch.external_id !== row.external_id)
      throw new ProspectInputError('This send already has a different external_id', 409);
    if (!row) {
      if (command !== 'upsert') throw new ProspectInputError('Prospect not found', 404);
      if (!patch.email || !patch.wave) throw new ProspectInputError('email and wave are required for a new prospect');
      // Validate before any insert; a failed convention check must leave no new campaign/send.
      if (
        ('next_step' in patch || 'waiting_on' in patch) &&
        !conversation({ ...patch, ...stageOutcomes(String(patch.stage ?? '')) })
      )
        throw new ProspectInputError('next_step/waiting_on require a reply or live conversation');
      await upsertSends(
        tx,
        site.id,
        'native',
        [
          {
            email: String(patch.email),
            campaign: String(patch.wave),
            externalId: patch.external_id as string | undefined,
          },
        ],
        { outcomes: 'sticky', links: 'existing' },
      );
      row = await findSend(tx, site.id, body, true);
      if (!row) throw new Error('Prospect create failed');
      created = true;
    }
    if (command === 'note') {
      const key =
        typeof body.request_id === 'string' ? `native-note:${context.source}:${row.id}:${body.request_id}` : null;
      const id = await addNote(tx, site.id, row, context, String(body.text).trim(), at, key);
      if (id) await patchSend(tx, site.id, Number(row.id), { native_updated_at: new Date().toISOString() });
      return {
        ok: true,
        send_id: Number(row.id),
        created: false,
        changed_fields: id ? ['note'] : [],
        event_ids: id ? [id] : [],
      };
    }
    if (
      ('email' in patch || 'wave' in patch) &&
      ((patch.email !== undefined && patch.email !== row.email) ||
        (patch.wave !== undefined && patch.wave !== row.wave))
    ) {
      const { rows: others } = await tx.query(
        `SELECT s.id FROM sends s JOIN campaigns c ON c.id=s.campaign_id AND c.site_id=s.site_id
        WHERE s.site_id=$1 AND s.superseded_by IS NULL AND s.id<>$2 AND lower(s.email)=lower($3) AND lower(c.name)=lower($4) LIMIT 1`,
        [site.id, row.id, patch.email ?? row.email, patch.wave ?? row.wave],
      );
      if (others.length) throw new ProspectInputError('Another prospect already uses this email + wave', 409);
    }
    // Historical flags stay sticky unless explicitly corrected; a stage implies its matching flags.
    const wanted: State = { ...patch, ...stageOutcomes(patch.stage as string | undefined) };
    for (const k of FLAGS) if (k in patch) wanted[k] = patch[k];
    const final = { ...row, ...wanted };
    if (('next_step' in patch || 'waiting_on' in patch) && !conversation(final))
      throw new ProspectInputError('next_step/waiting_on require a reply or live conversation');
    if (!conversation(final)) {
      wanted.next_step = null;
      wanted.waiting_on = null;
    }
    const changes: State = {};
    for (const [k, v] of Object.entries(wanted)) {
      const previous = DATES.includes(k) ? timestamp(row[k]) : (row[k] ?? null);
      if (JSON.stringify(previous) !== JSON.stringify(v)) changes[k] = v;
    }
    const ids: string[] = [];
    const audited = command === 'set' ? wanted : changes;
    if (created || Object.keys(audited).length) {
      // Import is the initial native baseline; subsequent edits are field-specific events.
      const groups = new Map<string, State>();
      for (const [k, v] of Object.entries(created ? patch : audited)) {
        const kind = created
          ? 'import'
          : k === 'stage'
            ? 'stage'
            : k === 'next_step' || k === 'waiting_on'
              ? k
              : k === 'sent_at'
                ? 'sent'
                : k === 'bounced'
                  ? 'bounce'
                  : FLAGS.includes(k) || k === 'replied_at'
                    ? 'reply'
                    : 'import';
        groups.set(kind, { ...groups.get(kind), [k]: v });
      }
      // Stage-derived flags participate in ownership even on the initial baseline.
      if (created) groups.set('import', { ...patch, ...changes });
      for (const [k, v] of groups) {
        const id = await appendEvent(tx, site.id, Number(row.id), context, k, at, v);
        if (id) ids.push(id);
      }
      const sqlPatch:State = { ...changes, native_updated_at: new Date().toISOString() };
      if ('wave' in sqlPatch) {
        const { rows } = await tx.query<{ id: number }>(
          `INSERT INTO campaigns(site_id,name) VALUES($1,$2) ON CONFLICT(site_id,name) DO UPDATE SET name=EXCLUDED.name RETURNING id`,
          [site.id, sqlPatch.wave],
        );
        sqlPatch.campaign_id = rows[0]!.id;
        delete sqlPatch.wave;
      }
      if ('lead_number' in changes) sqlPatch.send_order = changes.lead_number;
      if ('next_step' in changes || 'waiting_on' in changes)
        Object.assign(
          sqlPatch,
          waitingFields(
            {
              nextStep: changes.next_step as string | null | undefined,
              waitingOn: changes.waiting_on as SendRow['waiting_on'],
              nextStepUpdatedAt: new Date(at),
              waitingOnUpdatedAt: 'waiting_on' in changes ? new Date(at) : undefined,
            },
            row,
            site.settings.outreach_wait_business_days ?? 5,
            site.settings.timezone ?? 'UTC',
            new Date(at),
          ),
        );
      await patchSend(tx, site.id, Number(row.id), sqlPatch);
    }
    return { ok: true, send_id: Number(row.id), created, changed_fields: Object.keys(changes), event_ids: ids };
  });
  invalidateOutreach(db, site.id);
  return result;
}
