import type { Route } from '../lib/route';
import { Site } from '../views/Site';

/** The Site surface without the standalone app's shell (top bar, Today, Outreach, Inbox). */
export default function SiteView({ route }: { route: Route }) {
  const section = route.path[1];
  return (
    <main className="dossier-main">
      <Site section={section} key={section === 'page' ? 'page' : 'site'} />
    </main>
  );
}
