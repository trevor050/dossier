import { Inbox as InboxIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Empty, ErrorNote, ListSkeleton, PageHead, Segmented, cx } from '../components/ui';
import { useInbox } from '../lib/api';
import { useGraph } from '../lib/data';
import { ago, dayTime, pageLabel } from '../lib/format';
import { orgOfEmail } from '../lib/model';
import { patchQuery, useRoute } from '../lib/route';

type K = 'all' | 'form' | 'chat';

export function Inbox() {
  const route = useRoute();
  const k = (route.query.get('k') as K) || 'all';
  const focus = route.query.get('id');
  const { data, isPending, error, refetch } = useInbox();
  const { graph } = useGraph();
  const items = useMemo(() => (data?.items ?? []).filter((m) => k === 'all' || m.kind === k), [data, k]);

  return (
    <div className="max-w-[820px]">
      <PageHead
        title="Inbox"
        sub={data ? `${data.stats.total} messages, ${data.stats.new_24h} in the last day` : ' '}
        right={
          <Segmented<K>
            label="Kind"
            value={k}
            onChange={(v) => patchQuery({ k: v === 'all' ? null : v })}
            options={[
              { value: 'all', label: 'All' },
              { value: 'form', label: 'Forms' },
              { value: 'chat', label: 'Chats' },
            ]}
          />
        }
      />
      {error ? (
        <ErrorNote error={error} retry={() => void refetch()} />
      ) : isPending ? (
        <ListSkeleton />
      ) : items.length === 0 ? (
        <Empty icon={InboxIcon} title="No messages.">Forms and chats from the site land here.</Empty>
      ) : (
        <ul className="divide-y divide-rule border-y border-rule">
          {items.map((m) => {
            const org = graph ? orgOfEmail(graph, m.email) : null;
            const failed = m.delivery === 'send_failed' || m.delivery === 'not_sent';
            return (
              <li key={m.key} id={m.key} className={cx('py-4', focus === m.key && '-mx-3 rounded-[var(--radius-card)] bg-paper-2 px-3')}>
                <div className="flex items-baseline justify-between gap-3">
                  <p className="min-w-0 truncate">
                    <span className="font-semibold">{m.name || m.email || m.network_org || 'Website visitor'}</span>
                    {m.org && <span className="text-muted">, {m.org}</span>}
                  </p>
                  <span className="shrink-0 text-xs text-muted" title={dayTime(m.at)}>
                    {ago(m.at)}
                  </span>
                </div>
                <p className="text-sm text-muted">
                  {m.kind === 'chat' ? `Chat, ${m.messages} lines` : (m.topic_label ?? 'Form')}
                  {m.page ? `, from ${pageLabel(m.page)}` : ''}
                  {m.staff ? ', team test' : ''}
                </p>
                <Preview text={m.preview} />
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                  {failed && <span className="font-medium text-bad">Not emailed to the team</span>}
                  {m.email && (
                    <a className="link" href={`mailto:${m.email}`}>
                      {m.email}
                    </a>
                  )}
                  {m.phone && (
                    <a className="link" href={`tel:${m.phone}`}>
                      {m.phone}
                    </a>
                  )}
                  {org && (
                    <a className="link" href={`#/org/${encodeURIComponent(org.key)}`}>
                      {org.name} in outreach
                    </a>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Preview({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > 320 || text.split('\n').length > 5;
  return (
    <div className="mt-2">
      <p className={cx('text-base break-words whitespace-pre-line text-ink-2', long && !all && 'line-clamp-4')}>{text}</p>
      {long && (
        <button type="button" onClick={() => setAll((a) => !a)} className="mt-1 text-sm text-muted underline decoration-rule-2 underline-offset-3 hover:text-ink">
          {all ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
}
