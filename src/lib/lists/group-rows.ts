/**
 * Bucket an already-sorted list into labelled sections and flatten it back
 * into one array, so paging, range selection and the detail pager all walk
 * the exact order the table renders.
 *
 * Sorting stays the caller's job: rows arrive sorted and keep that order
 * inside every bucket. This only decides which bucket a row belongs to, what
 * the section is called, and in which order the sections appear.
 */

export interface GroupedRow<T> {
  row: T
  /** null when grouping is off: the caller renders one flat list. */
  groupKey: string | null
}

export interface GroupMeta {
  label: string
  count: number
}

export interface GroupRowsResult<T> {
  rows: GroupedRow<T>[]
  meta: Map<string, GroupMeta>
}

export interface GroupRowsOptions<T> {
  /** Bucket identity plus its display label. Bucket by id, never by a name:
   *  two customers can share one. */
  keyOf: (row: T) => { key: string; label: string }
  /**
   * Section order. A fixed array pins a semantic order (status sections);
   * a comparator sorts the keys that actually occurred (customer by label,
   * month descending). Keys missing from a fixed array are dropped, so it
   * doubles as a whitelist.
   */
  order: readonly string[] | ((a: GroupMeta & { key: string }, b: GroupMeta & { key: string }) => number)
}

/** Grouping off: every row in one flat section with no key. */
export function ungrouped<T>(rows: readonly T[]): GroupRowsResult<T> {
  return { rows: rows.map((row) => ({ row, groupKey: null })), meta: new Map() }
}

export function groupRows<T>(rows: readonly T[], options: GroupRowsOptions<T>): GroupRowsResult<T> {
  const buckets = new Map<string, { label: string; rows: T[] }>()
  for (const row of rows) {
    const { key, label } = options.keyOf(row)
    const bucket = buckets.get(key) ?? { label, rows: [] }
    bucket.rows.push(row)
    buckets.set(key, bucket)
  }

  const keys = Array.isArray(options.order)
    ? (options.order as readonly string[]).filter((key) => buckets.has(key))
    : [...buckets.keys()].sort((a, b) => {
        const compare = options.order as Exclude<GroupRowsOptions<T>['order'], readonly string[]>
        return compare(
          { key: a, label: buckets.get(a)!.label, count: buckets.get(a)!.rows.length },
          { key: b, label: buckets.get(b)!.label, count: buckets.get(b)!.rows.length },
        )
      })

  const flat: GroupedRow<T>[] = []
  const meta = new Map<string, GroupMeta>()
  for (const key of keys) {
    const bucket = buckets.get(key)!
    meta.set(key, { label: bucket.label, count: bucket.rows.length })
    for (const row of bucket.rows) flat.push({ row, groupKey: key })
  }
  return { rows: flat, meta }
}

/** One line of a grouped list as rendered: a section header, or a row. */
export type ListLine<T> =
  | { kind: 'header'; key: string; folded: boolean }
  | { kind: 'row'; row: T; groupKey: string | null }

export interface ListLinesOptions {
  /** Whether sections get a header line at all. */
  headers: boolean
  /** A folded section shows its header alone. Only a section with a header folds. */
  isFolded: (key: string) => boolean
  /** How many lines "Visa fler" has let through. */
  limit: number
}

/**
 * The lines a grouped list renders, cut at `limit`. A section starts with its
 * header, then its rows unless it is folded. Paging counts what takes a line
 * of its own: a row, and a folded section (its header stands for its rows).
 * An open section's header rides along with its first row, so a page never
 * ends on a header without rows, and with nothing folded a list pages by rows
 * as before. `total` is the count the whole list would take.
 */
export function listLines<T>(
  rows: readonly GroupedRow<T>[],
  options: ListLinesOptions,
): { lines: ListLine<T>[]; total: number } {
  const lines: ListLine<T>[] = []
  let total = 0
  let prevKey: string | null | undefined
  for (const entry of rows) {
    const key = entry.groupKey
    const starts = options.headers && key !== null && key !== prevKey
    prevKey = key
    const folded = options.headers && key !== null && options.isFolded(key)
    if (folded) {
      if (!starts) continue
      if (total < options.limit) lines.push({ kind: 'header', key, folded: true })
      total += 1
      continue
    }
    if (total < options.limit) {
      if (starts) lines.push({ kind: 'header', key, folded: false })
      lines.push({ kind: 'row', row: entry.row, groupKey: key })
    }
    total += 1
  }
  return { lines, total }
}
