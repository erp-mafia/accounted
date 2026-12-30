import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { makeFiscalPeriod } from '@/tests/helpers'

// ============================================================
// Mock: separate client (no .then) from query builder (thenable)
// ============================================================

let resultIdx: number
let results: Array<{ data?: unknown; error?: unknown; count?: number | null }>

function makeBuilder() {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'insert', 'update', 'delete', 'lt', 'lte', 'gte', 'in', 'not', 'or', 'order', 'limit', 'is', 'range']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  b.single = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.maybeSingle = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  // Thenable for chains awaited without .single()
  b.then = (resolve: (v: unknown) => void) => resolve(results[resultIdx++] ?? { data: null, error: null })
  return b
}

function makeClient() {
  // Client has NO .then: won't be consumed by `await createClient()`
  return {
    from: vi.fn().mockImplementation(() => makeBuilder()),
    rpc: vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null }),
  }
}

// The service-role client the period decisions write audit_log with: the
// table has no INSERT policy, so the session client above is refused there.
const { serviceFrom, serviceInsert } = vi.hoisted(() => ({ serviceFrom: vi.fn(), serviceInsert: vi.fn() }))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: () => ({ from: serviceFrom }),
}))

// Default: no underlag on their way from a previous program, without a read
// (lib/providers/__tests__/underlag-fetch.test.ts covers the read).
const { readUnderlagFetch } = vi.hoisted(() => ({ readUnderlagFetch: vi.fn() }))
vi.mock('@/lib/providers/underlag-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/underlag-fetch')>()),
  readUnderlagFetch,
}))

import {
  lockPeriod,
  unlockPeriod,
  closePeriod,
  markPeriodClosedExternally,
  reopenExternallyClosedPeriod,
  createNextPeriod,
  findNextPeriod,
  resolvePeriodStatusForDate,
} from '../period-service'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { registerObservabilitySink, resetObservabilitySink } from '@/lib/observability/sink'

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  resultIdx = 0
  results = []
  serviceInsert.mockResolvedValue({ data: null, error: null })
  serviceFrom.mockImplementation(() => ({ insert: serviceInsert }))
  readUnderlagFetch.mockResolvedValue(null)
})

describe('lockPeriod', () => {
  it('sets locked_at and emits period.locked', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', locked_at: null, is_closed: false })
    const lockedPeriod = { ...period, locked_at: '2024-12-31T23:59:59Z' }

    results = [
      { data: period, error: null },              // fetch
      { count: 0, data: null, error: null },       // guard leg 1: untriaged count
      { count: 0, data: null, error: null },       // guard leg 2: business-unbooked count
      { data: lockedPeriod, error: null },         // update
    ]

    const handler = vi.fn()
    eventBus.on('period.locked', handler)

    const supabase = makeClient()
    const result = await lockPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.locked_at).toBeTruthy()
    expect(handler).toHaveBeenCalledOnce()
  })

  it('rejects already-locked period', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      locked_at: '2024-06-01T00:00:00Z',
      is_closed: false,
    })

    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(lockPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow('already locked')
  })
})

// ============================================================
// lockPeriod: unbooked-transaction guard
//
// These use a filter-aware client that records the filters the guard
// actually applies and evaluates them against what public.open_bank_rows
// answers, so the assertions turn on which rows the two legs match rather
// than on a canned count handed back by the mock. Which rows the view holds
// is the database's answer, every anchor shape included:
// tests/pg/bank-row-open-read.pg.test.ts.
// ============================================================

type Row = Record<string, unknown>

interface FilterSpec {
  col: string
  op: 'eq' | 'is' | 'gte' | 'lte'
  val: unknown
}

/** The dead predicate this guard used to run, kept as a regression fixture. */
const OLD_DEAD_GUARD: FilterSpec[] = [
  { col: 'journal_entry_id', op: 'is', val: null },
  { col: 'is_business', op: 'eq', val: true },
]

function matchesAll(row: Row, specs: FilterSpec[]): boolean {
  return specs.every((s) => {
    const v = row[s.col]
    if (s.op === 'gte') return String(v) >= String(s.val)
    if (s.op === 'lte') return String(v) <= String(s.val)
    return v === s.val
  })
}

interface GuardStore {
  /** The rows public.open_bank_rows answers. */
  open_bank_rows?: Row[]
  /** Read index on the view (0: untriaged leg, 1: business leg) -> PostgREST error message. */
  failOn?: Record<number, string>
}

/**
 * Client whose open_bank_rows reads are predicate-evaluated against `store`.
 * `fiscal_periods` still comes from the sequential `results` queue.
 *
 * Only a head count answers with a count: a read of the rows would stop at the
 * PostgREST page cap, and this client hands it no count, so the guard would
 * read zero and lock.
 */
function makeGuardClient(store: GuardStore) {
  const queries: Array<{ table: string; specs: FilterSpec[]; head: boolean }> = []

  function guardBuilder(table: string) {
    const readIndex = queries.length
    const specs: FilterSpec[] = []
    const record: (typeof queries)[number] = { table, specs, head: false }
    queries.push(record)
    const b: Record<string, unknown> = {}
    b.select = vi.fn((_cols?: string, opts?: { head?: boolean }) => {
      record.head = opts?.head === true
      return b
    })
    for (const op of ['eq', 'is', 'gte', 'lte'] as const) {
      b[op] = vi.fn((col: string, val: unknown) => {
        specs.push({ col, op, val })
        return b
      })
    }
    b.then = (resolve: (v: unknown) => void) => {
      const failure = store.failOn?.[readIndex]
      if (failure) return resolve({ data: null, count: null, error: { message: failure } })
      const matched = (store.open_bank_rows ?? []).filter((r) => matchesAll(r, specs))
      return resolve(
        record.head
          ? { count: matched.length, data: null, error: null }
          : { data: matched, count: null, error: null },
      )
    }
    return b
  }

  const client = {
    from: vi.fn((table: string) => (table === 'open_bank_rows' ? guardBuilder(table) : makeBuilder())),
    rpc: vi.fn(),
  }
  return { client, queries }
}

function openPeriod() {
  return makeFiscalPeriod({
    id: 'fp-1',
    locked_at: null,
    is_closed: false,
    period_start: '2026-01-01',
    period_end: '2026-12-31',
  })
}

function tx(overrides: Row): Row {
  return {
    company_id: 'company-1',
    date: '2026-03-15',
    is_business: null,
    is_ignored: false,
    journal_entry_id: null,
    ...overrides,
  }
}

/** Queue for a lock that is expected to succeed: fetch, then update. */
function expectLockToSucceed(period: object) {
  results = [
    { data: period, error: null },
    { data: { ...period, locked_at: '2026-12-31T23:59:59Z' }, error: null },
  ]
}

