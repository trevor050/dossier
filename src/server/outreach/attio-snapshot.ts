import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { inTransaction, type Db } from '../db.js';
import { getSite } from '../sites.js';
import {
  mapEntry,
  threadNotes,
  type AttioEntry,
  type AttioRecord,
  type AttioMember,
  type AttioThread,
} from './attio.js';
import { reconcileAttio } from './crm-reconcile.js';
import { addNote, appendEvent, findSend, ProspectInputError, type State } from './prospect-state.js';
import { invalidateOutreach } from './model.js';

type Note = {
  id: { note_id: string };
  parent_object: string;
  parent_record_id: string;
  created_at: string;
  created_by_actor?: { type?: string; id?: string };
  title?: string;
  content_plaintext?: string;
};
type Thread = AttioThread & { _on: { list_entry?: string; people?: string; companies?: string } };
async function file(dir: string, name: string): Promise<unknown> {
  const path = join(dir, `${name}.json`);
  if ((await stat(path)).size > 128 * 1024 * 1024) throw new ProspectInputError(`${name}.json exceeds 128 MB`);
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    throw new ProspectInputError(`${name}.json is invalid JSON`);
  }
}
async function array<T>(dir: string, name: string): Promise<T[]> {
  const data = await file(dir, name);
  if (!Array.isArray(data) || data.length > 100_000)
    throw new ProspectInputError(`${name}.json must be an array with at most 100000 rows`);
  return data as T[];
}
function originalTime(value: unknown, fallback: string): string {
  const n = Date.parse(String(value ?? ''));
  return Number.isFinite(n) ? new Date(n).toISOString() : fallback;
}
const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, x]) => [k, canonical(x)]),
        )
      : v;
const hash = (v: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(v)))
    .digest('hex');
/** The exporter retains raw API objects. Baselines keep those raw objects, including invalid
 * historic cold waiting fields, while the live send obeys the native convention. */
