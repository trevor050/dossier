// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

it('preserves React filters in the login shell and scopes a classic notification to its site', async () => {
  const route = '#/site/visits?r=7d&pg=%2Fwork';
  history.replaceState(null, '', '/desk' + route);
  const { readHash } = await import('../dashboard/state.js');
  expect(location.hash).toBe(route);

  history.replaceState(null, '', '/desk?site=journal&ui=classic#/p/visitor-1');
  window.dispatchEvent(new Event('hashchange'));
  expect(readHash()).toEqual({ t: 'person', id: 'visitor-1' });
  const { api, getSite, setSite } = await import('../dashboard/lib.js');
  expect(getSite()).toBe('journal');
  setSite('journal');
  expect(location.search).toBe('?site=journal&ui=classic');
  const request = vi.fn(async (_input: string) => new Response('{}'));
  vi.stubGlobal('fetch', request);
  try {
    await api('person', { id: readHash().id });
    expect(request.mock.calls[0]?.[0]).toBe('/desk?api=person&site=journal&id=visitor-1');
  } finally {
    vi.unstubAllGlobals();
  }
  setSite('other');
  expect(location.search).toBe('?site=other&ui=classic');
});
