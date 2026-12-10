import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Shell } from './components/Shell';
import { useTasks } from './lib/data';
import { isHidden, useLocal } from './lib/local';
import { useRoute } from './lib/route';
import { fixtureMode, loadAccessIdentity } from './lib/api';
import { ACT_NOW } from './lib/model';
import { Entity } from './views/Entity';
import { Site } from './views/Site';
import { Inbox } from './views/Inbox';
import { Outreach } from './views/Outreach';
import { Today } from './views/Today';
import './styles.css';

try {
  const t = localStorage.getItem('dossier.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch {
  /* ignore */
}

const client = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } } });

function App() {
  const route = useRoute();
  const { tasks } = useTasks();
  const local = useLocal();
  const openTasks = tasks.filter((t) => !isHidden(local.tasks[t.id]));
  const urgent = openTasks.filter((t) => t.value >= ACT_NOW).length;
  const inboxOpen = openTasks.filter((t) => t.group === 'inbox').length;
  const [head, ...rest] = route.path;
  let view;
  switch (head) {
    case undefined:
    case 'today':
      view = <Today />;
      break;
    case 'outreach':
      view = <Outreach />;
      break;
    case 'org':
      view = <Entity kind="org" id={rest[0] ?? ''} key={`o${rest[0]}`} />;
      break;
    case 'person':
      view = <Entity kind="person" id={rest[0] ?? ''} key={`p${rest[0]}`} />;
      break;
    case 'inbox':
      view = <Inbox />;
      break;
    case 'site':
    case 'explore':
      view = <Site section={rest[0]} key={rest[0] === 'page' ? 'page' : 'site'} />;
      break;
    default:
      view = <p className="text-muted">Nothing here. <a className="link" href="#/">Back to today</a></p>;
  }
  return <Shell counts={{ today: urgent, inbox: inboxOpen }}>{view}</Shell>;
}

if (fixtureMode === 'off') loadAccessIdentity();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
