import * as Dropdown from '@radix-ui/react-dropdown-menu';
import { AlertTriangle, Check, ChevronRight, CircleDashed, Copy, DoorOpen, Eye, MousePointerClick, Phone, Reply, Send, Trophy, type LucideIcon } from 'lucide-react';
import { useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { STAGES, type Progress } from '../lib/model';
import { day as fmtDay } from '../lib/format';

export const cx = (...xs: Array<string | false | null | undefined>) => xs.filter(Boolean).join(' ');

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'quiet' | 'ghost'; size?: 'sm' | 'md' };

export function Button({ variant = 'quiet', size = 'md', className, type = 'button', ...rest }: BtnProps) {
  return (
    <button
      type={type}
      className={cx(
        'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-input)] font-medium select-none',
        'transition-[background-color,color,border-color,transform] duration-[var(--dur-micro)] ease-[var(--ease-out)] active:scale-[0.97]',
        'disabled:cursor-not-allowed disabled:opacity-55',
        size === 'sm' ? 'h-8 px-2.5 text-sm [@media(pointer:coarse)]:h-10' : 'h-9 px-3 text-sm [@media(pointer:coarse)]:h-11',
        variant === 'primary' && 'bg-primary text-primary-ink hover:opacity-90',
        variant === 'quiet' && 'border border-rule-2 bg-cotton text-ink hover:border-faint hover:bg-paper-2',
        variant === 'ghost' && 'text-muted hover:bg-paper-2 hover:text-ink',
        className,
      )}
      {...rest}
    />
  );
}

export function LinkButton({ href, children, className, external }: { href: string; children: ReactNode; className?: string; external?: boolean }) {
  return (
    <a
      href={href}
      {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}
      className={cx(
        'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-input)] px-2.5 text-sm font-medium text-muted [@media(pointer:coarse)]:h-10',
        'transition-[background-color,color] duration-[var(--dur-micro)] hover:bg-paper-2 hover:text-ink',
        className,
      )}
    >
      {children}
    </a>
  );
}

export function CopyButton({ text, label, done = 'Copied', variant = 'quiet' }: { text: string; label: string; done?: string; variant?: BtnProps['variant'] }) {
  const [ok, setOk] = useState(false);
  return (
    <Button
      variant={variant}
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.append(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        setOk(true);
        setTimeout(() => setOk(false), 1600);
      }}
    >
      {ok ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      <span aria-live="polite">{ok ? done : label}</span>
    </Button>
  );
}

export function Menu({ trigger, items, header, align = 'end' }: { trigger: ReactNode; items: Array<{ label: ReactNode; onSelect: () => void; checked?: boolean } | 'sep'>; header?: ReactNode; align?: 'start' | 'end' }) {
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>{trigger}</Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content
          align={align}
          sideOffset={6}
          className="z-50 min-w-44 rounded-[var(--radius-card)] border border-rule bg-cotton p-1 text-sm shadow-[var(--shadow-pop)] origin-[var(--radix-dropdown-menu-content-transform-origin)] data-[state=open]:animate-[pop_var(--dur-short)_var(--ease-out)]"
        >
          {header && (
            <>
              <Dropdown.Label className="truncate px-2 pt-1.5 pb-1 text-xs text-muted">{header}</Dropdown.Label>
              <Dropdown.Separator className="my-1 h-px bg-rule" />
            </>
          )}
          {items.map((it, i) =>
            it === 'sep' ? (
              <Dropdown.Separator key={i} className="my-1 h-px bg-rule" />
            ) : (
              <Dropdown.Item
                key={i}
                onSelect={it.onSelect}
                className="flex h-8 cursor-default items-center justify-between gap-4 rounded px-2 outline-none data-[highlighted]:bg-paper-2"
              >
                <span>{it.label}</span>
                {it.checked && <Check size={14} aria-hidden className="text-accent-2" />}
              </Dropdown.Item>
            ),
          )}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** Seven-step progress, one tick per stage; the reached part in ink, the current stop labeled by the caller. */
export function StageTrack({ stage, facts, out, compact }: { stage: number; facts?: boolean[]; out?: boolean; compact?: boolean }) {
  return (
    <div className={cx('flex items-center gap-[3px]', compact ? 'w-24' : 'w-36')} role="img" aria-label={stage < 0 ? 'Not sent yet' : `Reached ${STAGES[stage]}`}>
      {STAGES.map((s, i) => (
        <span
          key={s}
          title={`${s}${facts ? (facts[i] ? '' : ': no') : ''}`}
          className={cx(
            'h-1.5 flex-1 rounded-full',
            (facts ? facts[i] : i <= stage) ? (out ? 'bg-faint' : i >= 4 ? 'bg-accent' : 'bg-ink-2') : 'bg-paper-3',
          )}
        />
      ))}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx('skeleton', className)} aria-hidden />;
}

export function ListSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading" className="divide-y divide-rule">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex flex-col gap-2 py-4">
          <Skeleton className="h-4 w-2/5" />
          <Skeleton className="h-3 w-3/5" />
        </div>
      ))}
    </div>
  );
}

