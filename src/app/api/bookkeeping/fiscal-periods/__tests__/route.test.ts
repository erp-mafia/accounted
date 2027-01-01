import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock dependencies
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

import { createClient } from '@/lib/supabase/server'
import { POST } from '../route'

// Refusals answer the canonical { error: { code, message, details } } envelope
// since the rules moved to lib/core/bookkeeping/fiscal-year-service.ts (they
// used to be raw English strings in { error }): assertions read the code and
// details, which agents and the UI both rely on.

function createMockRequest(body: unknown): Request {
  return new Request('http://localhost/api/bookkeeping/fiscal-periods', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

type Period = { id: string; period_start: string; period_end: string; is_closed: boolean; name?: string }

/** The company's legal form, read before the year's shape is judged. */
const COMPANY_ROW = {
  select: () => ({
    eq: () => ({ maybeSingle: async () => ({ data: { entity_type: 'aktiebolag' }, error: null }) }),
  }),
}

/**
 * Build a mock supabase that tracks sequential from('fiscal_periods') calls
 * and returns the correct data based on the select() arguments.
 */
function buildMockSupabase(options: {
  user?: { id: string } | null
  allPeriods?: Period[]
  openPeriods?: Array<{ id?: string; name: string; period_start: string; period_end: string }>
  bookkeepingLockedThrough?: string | null
  overlapping?: Array<{ id: string; name: string }>
  insertResult?: { data: unknown; error: unknown }
}) {
  const {
    user = { id: 'user-1' },
    allPeriods = [],
    openPeriods = [],
    bookkeepingLockedThrough = null,
    overlapping = [],
    insertResult = { data: { id: 'new-period', name: 'FY 2025' }, error: null },
  } = options

  // Track from() calls to fiscal_periods
  let fpCallIndex = 0

  const supabase = {
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user } }),
      mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) },
    },
    from: vi.fn().mockImplementation((table: string) => {
      if (table === 'company_settings') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { bookkeeping_locked_through: bookkeepingLockedThrough },
                error: null,
              }),
            }),
          }),
        }
      }
      if (table === 'companies') return COMPANY_ROW
      fpCallIndex++
      const callNum = fpCallIndex

      // Build a chainable object that resolves differently based on the call chain
      const chainable: Record<string, unknown> = {}

      // For the allPeriods query (call 1): .select('id, period_start, ...').eq(...).order(...)
      // For openPeriods query (call 2): .select('name, period_start, period_end').eq(...).eq(...).is(...).order(...)
      // For overlap query (call 3): .select('id, name').eq(...).lte(...).gte(...).limit(...)
      // For insert (call 4): .insert(...).select().single()
      // For update (call 5): .update(...).eq(...).eq(...)

      chainable.select = vi.fn().mockImplementation((sel: string) => {
        if (sel.includes('name') && sel.includes('period_start')) {
          // openPeriods query: .eq(company_id).eq(is_closed=false).is(locked_at, null).order(...)
          return {
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                is: vi.fn().mockReturnValue({
                  order: vi.fn().mockResolvedValue({ data: openPeriods, error: null }),
                }),
              }),
            }),
          }
        }

        if (callNum === 1) {
          // allPeriods query
          return {
            eq: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({ data: allPeriods, error: null }),
            }),
          }
        }

        // overlap query or any other select
        return {
          eq: vi.fn().mockReturnValue({
            lte: vi.fn().mockReturnValue({
              gte: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue({ data: overlapping, error: null }),
              }),
            }),
            order: vi.fn().mockResolvedValue({ data: allPeriods, error: null }),
          }),
        }
      })

      chainable.insert = vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue(insertResult),
        }),
      })

      chainable.update = vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null }),
        }),
      })

      return chainable
    }),
  }

  ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase)
  return supabase
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('POST /api/bookkeeping/fiscal-periods', () => {
  it('returns 401 when not authenticated', async () => {
    buildMockSupabase({ user: null })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(401)
  })

  it('creates first period successfully', async () => {
    buildMockSupabase({ allPeriods: [] })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toBeDefined()
    // Nothing precedes the first period, so there is nothing to advise about.
    expect(body.warnings).toBeUndefined()
  })

  it('rejects overlapping periods', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: true }],
      overlapping: [{ id: 'p1', name: 'FY 2024' }],
    })
    // Forward chain from 2024, start = 2025-01-01
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_OVERLAP')
  })

  // Dropping the "prior year must be locked" gate must not open an overlap
  // hole: a period colliding with a still-open prior year is still a 409.
  it('rejects an overlapping period even when the prior year is still open', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false }],
      openPeriods: [{ id: 'p1', name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' }],
      overlapping: [{ id: 'p1', name: 'FY 2025' }],
    })
    // Starts inside FY 2025.
    const req = createMockRequest({ name: 'FY 2025 dup', period_start: '2025-07-01', period_end: '2026-06-30' })
    const res = await POST(req)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_OVERLAP')
  })

  it('rejects forward period with wrong start date', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: true }],
    })
    const req = createMockRequest({ name: 'FY 2026', period_start: '2026-02-01', period_end: '2026-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_NOT_CONTIGUOUS')
    expect(body.error.details.expected_start).toBe('2026-01-01')
  })

  // Regression (BFL 5 kap 2 §): this used to be a 409. One unbooked December
  // bank transaction makes FY 2025 unlockable (lockPeriod refuses, correctly),
  // and the old guard then refused to create FY 2026, so ALL bookkeeping in the
  // new year stopped, while BFL 5 kap 2 § requires the new year's
  // affärshändelser to be booked "så snart det kan ske" (senast månaden efter)
  // and BFL 6 kap gives the bokslut 6 months. Both bind at once: the new
  // räkenskapsår must be creatable with the prior one still fully open.
  it('creates the new räkenskapsår while the prior year is still fully open', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false }],
      openPeriods: [{ id: 'p1', name: 'Räkenskapsår 2025', period_start: '2025-01-01', period_end: '2025-12-31' }],
      overlapping: [],
    })
    const req = createMockRequest({
      name: 'Räkenskapsår 2026',
      period_start: '2026-01-01',
      period_end: '2026-12-31',
    })
    const res = await POST(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toBeDefined()
    // The open prior year survives only as a non-blocking advisory.
    expect(body.warnings).toHaveLength(1)
    expect(body.warnings[0].code).toBe('PRIOR_FISCAL_YEAR_STILL_OPEN')
    expect(body.warnings[0].message).toContain('Räkenskapsår 2025')
  })

  // The advisory must be actionable and must not dead-end: it states that the
  // new year is bookable now and that the IB arrives with the bokslut, rather
  // than demanding a lock the user may be unable to perform.
  it('advisory tells the user booking may continue and that IB follows the bokslut', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false }],
      openPeriods: [{ id: 'p1', name: 'Räkenskapsår 2025', period_start: '2025-01-01', period_end: '2025-12-31' }],
      overlapping: [],
    })
    const req = createMockRequest({
      name: 'Räkenskapsår 2026',
      period_start: '2026-01-01',
      period_end: '2026-12-31',
    })
    const res = await POST(req)
    const body = await res.json()
    expect(body.warnings[0].message).toMatch(/bokföra i det direkt/)
    expect(body.warnings[0].message).toMatch(/Ingående balanser bokförs automatiskt/)
    // No wording that orders the user to lock the prior year first.
    expect(body.warnings[0].message).not.toMatch(/måste låsa/)
  })

  // Every still-open prior year is named, not just the immediate predecessor:
  // the user needs to know the full set whose UB is still provisional.
  it('names every still-open prior räkenskapsår in the single advisory', async () => {
    buildMockSupabase({
      allPeriods: [
        { id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false },
        { id: 'p2', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false },
      ],
      openPeriods: [
        { id: 'p1', name: 'Räkenskapsår 2024', period_start: '2024-01-01', period_end: '2024-12-31' },
        { id: 'p2', name: 'Räkenskapsår 2025', period_start: '2025-01-01', period_end: '2025-12-31' },
      ],
      overlapping: [],
    })
    const req = createMockRequest({
      name: 'Räkenskapsår 2026',
      period_start: '2026-01-01',
      period_end: '2026-12-31',
    })
    const res = await POST(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.warnings).toHaveLength(1)
    expect(body.warnings[0].message).toContain('Räkenskapsår 2024')
    expect(body.warnings[0].message).toContain('Räkenskapsår 2025')
  })

  // Regression: BFL 6 kap allows löpande bokföring of the new year in parallel
  // with bokslut work on the prior year (6-month deadline for årsbokslut, 7
  // months for AB årsredovisning). A locked-but-not-yet-closed prior period is
  // the normal state during that window and must not block creation of the
  // next räkenskapsår. The .is('locked_at', null) filter excludes locked
  // periods from openPeriods, so the mock returns [] here.
  it('allows forward period creation when prior period is locked-but-not-closed', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false }],
      openPeriods: [],
      overlapping: [],
    })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toBeDefined()
  })

  // Regression: a user (2026-04-27) set the company-wide
  // bookkeeping_locked_through to 2024-12-31 but never set locked_at on the
  // FY 2024 period. From their perspective and from the enforce_company_lock_date
  // trigger's perspective, the period is locked. The creation check must agree.
  it('allows forward period creation when prior period is covered by company-wide lock-through', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false }],
      openPeriods: [{ name: 'Räkenskapsår 2024', period_start: '2024-01-01', period_end: '2024-12-31' }],
      bookkeepingLockedThrough: '2024-12-31',
      overlapping: [],
    })
    const req = createMockRequest({ name: 'Räkenskapsår 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toBeDefined()
    // Effectively locked: nothing to advise about.
    expect(body.warnings).toBeUndefined()
  })

  // Partial coverage: lock-through covers only part of the period, so the prior
  // year still counts as open. Creation proceeds either way; only the advisory
  // distinguishes the two states.
  it('advises but does not block when company-wide lock only partially covers prior period', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false }],
      openPeriods: [{ id: 'p1', name: 'FY 2024', period_start: '2024-01-01', period_end: '2024-12-31' }],
      bookkeepingLockedThrough: '2024-06-30',
      overlapping: [],
    })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.warnings).toHaveLength(1)
    expect(body.warnings[0].code).toBe('PRIOR_FISCAL_YEAR_STILL_OPEN')
    expect(body.warnings[0].message).toContain('FY 2024')
  })

  it('allows backward period creation', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false }],
      overlapping: [],
    })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(200)
  })

  it('rejects backward period with wrong end date', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false }],
    })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-11-30' })
    const res = await POST(req)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_NOT_CONTIGUOUS')
    expect(body.error.details.expected_end).toBe('2025-12-31')
  })

  it('backward chaining skips unclosed period constraint', async () => {
    // There's an unclosed period (2026), but backward creation should still work
    buildMockSupabase({
      allPeriods: [{ id: 'p1', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false }],
      openPeriods: [{ name: 'FY 2026', period_start: '2026-01-01', period_end: '2026-12-31' }],
      overlapping: [],
    })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(200)
    // The advisory is about the NEXT year's ingående balanser, so it belongs to
    // appends only. Backfilling an earlier year says nothing about IB.
    const body = await res.json()
    expect(body.warnings).toBeUndefined()
  })

  // Regression (issue #2237): a company that imported 2024+ from Fortnox and
  // then backfilled its FIRST räkenskapsår by hand was refused because the
  // first year started mid-month (2022-07-22, the registration date). The
  // 1st-of-month rule (BFL 3 kap. 1 §) binds subsequent years only; "first"
  // means no existing period starts earlier, exactly as the DB trigger
  // enforce_first_of_month_for_subsequent_periods defines it.
  it('allows a mid-month start when the new period becomes the earliest (first räkenskapsår backfilled after an import)', async () => {
    buildMockSupabase({
      allPeriods: [
        { id: 'p2024', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false },
        { id: 'p2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false },
      ],
      overlapping: [],
    })
    const req = createMockRequest({ name: '2022/2023', period_start: '2022-07-22', period_end: '2023-12-31' })
    const res = await POST(req, { params: Promise.resolve({}) })
    expect(res.status).toBe(200)
  })

  it('creates a first year of one day, and refuses one for a later year', async () => {
    const oneDay = { name: 'Räkenskapsår 2026', period_start: '2026-12-31', period_end: '2026-12-31' }
    buildMockSupabase({ allPeriods: [] })
    expect((await POST(createMockRequest(oneDay), { params: Promise.resolve({}) })).status).toBe(200)

    buildMockSupabase({
      allPeriods: [{ id: 'p2026', period_start: '2026-01-01', period_end: '2026-12-30', is_closed: false }],
    })
    const later = await POST(createMockRequest(oneDay), { params: Promise.resolve({}) })
    expect(later.status).toBe(400)
    expect((await later.json()).error.code).toBe('FISCAL_PERIOD_START_NOT_FIRST_OF_MONTH')
  })

  it('still rejects a mid-month start for a period that is not the earliest', async () => {
    buildMockSupabase({
      allPeriods: [{ id: 'p2024', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false }],
    })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-15', period_end: '2025-12-31' })
    const res = await POST(req, { params: Promise.resolve({}) })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_START_NOT_FIRST_OF_MONTH')
    // The refusal explains the rule instead of only saying no.
    expect(body.error.message).toMatch(/första räkenskapsår får börja mitt i en månad/)
    expect(body.error.message_en).toMatch(/first fiscal year may start mid-month/)
  })

  // Regression (2026-06-16): a company with FY 2024 + FY 2026 but no
  // FY 2025 could not create the missing year: the old code only allowed
  // chaining before the earliest or after the latest period. A period that
  // exactly fills an interior gap must be allowed.
  it('allows filling a gap between two existing periods', async () => {
    buildMockSupabase({
      allPeriods: [
        { id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: true },
        { id: 'p2', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false },
      ],
      overlapping: [],
    })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toBeDefined()
  })

  it('rejects a gap-fill period that is not adjacent to the preceding period', async () => {
    buildMockSupabase({
      allPeriods: [
        { id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: true },
        { id: 'p2', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false },
      ],
    })
    // Starts 2025-02-01 instead of 2025-01-01: would leave a hole after FY 2024.
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-02-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_NOT_CONTIGUOUS')
    expect(body.error.details.expected_start).toBe('2025-01-01')
  })

  // Regression: the start check only constrains the predecessor side. A gap-fill
  // period that starts correctly (day after FY 2024) but ends BEFORE the day
  // before FY 2026 would leave a fresh sub-gap while still relinking FY 2026's
  // previous_period_id onto it, a broken continuity chain. The end-adjacency
  // guard must reject it.
  it('rejects a gap-fill period that does not end the day before the successor', async () => {
    buildMockSupabase({
      allPeriods: [
        { id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: true },
        { id: 'p2', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false },
      ],
    })
    // Correct start (2025-01-01) but ends 2025-11-30: leaves a hole before FY 2026.
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-11-30' })
    const res = await POST(req)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_NOT_CONTIGUOUS')
    expect(body.error.details.expected_end).toBe('2025-12-31')
  })

  // A gap fill is a backfill (like backward chaining), so the "prior year must be
  // locked" guard must NOT apply: otherwise the two open neighbours would block it.
  it('allows a gap fill even when both neighbouring years are open', async () => {
    buildMockSupabase({
      allPeriods: [
        { id: 'p1', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false },
        { id: 'p2', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false },
      ],
      openPeriods: [
        { id: 'p1', name: 'FY 2024', period_start: '2024-01-01', period_end: '2024-12-31' },
        { id: 'p2', name: 'FY 2026', period_start: '2026-01-01', period_end: '2026-12-31' },
      ],
      overlapping: [],
    })
    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(200)
    // Gap fill is a backfill too: no IB advisory.
    const body = await res.json()
    expect(body.warnings).toBeUndefined()
  })

  it('rejects invalid period duration (> 18 months)', async () => {
    buildMockSupabase({ allPeriods: [] })
    const req = createMockRequest({ name: 'Long period', period_start: '2025-01-01', period_end: '2026-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_TOO_LONG')
  })

  it('rejects invalid body', async () => {
    buildMockSupabase({})
    const req = createMockRequest({ name: '', period_start: 'bad', period_end: '2025-12-31' })
    const res = await POST(req)
    expect(res.status).toBe(400)
  })

  it('sets previous_period_id when chaining forward', async () => {
    // Build a mock that captures the insert payload.
    const insertSpy = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        single: vi.fn().mockResolvedValue({
          data: { id: 'new-period', name: 'FY 2026' },
          error: null,
        }),
      }),
    })

    let fpCallIndex = 0
    const supabase = {
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'company_settings') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { bookkeeping_locked_through: null },
                  error: null,
                }),
              }),
            }),
          }
        }
        if (table === 'companies') return COMPANY_ROW
        fpCallIndex++
        const callNum = fpCallIndex
        return {
          select: vi.fn().mockImplementation((sel: string) => {
            if (sel.includes('name') && sel.includes('period_start')) {
              return {
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    is: vi.fn().mockReturnValue({
                      order: vi.fn().mockResolvedValue({ data: [], error: null }),
                    }),
                  }),
                }),
              }
            }
            if (callNum === 1) {
              return {
                eq: vi.fn().mockReturnValue({
                  order: vi.fn().mockResolvedValue({
                    data: [{ id: 'prior-period-id', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: true, closing_entry_id: null }],
                    error: null,
                  }),
                }),
              }
            }
            return {
              eq: vi.fn().mockReturnValue({
                lte: vi.fn().mockReturnValue({
                  gte: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue({ data: [], error: null }) }),
                }),
              }),
            }
          }),
          insert: insertSpy,
          update: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }) }),
        }
      }),
    }
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase)

    const req = createMockRequest({ name: 'FY 2026', period_start: '2026-01-01', period_end: '2026-12-31' })
    const res = await POST(req)

    expect(res.status).toBe(200)
    expect(insertSpy).toHaveBeenCalledTimes(1)
    const insertArg = insertSpy.mock.calls[0][0]
    expect(insertArg.previous_period_id).toBe('prior-period-id')
    expect(insertArg.period_start).toBe('2026-01-01')
  })

  it('does not set previous_period_id for the first period', async () => {
    const insertSpy = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        single: vi.fn().mockResolvedValue({
          data: { id: 'new-period', name: 'FY 2025' },
          error: null,
        }),
      }),
    })

    let fpCallIndex = 0
    const supabase = {
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'company_settings') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { bookkeeping_locked_through: null },
                  error: null,
                }),
              }),
            }),
          }
        }
        if (table === 'companies') return COMPANY_ROW
        fpCallIndex++
        const callNum = fpCallIndex
        return {
          select: vi.fn().mockImplementation((sel: string) => {
            if (sel.includes('name') && sel.includes('period_start')) {
              return {
                eq: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    is: vi.fn().mockReturnValue({
                      order: vi.fn().mockResolvedValue({ data: [], error: null }),
                    }),
                  }),
                }),
              }
            }
            if (callNum === 1) {
              return {
                eq: vi.fn().mockReturnValue({
                  order: vi.fn().mockResolvedValue({ data: [], error: null }),
                }),
              }
            }
            return {
              eq: vi.fn().mockReturnValue({
                lte: vi.fn().mockReturnValue({
                  gte: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue({ data: [], error: null }) }),
                }),
              }),
            }
          }),
          insert: insertSpy,
          update: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }) }),
        }
      }),
    }
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase)

    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)

    expect(res.status).toBe(200)
    expect(insertSpy).toHaveBeenCalledTimes(1)
    expect(insertSpy.mock.calls[0][0].previous_period_id).toBeNull()
  })

  it('gap fill chains to the predecessor and relinks the successor', async () => {
    const insertSpy = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        single: vi.fn().mockResolvedValue({ data: { id: 'new-2025', name: 'FY 2025' }, error: null }),
      }),
    })
    const updatedIds: string[] = []
    const updatePayloads: unknown[] = []
    const updateSpy = vi.fn().mockImplementation((payload: unknown) => {
      updatePayloads.push(payload)
      return {
        eq: vi.fn().mockImplementation((col: string, val: string) => {
          if (col === 'id') updatedIds.push(val)
          return { eq: vi.fn().mockResolvedValue({ error: null }) }
        }),
      }
    })

    let fpCallIndex = 0
    const supabase = {
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'company_settings') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: { bookkeeping_locked_through: null }, error: null }),
              }),
            }),
          }
        }
        if (table === 'companies') return COMPANY_ROW
        fpCallIndex++
        const callNum = fpCallIndex
        return {
          select: vi.fn().mockImplementation(() => {
            if (callNum === 1) {
              // allPeriods: FY 2024 + FY 2026 with a hole at 2025
              return {
                eq: vi.fn().mockReturnValue({
                  order: vi.fn().mockResolvedValue({
                    data: [
                      { id: 'p-2024', period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false },
                      { id: 'p-2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false },
                    ],
                    error: null,
                  }),
                }),
              }
            }
            // overlap query
            return {
              eq: vi.fn().mockReturnValue({
                lte: vi.fn().mockReturnValue({
                  gte: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue({ data: [], error: null }) }),
                }),
              }),
            }
          }),
          insert: insertSpy,
          update: updateSpy,
        }
      }),
    }
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase)

    const req = createMockRequest({ name: 'FY 2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const res = await POST(req)

    expect(res.status).toBe(200)
    // New period chains onto FY 2024 (the predecessor).
    expect(insertSpy.mock.calls[0][0].previous_period_id).toBe('p-2024')
    // FY 2026 (the successor) is relinked to follow the new period.
    expect(updatePayloads[0]).toEqual({ previous_period_id: 'new-2025' })
    expect(updatedIds[0]).toBe('p-2026')
  })
})

