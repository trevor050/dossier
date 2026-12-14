/**
 * What a board route (`#/site/board/<id>`, or an old `#/boards` bookmark) shows. The boards module
 * is mounted, and its endpoints called, only once the site is known to have boards:
 *   - `wait`: the site's board list is still loading;
 *   - `fallback`: the site has no boards (the module is off), show the default section instead;
 *   - `{ id }`: the board to open (an unknown id opens the first board).
 * Pure, so the root test suite checks it (test/metrics.test.ts).
 */
export type BoardRoute = 'wait' | 'fallback' | { id: string };

export function boardRoute(board: string | undefined, site: { pending: boolean; boards: ReadonlyArray<{ id: string }> }): BoardRoute {
  if (site.pending) return 'wait';
  const first = site.boards[0];
  if (!first) return 'fallback';
  return { id: site.boards.find((b) => b.id === board)?.id ?? first.id };
}
