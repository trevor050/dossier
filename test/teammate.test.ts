import { describe, expect, it } from 'vitest';
import { teammateFor } from '../src/server/dashboard/tasks.js';
import type { Site } from '../src/server/sites.js';

const site = (settings: Record<string, unknown>) => ({ id: 's', name: 'S', settings }) as unknown as Site;
const team = site({ team_members: 'Trevor,Blake,Casey' });

describe('teammateFor', () => {
  it('matches a local part that starts with the name', () => {
    expect(teammateFor(team, 'trevor@example.com')).toBe('Trevor');
    expect(teammateFor(team, 'Casey.R@example.com')).toBe('Casey');
  });
  it('falls back to a unique initial', () => {
    expect(teammateFor(team, 'bdriver@example.com')).toBe('Blake');
  });
  it('returns null when nothing matches or the initial is shared', () => {
    expect(teammateFor(team, 'ops@example.com')).toBeNull();
    expect(teammateFor(site({ team_members: 'Dana,Blake' }), 'dx@example.com')).toBeNull();
    expect(teammateFor(team, null)).toBeNull();
  });
  it('prefers an explicit team_emails entry', () => {
    expect(teammateFor(site({ team_members: 'Trevor,Blake', team_emails: { 'boss@example.com': 'Blake' } }), 'Boss@example.com')).toBe('Blake');
  });
});
