/**
 * A small JSON Schema validator (a subset of draft 2020-12), dependency-free.
 *
 * Dossier's configuration schemas (`schemas/*.schema.json`) are written with exactly the keywords
 * below, so any standard validator (ajv, jsonschema, an editor) agrees with this one on them. The
 * server and the CLI both validate through this module, so there is one set of rules.
 *
 * Supported: type, enum, const, pattern, minLength, maxLength, minimum, maximum, exclusiveMinimum,
 * exclusiveMaximum, multipleOf, items, prefixItems, minItems, maxItems, uniqueItems, properties,
 * required, additionalProperties, propertyNames, minProperties, maxProperties, dependentRequired,
 * oneOf, anyOf, allOf, not, if/then/else, format, $ref (local `#/$defs/...` only). Annotations
 * (title, description, examples, default, $comment, x-*) are ignored.
 *
 * `format` values are checked when a checker is registered (FORMATS below). Other validators
 * treat unknown formats as annotations, so a format can only make this validator stricter.
 */

export type JsonSchema = {
  $schema?: string;
  $id?: string;
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
  $comment?: string;
  title?: string;
  description?: string;
  examples?: unknown[];
  default?: unknown;
  type?: SchemaType | SchemaType[];
  enum?: readonly unknown[];
  const?: unknown;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  items?: JsonSchema | false;
  prefixItems?: JsonSchema[];
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  minProperties?: number;
  maxProperties?: number;
  dependentRequired?: Record<string, readonly string[]>;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
  not?: JsonSchema;
  if?: JsonSchema;
  then?: JsonSchema;
  else?: JsonSchema;
  [annotation: `x-${string}`]: unknown;
};

export type SchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';

export type SchemaError = {
  /** JSON Pointer-ish path of the offending value, e.g. `/settings/funnels/0/steps`. Empty = the root. */
  path: string;
  message: string;
};

/** Checks for `format` values Dossier uses. Each returns true when the string is acceptable. */
export const FORMATS: Record<string, (s: string) => boolean> = {
  'iana-timezone': (s) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: s });
      return true;
    } catch {
      return false;
    }
  },
  'date-time': (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(s) && Number.isFinite(Date.parse(s)),
  uri: (s) => {
    try {
      new URL(s);
      return true;
    } catch {
      return false;
    }
  },
  regex: (s) => {
    try {
      new RegExp(s);
      return true;
    } catch {
      return false;
    }
  },
};

const typeOf = (v: unknown): SchemaType | 'undefined' =>
  v === null
    ? 'null'
    : Array.isArray(v)
      ? 'array'
      : typeof v === 'number'
        ? 'number'
        : typeof v === 'string'
          ? 'string'
          : typeof v === 'boolean'
            ? 'boolean'
            : typeof v === 'object'
              ? 'object'
              : 'undefined';

function matchesType(v: unknown, t: SchemaType): boolean {
  const actual = typeOf(v);
  if (t === 'integer') return actual === 'number' && Number.isInteger(v);
  if (t === 'number') return actual === 'number' && Number.isFinite(v as number);
  return actual === t;
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => equal(x, (b as unknown[])[i]));
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Edit distance, for "did you mean" on unknown fields. */
export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** The closest of `known` to `name`, when it is close enough to be a typo. */
export function suggest(name: string, known: readonly string[]): string | undefined {
  let best: { k: string; d: number } | undefined;
  for (const k of known) {
    const d = editDistance(name.toLowerCase(), k.toLowerCase());
    if (!best || d < best.d) best = { k, d };
  }
  return best && best.d <= Math.max(2, Math.floor(name.length / 3)) ? best.k : undefined;
}

const show = (v: unknown) => {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 60 ? `${s.slice(0, 57)}...` : s;
};

