/**
 * Logging. Text by default (`[dossier] message`); one JSON object per line when
 * DOSSIER_LOG_FORMAT=json, which `dossier serve` also picks when stdout is not a
 * terminal (containers, systemd). Never log request bodies, IPs or secrets.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFormat = 'text' | 'json';

let format: LogFormat | null = null;

export function setLogFormat(next: LogFormat): void {
  format = next;
}

export function logFormat(env: NodeJS.ProcessEnv = process.env): LogFormat {
  if (format) return format;
  return (env.DOSSIER_LOG_FORMAT ?? '').trim().toLowerCase() === 'json' ? 'json' : 'text';
}

export function log(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
  const out = level === 'error' || level === 'warn' ? console.error : console.log;
  if (logFormat() === 'json') {
    out(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));
    return;
  }
  const { scope, ...rest } = fields;
  const extra = Object.entries(rest)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ');
  out(`[dossier] ${typeof scope === 'string' ? `${scope}: ` : ''}${msg}${extra ? ` ${extra}` : ''}`);
}
