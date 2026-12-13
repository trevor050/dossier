import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPgDb, createPgliteDb, databaseUrl, type Db } from '../server/db.js';

/**
 * Shared pieces of the agent-facing commands (init, doctor, verify, validate, site apply|show):
 * argument parsing, the `--json` envelope, stable exit codes, and errors that say what to change.
 *
 * JSON mode prints exactly one JSON object on stdout:
 *   success  { "ok": true, ...result }
 *   failure  { "ok": false, "error": { "code": "...", "message": "...", "fix": "..." } }
 * Checks (doctor, verify) print `{ "ok": <all passed>, "checks": [...] }` with exit code 1 when any failed.
 */

export const EXIT = {
  /** Done, or every check passed. */
  ok: 0,
  /** A check failed or the operation failed. */
  failed: 1,
  /** Bad arguments or an invalid config file: change the input. */
  usage: 2,
  /** The environment is not ready: no database configured or reachable, schema not migrated. */
  environment: 3,
} as const;

export class CliError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly exit: number = EXIT.failed,
    readonly fix?: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export type Args = {
  opts: Record<string, string | true>;
  positional: string[];
  str(name: string): string | undefined;
  bool(name: string): boolean;
  json: boolean;
};

/**
 * `--name value` and `--name=value` options plus positionals. Names in `booleans` never take a
 * value. Unknown options are refused (a typo must not be silently ignored by an agent).
 */
export function parseArgs(argv: string[], spec: { booleans?: string[]; strings?: string[] }, usage: string): Args {
  const booleans = new Set([...(spec.booleans ?? []), 'json', 'help']);
  const strings = new Set(spec.strings ?? []);
  const opts: Record<string, string | true> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h') {
      opts.help = true;
      continue;
    }
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (!booleans.has(name) && !strings.has(name)) {
      throw new CliError(`unknown option --${name}`, 'usage', EXIT.usage, usage);
    }
    if (booleans.has(name)) {
      if (eq > 0) throw new CliError(`--${name} takes no value`, 'usage', EXIT.usage, usage);
      opts[name] = true;
    } else if (eq > 0) opts[name] = a.slice(eq + 1);
    else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new CliError(`--${name} needs a value`, 'usage', EXIT.usage, usage);
      opts[name] = next;
      i++;
    }
  }
  return {
    opts,
    positional,
    str: (name) => (typeof opts[name] === 'string' ? (opts[name] as string) : undefined),
    bool: (name) => opts[name] === true,
    json: opts.json === true,
  };
}

/**
 * Open the database named by DATABASE_URL (or `url`). Besides postgres:// URLs this accepts
 * `pglite:<directory>` (an embedded Postgres in a local folder, for trying Dossier and for tests
 * without a server; one process at a time) and `pglite:memory`.
 */
export async function openDb(url: string | undefined = databaseUrl()): Promise<Db> {
  if (!url) {
    throw new CliError(
      'DATABASE_URL is not set',
      'database_url_missing',
      EXIT.environment,
      'Set DATABASE_URL (in the environment or .env) to your Postgres URL, e.g. postgres://user:pass@host:5432/db. To try Dossier locally without Postgres use DATABASE_URL=pglite:./.dossier/db',
    );
  }
  if (url.startsWith('pglite:')) {
    const dir = url.slice('pglite:'.length);
    if (!dir || dir === 'memory') return createPgliteDb();
    const path = resolve(dir);
    mkdirSync(path, { recursive: true });
    return createPgliteDb(path);
  }
  return createPgDb(url);
}

export function isPgliteUrl(url: string | undefined): boolean {
  return Boolean(url?.startsWith('pglite:'));
}

/** Read and parse a JSON file, with errors that name the file and the problem. */
export function readJsonFile(path: string | undefined, usage: string): { path: string; value: unknown } {
  if (!path) throw new CliError('--file <path> is required', 'usage', EXIT.usage, usage);
  const full = resolve(path);
  if (!existsSync(full)) throw new CliError(`${path} does not exist`, 'file_missing', EXIT.usage, `Create it (dossier init writes one) or pass the right --file.`);
  const text = readFileSync(full, 'utf8');
  if (text.length > 2 * 1024 * 1024) throw new CliError(`${path} is larger than 2 MiB`, 'file_too_large', EXIT.usage);
  try {
    return { path: full, value: JSON.parse(text.replace(/^﻿/, '')) };
  } catch (err) {
    throw new CliError(`${path} is not valid JSON: ${err instanceof Error ? err.message : err}`, 'invalid_json', EXIT.usage, 'Fix the JSON syntax (no comments or trailing commas).');
  }
}

/** Print a result: the JSON envelope, or the text form. */
export function emit(args: { json: boolean }, result: Record<string, unknown>, text: () => string): void {
  if (args.json) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  else console.log(text());
}

/** Run a command body, turning CliError (and any other error) into the envelope and an exit code. */
export async function runCommand(argv: string[], body: () => Promise<number | void>): Promise<void> {
  const json = argv.includes('--json');
  try {
    const code = (await body()) ?? EXIT.ok;
    if (code !== EXIT.ok) process.exitCode = code;
  } catch (err) {
    const e =
      err instanceof CliError
        ? err
        : new CliError(err instanceof Error ? err.message : String(err), 'error', EXIT.failed);
    if (json) {
      console.log(
        JSON.stringify({ ok: false, error: { code: e.code, message: e.message, ...(e.fix ? { fix: e.fix } : {}), ...(e.details ? { details: e.details } : {}) } }, null, 2),
      );
    } else {
      console.error(`error: ${e.message}`);
      if (e.fix) console.error(`fix: ${e.fix}`);
    }
    process.exitCode = e.exit;
  }
}

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip' | 'info';
export type Check = { id: string; status: CheckStatus; message: string; fix?: string; data?: unknown };

const MARK: Record<CheckStatus, string> = { pass: 'ok  ', warn: 'warn', fail: 'FAIL', skip: 'skip', info: 'info' };

/** Text form of a check list, one line each, fixes indented under failures and warnings. */
export function formatChecks(checks: Check[]): string {
  return checks
    .map((c) => `${MARK[c.status]}  ${c.id.padEnd(28)} ${c.message}${c.fix && (c.status === 'fail' || c.status === 'warn') ? `\n${' '.repeat(35)}fix: ${c.fix}` : ''}`)
    .join('\n');
}

/** Collector URL: --url, DOSSIER_COLLECT_URL, or derived from DOSSIER_PUBLIC_URL (`<origin>/api/collect`). */
export function collectUrl(explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = explicit ?? env.DOSSIER_COLLECT_URL ?? null;
  if (raw) return raw.replace(/\/+$/, '');
  const pub = (env.DOSSIER_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (!pub) return null;
  try {
    const u = new URL(pub);
    const path = u.pathname.replace(/\/+$/, '');
    if (!path) return `${u.origin}/api/collect`;
    // A dashboard URL with a path (`https://host/api/admin`): the collector is its sibling.
    return `${u.origin}${path.replace(/[^/]*$/, 'collect')}`;
  } catch {
    return null;
  }
}