describe('lockPeriod: unbooked transaction guard', () => {
  it('refuses to lock a period that still holds untriaged bank transactions', async () => {
    results = [{ data: openPeriod(), error: null }]

    // Not yet triaged: is_business IS NULL, not ignored.
    const { client } = makeGuardClient({
      open_bank_rows: [
        tx({ id: 't1' }),
        tx({ id: 't2', date: '2026-07-01' }),
        tx({ id: 't3', date: '2026-11-30' }),
      ],
    })

    await expect(lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      /3 banktransaktion(?:er)? i perioden[\s\S]*3 ej hanterade/,
    )
  })

  it('refuses to lock when a transaction is triaged as a business event but has no verifikat', async () => {
    // The stronger BFL 5 kap 2 § case: the user has already confirmed this is
    // the company's affärshändelse, and a lock would strand it.
    results = [{ data: openPeriod(), error: null }]

    const { client } = makeGuardClient({
      open_bank_rows: [
        tx({ id: 'b1', is_business: true, journal_entry_id: null }),
        tx({ id: 'b2', is_business: true, journal_entry_id: null, date: '2026-09-09' }),
      ],
    })

    await expect(lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      /2 banktransaktion(?:er)? i perioden[\s\S]*2 markerade som affärshändelse men utan verifikat/,
    )
  })

  it('breaks the count down per reason when both kinds are present', async () => {
    results = [{ data: openPeriod(), error: null }]

    const { client } = makeGuardClient({
      open_bank_rows: [
        tx({ id: 'u1' }),
        tx({ id: 'u2' }),
        tx({ id: 'b1', is_business: true, journal_entry_id: null }),
      ],
    })

    let thrown: Error | undefined
    try {
      await lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')
    } catch (e) {
      thrown = e as Error
    }
    const message = thrown?.message ?? ''
    expect(message).toContain('3 banktransaktioner i perioden')
    expect(message).toContain('2 ej hanterade')
    expect(message).toContain('1 markerade som affärshändelse men utan verifikat')
  })

  it('ignores untriaged transactions dated outside the period', async () => {
    expectLockToSucceed(openPeriod())

    const { client } = makeGuardClient({
      open_bank_rows: [
        tx({ id: 'before', date: '2025-12-31' }),
        tx({ id: 'after', date: '2027-01-01' }),
        tx({ id: 'biz-before', date: '2025-06-01', is_business: true }),
      ],
    })

    const result = await lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')
    expect(result.locked_at).toBeTruthy()
  })

  it('locks a period whose transactions are all explicitly marked private', async () => {
    expectLockToSucceed(openPeriod())

    // is_business = false is privat uttag: triaged and deliberately excluded.
    // The view leaves such a row out, and the two legs ask for NULL and true
    // only, so neither counts one even so, with or without a journal entry.
    const { client } = makeGuardClient({
      open_bank_rows: [
        tx({ id: 'p1', is_business: false, journal_entry_id: 'je-1' }),
        tx({ id: 'p2', is_business: false, journal_entry_id: null }),
      ],
    })

    const result = await lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')
    expect(result.locked_at).toBeTruthy()
  })

  it('locks a clean period: the guard asks the view and nothing else', async () => {
    // Booked rows of every shape, private rows and ignored rows leave the view:
    // tests/pg/bank-row-open-read.pg.test.ts runs each shape through this count.
    expectLockToSucceed(openPeriod())

    const { client } = makeGuardClient({ open_bank_rows: [] })

    const result = await lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')
    expect(result.locked_at).toBeTruthy()
    expect(client.from.mock.calls.map(([table]) => table)).toEqual([
      'fiscal_periods',
      'open_bank_rows',
      'open_bank_rows',
      'fiscal_periods',
    ])
  })

  it('reports the full count past the 1000-row PostgREST page cap: both legs are head counts', async () => {
    // A bare .select() would silently stop at 1000 rows. A head count has no
    // page, so the guard refuses with all 1500.
    results = [{ data: openPeriod(), error: null }]

    const rows = Array.from({ length: 1500 }, (_, i) =>
      tx({ id: `t${String(i).padStart(4, '0')}`, is_business: true, journal_entry_id: null }),
    )
    const { client, queries } = makeGuardClient({ open_bank_rows: rows })

    await expect(lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      /1500 banktransaktion(?:er)? i perioden[\s\S]*1500 markerade som affärshändelse men utan verifikat/,
    )
    expect(queries.map((q) => q.head)).toEqual([true, true])
  })

  it('counts this company\'s rows only: both legs filter on company_id', async () => {
    results = [{ data: openPeriod(), error: null }]

    const { client, queries } = makeGuardClient({
      open_bank_rows: [
        tx({ id: 'b1', is_business: true, journal_entry_id: null }),
        tx({ id: 'other', company_id: 'company-2', is_business: true, journal_entry_id: null }),
      ],
    })

    await expect(lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      /1 banktransaktion(?:er)? i perioden[\s\S]*1 markerade som affärshändelse men utan verifikat/,
    )
    expect(queries).toHaveLength(2)
    for (const read of queries) {
      expect(read.specs).toContainEqual({ col: 'company_id', op: 'eq', val: 'company-1' })
    }
  })

  it('regression: the old journal_entry_id IS NULL + is_business = true guard let untriaged rows through', async () => {
    results = [{ data: openPeriod(), error: null }]

    const untriaged = [tx({ id: 't1' }), tx({ id: 't2' }), tx({ id: 't3' })]

    // The old predicate matches none of them: triage is what sets is_business,
    // so "unbooked AND is_business = true" can never describe an untriaged row.
    // With that as the only guard, locking a period holding 40 untriaged
    // transactions succeeded and the trigger then froze them in place.
    expect(untriaged.filter((r) => matchesAll(r, OLD_DEAD_GUARD))).toHaveLength(0)

    // The guard as it stands now does catch them.
    const { client, queries } = makeGuardClient({ open_bank_rows: untriaged })
    await expect(lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      /saknar bokföring/,
    )

    // Leg 1 is the canonical worklist predicate, not the old one.
    expect(queries[0].table).toBe('open_bank_rows')
    const legOne = queries[0].specs
    expect(legOne).toContainEqual({ col: 'is_business', op: 'is', val: null })
    expect(legOne).not.toContainEqual({ col: 'journal_entry_id', op: 'is', val: null })
  })

  it('refuses to lock when the untriaged count query errors, rather than waving the lock through', async () => {
    results = [{ data: openPeriod(), error: null }]

    const { client } = makeGuardClient({
      open_bank_rows: [],
      failOn: { 0: 'connection reset' },
    })

    await expect(lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      /Kunde inte kontrollera obokförda banktransaktioner/,
    )
  })

  it('refuses to lock when the business count errors: a half-run guard is no guard', async () => {
    results = [{ data: openPeriod(), error: null }]

    const { client } = makeGuardClient({
      open_bank_rows: [],
      failOn: { 1: 'statement timeout' },
    })

    await expect(lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      /Kunde inte kontrollera obokförda banktransaktioner/,
    )
  })

  it('the infra failure message is NOT mapped to the unbooked-transactions code', async () => {
    // An unreachable DB must not send an agent off remediating transactions.
    results = [{ data: openPeriod(), error: null }]
    const { client } = makeGuardClient({
      open_bank_rows: [],
      failOn: { 0: 'connection reset' },
    })

    let thrown: Error | undefined
    try {
      await lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')
    } catch (e) {
      thrown = e as Error
    }
    expect(thrown?.message ?? '').not.toContain('saknar bokföring')
    expect(getStructuredError(thrown as Error).code).not.toBe('PERIOD_HAS_UNBOOKED_TRANSACTIONS')
  })

  // Both legs must produce a message the two mappers recognise. The
  // untriaged-only case is the trap: its breakdown clause never says
  // "affärstransaktion", so the inferCode() regex has to be satisfied by the
  // fixed part of the sentence.
  it.each([
    ['untriaged only', [tx({ id: 't1' }), tx({ id: 't2' })]],
    [
      'business-unbooked only',
      [
        tx({ id: 'b1', is_business: true, journal_entry_id: null }),
        tx({ id: 'b2', is_business: true, journal_entry_id: null }),
      ],
    ],
  ])('throws a message both error mappers still recognise (%s)', async (_label, rows) => {
    results = [{ data: openPeriod(), error: null }]

    const { client } = makeGuardClient({ open_bank_rows: rows as Row[] })
    let thrown: Error | undefined
    try {
      await lockPeriod(client as never, 'company-1', 'user-1', 'fp-1')
    } catch (e) {
      thrown = e as Error
    }
    expect(thrown).toBeInstanceOf(Error)
    const message = thrown?.message ?? ''

    // Both lock routes: substring match -> PERIOD_HAS_UNBOOKED_TRANSACTIONS (400).
    expect(message).toContain('saknar bokföring')
    // MCP/agent surfaces: inferCode() in lib/errors/get-structured-error.ts.
    expect(getStructuredError(thrown as Error).code).toBe('PERIOD_HAS_UNBOOKED_TRANSACTIONS')
    // Actionable: how many, why, and where to go.
    expect(message).toContain('2 banktransaktioner i perioden')
    expect(message).toContain('Transaktioner')
  })
})

