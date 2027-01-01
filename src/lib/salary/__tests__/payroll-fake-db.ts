/**
 * In-memory tables for the salary-run golden fixture.
 *
 * The queue-based mocks answer queries in the order they are awaited, so they
 * pin HOW a calculation talks to the database, not WHAT it leaves behind. A
 * fixture that must survive a change of query shape (per employee to once
 * per run) needs the opposite: this fake applies the filters, embeds and
 * writes the calculation uses to plain arrays, so the same scenario can be
 * run against any query plan and the stored rows compared.
 *
 * PostgREST behaviour it keeps, because a difference here would hide a real
 * bug:
 *   - a read returns at most 1000 rows unless `.range()` pages it;
 *   - SQL comparison semantics: NULL never matches eq/neq/gt/lt/in;
 *   - a multi-row insert or upsert sends the union of the rows' keys, and a
 *     row without one of them writes NULL, or the column's default when the
 *     insert says `defaultToNull: false`; `undefined` values are dropped like
 *     JSON drops them;
 *   - that NULL is refused in a column that is NOT NULL with a default
 *     (NOT_NULL_DEFAULTS), as Postgres refuses it;
 *   - an upsert checks NOT NULL on the proposed row before it resolves the
 *     conflict, so a partial upsert payload fails as it does in Postgres;
 *   - salary_run_employees.updated_at is stamped on insert and on every
 *     update of the row, changed or not (UPDATED_AT_TABLES);
 *   - approve_salary_run moves a run to approved only while no
 *     calculation's save holds it and its roster is the one the approval
 *     checked, and begin_salary_run_save holds a draft whose roster is as
 *     read with a new save token (FUNCTIONS, the migrations' own rules);
 *   - a write to a run's roster rows or payslip lines that names a hold in
 *     its x-accounted-salary-run-open header is refused ('refuse') or left
 *     out ('skip') for a row whose run is past review, a payslip line held
 *     that way clears its roster row's calculation, and a write that names a
 *     save in x-accounted-salary-save is refused once the run's save token
 *     is another (OPEN_RUN_HOLD_TABLES, the salary_run_employees_while_open
 *     and salary_line_items_while_open triggers).
 *   - a write to an input table that names its reach in
 *     x-accounted-salary-input is refused when a draft it names is past
 *     draft, and clears the calculation of the rows it reaches on every run
 *     before approval it does not spare (INPUT_REACH, the
 *     salary_input_clears_open_runs triggers).
 *
 * Every executed statement is recorded in `queries`, which is what the
 * query-count measurements read.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export type Row = Record<string, unknown>

type Op = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'is' | 'not_is' | 'cs'

interface Condition {
  path: string
  op: Op
  value: unknown
}

type Filter = { kind: 'and'; condition: Condition } | { kind: 'or'; conditions: Condition[] }

interface Relation {
  table: string
  kind: 'one' | 'many'
  localKey: string
  foreignKey: string
}

/** The embeds the salary calculation reads, by parent table and target table. */
const RELATIONS: Record<string, Record<string, Relation>> = {
  salary_run_employees: {
    employees: { table: 'employees', kind: 'one', localKey: 'employee_id', foreignKey: 'id' },
    salary_line_items: {
      table: 'salary_line_items',
      kind: 'many',
      localKey: 'id',
      foreignKey: 'salary_run_employee_id',
    },
    salary_runs: { table: 'salary_runs', kind: 'one', localKey: 'salary_run_id', foreignKey: 'id' },
  },
  salary_runs: {
    salary_run_employees: { table: 'salary_run_employees', kind: 'many', localKey: 'id', foreignKey: 'salary_run_id' },
  },
  salary_line_items: {
    salary_run_employees: {
      table: 'salary_run_employees',
      kind: 'one',
      localKey: 'salary_run_employee_id',
      foreignKey: 'id',
    },
  },
  expense_claims: {
    journal_entries: { table: 'journal_entries', kind: 'one', localKey: 'journal_entry_id', foreignKey: 'id' },
  },
}

/** NOT NULL columns without a default, checked on every proposed row. */
const NOT_NULL: Record<string, string[]> = {
  salary_run_employees: [
    'salary_run_id',
    'employee_id',
    'company_id',
    'employment_degree',
    'monthly_salary',
    'salary_type',
  ],
  salary_line_items: ['salary_run_employee_id', 'company_id', 'item_type', 'description', 'amount'],
}

