import { registerView } from '../registry.js';
import { SettingsView } from '../views-other.js';

registerView({ id: 'settings', label: 'Settings', order: 1000, hidden: true, component: ({ ctx }) => <SettingsView demo={ctx.status.demo} /> });
