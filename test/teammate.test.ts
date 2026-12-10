import { describe, expect, it } from 'vitest';
import { teammateFor } from '../src/server/dashboard/tasks.js';
import type { Site } from '../src/server/sites.js';

const site = (settings: Record<string, unknown>) => ({ id: 's', name: 'S', settings }) as unknown as Site;
const team = site({ team_members: 'Trevor,Damien,Gavin' });

describe('teammateFor', () => {
  it('matches a local part that starts with the name', () => {
    expect(teammateFor(team, 'trevor@example.com')).toBe('Trevor');
    expect(teammateFor(team, 'Gavin.R@example.com')).toBe('Gavin');
  });
  it('falls back to a unique initial', () => {
    expect(teammateFor(team, 'ddimino@example.com')).toBe('Damien');
  });
  it('returns null when nothing matches or the initial is shared', () => {
    expect(teammateFor(team, 'ops@example.com')).toBeNull();
    expect(teammateFor(site({ team_members: 'Dana,Damien' }), 'dx@example.com')).toBeNull();
    expect(teammateFor(team, null)).toBeNull();
  });
  it('prefers an explicit team_emails entry', () => {
    expect(teammateFor(site({ team_members: 'Trevor,Damien', team_emails: { 'boss@example.com': 'Damien' } }), 'Boss@example.com')).toBe('Damien');
  });
});
