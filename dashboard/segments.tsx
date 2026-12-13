/**
 * Segment keys the analytics API accepts as `seg=` (mirrors src/server/analytics/segments.ts,
 * which the dashboard cannot import at runtime).
 */
export const SEGMENT_GROUPS: Array<{ label: string; options: Array<[string, string]> }> = [
  {
    label: 'Who',
    options: [
      ['target', 'Target organizations'],
      ['k12', 'K-12 schools'],
      ['gov', 'Towns and government'],
      ['higher-ed', 'Colleges and research'],
      ['business', 'Businesses'],
      ['isp', 'Residential ISPs'],
      ['mobile', 'Mobile carriers'],
      ['hosting', 'Hosting and VPN'],
      ['unknown', 'Unknown network'],
    ],
  },
  {
    label: 'How they arrived',
    options: [
      ['via-campaign', 'Campaigns and links'],
      ['via-search', 'Search'],
      ['via-social', 'Social'],
      ['via-referral', 'Referral'],
      ['via-direct', 'Direct'],
      ['via-internal', 'Own sites'],
    ],
  },
  {
    label: 'When',
    options: [
      ['new', 'First visit'],
      ['returning', 'Returning'],
    ],
  },
  { label: 'Outcome', options: [['converted', 'Converted']] },
];

export const SEGMENT_LABELS = new Map(SEGMENT_GROUPS.flatMap((g) => g.options));

export function SegmentSelect({ value, onPick, id, outreach = true }: { value: string; onPick: (v: string) => void; id?: string; outreach?: boolean }) {
  return (
    <select id={id} class={`pick ${value ? 'on' : ''}`} value={value} onChange={(e) => onPick((e.target as HTMLSelectElement).value)} aria-label="Segment">
      <option value="">Everyone</option>
      {SEGMENT_GROUPS.map((g) => (
        <optgroup label={g.label}>
          {g.options.filter(([k]) => outreach || k !== 'target').map(([k, l]) => (
            <option value={k}>{l}</option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
