/** Dashboard presentation preferences, not API permissions. */
export const dashboard = {
  preset: document.querySelector<HTMLMetaElement>('meta[name="dossier-dashboard-preset"]')?.content === 'analytics' ? 'analytics' : 'full',
  outreach: document.querySelector<HTMLMetaElement>('meta[name="dossier-dashboard-outreach"]')?.content !== 'false',
  inbox: document.querySelector<HTMLMetaElement>('meta[name="dossier-dashboard-inbox"]')?.content !== 'false',
};