/**
 * NOT NULL columns with a default: an insert may leave the column out, never
 * send NULL in it. A column no row names is not filled in here.
 */
const NOT_NULL_DEFAULTS: Record<string, Row> = {
  salary_line_items: {
    is_taxable: true,
    is_avgift_basis: true,
    is_vacation_basis: true,
    is_gross_deduction: false,
    is_net_deduction: false,
    sort_order: 0,
    settles_variable_vacation_pay: false,
    dimensions: {},
  },
}

/**
 * Tables whose updated_at Postgres keeps: NOT NULL DEFAULT now(), and a BEFORE
 * UPDATE trigger that stamps every updated row whether or not a value changed
 * (sre_updated_at, 20260414120000_salary_module.sql). The calculation saves a
 * roster row only while its updated_at is the one it read, so the fake keeps
 * it as well, from a clock that moves on with every stamp.
 */
const UPDATED_AT_TABLES = new Set(['salary_run_employees'])

const MAX_ROWS = 1000

/** Tables whose writes a request can hold to their run being before approval (lib/salary/open-run.ts). */
const OPEN_RUN_HOLD_TABLES = new Set(['salary_run_employees', 'salary_line_items'])
const OPEN_RUN_HEADER = 'x-accounted-salary-run-open'
const SAVE_HEADER = 'x-accounted-salary-save'
const INPUT_HEADER = 'x-accounted-salary-input'

/** Whose roster rows a write to an input table reaches (the triggers' argument). */
const INPUT_REACH: Record<string, 'employee' | 'employee_id' | 'company' | 'run'> = {
  employees: 'employee',
  salary_absence_days: 'employee_id',
  salary_worked_days: 'employee_id',
  salary_pay_inputs: 'employee_id',
  employee_benefits: 'employee_id',
  employee_recurring_lines: 'employee_id',
  employee_opening_balances: 'employee_id',
  shift_premium_rules: 'company',
  salary_pay_types: 'company',
  salary_runs: 'run',
}

interface SelectItem {
  kind: 'star' | 'column' | 'embed'
  name: string
  alias?: string
  inner?: boolean
  children?: SelectItem[]
}