// ============================================================
// resolvePeriodStatusForDate: the shared lock helper must fail CLOSED.
// A swallowed PostgREST error used to be reported as `open`, which every
// caller reads as "this date is writable".
// ============================================================

describe('resolvePeriodStatusForDate', () => {
  it('reports a verified open period', async () => {
    results = [
      { data: { bookkeeping_locked_through: null }, error: null },
      { data: { id: 'fp-1', is_closed: false, locked_at: null }, error: null },
    ]

    const status = await resolvePeriodStatusForDate(makeClient() as never, 'company-1', '2026-03-01')
    expect(status).toEqual({ period_id: 'fp-1', status: 'open', lock_date: null })
  })

  it('keeps "no covering period" distinguishable: open with a null period_id and no failure flag', async () => {
    results = [
      { data: { bookkeeping_locked_through: null }, error: null },
      { data: null, error: null },
    ]

    const status = await resolvePeriodStatusForDate(makeClient() as never, 'company-1', '2026-03-01')
    expect(status.status).toBe('open')
    expect(status.period_id).toBeNull()
    expect(status.lookup_failed).toBeUndefined()
  })

  it('fails closed when the company_settings lookup errors', async () => {
    results = [{ data: null, error: { message: 'PGRST301 JWT expired' } }]

    const status = await resolvePeriodStatusForDate(makeClient() as never, 'company-1', '2026-03-01')
    expect(status.status).not.toBe('open')
    expect(status).toEqual({
      period_id: null,
      status: 'locked',
      lock_date: null,
      lookup_failed: true,
    })
  })

  it('fails closed when the fiscal_periods lookup errors', async () => {
    results = [
      { data: { bookkeeping_locked_through: null }, error: null },
      // e.g. two overlapping periods cover the date: .maybeSingle() errors.
      { data: null, error: { message: 'JSON object requested, multiple rows returned' } },
    ]

    const status = await resolvePeriodStatusForDate(makeClient() as never, 'company-1', '2026-03-01')
    expect(status.status).not.toBe('open')
    expect(status.lookup_failed).toBe(true)
    expect(status.period_id).toBeNull()
  })

  it('still resolves the company lock date layer without touching the period lookup verdict', async () => {
    results = [
      { data: { bookkeeping_locked_through: '2026-06-30' }, error: null },
      // Refinement lookup fails: verdict is already locked, so this is non-fatal.
      { data: null, error: { message: 'timeout' } },
    ]

    const status = await resolvePeriodStatusForDate(makeClient() as never, 'company-1', '2026-03-01')
    expect(status.status).toBe('locked')
    expect(status.lock_date).toBe('2026-06-30')
    expect(status.lookup_failed).toBeUndefined()
  })

  it('reports closed and locked periods unchanged', async () => {
    results = [
      { data: { bookkeeping_locked_through: null }, error: null },
      { data: { id: 'fp-1', is_closed: true, locked_at: null }, error: null },
    ]
    await expect(
      resolvePeriodStatusForDate(makeClient() as never, 'company-1', '2026-03-01'),
    ).resolves.toEqual({ period_id: 'fp-1', status: 'closed', lock_date: null })

    resultIdx = 0
    results = [
      { data: { bookkeeping_locked_through: null }, error: null },
      { data: { id: 'fp-2', is_closed: false, locked_at: '2026-01-31T00:00:00Z' }, error: null },
    ]
    await expect(
      resolvePeriodStatusForDate(makeClient() as never, 'company-1', '2026-03-01'),
    ).resolves.toEqual({
      period_id: 'fp-2',
      status: 'locked',
      lock_date: '2026-01-31T00:00:00Z',
    })
  })
})

describe('closePeriod', () => {
  it('requires period is locked and has closing_entry_id', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      locked_at: '2024-12-31T23:59:59Z',
      is_closed: false,
      closing_entry_id: 'ce-1',
    })
    const closedPeriod = { ...period, is_closed: true, closed_at: '2024-12-31T23:59:59Z' }

    results = [
      { data: period, error: null },
      { data: closedPeriod, error: null },
    ]

    const supabase = makeClient()
    const result = await closePeriod(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.is_closed).toBe(true)
  })

  it('rejects if not locked', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      locked_at: null,
      is_closed: false,
      closing_entry_id: 'ce-1',
    })

    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(closePeriod(supabase as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow('must be locked')
  })

  it('rejects if no closing_entry_id', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      locked_at: '2024-12-31T23:59:59Z',
      is_closed: false,
      closing_entry_id: null,
    })

    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(closePeriod(supabase as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      'Year-end closing must be executed'
    )
  })
})

