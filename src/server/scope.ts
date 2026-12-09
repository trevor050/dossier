/**
 * Query scope
 * -----------
 * Every dashboard query reads one site, a time window, and by default leaves out bots
 * and team (staff) traffic. Build the WHERE clause with these helpers instead of
 * re-deriving it per view, so a new view cannot forget the site or the team filter.
 *
 *   const { where, params } = sessionScope({ siteId, days: 30 }, 's');
 *   db.query(`SELECT ... FROM sessions s WHERE ${where} AND ...`, params);
 *
 * Pass `offset` when the query already has numbered parameters before the scope's.
 */

export type Scope = {
  siteId: string;
  /** Sessions/events newer than this many days. Ignored when `from` is given. */
  days?: number;
  from?: Date;
  to?: Date;
  includeBots?: boolean;
  /** Include traffic from team networks and server events marked staff. Default false. */
  includeStaff?: boolean;
};

export type ScopedWhere = { where: string; params: unknown[] };

function windowParams(scope: Scope): { from: string; to: string | null } {
  const from = scope.from ?? new Date(Date.now() - (scope.days ?? 30) * 86_400_000);
  return { from: from.toISOString(), to: scope.to ? scope.to.toISOString() : null };
}

/** WHERE fragment over `sessions` (aliased `alias`): site, window on started_at, bots, staff. */
export function sessionScope(scope: Scope, alias = 's', offset = 0): ScopedWhere {
  const p = (n: number) => `$${offset + n}`;
  const { from, to } = windowParams(scope);
  return {
    where: [
      `${alias}.site_id = ${p(1)}`,
      `${alias}.started_at > ${p(2)}::timestamptz`,
      `(${p(3)}::timestamptz IS NULL OR ${alias}.started_at <= ${p(3)}::timestamptz)`,
      `(${p(4)}::boolean OR COALESCE(${alias}.is_bot, false) = false)`,
      `(${p(5)}::boolean OR ${alias}.staff = false)`,
    ].join(' AND '),
    params: [scope.siteId, from, to, scope.includeBots === true, scope.includeStaff === true],
  };
}

/**
 * WHERE fragment over `events` (aliased `alias`): site, window on ts, staff. Server events
 * with no session are included; bot filtering needs the session, so join it when it matters.
 */
export function eventScope(scope: Scope, alias = 'e', offset = 0): ScopedWhere {
  const p = (n: number) => `$${offset + n}`;
  const { from, to } = windowParams(scope);
  return {
    where: [
      `${alias}.site_id = ${p(1)}`,
      `${alias}.ts > ${p(2)}::timestamptz`,
      `(${p(3)}::timestamptz IS NULL OR ${alias}.ts <= ${p(3)}::timestamptz)`,
      `(${p(4)}::boolean OR ${alias}.staff = false)`,
    ].join(' AND '),
    params: [scope.siteId, from, to, scope.includeStaff === true],
  };
}
