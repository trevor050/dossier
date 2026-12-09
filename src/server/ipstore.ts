import type { IpStorage } from './config.js';

/** Expand an IPv6 address to eight 16-bit groups. Returns null when it is not valid IPv6. */
function ipv6Groups(ip: string): number[] | null {
  let v = ip.toLowerCase();
  const zone = v.indexOf('%');
  if (zone >= 0) v = v.slice(0, zone);
  // An embedded IPv4 tail (::ffff:1.2.3.4) becomes two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    if ([a, b, c, d].some((n) => n > 255)) return null;
    v = `${v.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = v.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string) => (s ? s.split(':') : []);
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const groups = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
  return groups.length === 8 && groups.every(Number.isFinite) ? groups : null;
}

/**
 * Reduce an IP address to its network: IPv4 to the /24 (`203.0.113.0`), IPv6 to the
 * /48 (`2001:db8:85a3::`). Anything unparseable is dropped rather than stored whole.
 */
export function truncateIp(ip: string): string | null {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const parts = v4.slice(1, 4).map(Number);
    return parts.every((n) => n <= 255) && Number(v4[4]) <= 255 ? `${parts.join('.')}.0` : null;
  }
  const groups = ipv6Groups(ip);
  if (!groups) return null;
  return `${groups.slice(0, 3).map((g) => g.toString(16)).join(':')}::`;
}

/** Stricter of two policies. */
export function stricter(a: IpStorage, b: IpStorage): IpStorage {
  const rank: Record<IpStorage, number> = { full: 0, truncated: 1, none: 2 };
  return rank[a] >= rank[b] ? a : b;
}

/** The form of `ip` that may be written to the database under `policy`. */
export function storedIp(ip: string | null, policy: IpStorage): string | null {
  if (!ip || policy === 'none') return null;
  return policy === 'truncated' ? truncateIp(ip) : ip;
}