describe('markPeriodClosedExternally', () => {
  it('closes, locks and stamps closed_externally without a closing entry', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      locked_at: null,
      is_closed: false,
      closing_entry_id: null,
      period_end: '2024-12-31',
    })
    const updated = {
      ...period,
      is_closed: true,
      closed_at: '2025-01-15T10:00:00Z',
      closed_externally: true,
      locked_at: '2025-01-15T10:00:00Z',
    }

    results = [
      { data: period, error: null },          // fetch
      { count: 3, data: null, error: null },  // imported-verifikat count (migrated year)
      { count: 0, data: null, error: null },  // guard leg 1: untriaged count
      { count: 0, data: null, error: null },  // guard leg 2: business-unbooked count
      { data: updated, error: null },         // update
    ]

    const supabase = makeClient()
    const result = await markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.is_closed).toBe(true)
    expect(result.closed_externally).toBe(true)
    expect(result.locked_at).toBeTruthy()
  })

  it('allows an empty period (year closed elsewhere, never imported)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31' })
    const updated = { ...period, is_closed: true, closed_externally: true }
    results = [
      { data: period, error: null },          // fetch
      { count: 0, data: null, error: null },  // imported-verifikat count
      { data: [], error: null },              // period entries (id-only page): none
      { count: 0, data: null, error: null },  // guard leg 1: untriaged count
      { count: 0, data: null, error: null },  // guard leg 2: business-unbooked count
      { data: updated, error: null },         // update
    ]

    const supabase = makeClient()
    const result = await markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.closed_externally).toBe(true)
  })

  it('allows a migrated first year whose only native voucher is balance-sheet only and the next year has IB', async () => {
    // The reported shape (2026-09-07): SIE import into the historical year failed,
    // so the owner re-keyed the opening voucher by hand (1930 D / 2081 K
    // aktiekapital). Nothing on 3xxx-8xxx, so there is no result for a
    // bokslutsverifikat to transfer; the next year's IB is already imported,
    // which blocks the normal year-end. Klarmarkera must stay open here.
    const period = makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31' })
    const next = makeFiscalPeriod({
      id: 'fp-2',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      previous_period_id: 'fp-1',
      opening_balance_entry_id: 'ib-1',
    })
    const updated = { ...period, is_closed: true, closed_externally: true }
    results = [
      { data: period, error: null },                  // fetch
      { count: 0, data: null, error: null },          // imported-verifikat count
      { data: [{ id: 'je-1' }], error: null },        // period entries (id-only page)
      { count: 0, data: null, error: null },          // result-account lines in chunk 1: none
      { data: period, error: null },                  // findNextPeriod: fetch current
      { data: next, error: null },                    // findNextPeriod: chained lookup, has IB
      { count: 0, data: null, error: null },          // guard leg 1: untriaged count
      { count: 0, data: null, error: null },          // guard leg 2: business-unbooked count
      { data: updated, error: null },                 // update
    ]

    const supabase = makeClient()
    const result = await markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    expect(result.closed_externally).toBe(true)

    // The line check is a text comparison on the account number string:
    // classes 3-8 sort at or above '3' and below '9'.
    const lineBuilders = supabase.from.mock.results
      .map(
        (r) =>
          r.value as {
            in: ReturnType<typeof vi.fn>
            gte: ReturnType<typeof vi.fn>
            lt: ReturnType<typeof vi.fn>
          },
      )
      .filter((b) => b.in.mock.calls.some((c) => c[0] === 'journal_entry_id'))
    expect(lineBuilders).toHaveLength(1)
    expect(lineBuilders[0].in).toHaveBeenCalledWith('journal_entry_id', ['je-1'])
    expect(lineBuilders[0].gte).toHaveBeenCalledWith('account_number', '3')
    expect(lineBuilders[0].lt).toHaveBeenCalledWith('account_number', '9')
  })

  it('refuses a native balance-sheet-only year when the next year has no IB (normal year-end carries the balances)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31' })
    const next = makeFiscalPeriod({
      id: 'fp-2',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      previous_period_id: 'fp-1',
      opening_balance_entry_id: null,
    })
    results = [
      { data: period, error: null },                  // fetch
      { count: 0, data: null, error: null },          // imported-verifikat count
      { data: [{ id: 'je-1' }], error: null },        // period entries: one native voucher
      { count: 0, data: null, error: null },          // result-account lines: none
      { data: period, error: null },                  // findNextPeriod: fetch current
      { data: next, error: null },                    // findNextPeriod: chained lookup, no IB
    ]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('saknar ingående balanser')
  })

  it('refuses a native balance-sheet-only year when no next period exists at all', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31' })
    results = [
      { data: period, error: null },                  // fetch
      { count: 0, data: null, error: null },          // imported-verifikat count
      { data: [{ id: 'je-1' }], error: null },        // period entries: one native voucher
      { count: 0, data: null, error: null },          // result-account lines: none
      { data: period, error: null },                  // findNextPeriod: fetch current
      { data: null, error: null },                    // findNextPeriod: chained lookup misses
      { data: null, error: null },                    // findNextPeriod: date lookup misses
    ]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('vanliga årsbokslutet')
  })

  it('reads a migrated year from the previous system\'s verifikat only: a register\'s mailed SIE files book the year here', async () => {
    // A cash register mails its days as SIE files (lib/import/sie-mail-proposal.ts):
    // its verifikat are imports, but the year is bookkept here and needs
    // the real year-end, never Klarmarkera.
    const period = makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31' })
    results = [
      { data: period, error: null },                  // fetch
      { count: 0, data: null, error: null },          // the previous system's verifikat: none
      { data: [{ id: 'mailed-1' }], error: null },    // period entries: the register's day
      { count: 2, data: null, error: null },          // its sales on 3xxx
    ]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('vanliga årsbokslutet')
    const tables = supabase.from.mock.calls.map(([table]) => table)
    expect(tables).toContain('imported_entries')
    const count = supabase.from.mock.results[tables.indexOf('imported_entries')].value as {
      eq: ReturnType<typeof vi.fn>
      not: ReturnType<typeof vi.fn>
    }
    expect(count.not).toHaveBeenCalledWith('mailed_file', 'is', true)
    expect(count.eq).not.toHaveBeenCalledWith('source_type', 'import')
  })

  it('refuses a period bookkept natively in Accounted (result accounts, no imported verifikat)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31' })
    results = [
      { data: period, error: null },                  // fetch
      { count: 0, data: null, error: null },          // imported-verifikat count
      { data: [{ id: 'je-1' }, { id: 'je-2' }], error: null }, // period entries: native
      { count: 4, data: null, error: null },          // result-account lines in chunk 1
    ]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('vanliga årsbokslutet')
  })

  it('fails closed when the result-account line check errors', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31' })
    results = [
      { data: period, error: null },                  // fetch
      { count: 0, data: null, error: null },          // imported-verifikat count
      { data: [{ id: 'je-1' }], error: null },        // period entries
      { count: null, data: null, error: { message: 'boom' } }, // line head-count fails
    ]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('Kunde inte kontrollera periodens verifikat')
  })

  it('rejects an already-closed period', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: true })
    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('already closed')
  })

  it('rejects a period with its own closing entry (normal close applies)', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', closing_entry_id: 'ce-1' })
    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('closing entry')
  })

  it('rejects a period that has not ended yet', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      period_start: '2999-01-01',
      period_end: '2999-12-31',
    })
    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('has not ended')
  })

  it('blocks when the period still holds unbooked bank transactions', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31' })
    results = [
      { data: period, error: null },
      { count: 1, data: null, error: null },  // imported-verifikat count
      { count: 2, data: null, error: null },  // untriaged
      { count: 0, data: null, error: null },  // business-unbooked
    ]

    const supabase = makeClient()
    await expect(
      markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('Perioden kan inte klarmarkeras')
  })
})