// crm#1982: an SIE import of an old year beside the year onboarding created
// leaves a hole of several years. One year can never close it (the 18 month
// cap, BFL 3 kap.), so "reach the successor" refused every create.
describe('POST /api/bookkeeping/fiscal-periods: a gap longer than one räkenskapsår', () => {
  type StoredPeriod = {
    id: string
    name: string
    period_start: string
    period_end: string
    is_closed: boolean
    locked_at: string | null
    previous_period_id: string | null
  }

  /** The query chains createFiscalPeriod makes on fiscal_periods. */
  type PeriodQuery = {
    select: () => PeriodQuery
    insert: (values: Partial<StoredPeriod>) => PeriodQuery
    update: (values: Partial<StoredPeriod>) => PeriodQuery
    eq: (column: string, value: unknown) => PeriodQuery
    is: (column: string, value: unknown) => PeriodQuery
    lte: (column: string, value: string) => PeriodQuery
    gte: (column: string, value: string) => PeriodQuery
    order: () => PeriodQuery
    limit: () => PeriodQuery
    single: () => Promise<{ data: StoredPeriod | null; error: null }>
    then: (resolve: (answer: unknown) => void) => void
  }

  const emptyParams = { params: Promise.resolve({}) }

  const period = (
    id: string,
    period_start: string,
    period_end: string,
    previous_period_id: string | null = null,
  ): StoredPeriod => ({ id, name: id, period_start, period_end, is_closed: false, locked_at: null, previous_period_id })

  /**
   * An in-memory fiscal_periods table behind the chains createFiscalPeriod
   * makes, so successive creates see each other: filters select the rows, an
   * insert adds one (id `fill-N`), an update patches the rows it matches.
   */
  function buildStatefulSupabase(seed: StoredPeriod[]) {
    const rows = seed.map((row) => ({ ...row }))
    const updates: Array<{ id: string; values: Partial<StoredPeriod> }> = []
    const field = (row: StoredPeriod, column: string) => (row as Record<string, unknown>)[column]

    const fiscalPeriods = () => {
      const filters: Array<(row: StoredPeriod) => boolean> = []
      let write: { kind: 'insert' | 'update'; values: Partial<StoredPeriod> } | null = null
      const run = () => {
        if (write?.kind === 'insert') {
          const created = { ...period(`fill-${rows.length - seed.length + 1}`, '', ''), ...write.values }
          rows.push(created)
          return { data: [created], error: null }
        }
        const matched = rows.filter((row) => filters.every((matches) => matches(row)))
        if (write?.kind === 'update') {
          for (const row of matched) {
            updates.push({ id: row.id, values: write.values })
            Object.assign(row, write.values)
          }
          return { data: null, error: null }
        }
        return { data: [...matched].sort((a, b) => a.period_start.localeCompare(b.period_start)), error: null }
      }
      const query: PeriodQuery = {
        select: () => query,
        insert: (values) => {
          write = { kind: 'insert', values }
          return query
        },
        update: (values) => {
          write = { kind: 'update', values }
          return query
        },
        eq: (column, value) => {
          if (column !== 'company_id') filters.push((row) => field(row, column) === value)
          return query
        },
        is: (column, value) => {
          filters.push((row) => field(row, column) === value)
          return query
        },
        lte: (column, value) => {
          filters.push((row) => String(field(row, column)) <= value)
          return query
        },
        gte: (column, value) => {
          filters.push((row) => String(field(row, column)) >= value)
          return query
        },
        order: () => query,
        limit: () => query,
        single: async () => ({ data: run().data?.[0] ?? null, error: null }),
        then: (resolve) => resolve(run()),
      }
      return query
    }

    const supabase = {
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }),
        mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) },
      },
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'companies') return COMPANY_ROW
        if (table === 'company_settings') {
          return {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: { bookkeeping_locked_through: null }, error: null }) }),
            }),
          }
        }
        return fiscalPeriods()
      }),
    }
    ;(createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase)
    return { rows, updates, byId: (id: string) => rows.find((row) => row.id === id) }
  }

  const create = (period_start: string, period_end: string) =>
    POST(createMockRequest({ name: `FY ${period_start}`, period_start, period_end }), emptyParams)

  // A year ending 2023-09-30 and one starting 2026-10-01: a hole of 36 months.
  const OLD = period('old', '2022-10-01', '2023-09-30')
  const CURRENT = period('current', '2026-10-01', '2027-09-30')

  it('accepts the first fill year without it reaching the successor, and leaves the successor alone', async () => {
    const db = buildStatefulSupabase([OLD, CURRENT])

    const res = await create('2023-10-01', '2024-09-30')

    expect(res.status).toBe(200)
    expect(db.byId('fill-1')).toMatchObject({ period_start: '2023-10-01', period_end: '2024-09-30', previous_period_id: 'old' })
    // 24 months of the hole remain: nothing ends the day before the successor
    // starts, so it gets no previous year yet.
    expect(db.updates).toEqual([])
    expect(db.byId('current')?.previous_period_id).toBeNull()
  })

  it('fills the hole year by year, and the year that closes it becomes the successor\'s previous year', async () => {
    // The successor still carries a link across the hole (older SIE imports
    // linked the nearest year): it is not followed, and it is replaced only
    // by the year that ends the day before the successor starts.
    const db = buildStatefulSupabase([OLD, { ...CURRENT, previous_period_id: 'old' }])

    expect((await create('2023-10-01', '2024-09-30')).status).toBe(200)
    expect(db.byId('fill-1')?.previous_period_id).toBe('old')
    expect(db.byId('current')?.previous_period_id).toBe('old')

    expect((await create('2024-10-01', '2025-09-30')).status).toBe(200)
    expect(db.byId('fill-2')?.previous_period_id).toBe('fill-1')
    expect(db.byId('current')?.previous_period_id).toBe('old')
    expect(db.updates).toEqual([])

    expect((await create('2025-10-01', '2026-09-30')).status).toBe(200)
    expect(db.byId('fill-3')?.previous_period_id).toBe('fill-2')
    expect(db.updates).toEqual([{ id: 'current', values: { previous_period_id: 'fill-3' } }])

    // Five adjacent years, each linked to the one ending the day before it.
    expect(db.rows.map((row) => [row.id, row.previous_period_id]).sort()).toEqual([
      ['current', 'fill-3'],
      ['fill-1', 'old'],
      ['fill-2', 'fill-1'],
      ['fill-3', 'fill-2'],
      ['old', null],
    ])
  })

  it('once 18 months or less remain, the year must close the hole', async () => {
    const db = buildStatefulSupabase([OLD, CURRENT])
    expect((await create('2023-10-01', '2024-09-30')).status).toBe(200)
    expect((await create('2024-10-01', '2025-09-30')).status).toBe(200)

    // 12 months remain: a six month year would leave a new hole.
    const short = await create('2025-10-01', '2026-03-31')
    expect(short.status).toBe(400)
    const body = await short.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_NOT_CONTIGUOUS')
    expect(body.error.details.expected_end).toBe('2026-09-30')
    expect(db.rows).toHaveLength(4)
  })

  it('a hole of exactly 18 months keeps the rule: one year, ending the day before the successor', async () => {
    const eighteenMonths = [period('old', '2024-01-01', '2024-12-31'), period('current', '2026-07-01', '2027-06-30')]

    buildStatefulSupabase(eighteenMonths)
    const twelve = await create('2025-01-01', '2025-12-31')
    expect(twelve.status).toBe(400)
    const body = await twelve.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_NOT_CONTIGUOUS')
    expect(body.error.details.expected_end).toBe('2026-06-30')
    expect(body.error.message).toBe('Räkenskapsåret måste sluta 2026-06-30, dagen innan nästa räkenskapsår börjar.')

    const db = buildStatefulSupabase(eighteenMonths)
    expect((await create('2025-01-01', '2026-06-30')).status).toBe(200)
    expect(db.updates).toEqual([{ id: 'current', values: { previous_period_id: 'fill-1' } }])
  })

  it('still refuses one year over the whole hole (18 month cap), naming where to start', async () => {
    const db = buildStatefulSupabase([OLD, CURRENT])

    const res = await create('2023-10-01', '2026-09-30')

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_TOO_LONG')
    expect(body.error.details).toMatchObject({
      months: 36,
      max_months: 18,
      expected_start: '2023-10-01',
      gap_end: '2026-09-30',
      following_period_id: 'current',
    })
    expect(body.error.message).toContain('högst 18 månader')
    expect(body.error.message).toContain('fylls ett räkenskapsår i taget')
    expect(body.error.message).toContain('börjar 2023-10-01')
    expect(db.rows).toHaveLength(2)
  })

  it('still refuses a fill year longer than 18 months that stays inside the hole', async () => {
    const db = buildStatefulSupabase([OLD, CURRENT])
    const res = await create('2023-10-01', '2025-04-30')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('FISCAL_PERIOD_TOO_LONG')
    expect(db.rows).toHaveLength(2)
  })

  it('refuses a year in the middle of the hole, saying which start continues the chain', async () => {
    const db = buildStatefulSupabase([OLD, CURRENT])

    // The year next to the successor, before the ones in front of it exist.
    const res = await create('2025-10-01', '2026-09-30')

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_NOT_CONTIGUOUS')
    expect(body.error.details).toMatchObject({
      expected_start: '2023-10-01',
      preceding_period_id: 'old',
      gap_end: '2026-09-30',
      following_period_id: 'current',
    })
    expect(body.error.message).toContain('måste börja 2023-10-01')
    expect(body.error.message).toContain('fylls ett räkenskapsår i taget')
    expect(db.rows).toHaveLength(2)
  })

  it('still refuses a fill year that runs into the successor', async () => {
    const db = buildStatefulSupabase([OLD, CURRENT])
    expect((await create('2023-10-01', '2024-09-30')).status).toBe(200)
    // 24 months remain, so an 18 month year is a legal fill: 6 months are left.
    expect((await create('2024-10-01', '2026-03-31')).status).toBe(200)
    expect(db.byId('current')?.previous_period_id).toBeNull()

    // Starts where it should and ends three months into the successor.
    const res = await create('2026-04-01', '2026-12-31')

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('FISCAL_PERIOD_OVERLAP')
    expect(body.error.details.overlapping_period_id).toBe('current')
    expect(db.rows).toHaveLength(4)
    expect(db.updates).toEqual([])
  })
})
