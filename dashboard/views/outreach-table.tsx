import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';

/** A sortable, truncated table for the outreach views. */
export type Col<T> = {
  key: string;
  label: string;
  /** Header tooltip: what the column means and where it comes from. */
  title?: string;
  num?: boolean;
  /** Value used for sorting (default: the row's field `key`). */
  sort?: (r: T) => number | string | null | undefined;
  render?: (r: T) => ComponentChildren;
  /** Column group (e.g. ground truth vs inferred), shown as a header row. */
  group?: string;
  /** Hidden below 720 px. */
  hideSm?: boolean;
  nowrap?: boolean;
};

export function Table<T>({
  rows,
  cols,
  sort: initialSort,
  limit = 50,
  onRow,
  selected,
  rowKey,
  empty,
  groups,
}: {
  rows: T[];
  cols: Array<Col<T>>;
  sort?: string;
  limit?: number;
  onRow?: (r: T) => void;
  selected?: (r: T) => boolean;
  rowKey?: (r: T) => string;
  empty?: ComponentChildren;
  /** Labels and classes for column groups, in column order. */
  groups?: Record<string, { label: string; cls?: string }>;
}) {
  const [sort, setSort] = useState<{ key: string; desc: boolean } | null>(initialSort ? { key: initialSort, desc: true } : null);
  const [all, setAll] = useState(false);
  if (!rows.length) return <>{empty ?? null}</>;
  const col = sort ? cols.find((c) => c.key === sort.key) : undefined;
  const value = (r: T, c: Col<T>) => (c.sort ? c.sort(r) : (r as Record<string, unknown>)[c.key]) as number | string | null | undefined;
  const sorted = col
    ? [...rows].sort((a, b) => {
        const x = value(a, col);
        const y = value(b, col);
        const cmp = x == null ? 1 : y == null ? -1 : typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
        return sort!.desc ? -cmp : cmp;
      })
    : rows;
  const shown = all ? sorted : sorted.slice(0, limit);
  const groupCls = (c: Col<T>) => (c.group && groups?.[c.group]?.cls) || '';
  const cls = (c: Col<T>) => [c.num ? 'n' : '', c.hideSm ? 'sm-hide' : '', c.nowrap ? 'nw' : '', groupCls(c)].filter(Boolean).join(' ');

  // Group header: consecutive columns with the same group share one cell.
  const spans: Array<{ group: string | undefined; n: number; first: Col<T> }> = [];
  if (groups) {
    for (const c of cols) {
      const last = spans[spans.length - 1];
      if (last && last.group === c.group) last.n++;
      else spans.push({ group: c.group, n: 1, first: c });
    }
  }

  return (
    <>
      <div class="ox-scroll">
        <table class="ox-t">
          <thead>
            {groups && (
              <tr class="grp">
                {spans.map((s) => (
                  <th colSpan={s.n} class={[groupCls(s.first), s.first.hideSm ? 'sm-hide' : ''].join(' ')}>
                    {s.group ? groups[s.group]?.label : ''}
                  </th>
                ))}
              </tr>
            )}
            <tr>
              {cols.map((c) => (
                <th
                  class={`${cls(c)} sortable ${sort?.key === c.key ? 'on' : ''}`}
                  title={c.title}
                  aria-sort={sort?.key === c.key ? (sort.desc ? 'descending' : 'ascending') : undefined}
                  onClick={() => setSort((s) => ({ key: c.key, desc: s?.key === c.key ? !s.desc : true }))}
                >
                  {c.label}
                  {sort?.key === c.key ? (sort.desc ? ' ↓' : ' ↑') : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr
                key={rowKey?.(r)}
                class={[onRow ? 'click' : '', selected?.(r) ? 'sel' : ''].join(' ')}
                onClick={onRow ? (e) => !(e.target as HTMLElement).closest('a,button') && onRow(r) : undefined}
              >
                {cols.map((c) => (
                  <td class={cls(c)}>{c.render ? c.render(r) : String((r as Record<string, unknown>)[c.key] ?? '')}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sorted.length > limit && (
        <button type="button" class="ox-more" onClick={() => setAll((a) => !a)}>
          {all ? 'Show fewer' : `Show all ${sorted.length}`}
        </button>
      )}
    </>
  );
}

export function Stat({ label, value, title, pct }: { label: string; value: ComponentChildren; title?: string; pct?: string }) {
  return (
    <span title={title}>
      {label}
      <b>{value}</b>
      {pct && <span class="pct">{pct}</span>}
    </span>
  );
}