describe('reopenExternallyClosedPeriod', () => {
  it('reopens a klarmarkerad period, clears the lock, and writes the audit row', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      is_closed: true,
      closed_at: '2026-08-27T09:20:13Z',
      closed_externally: true,
      locked_at: '2026-08-27T09:20:13Z',
      closing_entry_id: null,
    })
    const reopened = {
      ...period,
      is_closed: false,
      closed_at: null,
      closed_externally: false,
      locked_at: null,
    }
    results = [
      { data: period, error: null },    // fetch
      { data: reopened, error: null },  // update
    ]

    const handler = vi.fn()
    eventBus.on('period.unlocked', handler)

    const supabase = makeClient()
    const result = await reopenExternallyClosedPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.is_closed).toBe(false)
    expect(result.closed_externally).toBe(false)
    expect(result.locked_at).toBeNull()
    expect(handler).toHaveBeenCalledOnce()
    // The session client reads and updates the period; the audit row goes
    // through the service role (audit_log has no INSERT policy).
    expect(supabase.from).toHaveBeenCalledTimes(2)
    expect(serviceFrom).toHaveBeenCalledWith('audit_log')
  })

  it('rejects an open period', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', is_closed: false, closed_externally: false })
    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(
      reopenExternallyClosedPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('not closed')
  })

  it('rejects a period closed by a year-end run (closing entry, not klarmarkera)', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      is_closed: true,
      closed_externally: false,
      closing_entry_id: 'ce-1',
    })
    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(
      reopenExternallyClosedPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('year-end run')
  })

  it('rejects a klarmarkerad period that later got its own closing entry', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      is_closed: true,
      closed_externally: true,
      closing_entry_id: 'ce-1',
    })
    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(
      reopenExternallyClosedPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')
    ).rejects.toThrow('year-end run')
  })
})

describe('unlockPeriod', () => {
  it('clears locked_at and emits period.unlocked', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      locked_at: '2024-12-31T23:59:59Z',
      is_closed: false,
    })
    const unlocked = { ...period, locked_at: null }

    results = [
      { data: period, error: null },
      { data: unlocked, error: null },
    ]

    const handler = vi.fn()
    eventBus.on('period.unlocked', handler)

    const supabase = makeClient()
    const result = await unlockPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')

    expect(result.locked_at).toBeNull()
    expect(handler).toHaveBeenCalledOnce()
  })

  it('rejects period that is not locked', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', locked_at: null, is_closed: false })

    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(unlockPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow('not locked')
  })

  it('rejects closed period', async () => {
    const period = makeFiscalPeriod({
      id: 'fp-1',
      locked_at: '2024-12-31T23:59:59Z',
      is_closed: true,
    })

    results = [{ data: period, error: null }]

    const supabase = makeClient()
    await expect(unlockPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow(
      'Cannot unlock a closed period'
    )
  })
})

describe('createNextPeriod', () => {
  it('calculates correct dates for standard (Jan-Dec) fiscal year', async () => {
    const current = makeFiscalPeriod({
      id: 'fp-2024',
      period_start: '2024-01-01',
      period_end: '2024-12-31',
    })

    const nextPeriod = makeFiscalPeriod({
      id: 'fp-2025',
      name: 'FY 2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      previous_period_id: 'fp-2024',
    })

    results = [
      { data: current, error: null },      // fetch current
      { data: null, error: null },          // check if next exists (maybeSingle)
      { data: nextPeriod, error: null },    // insert
    ]

    const supabase = makeClient()
    const result = await createNextPeriod(supabase as never, 'company-1', 'user-1', 'fp-2024')
    expect(result.period_start).toBe('2025-01-01')
    expect(result.period_end).toBe('2025-12-31')
    expect(result.previous_period_id).toBe('fp-2024')
    // Swedish like every other door: the name prints in the årsredovisning.
    const insertCall = supabase.from.mock.results
      .map((entry) => entry.value as Record<string, ReturnType<typeof vi.fn>>)
      .find((builder) => builder.insert.mock.calls.length > 0)
    expect(insertCall!.insert.mock.calls[0][0]).toMatchObject({ name: 'Räkenskapsår 2025' })
  })

  it('calculates correct dates for broken (Jul-Jun) fiscal year', async () => {
    const current = makeFiscalPeriod({
      id: 'fp-2024',
      period_start: '2023-07-01',
      period_end: '2024-06-30',
    })

    const nextPeriod = makeFiscalPeriod({
      id: 'fp-2025',
      name: 'FY 2024/2025',
      period_start: '2024-07-01',
      period_end: '2025-06-30',
      previous_period_id: 'fp-2024',
    })

    results = [
      { data: current, error: null },
      { data: null, error: null },
      { data: nextPeriod, error: null },
    ]

    const supabase = makeClient()
    const result = await createNextPeriod(supabase as never, 'company-1', 'user-1', 'fp-2024')
    expect(result.period_start).toBe('2024-07-01')
    expect(result.period_end).toBe('2025-06-30')
  })
})

