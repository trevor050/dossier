/**
 * Exact metric values. A value is a whole number of micro-units (bigint, 10^-6), the same fixed
 * point as the `metric_points.value NUMERIC(24,6)` column, so merging, storing, adding up and
 * comparing against thresholds never goes through binary floating point. Values become JS numbers
 * only when a response is serialized.
 */

export type Micro = bigint;

export const SCALE = 1_000_000n;
export const DECIMALS = 6;
/** Largest magnitude one point may carry (10^15). */
export const POINT_MAX: Micro = 10n ** 15n * SCALE;
/** NUMERIC(24,6) holds magnitudes below 10^18. */
export const STORE_MAX: Micro = 10n ** 18n * SCALE;

const DECIMAL_RE = /^(-?)(\d{1,30})(?:\.(\d+))?$/;

/**
 * A decimal string (`"12.5"`, `"-0.000001"`) as micro-units. Returns an error text for anything
 * else, or for more than 6 decimal places (they would be rounded away silently).
 */
export function parseDecimalText(s: string): Micro | string {
  const m = DECIMAL_RE.exec(s.trim());
  if (!m) return 'must be a decimal number such as "12.5"';
  const frac = m[3] ?? '';
  if (frac.length > DECIMALS) return `has more than ${DECIMALS} decimal places`;
  const v = BigInt(m[2]!) * SCALE + BigInt(frac.padEnd(DECIMALS, '0') || '0');
  return m[1] ? -v : v;
}

/**
 * A point value from JSON: a finite number (rounded to 6 decimal places, the precision a JSON
 * number already has at that size) or a decimal string for exact values. Error text otherwise.
 */
export function parseValue(v: unknown): Micro | string {
  let x: Micro | string;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 'must be a finite number';
    if (Math.abs(v) > 1e15) return 'must be within ±1e15';
    x = parseDecimalText(v.toFixed(DECIMALS));
  } else if (typeof v === 'string') {
    x = parseDecimalText(v);
  } else {
    return 'must be a number or a decimal string';
  }
  if (typeof x === 'string') return x;
  if (x > POINT_MAX || x < -POINT_MAX) return 'must be within ±1e15';
  return x;
}

/** A `numeric` read from Postgres as text (any scale up to 6 decimals; more are rounded half away from zero). */
export function fromDb(s: string | number | bigint | null | undefined): Micro {
  if (s === null || s === undefined) return 0n;
  if (typeof s === 'bigint') return s * SCALE;
  const text = typeof s === 'number' ? s.toFixed(DECIMALS) : s;
  const m = DECIMAL_RE.exec(text.trim());
  if (!m) throw new Error(`not a decimal: ${text}`);
  const frac = m[3] ?? '';
  let v = BigInt(m[2]!) * SCALE + BigInt(frac.slice(0, DECIMALS).padEnd(DECIMALS, '0') || '0');
  if (frac.length > DECIMALS && frac[DECIMALS]! >= '5') v += 1n;
  return m[1] ? -v : v;
}

/** Threshold or other configured number as micro-units. */
export const fromNumber = (n: number): Micro => fromDb(n.toFixed(DECIMALS));

/** Exact decimal text (`"12.5"`, `"-0.000001"`, `"0"`). */
export function format(x: Micro): string {
  const neg = x < 0n;
  const a = neg ? -x : x;
  const whole = a / SCALE;
  const frac = (a % SCALE).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** The nearest JS number (for JSON responses and display only). */
export const toNumber = (x: Micro): number => Number(format(x));

export const sumMicro = (xs: readonly Micro[]): Micro => xs.reduce((a, b) => a + b, 0n);
export const maxMicro = (xs: readonly Micro[]): Micro => xs.reduce((a, b) => (b > a ? b : a));

/** `x / n`, rounded half away from zero to a micro-unit. */
export function divRound(x: Micro, n: number): Micro {
  const d = BigInt(n);
  const q = x / d;
  const r = x % d;
  const twice = (r < 0n ? -r : r) * 2n;
  if (twice >= d) return x < 0n ? q - 1n : q + 1n;
  return q;
}
