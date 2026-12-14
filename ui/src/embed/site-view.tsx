import type { Route } from '../lib/route';
import { Site } from '../views/Site';

/**
 * The Site surface without the standalone app's shell (top bar, Today, Outreach, Inbox). A labeled region,
 * not `<main>`: the embed sits inside the host page's own main landmark.
 */
export default function SiteView({ route }: { route: Route }) {
  const section = route.path[1];
  return (
    <section className="dossier-main" aria-label="Site analytics">
      <Site section={section} board={route.path[2]} key={section === 'page' ? 'page' : 'site'} />
    </section>
  );
}