describe('findNextPeriod', () => {
  it('returns the period chained via previous_period_id', async () => {
    const current = makeFiscalPeriod({
      id: 'fp-2024',
      period_start: '2024-01-01',
      period_end: '2024-12-31',
    })
    const next = makeFiscalPeriod({
      id: 'fp-2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      previous_period_id: 'fp-2024',
    })

    results = [
      { data: current, error: null }, // fetch current
      { data: next, error: null },    // chained lookup (.maybeSingle)
    ]

    const supabase = makeClient()
    const result = await findNextPeriod(supabase as never, 'company-1', 'fp-2024')
    expect(result?.id).toBe('fp-2025')
  })

  it('falls back to period_start lookup when chain is missing', async () => {
    const current = makeFiscalPeriod({
      id: 'fp-2024',
      period_start: '2024-01-01',
      period_end: '2024-12-31',
    })
    const next = makeFiscalPeriod({
      id: 'fp-2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      previous_period_id: null,
    })

    results = [
      { data: current, error: null }, // fetch current
      { data: null, error: null },    // chained lookup misses
      { data: next, error: null },    // date lookup hits
    ]

    const supabase = makeClient()
    const result = await findNextPeriod(supabase as never, 'company-1', 'fp-2024')
    expect(result?.id).toBe('fp-2025')
  })

  it('returns null when no next period exists', async () => {
    const current = makeFiscalPeriod({
      id: 'fp-2024',
      period_start: '2024-01-01',
      period_end: '2024-12-31',
    })

    results = [
      { data: current, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ]

    const supabase = makeClient()
    const result = await findNextPeriod(supabase as never, 'company-1', 'fp-2024')
    expect(result).toBeNull()
  })

  it.each([
    ['the chained lookup', [{ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }]],
    ['the date lookup', [{ data: null, error: null }, { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }]],
  ])('throws when %s fails, instead of answering that no next period exists', async (_name, failing) => {
    const current = makeFiscalPeriod({ id: 'fp-2024', period_start: '2024-01-01', period_end: '2024-12-31' })
    results = [{ data: current, error: null }, ...failing]

    const supabase = makeClient()
    await expect(findNextPeriod(supabase as never, 'company-1', 'fp-2024')).rejects.toMatchObject({ code: '57014' })
  })

  it('returns null when current period not found', async () => {
    results = [{ data: null, error: null }]

    const supabase = makeClient()
    const result = await findNextPeriod(supabase as never, 'company-1', 'missing')
    expect(result).toBeNull()
  })

  it('throws when the current period cannot be read, instead of answering that it does not exist', async () => {
    // Readiness would skip the next year's checks on a null.
    results = [{ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }]

    const supabase = makeClient()
    await expect(findNextPeriod(supabase as never, 'company-1', 'fp-2024')).rejects.toMatchObject({ code: '57014' })
  })

  // Feedback seq 249297: an SIE import had wired 2026/2027.previous_period_id
  // to 2024/2025 across a missing 2025/2026, and run_year_end seeded the
  // closing balances of 2024/2025 into 2026/2027 because the chained row was
  // returned unchecked. A non-adjacent link must be ignored so the caller
  // creates the chronologically correct next period instead.
  it('ignores a chained period that is not date-adjacent and falls back to the date lookup', async () => {
    const current = makeFiscalPeriod({
      id: 'fp-2024-25',
      period_start: '2024-05-01',
      period_end: '2025-04-30',
    })
    const twoYearsOut = makeFiscalPeriod({
      id: 'fp-2026-27',
      period_start: '2026-05-01',
      period_end: '2027-04-30',
      previous_period_id: 'fp-2024-25',
    })

    void twoYearsOut // linked to fp-2024-25, but starts 2026-05-01: the chained read asks for 2025-05-01
    results = [
      { data: current, error: null }, // fetch current
      { data: null, error: null },    // chained lookup at the adjacent day misses the wrong period
      { data: null, error: null },    // date lookup: 2025-05-01 does not exist
    ]

    const supabase = makeClient()
    const result = await findNextPeriod(supabase as never, 'company-1', 'fp-2024-25')
    // The link is only read together with the day the next year must start,
    // so two years linked to one (a gap filled since) never meet .maybeSingle().
    const chainedRead = (supabase.from as ReturnType<typeof vi.fn>).mock.results[1].value as { eq: ReturnType<typeof vi.fn> }
    expect(chainedRead.eq).toHaveBeenCalledWith('previous_period_id', 'fp-2024-25')
    expect(chainedRead.eq).toHaveBeenCalledWith('period_start', '2025-05-01')
    expect(result).toBeNull()
  })

  it('prefers the date-adjacent period over a mis-chained one', async () => {
    const current = makeFiscalPeriod({
      id: 'fp-2024-25',
      period_start: '2024-05-01',
      period_end: '2025-04-30',
    })
    const twoYearsOut = makeFiscalPeriod({
      id: 'fp-2026-27',
      period_start: '2026-05-01',
      period_end: '2027-04-30',
      previous_period_id: 'fp-2024-25',
    })
    const adjacent = makeFiscalPeriod({
      id: 'fp-2025-26',
      period_start: '2025-05-01',
      period_end: '2026-04-30',
      previous_period_id: null,
    })

    void twoYearsOut
    results = [
      { data: current, error: null },
      { data: null, error: null }, // the chained read at 2025-05-01 does not meet the mis-chained year
      { data: adjacent, error: null },
    ]

    const supabase = makeClient()
    const result = await findNextPeriod(supabase as never, 'company-1', 'fp-2024-25')
    expect(result?.id).toBe('fp-2025-26')
  })
})

describe('createNextPeriod chain healing', () => {
  it('asks for the year starting the day after, whatever it was linked to', async () => {
    const current = makeFiscalPeriod({ id: 'fp-2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const created = makeFiscalPeriod({ id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' })
    results = [
      { data: current, error: null },
      { data: [], error: null },
      { data: created, error: null },
      { data: [], error: null },
    ]

    const client = makeClient()
    const builders: Array<Record<string, unknown>> = []
    const from = client.from
    client.from = vi.fn().mockImplementation(() => {
      const b = from()
      builders.push(b)
      return b
    })

    await createNextPeriod(client as never, 'company-1', 'user-1', 'fp-2025')

    const successorRead = builders[3].eq as ReturnType<typeof vi.fn>
    expect(successorRead.mock.calls).toEqual([
      ['company_id', 'company-1'],
      ['period_start', '2027-01-01'],
    ])
  })

  it('relinks a successor that was chained across the gap onto the new period', async () => {
    const current = makeFiscalPeriod({
      id: 'fp-2024-25',
      period_start: '2024-05-01',
      period_end: '2025-04-30',
    })
    const created = makeFiscalPeriod({
      id: 'fp-2025-26',
      period_start: '2025-05-01',
      period_end: '2026-04-30',
      previous_period_id: 'fp-2024-25',
    })

    results = [
      { data: current, error: null },            // fetch current
      { data: [], error: null },                  // overlap check
      { data: created, error: null },             // insert
      { data: [{ id: 'fp-2026-27' }], error: null }, // mis-chained successor starting 2026-05-01
      { data: null, error: null },                // relink update
    ]

    const client = makeClient()
    const builders: Array<Record<string, unknown>> = []
    const from = client.from
    client.from = vi.fn().mockImplementation(() => {
      const b = from()
      builders.push(b)
      return b
    })

    const result = await createNextPeriod(client as never, 'company-1', 'user-1', 'fp-2024-25')
    expect(result.id).toBe('fp-2025-26')

    const relink = builders.find((b) => (b.update as ReturnType<typeof vi.fn>).mock.calls.length > 0)
    expect(relink).toBeDefined()
    expect((relink!.update as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual({ previous_period_id: 'fp-2025-26' })
    expect((relink!.in as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual(['id', ['fp-2026-27']])
  })
})

// ============================================================
// SIE import hold (crm#1029): a year an SIE import, or its undo, still holds
// is not locked or closed. The database refuses it too (guard_sie_period_hold)
// but in English and without a code: the user saw "Något gick fel" and an
// agent's approval failed as UNKNOWN_ERROR. These refusals carry a stable
// code and a Swedish sentence naming the year and the way out.
// ============================================================

describe('SIE import hold refusals', () => {
  const HELD = { name: 'Räkenskapsår 2024', import_hold: 'imp-1' }

  function caught(fn: () => unknown): Promise<Error> {
    return Promise.resolve()
      .then(fn)
      .then(
        () => {
          throw new Error('expected a refusal')
        },
        (e: Error) => e,
      )
  }

  it('lockPeriod refuses a held year before any guard query or write', async () => {
    results = [{ data: makeFiscalPeriod({ id: 'fp-1', ...HELD }), error: null }]
    const supabase = makeClient()

    const err = await caught(() => lockPeriod(supabase as never, 'company-1', 'user-1', 'fp-1'))

    expect(err.message).toContain('Räkenskapsår 2024 kan inte låsas')
    expect(err.message).toContain('Fortsätt')
    expect(err.message).toContain('Ångra import')
    // Only the period fetch ran: no unbooked count, no update.
    expect(supabase.from).toHaveBeenCalledTimes(1)

    const structured = getStructuredError(err)
    expect(structured.code).toBe('PERIOD_HAS_UNFINISHED_SIE_IMPORT')
    expect(structured.message_sv).toBe(err.message)
    expect(structured.retryable).toBe(false)
    expect(structured.remediation?.tool).toBe('gnubok_sie_import_status')
    expect(structured.remediation?.args).toEqual({ import_id: 'imp-1' })
  })

  it('answers the database guard the same way when the hold lands after the read', async () => {
    results = [
      { data: makeFiscalPeriod({ id: 'fp-1', name: 'Räkenskapsår 2024' }), error: null },
      { count: 0, data: null, error: null }, // untriaged count
      { count: 0, data: null, error: null }, // business-unbooked count
      {
        data: null,
        error: { code: '55000', message: 'SIE import is unfinished: resume or undo it before closing' },
      },
    ]
    const err = await caught(() => lockPeriod(makeClient() as never, 'company-1', 'user-1', 'fp-1'))

    expect(err.message).toContain('Räkenskapsår 2024 kan inte låsas')
    expect(getStructuredError(err).code).toBe('PERIOD_HAS_UNFINISHED_SIE_IMPORT')
  })

  it('keeps any other update failure as before', async () => {
    results = [
      { data: makeFiscalPeriod({ id: 'fp-1' }), error: null },
      { count: 0, data: null, error: null },
      { count: 0, data: null, error: null },
      { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    ]
    const err = await caught(() => lockPeriod(makeClient() as never, 'company-1', 'user-1', 'fp-1'))

    expect(err.message).toMatch(/^Failed to lock period/)
    expect(getStructuredError(err).code).not.toBe('PERIOD_HAS_UNFINISHED_SIE_IMPORT')
  })

  it('closePeriod refuses a held year', async () => {
    results = [{
      data: makeFiscalPeriod({
        id: 'fp-1', locked_at: '2025-01-10T00:00:00Z', closing_entry_id: 'ce-1', ...HELD,
      }),
      error: null,
    }]
    const err = await caught(() => closePeriod(makeClient() as never, 'company-1', 'user-1', 'fp-1'))

    expect(err.message).toContain('Räkenskapsår 2024 kan inte stängas')
    expect(getStructuredError(err).code).toBe('PERIOD_HAS_UNFINISHED_SIE_IMPORT')
  })

  it('markPeriodClosedExternally (klarmarkera) refuses a held year before it reads the ledger', async () => {
    results = [{ data: makeFiscalPeriod({ id: 'fp-1', period_end: '2024-12-31', ...HELD }), error: null }]
    const supabase = makeClient()
    const err = await caught(() => markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1'))

    expect(err.message).toContain('Räkenskapsår 2024 kan inte markeras som avslutat')
    expect(getStructuredError(err).code).toBe('PERIOD_HAS_UNFINISHED_SIE_IMPORT')
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('unlocking a held year stays allowed: it is the way out when a lock stopped the run', async () => {
    const period = makeFiscalPeriod({ id: 'fp-1', locked_at: '2025-01-10T00:00:00Z', ...HELD })
    results = [
      { data: period, error: null },
      { data: { ...period, locked_at: null }, error: null },
    ]
    const result = await unlockPeriod(makeClient() as never, 'company-1', 'user-1', 'fp-1')
    expect(result.locked_at).toBeNull()
  })
})

// ============================================================
// Underlag still being fetched from the previous program: a locked or closed
// year refuses every one of them (enforce_period_lock_documents), so the year
// waits. Which fetches hold a year: lib/providers/__tests__/underlag-fetch.test.ts.
// ============================================================

describe('a year whose underlag are still being fetched', () => {
  const year = makeFiscalPeriod({ id: 'fp-1', name: 'Räkenskapsår 2024', period_end: '2024-12-31' })
  const NO_UNBOOKED = { count: 0, data: null, error: null }
  const IMPORTED = { count: 3, data: null, error: null }
  const updates = (supabase: ReturnType<typeof makeClient>) =>
    supabase.from.mock.results.flatMap((r) => (r.value as { update: ReturnType<typeof vi.fn> }).update.mock.calls)

  beforeEach(() => {
    readUnderlagFetch.mockResolvedValue({ state: 'running', provider: 'fortnox', providerName: 'Fortnox', scanned: 4120, total: 6916 })
  })

  it('is not locked: lockPeriod says why, and writes nothing', async () => {
    results = [{ data: year, error: null }, NO_UNBOOKED, NO_UNBOOKED, IMPORTED]
    const supabase = makeClient()

    await expect(lockPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')).rejects.toMatchObject({
      code: 'PERIOD_UNDERLAG_FETCH_UNFINISHED',
      message: expect.stringContaining('Räkenskapsår 2024 kan inte låsas än. Underlagen från Fortnox hämtas just nu'),
    })
    expect(updates(supabase)).toEqual([])
  })

  it('is not klarmarkerat: markPeriodClosedExternally says why, and writes nothing', async () => {
    results = [{ data: year, error: null }, IMPORTED, NO_UNBOOKED, NO_UNBOOKED, IMPORTED]
    const supabase = makeClient()

    await expect(markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')).rejects.toMatchObject({
      code: 'PERIOD_UNDERLAG_FETCH_UNFINISHED',
      message: expect.stringContaining('Räkenskapsår 2024 kan inte markeras som avslutat än'),
    })
    expect(updates(supabase)).toEqual([])
  })

  it('is klarmarkerat when it was locked already: it takes no underlag either way', async () => {
    const locked = { ...year, locked_at: '2025-01-15T10:00:00Z' }
    results = [
      { data: locked, error: null }, IMPORTED, NO_UNBOOKED, NO_UNBOOKED,
      { data: { ...locked, is_closed: true, closed_externally: true }, error: null },
    ]
    const closed = await markPeriodClosedExternally(makeClient() as never, 'company-1', 'user-1', 'fp-1')
    expect(closed.closed_externally).toBe(true)
    expect(readUnderlagFetch).not.toHaveBeenCalled()
  })

  it('names first what the person can do something about: the unbooked bank transactions', async () => {
    results = [{ data: year, error: null }, { ...NO_UNBOOKED, count: 2 }, NO_UNBOOKED]
    await expect(lockPeriod(makeClient() as never, 'company-1', 'user-1', 'fp-1')).rejects.toThrow('2 banktransaktioner i perioden')
    expect(readUnderlagFetch).not.toHaveBeenCalled()
  })

  // The close asked before it booked anything (validateYearEndReadiness).
  it('is locked by the year-end close, whose closing entry is posted by then', async () => {
    results = [{ data: year, error: null }, NO_UNBOOKED, NO_UNBOOKED, { data: { ...year, locked_at: '2025-01-15T10:00:00Z' }, error: null }]
    const locked = await lockPeriod(makeClient() as never, 'company-1', 'user-1', 'fp-1', { closingEntryPosted: true })
    expect(locked.locked_at).toBeTruthy()
    expect(readUnderlagFetch).not.toHaveBeenCalled()
  })
})

// ============================================================
// The audit_log row of a period decision (unlock, klarmarkera, its undo)
// ============================================================

describe('period decisions: the audit_log row', () => {
  type QueuedResult = (typeof results)[number]

  // Each decision as the dashboard runs it: on the caller's session client,
  // which RLS refuses on audit_log (no INSERT policy, 42501). `update`
  // replaces the period update's answer.
  const decisions = [
    {
      name: 'unlockPeriod',
      description: /^Period unlocked: /,
      oldState: { locked_at: '2025-01-10T00:00:00Z' },
      newState: { locked_at: null },
      run: (supabase: ReturnType<typeof makeClient>, update?: QueuedResult) => {
        const period = makeFiscalPeriod({ id: 'fp-1', locked_at: '2025-01-10T00:00:00Z', is_closed: false })
        results = [
          { data: period, error: null }, // fetch
          update ?? { data: { ...period, locked_at: null }, error: null }, // update
        ]
        return unlockPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')
      },
    },
    {
      name: 'markPeriodClosedExternally',
      description: /^Period marked as closed in previous system: /,
      oldState: { is_closed: false, closed_at: null, locked_at: null },
      newState: {
        is_closed: true,
        closed_at: '2026-11-25T10:00:00Z',
        closed_externally: true,
        locked_at: '2026-11-25T10:00:00Z',
      },
      run: (supabase: ReturnType<typeof makeClient>, update?: QueuedResult) => {
        const period = makeFiscalPeriod({ id: 'fp-1', locked_at: null, is_closed: false, period_end: '2024-12-31' })
        results = [
          { data: period, error: null }, // fetch
          { count: 3, data: null, error: null }, // imported-verifikat count (migrated year)
          { count: 0, data: null, error: null }, // guard leg 1: untriaged count
          { count: 0, data: null, error: null }, // guard leg 2: business-unbooked count
          update ?? {
            data: {
              ...period,
              is_closed: true,
              closed_at: '2026-11-25T10:00:00Z',
              closed_externally: true,
              locked_at: '2026-11-25T10:00:00Z',
            },
            error: null,
          }, // update
        ]
        return markPeriodClosedExternally(supabase as never, 'company-1', 'user-1', 'fp-1')
      },
    },
    {
      name: 'reopenExternallyClosedPeriod',
      description: /^Period reopened, previous-system close undone: /,
      oldState: {
        is_closed: true,
        closed_at: '2026-08-27T09:20:13Z',
        closed_externally: true,
        locked_at: '2026-08-27T09:20:13Z',
      },
      newState: { is_closed: false, closed_at: null, closed_externally: false, locked_at: null },
      run: (supabase: ReturnType<typeof makeClient>, update?: QueuedResult) => {
        const period = makeFiscalPeriod({
          id: 'fp-1',
          is_closed: true,
          closed_at: '2026-08-27T09:20:13Z',
          closed_externally: true,
          locked_at: '2026-08-27T09:20:13Z',
          closing_entry_id: null,
        })
        results = [
          { data: period, error: null }, // fetch
          update ?? {
            data: { ...period, is_closed: false, closed_at: null, closed_externally: false, locked_at: null },
            error: null,
          }, // update
        ]
        return reopenExternallyClosedPeriod(supabase as never, 'company-1', 'user-1', 'fp-1')
      },
    },
  ]

  /** Collect what reaches the observability sink (error-level log records). */
  function captureReports(): Array<{ error: unknown; context: Record<string, unknown> }> {
    const reported: Array<{ error: unknown; context: Record<string, unknown> }> = []
    registerObservabilitySink({
      name: 'test',
      captureException: (error, context) => {
        reported.push({ error, context })
      },
      captureMessage: () => {},
      flush: async () => true,
    })
    return reported
  }

  it.each(decisions)('$name writes its row with the service role, not the session client', async (d) => {
    const supabase = makeClient()
    await d.run(supabase)

    expect(supabase.from).not.toHaveBeenCalledWith('audit_log')
    expect(serviceFrom).toHaveBeenCalledWith('audit_log')
    expect(serviceInsert).toHaveBeenCalledTimes(1)
    const row = serviceInsert.mock.calls[0][0]
    // The company, period and person are the ones the session client just
    // read and updated under the caller's RLS.
    expect(row).toMatchObject({
      user_id: 'user-1',
      company_id: 'company-1',
      action: 'UPDATE',
      table_name: 'fiscal_periods',
      record_id: 'fp-1',
      old_state: d.oldState,
      new_state: d.newState,
    })
    expect(row.description).toMatch(d.description)
  })

  it.each(decisions)('$name names the agent that decided, and the person it acted for', async (d) => {
    await runWithActor({ type: 'mcp_oauth', label: 'Claude (Anthropic)', userId: 'user-1' }, () => d.run(makeClient()))
    expect(serviceInsert.mock.calls[0][0]).toMatchObject({
      user_id: 'user-1',
      actor_type: 'mcp_oauth',
      actor_label: 'Claude (Anthropic)',
    })
  })

  // The row is written only after the caller's own client has changed the
  // period. An update that RLS or the concurrency guard turns into no row
  // (PGRST116 from .single()) refuses the decision and writes nothing.
  it.each(decisions)('$name writes no row when its update changes nothing', async (d) => {
    const refused = {
      data: null,
      error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
    }

    await expect(d.run(makeClient(), refused)).rejects.toThrow()
    expect(serviceFrom).not.toHaveBeenCalled()
  })

  it.each(decisions)('$name keeps the change when the row is refused, and reports the refusal', async (d) => {
    serviceInsert.mockResolvedValue({
      data: null,
      error: { code: '42501', message: 'new row violates row-level security policy for table "audit_log"' },
    })
    const reported = captureReports()
    try {
      const result = await d.run(makeClient())

      expect(result.id).toBe('fp-1')
      expect(reported).toHaveLength(1)
      expect(reported[0].context).toMatchObject({
        logLevel: 'error',
        code: '42501',
        companyId: 'company-1',
        fiscalPeriodId: 'fp-1',
      })
      expect((reported[0].error as Error).message).toContain('row-level security')
    } finally {
      resetObservabilitySink()
    }
  })

  it('reports a write that throws, and still answers the change', async () => {
    serviceInsert.mockRejectedValue(new Error('fetch failed'))
    const reported = captureReports()
    try {
      const result = await decisions[1].run(makeClient())

      expect(result.closed_externally).toBe(true)
      expect(reported).toHaveLength(1)
      expect(reported[0].context).toMatchObject({ logLevel: 'error', companyId: 'company-1', fiscalPeriodId: 'fp-1' })
    } finally {
      resetObservabilitySink()
    }
  })
})