const joinPath = (path: string, key: string | number) => `${path}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;

function resolveRef(root: JsonSchema, ref: string): JsonSchema {
  const m = /^#\/\$defs\/([^/]+)$/.exec(ref);
  const target = m ? root.$defs?.[m[1]!] : undefined;
  if (!target) throw new Error(`schema $ref not found: ${ref}`);
  return target;
}

/**
 * Validate `value` against `schema`. Returns every error found (empty = valid), each with the
 * path of the offending value and a message that says what is expected.
 */
export function validate(schema: JsonSchema, value: unknown, root: JsonSchema = schema, path = ''): SchemaError[] {
  const errors: SchemaError[] = [];
  const err = (message: string, at = path) => errors.push({ path: at, message });

  if (schema.$ref) return validate(resolveRef(root, schema.$ref), value, root, path);

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      err(`expected ${types.join(' or ')}, got ${typeOf(value) === 'number' && !Number.isFinite(value as number) ? 'a non-finite number' : typeOf(value)}`);
      return errors;
    }
  }
  if (schema.const !== undefined && !equal(value, schema.const)) err(`must be ${show(schema.const)}`);
  if (schema.enum && !schema.enum.some((e) => equal(e, value))) {
    const hint = typeof value === 'string' ? suggest(value, schema.enum.filter((e): e is string => typeof e === 'string')) : undefined;
    err(`must be one of ${schema.enum.map(show).join(', ')}${hint ? ` (did you mean ${show(hint)}?)` : ''}; got ${show(value)}`);
  }

  if (typeof value === 'string') {
    const len = [...value].length;
    if (schema.minLength !== undefined && len < schema.minLength) err(schema.minLength === 1 ? 'must not be empty' : `must be at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && len > schema.maxLength) err(`must be at most ${schema.maxLength} characters (got ${len})`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      err(`${show(value)} does not match ${schema['x-pattern-hint'] ? String(schema['x-pattern-hint']) : `the pattern ${schema.pattern}`}`);
    }
    if (schema.format && FORMATS[schema.format] && !FORMATS[schema.format]!(value)) err(`${show(value)} is not a valid ${schema.format}`);
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) err(`must be >= ${schema.minimum} (got ${value})`);
    if (schema.maximum !== undefined && value > schema.maximum) err(`must be <= ${schema.maximum} (got ${value})`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) err(`must be > ${schema.exclusiveMinimum} (got ${value})`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) err(`must be < ${schema.exclusiveMaximum} (got ${value})`);
    if (schema.multipleOf !== undefined && Math.abs(value / schema.multipleOf - Math.round(value / schema.multipleOf)) > 1e-9) {
      err(`must be a multiple of ${schema.multipleOf}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) err(`must have at least ${schema.minItems} item(s) (got ${value.length})`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) err(`must have at most ${schema.maxItems} item(s) (got ${value.length})`);
    if (schema.uniqueItems) {
      for (let i = 0; i < value.length; i++) {
        if (value.findIndex((x) => equal(x, value[i])) !== i) {
          err(`duplicate item ${show(value[i])}`, joinPath(path, i));
          break;
        }
      }
    }
    const prefix = schema.prefixItems ?? [];
    value.forEach((item, i) => {
      if (i < prefix.length) errors.push(...validate(prefix[i]!, item, root, joinPath(path, i)));
      else if (schema.items === false) err('no more items allowed', joinPath(path, i));
      else if (schema.items) errors.push(...validate(schema.items, item, root, joinPath(path, i)));
    });
  }

  if (typeOf(value) === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) err(`must have at least ${schema.minProperties} entr${schema.minProperties === 1 ? 'y' : 'ies'}`);
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) err(`must have at most ${schema.maxProperties} entries (got ${keys.length})`);
    for (const r of schema.required ?? []) if (!(r in obj)) err(`missing required field "${r}"`);
    for (const [k, needs] of Object.entries(schema.dependentRequired ?? {})) {
      if (k in obj) for (const n of needs) if (!(n in obj)) err(`"${k}" needs "${n}"`);
    }
    const props = schema.properties ?? {};
    for (const k of keys) {
      if (schema.propertyNames) {
        for (const e of validate(schema.propertyNames, k, root, joinPath(path, k))) err(`key ${show(k)}: ${e.message}`, e.path);
      }
      if (k in props) errors.push(...validate(props[k]!, obj[k], root, joinPath(path, k)));
      else if (schema.additionalProperties === false) {
        const hint = suggest(k, Object.keys(props));
        err(`unknown field "${k}"${hint ? ` (did you mean "${hint}"?)` : ''}; allowed: ${Object.keys(props).join(', ')}`, joinPath(path, k));
      } else if (typeof schema.additionalProperties === 'object') {
        errors.push(...validate(schema.additionalProperties, obj[k], root, joinPath(path, k)));
      }
    }
  }

  for (const sub of schema.allOf ?? []) errors.push(...validate(sub, value, root, path));
  if (schema.anyOf && !schema.anyOf.some((s) => !validate(s, value, root, path).length)) {
    err(schema['x-anyof-hint'] ? String(schema['x-anyof-hint']) : 'does not match any allowed shape');
  }
  if (schema.oneOf) {
    const results = schema.oneOf.map((s) => validate(s, value, root, path));
    const passing = results.filter((r) => !r.length).length;
    if (passing !== 1) {
      if (schema['x-oneof-hint']) err(String(schema['x-oneof-hint']));
      else if (passing > 1) err('matches more than one allowed shape');
      else errors.push(...results.reduce((a, b) => (b.length < a.length ? b : a)));
    }
  }
  if (schema.not && !validate(schema.not, value, root, path).length) err(schema['x-not-hint'] ? String(schema['x-not-hint']) : 'is not allowed');
  if (schema.if) {
    const branch = validate(schema.if, value, root, path).length ? schema.else : schema.then;
    if (branch) errors.push(...validate(branch, value, root, path));
  }
  return errors;
}

/** One line per error: `<path>: <message>`, the root written as `(root)`. */
export function formatErrors(errors: SchemaError[], prefix = ''): string {
  return errors.map((e) => `${prefix}${e.path || '(root)'}: ${e.message}`).join('\n');
}
