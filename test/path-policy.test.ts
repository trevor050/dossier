import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCollectHandler } from '../src/server/collect.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { pathAllowed, pathRejections, referrerForPolicy } from '../src/server/paths.js';
import { createSite, issueServerKey } from '../src/server/sites.js';

describe('path policy', () => {
  const policy = { allow: ['/PUBLIC/**'], deny: ['/public/secret/**'] };

  it('matches case insensitively and strips literal and encoded segment parameters before traversal', () => {
    expect(pathAllowed(policy, '/PuBlIc;session=123/page%3Btoken=x')).toBe(true);
    expect(pathAllowed(policy, '/PUBLIC;x/SECRET%3Btoken=1/record')).toBe(false);
    expect(pathAllowed(policy, '/public/else/..;x/secret')).toBe(false);
    expect(pathAllowed(policy, '/public/%252fsecret')).toBe(false);
    expect(pathAllowed({ deny: ['/PRIVATE;ignored=1/**'] }, '/private/page')).toBe(false);
    expect(pathAllowed(policy, '/outside')).toBe(false);
  });

  it('removes denied same-host referrers and limits relay referrers to origins', () => {
    const same = (host: string) => host === 'site.example';
    expect(referrerForPolicy('https://site.example/PUBLIC;sid=x/SECRET?q=1', policy, same, false)).toBeNull();
    expect(referrerForPolicy('https://site.example./public/secret?q=1', policy, same, false)).toBeNull();
    expect(referrerForPolicy('https://site.example/public/page?q=1', policy, same, false)).toBe('https://site.example/public/page?q=1');
    expect(referrerForPolicy('https://other.example/secret?q=1', policy, same, false)).toBe('https://other.example/secret?q=1');
    expect(referrerForPolicy('https://site.example/public/page?q=1', policy, same, true)).toBe('https://site.example');
    expect(referrerForPolicy('https://other.example/secret?q=1', policy, same, true)).toBe('https://other.example');
    expect(referrerForPolicy('invalid', policy, same, true)).toBeNull();
  });
});

describe('authenticated path filtering', () => {
  let db: Db;
  let key: string;
  let collect: ReturnType<typeof createCollectHandler>;
  beforeAll(async () => {
    db = await createPgliteDb();
    await migrate(db);
    await createSite(db, { id: 'policy-test', settings: { paths: { allow: ['/public/**'], deny: ['/public/secret/**'] } } });
    key = await issueServerKey(db, 'policy-test');
    collect = createCollectHandler({ db });
  });
  afterAll(async () => { await db.close(); });

  async function post(kind: string, body: unknown) {
    const response = await collect(new Request(`https://collector.example/api/collect?kind=${kind}`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    expect(response.status).toBe(200);
    return response.json();
  }

  it('stores page-less and allowed server events, reports and counts rejected events', async () => {
    const before = pathRejections().server;
    const result = await post('server', { events: [{ name: 'no_page' }, { name: 'allowed', page: '/PUBLIC;a/page' }, { name: 'denied', page: '/public/secret;x' }] });
    expect(result).toMatchObject({ rejected: 1, events: [{}, {}] });
    expect(pathRejections().server - before).toBe(1);
    expect((await db.query<{ type: string }>("SELECT type FROM events WHERE site_id = 'policy-test' ORDER BY id")).rows.map((r) => r.type)).toEqual(['no_page', 'allowed']);
    expect(await post('server', { events: [{ name: 'another' }] })).not.toHaveProperty('rejected');
  });

  it('stores page-less and allowed messages, reports and counts rejected messages', async () => {
    const before = pathRejections().message;
    const result = await post('message', { messages: [{ body: 'no page' }, { body: 'allowed', page: '/PUBLIC;a/page' }, { body: 'denied', page: '/public/secret;x' }] });
    expect(result).toMatchObject({ rejected: 1, messages: [{}, {}] });
    expect(pathRejections().message - before).toBe(1);
    expect((await db.query<{ body: string }>("SELECT body FROM messages WHERE site_id = 'policy-test' ORDER BY seq")).rows.map((r) => r.body)).toEqual(['no page', 'allowed']);
    expect(await post('message', { body: 'another' })).not.toHaveProperty('rejected');
  });
});
