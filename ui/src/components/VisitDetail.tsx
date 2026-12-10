import { ArrowUpRight, CircleCheck, Dot, FileText, MousePointerClick, type LucideIcon } from 'lucide-react';
import { useLinkCodes } from '../lib/data';
import { cleanLabel, clock, pageLabel, secs, sourceLabel } from '../lib/format';
import type { Story } from '../lib/types';
import { cx } from './ui';

type Line = { ts: string; icon: LucideIcon; text: string; full?: string; seconds?: string; tone?: 'conv' | 'event' };

/** Drops tracker noise ("Visit"), names each step and folds repeated clicks into one line. */
export function visitLines(s: Story): Line[] {
  const out: Array<Line & { times: number }> = [];
  for (const x of s.steps) {
    let line: Line;
    if (x.kind === 'page') {
      line = { ts: x.ts, icon: FileText, text: x.label || pageLabel(x.path), full: x.path, seconds: x.seconds != null ? secs(x.seconds) : undefined };
    } else {
      const type = x.type.split(':')[0];
      if (type === 'visit' || x.label === 'Visit') continue;
      const detail = x.detail ? cleanLabel(x.detail) : '';
      if (x.conversion) line = { ts: x.ts, icon: CircleCheck, text: [x.label, detail].filter(Boolean).join(', '), tone: 'conv' };
      else if (type === 'click' && /^left/i.test(x.label)) line = { ts: x.ts, icon: ArrowUpRight, text: `Left for ${detail.replace(/\s*\(.*\)$/, '') || 'another site'}`, full: detail, tone: 'event' };
      else if (type === 'click') line = { ts: x.ts, icon: MousePointerClick, text: detail ? `Clicked ${detail}` : 'Clicked', tone: 'event' };
      else line = { ts: x.ts, icon: Dot, text: cleanLabel([x.label, detail].filter(Boolean).join(': ')), tone: 'event' };
    }
    const prev = out[out.length - 1];
    if (prev && line.tone === 'event' && prev.tone === 'event' && prev.text.replace(/, \d+ times$/, '') === line.text) {
      prev.times += 1;
      prev.text = `${line.text}, ${prev.times} times`;
      continue;
    }
    out.push({ ...line, times: 1 });
  }
  return out;
}

/** Page labels in order, consecutive repeats removed. */
export function visitTrail(s: Story): string[] {
  const pages = s.steps.flatMap((x) => (x.kind === 'page' ? [x.label || pageLabel(x.path)] : []));
  return pages.filter((p, i) => p !== pages[i - 1]);
}

export function deviceLabel(raw: string | null): string {
  const [kind, browser] = (raw ?? '').split(' · ');
  const k = /mobile|ios|android|phone/i.test(kind ?? '') ? 'Phone' : /tablet|ipad/i.test(kind ?? '') ? 'Tablet' : kind ? 'Desktop' : '';
  return [k, browser].filter(Boolean).join(', ');
}

/** Source, network, city, device, total time. */
export function visitMeta(s: Story, codes: Map<string, string>): string {
  return [
    sourceLabel(s.source.label, codes),
    s.who.name ?? s.who.org ?? s.who.segment_label ?? 'Unknown network',
    s.who.place,
    deviceLabel(s.who.device),
    s.engaged != null ? `${secs(s.engaged)} engaged` : null,
    s.who.returning ? 'returning' : null,
  ]
    .filter(Boolean)
    .join(', ');
}

/** One visit as a timeline: pages with time on each, clicks and conversions in order, then the meta line. */
export function VisitDetail({ story: s, meta = true, className }: { story: Story; meta?: boolean; className?: string }) {
  const codes = useLinkCodes();
  const lines = visitLines(s);
  return (
    <div className={cx('text-sm', className)}>
      <ol className="flex flex-col">
        {lines.map((l, i) => {
          const I = l.icon;
          return (
            <li key={i} className="grid grid-cols-[3.75rem_1.25rem_minmax(0,1fr)_auto] gap-x-2.5">
              <span className="num pt-px text-xs leading-5 text-faint">{clock(l.ts)}</span>
              <span className="relative flex justify-center">
                <span className={cx('relative z-10 mt-0.5 grid size-4 place-items-center rounded-full bg-paper', l.tone === 'conv' ? 'text-accent-2' : l.tone === 'event' ? 'text-faint' : 'text-muted')}>
                  <I size={12} strokeWidth={1.75} aria-hidden />
                </span>
                {i < lines.length - 1 && <span aria-hidden className="absolute top-[1.125rem] -bottom-0.5 w-px bg-rule" />}
              </span>
              <span title={l.full} className={cx('min-w-0 break-words pb-1.5 leading-5', l.tone === 'conv' ? 'font-medium text-accent-2' : l.tone === 'event' ? 'text-muted' : 'text-ink')}>
                {l.text}
              </span>
              <span className="num text-xs leading-5 text-muted">{l.seconds ?? ''}</span>
            </li>
          );
        })}
      </ol>
      {meta && <p className="mt-1 pl-[6.25rem] text-xs text-muted max-sm:pl-0">{visitMeta(s, codes)}</p>}
    </div>
  );
}
