/** Runtime configuration, read from environment variables on each call (cheap, and test friendly). */
export type DossierConfig = {
  adminToken: string | null;
  /** Dashboard sign-in methods (DOSSIER_AUTH, comma separated). Default: token. */
  authModes: AuthMode[];
  /** Cloudflare Access verification (DOSSIER_CF_TEAM_DOMAIN, DOSSIER_CF_AUD, DOSSIER_ADMIN_EMAILS). */
  access: { teamDomain: string; audiences: string[]; allowedEmails: string[] };
  ipinfoToken: string | null;
  ipinfoApi: 'lite' | 'standard';
  ipwhois: boolean;
  ptr: boolean;
  botThreshold: number;
  linkThreshold: number;
  allowedHosts: string[];
  allowLocalhost: boolean;
  replayMaxBytesPerSession: number;
  maxEventsPerSession: number;
  /** Relay requests per server key per minute in this process. */
  relayRateLimit: number;
  /** How much of each IP address is stored. Cookieless visits never store more than `truncated`. */
  ipStorage: IpStorage;
  /** Where link notifications are posted. Empty disables notifications. */
  notifyUrls: string[];
  /** Force a payload format instead of detecting it from the URL. */
  notifyFormat: NotifyFormat | null;
  /** Sent as a bearer token to JSON and ntfy endpoints (e.g. an ntfy access token). */
  notifyToken: string | null;
  /** Hours of quiet after which a returning recipient triggers another notification. 0 = first open only. */
  notifyReturnHours: number;
  /** Public base URL used for dashboard links in notifications. */
  publicUrl: string | null;
  /** Custom event names shown as goals, with optional display labels. */
  goals: Goal[];
};

export type IpStorage = 'full' | 'truncated' | 'none';
export type AuthMode = 'token' | 'cloudflare-access';
export type NotifyFormat = 'json' | 'ntfy' | 'discord' | 'slack';
export type Goal = { name: string; label: string };

const NOTIFY_FORMATS: NotifyFormat[] = ['json', 'ntfy', 'discord', 'slack'];
const GOAL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** `contact_intent:Reached out, booked` -> [{ name: 'contact_intent', label: 'Reached out' }, { name: 'booked', label: 'booked' }]. */
export function parseGoals(value: string | undefined): Goal[] {
  const goals: Goal[] = [];
  for (const part of String(value ?? '').split(',')) {
    const [rawName, ...rest] = part.split(':');
    const name = (rawName ?? '').trim();
    if (!GOAL_NAME_RE.test(name) || goals.some((g) => g.name === name)) continue;
    const label = rest.join(':').trim().slice(0, 40) || name;
    goals.push({ name, label });
  }
  return goals.slice(0, 20);
}

function authModes(value: string | undefined): AuthMode[] {
  const modes = String(value ?? '')
    .split(',')
    .map((m) => m.trim().toLowerCase())
    .map((m) => (m === 'cloudflare' || m === 'cf-access' || m === 'access' ? 'cloudflare-access' : m))
    .filter((m): m is AuthMode => m === 'token' || m === 'cloudflare-access');
  return modes.length ? [...new Set(modes)] : ['token'];
}

const list = (value: string | undefined) =>
  String(value ?? '')
    .split(/[\s,]+/)
    .map((v) => v.trim())
    .filter(Boolean);

function ipStorage(value: string | undefined): IpStorage {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'truncated' || v === 'none' ? v : 'full';
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value == null || value === '') return fallback;
  return !['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase());
}

function num(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function getConfig(env: NodeJS.ProcessEnv = process.env): DossierConfig {
  const hosts = [env.DOSSIER_ALLOWED_HOSTS, env.REPORT_ALLOWED_HOSTS]
    .filter(Boolean)
    .flatMap((v) => String(v).split(','))
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const production = env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production';
  return {
    adminToken: (env.DOSSIER_ADMIN_TOKEN || env.ADMIN_TOKEN || '').trim() || null,
    authModes: authModes(env.DOSSIER_AUTH),
    access: {
      teamDomain: (env.DOSSIER_CF_TEAM_DOMAIN ?? '').trim(),
      audiences: list(env.DOSSIER_CF_AUD),
      allowedEmails: list(env.DOSSIER_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    },
    ipinfoToken: (env.IPINFO_TOKEN || '').trim() || null,
    ipinfoApi: env.IPINFO_API === 'standard' ? 'standard' : 'lite',
    ipwhois: bool(env.DOSSIER_IPWHOIS, false),
    ptr: bool(env.DOSSIER_PTR, true),
    botThreshold: num(env.BOT_SCORE_THRESHOLD, 6, 1, 100),
    linkThreshold: num(env.DOSSIER_LINK_THRESHOLD, 0.5, 0.05, 1),
    allowedHosts: hosts,
    allowLocalhost: bool(env.DOSSIER_ALLOW_LOCALHOST, !production),
    replayMaxBytesPerSession: Math.floor(num(env.DOSSIER_REPLAY_MAX_MB, 5, 0.1, 100) * 1024 * 1024),
    maxEventsPerSession: num(env.DOSSIER_MAX_EVENTS_PER_SESSION, 5000, 100, 100_000),
    relayRateLimit: Math.floor(num(env.DOSSIER_RELAY_RATE_LIMIT, 6000, 1, 100_000)),
    ipStorage: ipStorage(env.DOSSIER_IP_STORAGE),
    notifyUrls: String(env.DOSSIER_NOTIFY_URL ?? '')
      .split(/[\s,]+/)
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//i.test(u)),
    notifyFormat: NOTIFY_FORMATS.find((f) => f === (env.DOSSIER_NOTIFY_FORMAT ?? '').trim().toLowerCase()) ?? null,
    notifyToken: (env.DOSSIER_NOTIFY_TOKEN ?? '').trim() || null,
    notifyReturnHours: num(env.DOSSIER_NOTIFY_RETURN_HOURS, 6, 0, 24 * 365),
    publicUrl: (env.DOSSIER_PUBLIC_URL ?? '').trim().replace(/\/+$/, '') || null,
    goals: parseGoals(env.DOSSIER_GOALS),
  };
}

/** Admin tokens shorter than this are refused outright. */
export const MIN_ADMIN_TOKEN_LENGTH = 16;
