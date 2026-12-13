/**
 * Where a visit came from, from its landing URL and referrer. Order of precedence: a named
 * Dossier link, then utm_* parameters, ad click ids, the referring site, `ref`/`src`
 * parameters, otherwise Direct. Search, social and the site's own hosts are recognized.
 */

export type Channel = 'Link' | 'Paid' | 'Email' | 'Social' | 'Offline / QR' | 'Campaign' | 'Search' | 'Internal' | 'Referral' | 'Direct';

export type Attribution = {
  channel: Channel;
  source: string;
  campaign: { name: string; source: string; medium: string; content: string } | null;
};

const SEARCH_RE =
  /^(?:[a-z0-9-]+\.)*(google|bing|duckduckgo|yahoo|ecosia|baidu|yandex|startpage|brave|qwant|kagi|perplexity|chatgpt|you|naver|seznam)\.[a-z.]+$/;
const SOCIAL: Record<string, string> = {
  facebook: 'facebook',
  fb: 'facebook',
  instagram: 'instagram',
  linkedin: 'linkedin',
  lnkd: 'linkedin',
  t: 'x',
  twitter: 'x',
  x: 'x',
  reddit: 'reddit',
  youtube: 'youtube',
  youtu: 'youtube',
  tiktok: 'tiktok',
  pinterest: 'pinterest',
  threads: 'threads',
  bsky: 'bluesky',
  mastodon: 'mastodon',
  nextdoor: 'nextdoor',
  ycombinator: 'hacker news',
};
const EMAIL_SOURCES = new Set(['email', 'newsletter', 'mailchimp', 'hubspot', 'outlook', 'gmail', 'substack', 'convertkit', 'beehiiv']);

export function stripHost(h: string): string {
  const v = h.toLowerCase().trim().replace(/:\d+$/, '');
  for (const pre of ['www.', 'm.', 'l.', 'lm.', 'mobile.', 'web.']) if (v.startsWith(pre)) return v.slice(pre.length);
  return v;
}

/** Hosts that count as the site itself: its hosts, their subdomains, and their parent domain's subdomains. */
export function ownHostMatcher(hosts: string[]): (host: string) => boolean {
  const bases = new Set<string>();
  for (const raw of hosts) {
    const h = stripHost(raw.replace(/^\*\./, ''));
    if (!h) continue;
    bases.add(h);
  }
  return (host: string) => {
    const h = stripHost(host);
    for (const b of bases) if (h === b || h.endsWith(`.${b}`) || b.endsWith(`.${h}`)) return true;
    return false;
  };
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

export function landingParams(page: string | null): URLSearchParams {
  const i = page?.indexOf('?') ?? -1;
  if (!page || i < 0) return new URLSearchParams();
  const p = new URLSearchParams(page.slice(i + 1).split('#')[0]);
  const lower = new URLSearchParams();
  for (const [k, v] of p) lower.set(k.toLowerCase(), v);
  return lower;
}

export function attribute(opts: {
  page: string | null;
  referrer: string | null;
  linkLabel: string | null;
  isOwnHost: (host: string) => boolean;
}): Attribution {
  const params = landingParams(opts.page);
  const us = (params.get('utm_source') ?? '').trim().toLowerCase().slice(0, 60);
  const um = (params.get('utm_medium') ?? '').trim().toLowerCase().slice(0, 60);
  const uc = (params.get('utm_campaign') ?? '').trim().slice(0, 80);
  const ux = (params.get('utm_content') ?? '').trim().slice(0, 60);
  const campaign = us || uc || um ? { name: uc || '(none)', source: us || '(none)', medium: um || '(none)', content: ux } : null;

  if (opts.linkLabel) return { channel: 'Link', source: opts.linkLabel, campaign };
  if (params.has('gclid') || params.has('gbraid') || params.has('wbraid')) return { channel: 'Paid', source: 'google ads', campaign };
  if (params.has('msclkid')) return { channel: 'Paid', source: 'microsoft ads', campaign };
  if (us) {
    let channel: Channel = 'Campaign';
    if (/cpc|ppc|paid|display|sem/.test(um)) channel = 'Paid';
    else if (['email', 'e-mail', 'newsletter'].includes(um) || EMAIL_SOURCES.has(us)) channel = 'Email';
    else if (['social', 'social-media', 'sm', 'organic_social'].includes(um) || Object.values(SOCIAL).includes(us) || us in SOCIAL) channel = 'Social';
    else if (['qr', 'print', 'flyer', 'offline', 'event'].includes(um) || ['qr', 'print', 'flyer', 'event'].includes(us)) channel = 'Offline / QR';
    return { channel, source: us, campaign };
  }
  if (params.has('fbclid')) return { channel: 'Social', source: 'facebook', campaign };
  const refHost = hostOf(opts.referrer);
  if (refHost) {
    const host = stripHost(refHost).slice(0, 80);
    const search = SEARCH_RE.exec(host);
    if (search && !host.startsWith('accounts.') && !host.startsWith('mail.')) return { channel: 'Search', source: search[1]!, campaign };
    if (/^(mail|outlook|webmail)\./.test(host) || host === 'outlook.live.com' || host === 'mail.google.com') return { channel: 'Email', source: host, campaign };
    const parts = host.split('.');
    const name = parts.length >= 2 ? parts[parts.length - 2]! : host;
    if (SOCIAL[name]) return { channel: 'Social', source: SOCIAL[name]!, campaign };
    if (opts.isOwnHost(host)) return { channel: 'Internal', source: host, campaign };
    return { channel: 'Referral', source: host, campaign };
  }
  const ref = (params.get('ref') ?? params.get('src') ?? params.get('source') ?? '').trim().toLowerCase().slice(0, 60);
  if (ref) return { channel: 'Referral', source: ref, campaign };
  return { channel: 'Direct', source: '(direct)', campaign };
}

/** Lower-cased path without query, hash or trailing slash, capped at 120 characters. */
export function normPath(p: string | null | undefined): string {
  if (!p) return '(unknown)';
  let raw = p.split('?')[0]!.split('#')[0]! || '/';
  if (/^https?:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).pathname;
    } catch {
      /* keep */
    }
  }
  if (raw.length > 1 && raw.endsWith('/')) raw = raw.replace(/\/+$/, '') || '/';
  // Lowercase can expand a character. Bound the resulting key and keep it URL-safe
  // when the cut lands between two UTF-16 code units of the same character.
  return raw.toLowerCase().slice(0, 120).replace(/[\uD800-\uDBFF]$/, '\uFFFD');
}