export function ErrorNote({ error, retry }: { error: unknown; retry?: () => void }) {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border border-rule bg-cotton px-4 py-3 text-sm">
      <AlertTriangle size={16} aria-hidden className="text-bad" />
      <span className="min-w-0 flex-1">
        Could not load this. <span className="text-muted">{msg}</span>
      </span>
      {retry && (
        <Button size="sm" onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function Empty({ title, children, icon: I = CircleDashed }: { title: string; children?: ReactNode; icon?: LucideIcon }) {
  return (
    <div className="flex items-start gap-3 py-10">
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-paper-2 text-muted shadow-[inset_0_0_0_1px_var(--color-rule)]">
        <I size={18} strokeWidth={1.5} aria-hidden />
      </span>
      <div className="pt-1.5">
        <p className="text-md font-medium">{title}</p>
        {children && <div className="mt-1 text-sm text-muted">{children}</div>}
      </div>
    </div>
  );
}

export function PageHead({ title, sub, right }: { title: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-[-0.02em]">{title}</h1>
        {sub && <div className="mt-0.5 text-sm text-muted">{sub}</div>}
      </div>
      {right}
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: Array<{ value: T; label: string; count?: number }>; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex max-w-full gap-0.5 overflow-x-auto rounded-[var(--radius-input)] bg-paper-2 p-0.5 [scrollbar-width:none]">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[5px] px-2.5 text-sm whitespace-nowrap transition-[background-color,color] duration-[var(--dur-micro)] [@media(pointer:coarse)]:h-9',
            value === o.value ? 'bg-cotton font-medium text-ink shadow-[var(--shadow-seg)]' : 'text-muted hover:text-ink',
          )}
        >
          {o.label}
          {o.count != null && <span className="num text-xs text-muted">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** "label value" pairs in one quiet row. */
export function Facts({ items }: { items: Array<[string, ReactNode] | null | false> }) {
  return (
    <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
      {items.filter(Boolean).map((it) => {
        const [k, v] = it as [string, ReactNode];
        return (
          <div key={k} className="min-w-0">
            <dt className="text-muted">{k}</dt>
            <dd className="font-medium">{v}</dd>
          </div>
        );
      })}
    </dl>
  );
}

const STEP_ICON: Record<string, LucideIcon> = { sent: Send, visited: Eye, engaged: MousePointerClick, replied: Reply, door: DoorOpen, call: Phone, won: Trophy };

/** Reached steps as a short labelled chain; the furthest one is emphasized. Readable without a legend. */
export function StagePath({ progress: p, className }: { progress: Progress; className?: string }) {
  const lastIdx = p.steps.length - 1;
  return (
    <span className={cx('flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-sm', className)} title={p.title}>
      {p.steps.map((s, i) => {
        const I = STEP_ICON[s.key] ?? Send;
        const cur = i === lastIdx && p.tone === 'active';
        return (
          <span key={s.key} className="flex items-center gap-1">
            {i > 0 && <ChevronRight size={12} strokeWidth={1.5} aria-hidden className="text-faint" />}
            <span
              title={s.at ? `${s.label}, ${fmtDay(s.at)}` : s.label}
              className={cx('flex items-center gap-1 whitespace-nowrap', cur ? (s.late ? 'font-medium text-accent-2' : 'font-medium text-ink') : 'text-muted')}
            >
              <I size={13} strokeWidth={1.6} aria-hidden className="shrink-0" />
              {s.label}
              {s.at && <span className="sr-only">, {fmtDay(s.at)}</span>}
            </span>
            {i === lastIdx && p.note && <span className={cx('-ml-1 whitespace-nowrap', p.tone === 'out' ? 'text-bad' : 'text-muted')}>, {p.note}</span>}
          </span>
        );
      })}
      {p.note && p.steps.length === 0 && (
        <span className={cx('whitespace-nowrap', p.tone === 'out' ? 'text-bad' : 'text-muted')}>
          {p.note.charAt(0).toUpperCase() + p.note.slice(1)}
        </span>
      )}
    </span>
  );
}
