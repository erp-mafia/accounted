/**
 * A small in-memory stand-in for the PostgREST query builder, enough for the
 * POS sales sync and booking: select (column lists ignored), insert, update
 * with eq / neq / is / lt / lte / gte / in filters and an or of `col.is.null`
 * and `col.in.(a,b)` terms, maybeSingle / single, order / range / limit as
 * no-ops, and a unique key per table so a racing insert answers 23505 like
 * Postgres.
 */
type Row = Record<string, unknown>
type Filter = (row: Row) => boolean

export interface FakeDb {
  tables: Record<string, Row[]>
  client: { from: (table: string) => unknown }
  inserts: Array<{ table: string; row: Row }>
  updates: Array<{ table: string; patch: Row; matched: number }>
  /** Reads that answer a failed read (failReads). */
  readFailures: Array<{ table: string; columns?: string }>
}

const UNIQUE: Record<string, string[]> = {
  pos_sales_days: ['connection_id', 'business_date'],
}

/** One term of an or filter: `col.is.null` or `col.in.(a,b)`. */
function orTerm(term: string): Filter {
  const isNull = /^(\w+)\.is\.null$/.exec(term)
  if (isNull) return (row) => (row[isNull[1]] ?? null) === null
  const inList = /^(\w+)\.in\.\((.*)\)$/.exec(term)
  if (inList) {
    const values = inList[2].split(',')
    return (row) => values.includes(String(row[inList[1]]))
  }
  throw new Error(`fake-db: unsupported or term ${term}`)
}

/** The top-level terms of an or filter, split on the commas outside parentheses. */
function orTerms(filters: string): string[] {
  const terms: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < filters.length; i++) {
    if (filters[i] === '(') depth++
    else if (filters[i] === ')') depth--
    else if (filters[i] === ',' && depth === 0) {
      terms.push(filters.slice(start, i))
      start = i + 1
    }
  }
  terms.push(filters.slice(start))
  return terms
}

function compare(a: unknown, b: unknown): number {
  const x = String(a)
  const y = String(b)
  return x < y ? -1 : x > y ? 1 : 0
}

export function createFakeDb(seed: Record<string, Row[]> = {}): FakeDb {
  const tables: Record<string, Row[]> = Object.fromEntries(Object.entries(seed).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]))
  const inserts: FakeDb['inserts'] = []
  const updates: FakeDb['updates'] = []
  const readFailures: FakeDb['readFailures'] = []
  let nextId = 1

  function builder(table: string) {
    const filters: Filter[] = []
    let mode: 'select' | 'update' | 'insert' = 'select'
    let patch: Row = {}
    let toInsert: Row[] = []
    let single = false
    let returning = false
    let columns = ''

    const run = (): { data: unknown; error: { code: string; message: string } | null; count?: number } => {
      const rows = (tables[table] ??= [])
      if (mode === 'select' && readFailures.some((f) => f.table === table && (f.columns === undefined || columns.includes(f.columns)))) {
        return { data: null, error: READ_TIMEOUT, count: undefined }
      }
      if (mode === 'insert') {
        const keys = UNIQUE[table]
        for (const row of toInsert) {
          if (keys && rows.some((r) => keys.every((k) => r[k] === row[k]))) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } }
          }
        }
        const created = toInsert.map((row) => ({ id: `row-${nextId++}`, ...row }))
        rows.push(...created)
        created.forEach((row) => inserts.push({ table, row }))
        return { data: single ? created[0] : created, error: null }
      }
      const matched = rows.filter((row) => filters.every((f) => f(row)))
      if (mode === 'update') {
        matched.forEach((row) => Object.assign(row, patch))
        updates.push({ table, patch, matched: matched.length })
        if (!returning) return { data: null, error: null }
      }
      const data = matched.map((row) => ({ ...row }))
      if (single) return { data: data[0] ?? null, error: null }
      return { data, error: null, count: data.length }
    }

    const chain: Record<string, unknown> = {
      select: (cols?: string) => {
        if (mode !== 'select') returning = true
        else columns = cols ?? ''
        return chain
      },
      insert: (value: Row | Row[]) => {
        mode = 'insert'
        toInsert = Array.isArray(value) ? value : [value]
        return chain
      },
      update: (value: Row) => {
        mode = 'update'
        patch = value
        return chain
      },
      eq: (col: string, value: unknown) => {
        filters.push((row) => row[col] === value)
        return chain
      },
      neq: (col: string, value: unknown) => {
        filters.push((row) => row[col] !== value)
        return chain
      },
      is: (col: string, value: unknown) => {
        filters.push((row) => (row[col] ?? null) === value)
        return chain
      },
      in: (col: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[col]))
        return chain
      },
      or: (filterList: string) => {
        const terms = orTerms(filterList).map(orTerm)
        filters.push((row) => terms.some((term) => term(row)))
        return chain
      },
      lt: (col: string, value: unknown) => {
        filters.push((row) => compare(row[col], value) < 0)
        return chain
      },
      lte: (col: string, value: unknown) => {
        filters.push((row) => compare(row[col], value) <= 0)
        return chain
      },
      gte: (col: string, value: unknown) => {
        filters.push((row) => compare(row[col], value) >= 0)
        return chain
      },
      order: () => chain,
      range: () => chain,
      limit: () => chain,
      maybeSingle: () => {
        single = true
        return chain
      },
      single: () => {
        single = true
        return chain
      },
      then: (resolve: (value: unknown) => void, reject?: (err: unknown) => void) => {
        try {
          resolve(run())
        } catch (err) {
          reject?.(err)
        }
      },
    }
    return chain
  }

  return { tables, inserts, updates, readFailures, client: { from: (table: string) => builder(table) } }
}

/** The answer of a read that fails for a moment: supabase-js does not throw, it answers this. */
export const READ_TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }

/**
 * Make each read of `table` answer a failed read; with `columns`, only the
 * reads whose column list contains it. Writes go through.
 */
export function failReads(db: FakeDb, table: string, columns?: string): void {
  db.readFailures.push({ table, columns })
}