export async function importAttioSnapshot(db: Db, siteId: string, dir: string, opts: { listSlug?: string } = {}) {
  const site = await getSite(db, siteId);
  if (!site) throw new ProspectInputError('Unknown site', 404);
  const [entries, people, companies, threads, notes, members, attributes] = await Promise.all([
    array<AttioEntry>(dir, 'list_entries'),
    array<AttioRecord>(dir, 'people'),
    array<AttioRecord>(dir, 'companies'),
    array<Thread>(dir, 'threads'),
    array<Note>(dir, 'notes'),
    array<AttioMember>(dir, 'members'),
    file(dir, 'attributes'),
  ]);
  if (
    !attributes ||
    typeof attributes !== 'object' ||
    Array.isArray(attributes) ||
    !['list', 'people', 'companies'].every((k) => Array.isArray((attributes as State)[k]))
  )
    throw new ProspectInputError('attributes.json must have list, people, companies arrays');
  const peopleById = new Map(people.map((p) => [p.id.record_id, p])),
    companyById = new Map(companies.map((c) => [c.id.record_id, c]));
  const names = new Map(
    members.map((m) => [m.id.workspace_member_id, [m.first_name, m.last_name].filter(Boolean).join(' ')]),
  );
  const actor = (a: Note['created_by_actor']) => names.get(a?.id ?? '') ?? a?.type ?? 'Attio import';
  const report = {
    entries: entries.length,
    imported: 0,
    unchanged: 0,
    notes: 0,
    unassigned_events: 0,
    skipped: [] as { entry_id: string; reason: string }[],
    unattached_notes: 0,
  };
  const attached = new Set<string>();
  for (const entry of entries) {
    if (!entry.id?.entry_id || !entry.parent_record_id || !entry.entry_values)
      throw new ProspectInputError('Malformed list entry (missing identity or values)');
    const person = peopleById.get(entry.parent_record_id);
    const companyId = person?.values.company?.find((v) => !v.active_until)?.target_record_id;
    const company = companyById.get(companyId ?? '');
    const listSlug = opts.listSlug ?? entry.id.list_id ?? 'snapshot';
    const mapped = mapEntry(entry, person, company, {
      listSlug,
      nextStepAttribute: site.settings.attio_next_step_attribute,
      waitingOnAttribute: site.settings.attio_waiting_on_attribute,
    });
    const baseline = { entry, person: person ?? null, company: company ?? null };
    const key = `attio-snapshot:${entry.id.entry_id}:${hash(baseline)}`;
    const entryTimes = Object.values(entry.entry_values)
      .flatMap((v) => (v ?? []).filter((x) => !x.active_until).map((x) => x.active_from))
      .filter((x): x is string => !!x && Number.isFinite(Date.parse(x)))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const at = originalTime(entryTimes.at(-1) ?? entry.created_at, new Date().toISOString());
    const entryActor = Object.values(entry.entry_values)
      .flat()
      .find((v) => v && v.active_from === entryTimes.at(-1)) as
      { created_by_actor?: Note['created_by_actor'] } | undefined;
    const comments = threadNotes(
      threads.filter(
        (t) =>
          t._on?.list_entry === entry.id.entry_id ||
          t._on?.people === entry.parent_record_id ||
          (companyId && t._on?.companies === companyId),
      ),
      names,
    );
    const recordNotes = notes.filter(
      (n) =>
        (n.parent_object === 'people' && n.parent_record_id === entry.parent_record_id) ||
        (companyId && n.parent_object === 'companies' && n.parent_record_id === companyId),
    );
    if (!mapped.record.email) {
      const id = await appendEvent(
        db,
        siteId,
        null,
        { source: 'attio-import', actor: 'Attio import' },
        'import',
        at,
        { snapshot: baseline },
        null,
        key,
        `${entry.parent_object ?? 'people'}:${entry.parent_record_id}`,
      );
      if (id) report.unassigned_events++;
      report.skipped.push({
        entry_id: entry.id.entry_id,
        reason: 'No contact email; baseline retained as a person event',
      });
      continue;
    }
    await inTransaction(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`prospect:${siteId}`]);
      const done =
        (await tx.query('SELECT id FROM prospect_events WHERE site_id=$1 AND dedupe_key=$2', [siteId, key])).rows
          .length > 0;
      if (!done) {
        await reconcileAttio(tx, siteId, `attio:${listSlug}`, [
          {
            ...mapped.record,
            importKey: key,
            importAt: at,
            importActor: actor(entryActor?.created_by_actor),
            importHistory: baseline,
          },
        ]);
        report.imported++;
      } else report.unchanged++;
      const row = await findSend(tx, siteId, { external_id: entry.id.entry_id }, true);
      if (!row) throw new Error('Snapshot entry was not stored');
      for (const n of comments) {
        if (!n.text) continue;
        attached.add(`comment:${n.id}`);
        const event = await addNote(
          tx,
          siteId,
          row,
          { source: 'attio-import', actor: n.author || 'Attio import' },
          n.text,
          originalTime(n.at, at),
          `attio-comment:${row.id}:${n.id}`,
          n.id,
        );
        if (event) report.notes++;
      }
      for (const n of recordNotes) {
        const text = [n.title, n.content_plaintext].filter(Boolean).join('\n\n');
        if (!text) continue;
        attached.add(`note:${n.id.note_id}`);
        const event = await addNote(
          tx,
          siteId,
          row,
          { source: 'attio-import', actor: actor(n.created_by_actor) },
          text,
          originalTime(n.created_at, at),
          `attio-note:${row.id}:${n.id.note_id}`,
        );
        if (event) report.notes++;
      }
    });
  }
  // Notes on records outside this list are still durable history, without inventing a send.
  for (const n of notes) {
    if (attached.has(`note:${n.id.note_id}`)) continue;
    const text = [n.title, n.content_plaintext].filter(Boolean).join('\n\n');
    if (!text) continue;
    const id = await appendEvent(
      db,
      siteId,
      null,
      { source: 'attio-import', actor: actor(n.created_by_actor) },
      'note',
      originalTime(n.created_at, new Date().toISOString()),
      {},
      text,
      `attio-orphan-note:${n.id.note_id}`,
      `${n.parent_object}:${n.parent_record_id}`,
    );
    if (id) report.unassigned_events++;
  }
  for (const t of threads)
    for (const n of threadNotes([t], names)) {
      if (attached.has(`comment:${n.id}`) || !n.text) continue;
      const parent = Object.entries(t._on ?? {})[0];
      if (!parent) throw new ProspectInputError('Thread is missing its exporter _on parent');
      const id = await appendEvent(
        db,
        siteId,
        null,
        { source: 'attio-import', actor: n.author || 'Attio import' },
        'note',
        originalTime(n.at, new Date().toISOString()),
        {},
        n.text,
        `attio-orphan-comment:${n.id}`,
        `${parent[0]}:${parent[1]}`,
      );
      if (id) report.unassigned_events++;
    }
  report.unattached_notes =
    notes.filter((n) => !attached.has(`note:${n.id.note_id}`)).length +
    threads.flatMap((t) => t.comments ?? []).filter((c) => !attached.has(`comment:${c.id.comment_id}`)).length;
  invalidateOutreach(db, siteId);
  return report;
}
