/**
 * A small in-memory stand-in for the PostgREST query builder, enough for the
 * payment feed service and sync: select (column lists ignored), insert,
 * update, eq / neq / is / not-is / in / lt / lte filters, maybeSingle /
 * single, and order / limit / range as no-ops. `or` takes the one shape the
 * booked marks send: rows after (updated_at, id).
 */
type Row = Record<string, unknown>
type Filter = (row: Row) => boolean
type Answer = { data: unknown; error: { code: string; message: string } | null; count?: number }

export interface FakeDb {
  tables: Record<string, Row[]>
  client: { from: (table: string) => unknown }
  inserts: Array<{ table: string; row: Row }>
  updates: Array<{ table: string; patch: Row; matched: number }>
  /** Tables whose next write answers with this error, once. */
  failNextWrite: Record<string, { code: string; message: string }>
}

function compare(a: unknown, b: unknown): number {
  const x = String(a)
  const y = String(b)
  return x < y ? -1 : x > y ? 1 : 0
}

export function createFakeDb(seed: Record<string, Row[]> = {}): FakeDb {
  const tables: Record<string, Row[]> = Object.fromEntries(Object.entries(seed).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]))
  const db: FakeDb = { tables, inserts: [], updates: [], failNextWrite: {}, client: { from: (table: string) => builder(table) } }
  let nextId = 1

  function builder(table: string) {
    const filters: Filter[] = []
    let mode: 'select' | 'update' | 'insert' = 'select'
    let patch: Row = {}
    let toInsert: Row[] = []
    let single = false
    let returning = false

    const run = (): Answer => {
      const rows = (tables[table] ??= [])
      if (mode !== 'select' && db.failNextWrite[table]) {
        const error = db.failNextWrite[table]
        delete db.failNextWrite[table]
        return { data: null, error }
      }
      if (mode === 'insert') {
        const created = toInsert.map((row) => ({ id: `row-${nextId++}`, ...row }))
        rows.push(...created)
        created.forEach((row) => db.inserts.push({ table, row }))
        return { data: single ? { ...created[0] } : created.map((row) => ({ ...row })), error: null }
      }
      const matched = rows.filter((row) => filters.every((f) => f(row)))
      if (mode === 'update') {
        matched.forEach((row) => Object.assign(row, structuredClone(patch)))
        db.updates.push({ table, patch, matched: matched.length })
        if (!returning) return { data: null, error: null }
      }
      const data = matched.map((row) => structuredClone(row))
      if (single) return { data: data[0] ?? null, error: null }
      return { data, error: null, count: matched.length }
    }

    const filter = (f: Filter) => {
      filters.push(f)
      return chain
    }
    const chain: Record<string, unknown> = {
      select: () => {
        if (mode !== 'select') returning = true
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
      eq: (col: string, value: unknown) => filter((row) => row[col] === value),
      neq: (col: string, value: unknown) => filter((row) => row[col] !== value),
      is: (col: string, value: unknown) => filter((row) => (row[col] ?? null) === value),
      not: (col: string, operator: string, value: unknown) => {
        if (operator !== 'is') throw new Error(`fake-db: unsupported not ${operator}`)
        return filter((row) => (row[col] ?? null) !== value)
      },
      in: (col: string, values: unknown[]) => filter((row) => values.includes(row[col])),
      lt: (col: string, value: unknown) => filter((row) => compare(row[col], value) < 0),
      gte: (col: string, value: unknown) => filter((row) => compare(row[col], value) >= 0),
      lte: (col: string, value: unknown) => filter((row) => compare(row[col], value) <= 0),
      or: (expression: string) => {
        const after = /^updated_at\.gt\.([^,]+),and\(updated_at\.eq\.\1,id\.gt\.([^)]+)\)$/.exec(expression)
        if (!after) throw new Error(`fake-db: unsupported or ${expression}`)
        return filter((row) => compare(row.updated_at, after[1]) > 0 || (row.updated_at === after[1] && compare(row.id, after[2]) > 0))
      },
      order: () => chain,
      limit: () => chain,
      range: () => chain,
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

  return db
}
