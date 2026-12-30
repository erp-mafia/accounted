/**
 * The stored row as PostgREST answers the chain's select: every column for
 * `*`, else the named ones and no others. For a createTableMockSupabase
 * resolver, in a test of a column a reader forgot to name (test helper).
 */
export function rowAsSelected(
  chain: { method: string; args: unknown[] }[],
  stored: object,
): Record<string, unknown> {
  const select = String(chain.find((call) => call.method === 'select')?.args[0] ?? '*')
  const named = select
    // What an embedded table selects is not a column of this one.
    .replace(/\([^)]*\)/g, '')
    .split(',')
    .map((column) => column.trim().split(':')[0])
  return Object.fromEntries(Object.entries(stored).filter(([column]) => named.includes('*') || named.includes(column)))
}
