import { registerView } from '../registry.js';
import { BotsView, ContentView, MapView, SettingsView } from '../views-other.js';

registerView({ id: 'content', label: 'Content', order: 60, component: ({ ctx }) => <ContentView days={ctx.days} staff={ctx.staff} /> });
registerView({ id: 'audience', label: 'Audience', order: 90, component: ({ ctx }) => <MapView bots={ctx.bots} staff={ctx.staff} /> });
registerView({ id: 'quality', label: 'Quality', order: 100, component: ({ ctx }) => <BotsView days={Math.max(ctx.days, 7)} /> });
registerView({ id: 'settings', label: 'Settings', order: 1000, hidden: true, component: ({ ctx }) => <SettingsView demo={ctx.status.demo} /> });
