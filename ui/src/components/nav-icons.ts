import { ChartNoAxesColumn, Eye, FileText, GitCommitHorizontal, Inbox, LayoutDashboard, ListTodo, MousePointer2, Route, Send, TriangleAlert, Users } from 'lucide-react';
import type { AreaId, SectionId } from '../lib/nav';

export const AREA_ICONS: Record<AreaId, typeof Send> = { today: ListTodo, outreach: Send, site: ChartNoAxesColumn, inbox: Inbox };

export const AREA_HREFS: Record<AreaId, string> = { today: '#/', outreach: '#/outreach', site: '#/site', inbox: '#/inbox' };

export const SECTION_ICONS: Record<SectionId, typeof Send> = {
  overview: LayoutDashboard,
  audience: Users,
  pages: FileText,
  signals: MousePointer2,
  paths: Route,
  visits: Eye,
  changes: GitCommitHorizontal,
  problems: TriangleAlert,
};