function splitTopLevel(input: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const ch of input) {
    if (ch === '(') depth += 1
    if (ch === ')') depth -= 1
    if (ch === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

function parseSelect(input: string): SelectItem[] {
  return splitTopLevel(input).map((part) => {
    if (part === '*') return { kind: 'star', name: '*' }
    const open = part.indexOf('(')
    if (open === -1) {
      // `alias:column->key` reads one key of a JSON column.
      const [alias, column] = part.includes('->') ? part.split(':') : [undefined, part]
      return { kind: 'column', name: column, alias }
    }
    const head = part.slice(0, open)
    const body = part.slice(open + 1, part.lastIndexOf(')'))
    const [aliasOrTable, maybeTable] = head.includes(':') ? head.split(':') : [head, head]
    const tableSpec = maybeTable ?? aliasOrTable
    const [table, hint] = tableSpec.split('!')
    return {
      kind: 'embed',
      name: table,
      alias: head.includes(':') ? aliasOrTable : table,
      inner: hint === 'inner',
      children: parseSelect(body),
    }
  })
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  const sa = String(a)
  const sb = String(b)
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

function readPath(row: Row, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => {
    if (value === null || value === undefined) return undefined
    return (value as Row)[key]
  }, row)
}

function matches(row: Row, condition: Condition): boolean {
  const value = readPath(row, condition.path)
  switch (condition.op) {
    case 'is':
      return condition.value === null ? value === null || value === undefined : value === condition.value
    case 'not_is':
      return condition.value === null ? value !== null && value !== undefined : value !== condition.value
    case 'in':
      return (
        value !== null &&
        value !== undefined &&
        (condition.value as unknown[]).some((candidate) => compare(value, candidate) === 0)
      )
    case 'cs':
      // An array column that contains every listed element (PostgREST cs, @>).
      return (
        Array.isArray(value) &&
        (condition.value as unknown[]).every((wanted) => value.some((held) => compare(held, wanted) === 0))
      )
    default:
      break
  }
  if (value === null || value === undefined || condition.value === null) return false
  const order = compare(value, condition.value)
  switch (condition.op) {
    case 'eq':
      return order === 0
    case 'neq':
      return order !== 0
    case 'gt':
      return order > 0
    case 'gte':
      return order >= 0
    case 'lt':
      return order < 0
    case 'lte':
      return order <= 0
  }
}

/** `col.op.value` conditions of a PostgREST `or=(...)` filter (flat lists only). */
function parseOr(expression: string): Condition[] {
  return splitTopLevel(expression).map((part) => {
    const [path, op, ...rest] = part.split('.')
    const raw = rest.join('.')
    if (op === 'is') return { path, op: 'is', value: raw === 'null' ? null : raw === 'true' }
    if (op === 'in') return { path, op: 'in', value: raw.replace(/^\(|\)$/g, '').split(',') }
    if (op === 'cs') return { path, op: 'cs', value: raw.replace(/^\{|\}$/g, '').split(',') }
    return { path, op: op as Op, value: raw }
  })
}

/** JSON round trip: what actually reaches PostgREST. */
function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export interface QueryRecord {
  /** The table, or for a function call (op 'rpc') the function's name. */
  table: string
  op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' | 'rpc'
  rows: number
}

export interface PayrollFakeDbOptions {
  /**
   * Answer this statement with a database error instead of running it: an
   * injected failure for true, or the error given (PostgREST's PGRST204 for a
   * column it does not know, say). A write's statement comes with its values.
   */
  failOn?: (query: {
    table: string
    op: QueryRecord['op']
    values?: Row | Row[]
  }) => boolean | { code: string; message: string }
  /**
   * Called as each statement starts: a test can change rows in between. A
   * returned promise holds the statement until it settles, so another
   * session's whole write can land at that point.
   */
  beforeStatement?: (query: { table: string; op: QueryRecord['op'] }) => void | Promise<void>
}

export function createPayrollFakeDb(seed: Record<string, Row[]>, options: PayrollFakeDbOptions = {}) {
  let ticks = 0
  let saveTokens = 0
  const now = () => new Date(Date.UTC(2026, 0, 1) + ++ticks).toISOString()
  /** What the database's default and trigger do to updated_at. */
  const stamp = (table: string, row: Row, written: 'inserted' | 'updated') => {
    if (!UPDATED_AT_TABLES.has(table)) return
    if (written === 'updated' || row.updated_at == null) row.updated_at = now()
  }

  const tables: Record<string, Row[]> = {}
  for (const [name, rows] of Object.entries(seed)) {
    tables[name] = rows.map((row) => wire(row))
    for (const row of tables[name]) stamp(name, row, 'inserted')
  }
  const queries: QueryRecord[] = []
  let sequence = 0
  const nextId = (table: string) => {
    sequence += 1
    return `${table}-new-${String(sequence).padStart(4, '0')}`
  }

  const notNullViolation = (table: string, row: Row) => {
    const column =
      (NOT_NULL[table] ?? []).find((c) => row[c] === null || row[c] === undefined) ??
      Object.keys(NOT_NULL_DEFAULTS[table] ?? {}).find((c) => row[c] === null)
    return column
      ? { code: '23502', message: `null value in column "${column}" of relation "${table}" violates not-null constraint` }
      : null
  }

  /** The rows a multi-row write proposes: union of keys, missing = NULL, or the column's default when asked for. */
  const proposedRows = (table: string, values: Row | Row[], defaultToNull: boolean): Row[] => {
    if (!Array.isArray(values)) return [wire(values)]
    const columns = [...new Set(values.flatMap((row) => Object.keys(row)))]
    const missing = (c: string) => (defaultToNull ? null : structuredClone(NOT_NULL_DEFAULTS[table]?.[c] ?? null))
    return values.map((row) => {
      const sent = wire(row)
      return Object.fromEntries(columns.map((c) => [c, sent[c] === undefined ? missing(c) : sent[c]]))
    })
  }

  const project = (table: string, row: Row, items: SelectItem[]): Row | null => {
    const out: Row = {}
    for (const item of items) {
      if (item.kind === 'star') Object.assign(out, wire(row))
      else if (item.kind === 'column') {
        const value = readPath(row, item.name.replaceAll('->', '.'))
        out[item.alias ?? item.name] = value === undefined ? null : wire(value)
      }
      else {
        const relation = RELATIONS[table]?.[item.name]
        if (!relation) throw new Error(`payroll-fake-db: no relation ${table} -> ${item.name}`)
        const targets = (tables[relation.table] ?? []).filter(
          (candidate) => candidate[relation.foreignKey] === row[relation.localKey],
        )
        const projected = targets.map((target) => project(relation.table, target, item.children ?? []) as Row)
        out[item.alias ?? item.name] = relation.kind === 'one' ? (projected[0] ?? null) : projected
      }
    }
    return out
  }

  const from = (table: string) => {
    const store = (tables[table] ??= [])
    let op: QueryRecord['op'] = 'select'
    let selectItems: SelectItem[] | null = null
    let payload: Row | Row[] | null = null
    let onConflict = 'id'
    let defaultToNull = true
    const filters: Filter[] = []
    const orders: Array<{ column: string; ascending: boolean }> = []
    let range: [number, number] | null = null
    let limit: number | null = null
    let single: 'single' | 'maybeSingle' | null = null
    const headers: Record<string, string> = {}

    /**
     * The request's holds on this write's rows (the triggers): an error that
     * refuses the whole statement, the rows a 'skip' leaves out, and the
     * roster rows whose calculation a held payslip line clears.
     */
    const holds = (rows: Row[]) => {
      const open = headers[OPEN_RUN_HEADER] === 'refuse' || headers[OPEN_RUN_HEADER] === 'skip' ? headers[OPEN_RUN_HEADER] : null
      const save = headers[SAVE_HEADER] ?? null
      const closed = new Set<Row>()
      const parents = new Set<string>()
      if (!OPEN_RUN_HOLD_TABLES.has(table) || (!open && !save)) return { error: null, closed, parents }
      for (const row of rows) {
        const sreId = table === 'salary_line_items' ? (row.salary_run_employee_id as string) : null
        const runId =
          table === 'salary_run_employees'
            ? row.salary_run_id
            : (tables.salary_run_employees ?? []).find((sre) => sre.id === sreId)?.salary_run_id
        const run = (tables.salary_runs ?? []).find((candidate) => candidate.id === runId)
        if (!run) continue
        if (save && run.save_token !== save) {
          return { error: { code: 'PT409', message: 'SALARY_RUN_SAVE_TAKEN_OVER', hint: null }, closed, parents }
        }
        if (open && run.status !== 'draft' && run.status !== 'review') {
          if (open === 'refuse') {
            return { error: { code: 'PT409', message: 'SALARY_RUN_NOT_OPEN', hint: run.status as string }, closed, parents }
          }
          closed.add(row)
          continue
        }
        if (open && sreId) parents.add(sreId)
      }
      return { error: null, closed, parents }
    }
    /** What the input trigger does with the written rows: a refusal, or the clears. Nothing written, nothing done. */
    const reachOf = (rows: Row[]): { error: Row | null; clear: () => void } => {
      const named = headers[INPUT_HEADER]
      const scope = INPUT_REACH[table]
      if (!named || !scope || rows.length === 0) return { error: null, clear: () => {} }
      const { spared, drafts } = JSON.parse(named) as { spared: string[]; drafts: string[] }
      const runs = tables.salary_runs ?? []
      const moved = runs.find((run) => drafts.includes(run.id as string) && run.status !== 'draft')
      if (moved) return { error: { code: 'PT409', message: 'SALARY_RUN_NOT_OPEN', hint: moved.status as string }, clear: () => {} }
      const reached = rows.map((row) => ({ ...row }))
      return {
        error: null,
        clear: () => {
          for (const sre of tables.salary_run_employees ?? []) {
            const run = runs.find((candidate) => candidate.id === sre.salary_run_id)
            if (!run || (run.status !== 'draft' && run.status !== 'review') || spared.includes(run.id as string)) continue
            const hit = reached.some(
              (row) =>
                row.company_id === sre.company_id &&
                (scope === 'company' ||
                  (scope === 'run' ? row.id === run.id : row[scope === 'employee' ? 'id' : 'employee_id'] === sre.employee_id)),
            )
            if (!hit) continue
            sre.calculation_breakdown = null
            stamp('salary_run_employees', sre, 'updated')
          }
        },
      }
    }
    const refused = (error: Row) => {
      queries.push({ table, op, rows: 0 })
      return { data: null, error }
    }
    /** What the line trigger does to the roster row of a held line: its calculation goes. */
    const clearParents = (parents: Set<string>) => {
      for (const sre of tables.salary_run_employees ?? []) {
        if (!parents.has(sre.id as string)) continue
        sre.calculation_breakdown = null
        stamp('salary_run_employees', sre, 'updated')
      }
    }

    const rowMatches = (row: Row) =>
      filters.every((filter) =>
        filter.kind === 'and' ? matches(row, filter.condition) : filter.conditions.some((c) => matches(row, c)),
      )

    const shape = (rows: Row[]) => {
      if (single) {
        if (rows.length === 1) return { data: rows[0], error: null }
        if (rows.length === 0 && single === 'maybeSingle') return { data: null, error: null }
        return { data: null, error: { code: 'PGRST116', message: `expected one row, got ${rows.length}` } }
      }
      return { data: rows, error: null }
    }

    const execute = () => {
      const failure = options.failOn?.({ table, op, ...(payload === null ? {} : { values: payload }) })
      if (failure) {
        queries.push({ table, op, rows: 0 })
        return {
          data: null,
          error: failure === true ? { code: 'XX000', message: `injected failure: ${op} ${table}` } : failure,
        }
      }
      if (op === 'select') {
        const items = selectItems ?? [{ kind: 'star' as const, name: '*' }]
        const embeds = items.filter((item) => item.kind === 'embed')
        // Filters and orders see the whole row plus its embeds, whatever the
        // select list projects.
        let views = store
          .map((row) => ({ row, view: { ...wire(row), ...project(table, row, embeds) } as Row }))
          .filter(({ view }) => embeds.every((item) => !item.inner || view[item.alias ?? item.name] !== null))
          .filter(({ view }) => rowMatches(view))
        for (const order of [...orders].reverse()) {
          views = [...views].sort((a, b) => {
            const av = a.view[order.column]
            const bv = b.view[order.column]
            if (av === bv) return 0
            if (av === null || av === undefined) return 1
            if (bv === null || bv === undefined) return -1
            return order.ascending ? compare(av, bv) : compare(bv, av)
          })
        }
        const start = range ? range[0] : 0
        const end = Math.min(
          range ? range[1] + 1 : start + MAX_ROWS,
          start + MAX_ROWS,
          limit !== null ? start + limit : Infinity,
        )
        const rows = views.slice(start, end).map(({ row }) => project(table, row, items) as Row)
        queries.push({ table, op, rows: rows.length })
        return shape(rows)
      }

      if (op === 'insert' || op === 'upsert') {
        const allProposed = proposedRows(table, payload as Row | Row[], defaultToNull)
        const held = holds(allProposed)
        if (held.error) return refused(held.error)
        const proposed = allProposed.filter((row) => !held.closed.has(row))
        for (const row of proposed) {
          const violation = notNullViolation(table, row)
          if (violation) {
            queries.push({ table, op, rows: 0 })
            return { data: null, error: violation }
          }
        }
        const input = reachOf(proposed)
        if (input.error) return refused(input.error)
        const written: Row[] = []
        const conflictColumns = onConflict.split(',').map((c) => c.trim())
        for (const row of proposed) {
          const existing =
            op === 'upsert'
              ? store.find((candidate) => conflictColumns.every((c) => row[c] !== undefined && candidate[c] === row[c]))
              : undefined
          if (existing) {
            Object.assign(existing, row)
            stamp(table, existing, 'updated')
            written.push(existing)
          } else {
            const inserted = { ...row, id: row.id ?? nextId(table) }
            stamp(table, inserted, 'inserted')
            store.push(inserted)
            written.push(inserted)
          }
        }
        clearParents(held.parents)
        input.clear()
        queries.push({ table, op, rows: written.length })
        return selectItems ? shape(written.map((row) => wire(row))) : { data: null, error: null }
      }

      if (op === 'update') {
        const patch = wire(payload as Row)
        const held = holds(store.filter(rowMatches))
        if (held.error) return refused(held.error)
        const updated = store.filter(rowMatches).filter((row) => !held.closed.has(row))
        const input = reachOf(updated)
        if (input.error) return refused(input.error)
        for (const row of updated) {
          Object.assign(row, patch)
          stamp(table, row, 'updated')
        }
        clearParents(held.parents)
        input.clear()
        queries.push({ table, op, rows: updated.length })
        return selectItems ? shape(updated.map((row) => wire(row))) : { data: null, error: null }
      }

      // In place: several statements against one table may be in flight at
      // once, as against the real database.
      const heldDelete = holds(store.filter(rowMatches))
      if (heldDelete.error) return refused(heldDelete.error)
      const removed = store.filter(rowMatches).filter((row) => !heldDelete.closed.has(row))
      const inputDelete = reachOf(removed)
      if (inputDelete.error) return refused(inputDelete.error)
      for (let i = store.length - 1; i >= 0; i--) {
        if (removed.includes(store[i])) store.splice(i, 1)
      }
      clearParents(heldDelete.parents)
      inputDelete.clear()
      queries.push({ table, op, rows: removed.length })
      return selectItems ? shape(removed.map((row) => wire(row))) : { data: null, error: null }
    }

    const builder: Record<string, unknown> = {
      select(columns?: string) {
        selectItems = parseSelect(columns ?? '*')
        return builder
      },
      insert(values: Row | Row[], options?: { defaultToNull?: boolean }) {
        op = 'insert'
        payload = values
        defaultToNull = options?.defaultToNull !== false
        return builder
      },
      upsert(values: Row | Row[], options?: { onConflict?: string }) {
        op = 'upsert'
        payload = values
        if (options?.onConflict) onConflict = options.onConflict
        return builder
      },
      update(values: Row) {
        op = 'update'
        payload = values
        return builder
      },
      delete() {
        op = 'delete'
        return builder
      },
      eq: (path: string, value: unknown) => add({ path, op: 'eq', value }),
      neq: (path: string, value: unknown) => add({ path, op: 'neq', value }),
      gt: (path: string, value: unknown) => add({ path, op: 'gt', value }),
      gte: (path: string, value: unknown) => add({ path, op: 'gte', value }),
      lt: (path: string, value: unknown) => add({ path, op: 'lt', value }),
      lte: (path: string, value: unknown) => add({ path, op: 'lte', value }),
      in: (path: string, value: unknown[]) => add({ path, op: 'in', value }),
      is: (path: string, value: unknown) => add({ path, op: 'is', value }),
      not(path: string, operator: string, value: unknown) {
        if (operator !== 'is') throw new Error(`payroll-fake-db: unsupported not.${operator}`)
        return add({ path, op: 'not_is', value })
      },
      or(expression: string) {
        filters.push({ kind: 'or', conditions: parseOr(expression) })
        return builder
      },
      order(column: string, options?: { ascending?: boolean }) {
        orders.push({ column, ascending: options?.ascending !== false })
        return builder
      },
      range(start: number, end: number) {
        range = [start, end]
        return builder
      },
      limit(count: number) {
        limit = count
        return builder
      },
      single() {
        single = 'single'
        return builder
      },
      maybeSingle() {
        single = 'maybeSingle'
        return builder
      },
      setHeader(name: string, value: string) {
        headers[name.toLowerCase()] = value
        return builder
      },
      then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        return Promise.resolve()
          .then(() => options.beforeStatement?.({ table, op }))
          .then(execute)
          .then(onFulfilled, onRejected)
      },
    }
    function add(condition: Condition) {
      filters.push({ kind: 'and', condition })
      return builder
    }
    return builder
  }

  /**
   * The database functions the salary paths call, each the rule of its
   * migration over these tables. A set-returning function answers its rows.
   */
  const FUNCTIONS: Record<string, (args: Row) => unknown> = {
    // 20261213213500_approve_salary_run_as_checked.sql
    approve_salary_run(args) {
      const run = (tables.salary_runs ?? []).find(
        (candidate) =>
          candidate.id === args.p_salary_run_id &&
          candidate.company_id === args.p_company_id &&
          candidate.status === args.p_from_status &&
          ['draft', 'review'].includes(args.p_from_status as string) &&
          candidate.save_token == null,
      )
      if (!run) return []
      const roster = (tables.salary_run_employees ?? []).filter(
        (row) => row.salary_run_id === run.id && row.company_id === args.p_company_id,
      )
      const checkedAt = new Map(
        ((args.p_roster ?? []) as Array<{ id: string; updated_at: string }>).map((row) => [row.id, row.updated_at]),
      )
      const asChecked =
        roster.length === checkedAt.size &&
        roster.every((row) => row.calculation_breakdown != null && checkedAt.get(row.id as string) === row.updated_at)
      if (!asChecked) return []
      Object.assign(run, { status: 'approved', approved_by: args.p_approved_by, approved_at: now() })
      return [run]
    },
    // 20261213220000_salary_run_writes_while_open.sql: the new save token, null when refused.
    begin_salary_run_save(args) {
      const run = (tables.salary_runs ?? []).find(
        (candidate) =>
          candidate.id === args.p_salary_run_id && candidate.company_id === args.p_company_id && candidate.status === 'draft',
      )
      if (!run) return null
      const roster = (tables.salary_run_employees ?? []).filter(
        (row) => row.salary_run_id === run.id && row.company_id === args.p_company_id,
      )
      const readAt = new Map(
        ((args.p_roster ?? []) as Array<{ id: string; updated_at: string }>).map((row) => [row.id, row.updated_at]),
      )
      if (roster.length !== readAt.size || roster.some((row) => readAt.get(row.id as string) !== row.updated_at)) return null
      saveTokens += 1
      run.save_token = `save-${String(saveTokens).padStart(4, '0')}`
      return run.save_token
    },
    // 20261213235400_payment_orders_expense_payout.sql: the live bank
    // payments of utlägg (expense-claim-payout-state.ts). The fixture holds
    // no payment orders, so no claim is in one.
    expense_claim_bank_payments() {
      return []
    },
    // 20270101113916_expense_claim_paid_by_own_verifikat.sql: the claims whose
    // own verifikat credits the bank. The fixture's credit the debt account.
    expense_claims_paid_by_own_verifikat() {
      return []
    },
  }
  /** The functions above that return a set of rows; the others return one value. */
  const SET_RETURNING = new Set(['approve_salary_run', 'expense_claim_bank_payments', 'expense_claims_paid_by_own_verifikat'])

  const rpc = (fn: string, args: Row = {}) => {
    let single: 'single' | 'maybeSingle' | null = null
    const execute = () => {
      const failure = options.failOn?.({ table: fn, op: 'rpc' })
      if (failure) {
        queries.push({ table: fn, op: 'rpc', rows: 0 })
        return { data: null, error: failure === true ? { code: 'XX000', message: `injected failure: rpc ${fn}` } : failure }
      }
      const call = FUNCTIONS[fn]
      if (!call) throw new Error(`payroll-fake-db: no function ${fn}`)
      const answer = call(wire(args))
      if (!SET_RETURNING.has(fn)) {
        queries.push({ table: fn, op: 'rpc', rows: answer == null ? 0 : 1 })
        return { data: answer == null ? null : wire(answer), error: null }
      }
      const rows = (answer as Row[]).map((row) => wire(row))
      queries.push({ table: fn, op: 'rpc', rows: rows.length })
      if (!single) return { data: rows, error: null }
      if (rows.length === 1) return { data: rows[0], error: null }
      if (rows.length === 0 && single === 'maybeSingle') return { data: null, error: null }
      return { data: null, error: { code: 'PGRST116', message: `expected one row, got ${rows.length}` } }
    }
    const builder: Record<string, unknown> = {
      single() {
        single = 'single'
        return builder
      },
      maybeSingle() {
        single = 'maybeSingle'
        return builder
      },
      then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        return Promise.resolve()
          .then(() => options.beforeStatement?.({ table: fn, op: 'rpc' }))
          .then(execute)
          .then(onFulfilled, onRejected)
      },
    }
    return builder
  }

  const supabase = { from, rpc } as unknown as SupabaseClient

  /**
   * Stored rows of one table, as a read would return them, less the fake
   * clock: what a test compares is the data, and the statements the code
   * under test sends see updated_at as Postgres keeps it.
   */
  const rows = (table: string): Row[] =>
    (tables[table] ?? []).map((row) => {
      const copy = wire(row)
      if (UPDATED_AT_TABLES.has(table)) delete copy.updated_at
      return copy
    })

  /** Change one stored row, as another session's write would. */
  const edit = (table: string, id: string, patch: Row) => {
    const row = (tables[table] ?? []).find((candidate) => candidate.id === id)
    if (!row) throw new Error(`payroll-fake-db: no ${table} row ${id}`)
    Object.assign(row, wire(patch))
    stamp(table, row, 'updated')
  }

  return { supabase, queries, rows, edit }
}
