// Shared helpers for the happy-dom browser tests.

/** Record every write to cookies, localStorage and sessionStorage during `fn`. */
export async function writesDuring(fn: () => Promise<void> | void): Promise<string[]> {
  const writes: string[] = [];
  // happy-dom storages are proxies (assigning a method stores an item), so patch the prototypes.
  // `window.localStorage` (read by privacy.ts) and the global can be different objects under Node 25+.
  const sessions = new Set<object>([sessionStorage, window.sessionStorage]);
  const protos = [...new Set([localStorage, sessionStorage, window.localStorage, window.sessionStorage].map((x) => Object.getPrototypeOf(x) as typeof localStorage))];
  const originals = protos.map((p) => ({ p, set: p.setItem, remove: p.removeItem }));
  for (const { p, set, remove } of originals) {
    const name = (store: object) => (sessions.has(store) ? 'sessionStorage' : 'localStorage');
    p.setItem = function (this: typeof localStorage, k: string, v: string) {
      writes.push(`${name(this)}:${k}`);
      return set.call(this, k, v);
    };
    p.removeItem = function (this: typeof localStorage, k: string) {
      writes.push(`${name(this)}-:${k}`);
      return remove.call(this, k);
    };
  }
  let owner: object | null = document;
  while (owner && !Object.getOwnPropertyDescriptor(owner, 'cookie')) owner = Object.getPrototypeOf(owner) as object | null;
  const cookie = Object.getOwnPropertyDescriptor(owner!, 'cookie')!;
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => cookie.get!.call(document),
    set: (v: string) => {
      writes.push(`cookie:${v.split('=')[0]}`);
      cookie.set!.call(document, v);
    },
  });
  try {
    await fn();
  } finally {
    for (const { p, set, remove } of originals) Object.assign(p, { setItem: set, removeItem: remove });
    delete (document as unknown as Record<string, unknown>).cookie;
  }
  return writes;
}
