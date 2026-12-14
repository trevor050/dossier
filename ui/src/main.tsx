import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Shell } from './components/Shell';
import { useTasks } from './lib/data';
import { dashboard } from './lib/dashboard';
import { isHidden, useLocal } from './lib/local';
import { useRoute } from './lib/route';
import { areas } from './lib/nav';
import { startFreshness } from './lib/freshness';
import { applySiteTheme, readSiteTheme } from './lib/theme';
import { fixtureMode, loadAccessIdentity } from './lib/api';
import { ACT_NOW } from './lib/model';
import { Entity } from './views/Entity';
import { Site } from './views/Site';
import { Inbox } from './views/Inbox';
import { Outreach } from './views/Outreach';
import { Today } from './views/Today';
import { classicDestination } from '../../dashboard/deep-links';
import './styles.css';

try {
  const t = localStorage.getItem('dossier.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch {
  /* ignore */
}

const client = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } } });

/** Task badges come from Today's task list, so only a dashboard with a Today area loads it. */
const hasToday = areas(dashboard).includes('today');

function App() {
  return hasToday ? <AppWithTaskCounts /> : <Routes counts={{}} />;
}

function AppWithTaskCounts() {
  const { tasks } = useTasks();
  const local = useLocal();
  const openTasks = tasks.filter((t) => !isHidden(local.tasks[t.id]));
  const urgent = openTasks.filter((t) => t.value >= ACT_NOW).length;
  const inboxOpen = openTasks.filter((t) => t.group === 'inbox').length;
  return <Routes counts={{ today: urgent, inbox: inboxOpen }} />;
}

function Routes({ counts }: { counts: Partial<Record<string, number>> }) {
  const route = useRoute();
  const [head, ...rest] = route.path;
  const home = hasToday ? <Today /> : <Site section="overview" />;
  let view;
  switch (head) {
    case undefined:
    case 'today':
      view = home;
      break;
    case 'outreach':
      view = dashboard.outreach ? <Outreach /> : <Site section="overview" />;
      break;
    case 'org':
      view = dashboard.outreach ? <Entity kind="org" id={rest[0] ?? ''} key={`o${rest[0]}`} /> : <Site section="overview" />;
      break;
    case 'person':
      view = dashboard.outreach ? <Entity kind="person" id={rest[0] ?? ''} key={`p${rest[0]}`} /> : <Site section="overview" />;
      break;
    case 'inbox':
      view = dashboard.inbox ? <Inbox /> : <Site section="overview" />;
      break;
    case 'site':
    case 'explore':
      view = <Site section={rest[0]} board={rest[1]} key={rest[0] === 'page' ? 'page' : 'site'} />;
      break;
    case 'boards':
      view = <Site section="board" board={rest[0]} key="site" />;
      break;
    default:
      view = <p className="text-muted">Nothing here. <a className="link" href="#/">Back to {hasToday ? 'today' : 'site'}</a></p>;
  }
  return <Shell counts={counts}>{view}</Shell>;
}

const legacy = classicDestination(new URL(location.href));
if (legacy && fixtureMode === 'off') {
  location.replace(legacy.href);
} else {
  applySiteTheme(document, readSiteTheme(document));
  if (fixtureMode === 'off' && dashboard.outreach) loadAccessIdentity();
  if (fixtureMode === 'off') startFreshness();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  );
}
