import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'
import { getErrorMessage } from '@/lib/errors/get-error-message'

// Capturing mock: one shared chain whose by-id schedule reads resolve the
// schedule row (the other single-row reads resolve customerRow), whose bare
// await resolves the issued invoices read, and whose .update() records the
// payload so tests can assert exactly what gets written.
const updatePayloads: Record<string, unknown>[] = []
let scheduleRow: Record<string, unknown> | null = null
let customerRow: Record<string, unknown> | null = null
/** The invoices that are neither drafts nor cancelled. */
let issuedRows: Array<{ id: string; document_type?: string }> = []
let documentType: unknown = null
/** The columns of a single-row read that fails, as a statement timeout answers it. */
let failingRead: string | null = null
let lastSelect = ''
/** The columns of the route's by-id reads of the schedule row. */
const SCHEDULE_READS = new Set(['auto_send, customer_id', 'next_run_date, day_of_month, interval_months, status, end_date', 'id'])

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const chain: any = {
  select: (columns?: string) => {
    lastSelect = columns ?? ''
    return chain
  },
  update: (payload: Record<string, unknown>) => {
    updatePayloads.push(payload)
    return chain
  },
  delete: () => chain,
  insert: () => chain,
  eq: (column: string, value: unknown) => {
    if (column === 'document_type') documentType = value
    return chain
  },
  in: () => chain,
  not: () => chain,
  single: () => Promise.resolve({ data: scheduleRow, error: null }),
  maybeSingle: () =>
    Promise.resolve(
      failingRead === lastSelect
        ? { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
        : { data: SCHEDULE_READS.has(lastSelect) ? scheduleRow : customerRow, error: null },
    ),
  then: (resolve: (v: unknown) => void) =>
    resolve({ data: issuedRows.filter((row) => (row.document_type ?? 'invoice') === documentType), error: null }),
}

const mockSupabase = {
  auth: { getUser: vi.fn(), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
  // The table name is unused by the shared chain, but declared so a test can
  // install a table-aware implementation of its own.
  from: vi.fn((_table?: string) => chain),
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

import { PATCH } from '../route'

const mockUser = { id: 'user-1', email: 'test@test.se' }
const params = { params: Promise.resolve({ id: 's-1' }) }
const patchReq = (body: unknown) =>
  createMockRequest('/api/invoices/recurring/s-1', { method: 'PATCH', body })

describe('PATCH /api/invoices/recurring/[id] reactivation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    updatePayloads.length = 0
    customerRow = null
    failingRead = null
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    vi.useFakeTimers()
    // 08:30 UTC = 10:30 Stockholm (CEST) -> today is 2026-07-06 in Sweden.
    vi.setSystemTime(new Date('2026-07-06T08:30:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('rolls a stale next_run_date forward and clears the warning on reactivation', async () => {
    scheduleRow = { next_run_date: '2026-07-05', day_of_month: 5 }

    const { status } = await parseJsonResponse(await PATCH(patchReq({ status: 'active' }), params))
    expect(status).toBe(200)
    expect(updatePayloads).toHaveLength(1)
    expect(updatePayloads[0]).toMatchObject({
      status: 'active',
      next_run_date: '2026-08-05',
      last_run_warning: null,
    })
  })

  it('rolls strictly into the future when reactivated on the schedule day itself', async () => {
    scheduleRow = { next_run_date: '2026-07-06', day_of_month: 6 }

    await PATCH(patchReq({ status: 'active' }), params)
    // Never today: today's invoice is the explicit run-now action instead.
    expect(updatePayloads[0].next_run_date).toBe('2026-08-06')
  })

  it('keeps a future next_run_date untouched but still clears the warning', async () => {
    scheduleRow = { next_run_date: '2026-07-20', day_of_month: 20 }

    await PATCH(patchReq({ status: 'active' }), params)
    expect(updatePayloads[0]).not.toHaveProperty('next_run_date')
    expect(updatePayloads[0]).toHaveProperty('last_run_warning', null)
  })

  it('recomputes next_run_date to the new day when day_of_month is edited', async () => {
    // Paused schedule, day 5 -> user edits to day 20. Today is 2026-07-06, so
    // the next day-20 occurrence is later this month.
    scheduleRow = { next_run_date: '2026-08-05', day_of_month: 5 }

    await PATCH(patchReq({ day_of_month: 20 }), params)
    expect(updatePayloads[0]).toMatchObject({ day_of_month: 20, next_run_date: '2026-07-20' })
    // Not a reactivation, so the warning is left as-is.
    expect(updatePayloads[0]).not.toHaveProperty('last_run_warning')
  })

  it('leaves next_run_date alone when the edited day is unchanged', async () => {
    scheduleRow = { next_run_date: '2026-07-20', day_of_month: 20 }

    await PATCH(patchReq({ day_of_month: 20, name: 'Renamed' }), params)
    expect(updatePayloads[0]).not.toHaveProperty('next_run_date')
    expect(updatePayloads[0]).toMatchObject({ day_of_month: 20, name: 'Renamed' })
  })

  it('keeps a quarterly schedule on its month grid when day_of_month is edited', async () => {
    // Quarterly schedule anchored on October; editing the day must stay in
    // October (a today-anchored recompute would bill a quarter early).
    scheduleRow = { next_run_date: '2026-10-15', day_of_month: 15, interval_months: 3 }

    await PATCH(patchReq({ day_of_month: 20 }), params)
    expect(updatePayloads[0]).toMatchObject({ day_of_month: 20, next_run_date: '2026-10-20' })
  })

  it('rolls a stale quarterly schedule forward by whole quarters on reactivation', async () => {
    // Jan/Apr/Jul/Oct schedule missed Apr 5; today is 2026-07-06, so Jul 5
    // has also passed. Next strictly-future grid slot is Oct 5.
    scheduleRow = { next_run_date: '2026-04-05', day_of_month: 5, interval_months: 3 }

    await PATCH(patchReq({ status: 'active' }), params)
    expect(updatePayloads[0]).toMatchObject({
      status: 'active',
      next_run_date: '2026-10-05',
      last_run_warning: null,
    })
  })

  it('reactivating a quarterly schedule on its own day rolls strictly past today', async () => {
    scheduleRow = { next_run_date: '2026-01-06', day_of_month: 6, interval_months: 3 }

    await PATCH(patchReq({ status: 'active' }), params)
    // Grid: Jan 6 -> Apr 6 -> Jul 6 (today, excluded) -> Oct 6.
    expect(updatePayloads[0].next_run_date).toBe('2026-10-06')
  })

  it('changing interval_months alone leaves next_run_date untouched', async () => {
    scheduleRow = { next_run_date: '2026-07-20', day_of_month: 20, interval_months: 1 }

    await PATCH(patchReq({ interval_months: 3 }), params)
    expect(updatePayloads[0]).toEqual({ interval_months: 3 })
  })

  it('writes an explicit future next_run_date verbatim (re-phasing a yearly schedule)', async () => {
    scheduleRow = { next_run_date: '2027-01-15', day_of_month: 15, interval_months: 12 }

    await PATCH(patchReq({ next_run_date: '2027-02-15' }), params)
    expect(updatePayloads[0]).toMatchObject({ next_run_date: '2027-02-15' })
    expect(updatePayloads[0]).not.toHaveProperty('last_run_warning')
  })

  it('an explicit next_run_date wins over the day_of_month recompute', async () => {
    scheduleRow = { next_run_date: '2027-01-15', day_of_month: 15, interval_months: 12 }

    await PATCH(patchReq({ day_of_month: 20, next_run_date: '2027-02-20' }), params)
    expect(updatePayloads[0]).toMatchObject({ day_of_month: 20, next_run_date: '2027-02-20' })
  })

  it('an explicit next_run_date on reactivation replaces the roll-forward and clears the warning', async () => {
    scheduleRow = { next_run_date: '2026-01-05', day_of_month: 5, interval_months: 12 }

    await PATCH(patchReq({ status: 'active', next_run_date: '2026-09-05' }), params)
    expect(updatePayloads[0]).toMatchObject({
      status: 'active',
      next_run_date: '2026-09-05',
      last_run_warning: null,
    })
  })

  it('rejects a next_run_date that is not after today in Stockholm', async () => {
    scheduleRow = { next_run_date: '2026-08-06', day_of_month: 6, interval_months: 1 }

    // Today is 2026-07-06 in Sweden: same day is refused, so an edit can never
    // trigger a same-hour send.
    const res = await PATCH(patchReq({ next_run_date: '2026-07-06' }), params)
    const { status, body } = await parseJsonResponse<{ type: string; error: string }>(res)
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
    expect(body.error).toMatch(/after today/)
    expect(updatePayloads).toHaveLength(0)
  })

  it('rejects a next_run_date off the day_of_month grid', async () => {
    scheduleRow = { next_run_date: '2027-01-15', day_of_month: 15, interval_months: 12 }

    const res = await PATCH(patchReq({ next_run_date: '2027-02-14' }), params)
    const { status, body } = await parseJsonResponse<{ type: string; error: string }>(res)
    expect(status).toBe(400)
    expect(body.error).toMatch(/day_of_month/)
    expect(updatePayloads).toHaveLength(0)
  })

  it('validates next_run_date against the edited day_of_month, not the stored one', async () => {
    scheduleRow = { next_run_date: '2027-01-15', day_of_month: 15, interval_months: 12 }

    const res = await PATCH(patchReq({ day_of_month: 20, next_run_date: '2027-02-15' }), params)
    const { status } = await parseJsonResponse<{ type: string }>(res)
    expect(status).toBe(400)
    expect(updatePayloads).toHaveLength(0)
  })

  it('returns 404 for next_run_date on a schedule that does not exist', async () => {
    scheduleRow = null

    const res = await PATCH(patchReq({ next_run_date: '2027-02-15' }), params)
    const { status } = await parseJsonResponse<{ type: string }>(res)
    expect(status).toBe(404)
  })

  it('refuses reactivating a schedule whose next run would fall after its end date', async () => {
    scheduleRow = { next_run_date: '2026-07-05', day_of_month: 5, status: 'paused', end_date: '2026-07-31' }

    const res = await PATCH(patchReq({ status: 'active' }), params)
    const { status, body } = await parseJsonResponse<{ type: string; error: string }>(res)
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
    expect(body.error).toMatch(/end_date/)
    expect(updatePayloads).toHaveLength(0)
  })

  it('refuses an end date before the next run of an active schedule, and saves one on the run date itself', async () => {
    // The end-date-only change reads the stored row through maybeSingle.
    customerRow = { status: 'active', next_run_date: '2026-08-06', end_date: null }

    const refused = await PATCH(patchReq({ end_date: '2026-08-05' }), params)
    expect(refused.status).toBe(400)
    expect(updatePayloads).toHaveLength(0)

    const saved = await PATCH(patchReq({ end_date: '2026-08-06' }), params)
    expect(saved.status).toBe(200)
    expect(updatePayloads).toEqual([{ end_date: '2026-08-06' }])
  })

  it('does not touch next_run_date or warning when pausing', async () => {
    scheduleRow = { next_run_date: '2026-07-05', day_of_month: 5 }

    await PATCH(patchReq({ status: 'paused' }), params)
    expect(updatePayloads[0]).toEqual({ status: 'paused' })
  })

  it('returns 404 when reactivating a schedule that does not exist', async () => {
    scheduleRow = null

    const { status, body } = await parseJsonResponse<{ type: string }>(
      await PATCH(patchReq({ status: 'active' }), params),
    )
    expect(status).toBe(404)
    expect(body.type).toBe('not_found')
    expect(updatePayloads).toHaveLength(0)
  })

  it('rejects enabling auto_send when the customer has no email', async () => {
    scheduleRow = { auto_send: false, customer_id: 'c-1' }
    customerRow = { email: null }

    const { status, body } = await parseJsonResponse<{ type: string }>(
      await PATCH(patchReq({ auto_send: true }), params),
    )
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
    expect(updatePayloads).toHaveLength(0)
  })

  it('allows enabling auto_send when the customer has an email', async () => {
    scheduleRow = { auto_send: false, customer_id: 'c-1' }
    customerRow = { email: 'kund@test.se' }

    const { status } = await parseJsonResponse(await PATCH(patchReq({ auto_send: true }), params))
    expect(status).toBe(200)
    expect(updatePayloads[0]).toEqual({ auto_send: true })
  })

  it("stops on a customer read that fails instead of reading it as a customer without email", async () => {
    scheduleRow = { auto_send: false, customer_id: 'c-1' }
    customerRow = { email: 'kund@test.se' }
    failingRead = 'email'

    const { status, body } = await parseJsonResponse<{ type?: string }>(await PATCH(patchReq({ auto_send: true }), params))
    expect(status).toBeGreaterThanOrEqual(500)
    expect(body.type).not.toBe('validation_error')
    expect(updatePayloads).toHaveLength(0)
  })

  it('stops on a schedule read that fails instead of answering 404', async () => {
    failingRead = 'status, next_run_date, end_date'

    const { status } = await parseJsonResponse(await PATCH(patchReq({ end_date: '2026-08-06' }), params))
    expect(status).toBeGreaterThanOrEqual(500)
    expect(updatePayloads).toHaveLength(0)
  })
})

/**
 * A combined edit (header fields + items) writes two tables, which PostgREST
 * cannot do atomically. Issue #1275: an item-insert failure used to leave the
 * header update committed. These tests pin the compensating rollback and the
 * partial-state error when a compensation itself fails.
 */
describe('PATCH /api/invoices/recurring/[id] combined edit rollback', () => {
  const SCHEDULES = 'recurring_invoice_schedules'
  const STAMP = '2026-07-30T09:00:00.000Z'
  const headerRow: Record<string, unknown> = {
    id: 's-1',
    name: 'Månadsavgift',
    day_of_month: 25,
    next_run_date: '2026-08-25',
    updated_at: '2026-07-01T00:00:00Z',
  }

  const storedItem = {
    id: 'i-1',
    created_at: '2026-07-01T00:00:00Z',
    schedule_id: 's-1',
    sort_order: 0,
    description: 'Gammal rad',
    quantity: 1,
    unit: 'st',
    unit_price: 500,
    vat_rate: 25,
    dimensions: {},
  }

  let itemsInsertErrors: (Record<string, unknown> | null)[] = []
  let removedItems: Record<string, unknown>[] = []
  let headerExists = true
  const itemsInserts: Record<string, unknown>[][] = []
  // The company-scoped articles read (accounted#52).
  let articleRows: Array<{ id: string }> = []

  beforeEach(() => {
    vi.clearAllMocks()
    updatePayloads.length = 0
    itemsInserts.length = 0
    itemsInsertErrors = []
    removedItems = []
    headerExists = true
    articleRows = []
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })

    let headerUpdateCall = 0
    let itemsInsertCall = 0
    mockSupabase.from.mockImplementation((table?: string) => {
      if (table === SCHEDULES) {
        const selectChain: Record<string, unknown> = {
          eq: () => selectChain,
          single: () => Promise.resolve({ data: headerExists ? headerRow : null, error: null }),
          maybeSingle: () =>
            Promise.resolve({ data: headerExists ? headerRow : null, error: null }),
        }
        return {
          select: () => selectChain,
          update: (payload: Record<string, unknown>) => {
            updatePayloads.push(payload)
            const call = headerUpdateCall
            headerUpdateCall += 1
            const chain: Record<string, unknown> = {
              eq: () => chain,
              // The first update reads back updated_at; the rollback update
              // reads back the matched ids.
              select: () =>
                call === 0
                  ? { maybeSingle: () => Promise.resolve({ data: { updated_at: STAMP }, error: null }) }
                  : Promise.resolve({ data: [{ id: 's-1' }], error: null }),
            }
            return chain
          },
        }
      }
      if (table === 'articles') {
        return {
          select: () => ({
            eq: () => ({ in: () => Promise.resolve({ data: articleRows, error: null }) }),
          }),
        }
      }
      const itemsChain: Record<string, unknown> = {
        // The DELETE answers the rows it removed.
        delete: () => itemsChain,
        eq: () => itemsChain,
        is: () => itemsChain,
        in: () => Promise.resolve({ error: null }),
        select: () => Promise.resolve({ data: removedItems, error: null }),
        insert: (rows: Record<string, unknown>[]) => {
          itemsInserts.push(rows)
          const error = itemsInsertErrors[itemsInsertCall] ?? null
          itemsInsertCall += 1
          return Promise.resolve({ error })
        },
      }
      return itemsChain
    })
  })

  afterEach(() => {
    // clearAllMocks does not reset implementations, so hand the shared chain
    // back or the first describe breaks when the file order changes.
    mockSupabase.from.mockImplementation(() => chain)
  })

  const items = [{ description: 'Rad A', quantity: 1, unit: 'st', unit_price: 1000 }]

  it('restores the prior header fields when the items insert fails', async () => {
    removedItems = [storedItem]
    itemsInsertErrors = [{ message: 'check violation', code: '23514' }, null]

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await PATCH(patchReq({ name: 'Nytt namn', items }), params),
    )

    expect(status).toBe(400)
    // Clean rollback keeps the PG-mapped error, not the partial-state one.
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(updatePayloads).toHaveLength(2)
    expect(updatePayloads[1]).toEqual({ name: 'Månadsavgift' })
    // Items back too: the failed replace, then the removed rows.
    expect(itemsInserts).toHaveLength(2)
    expect(itemsInserts[1][0]).toMatchObject({ description: 'Gammal rad', schedule_id: 's-1' })
  })

  it('returns the partial-state error when the items restore also fails', async () => {
    removedItems = [storedItem]
    itemsInsertErrors = [
      { message: 'check violation', code: '23514' },
      { message: 'restore boom' },
    ]

    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string }
    }>(await PATCH(patchReq({ name: 'Nytt namn', items }), params))

    expect(status).toBe(500)
    expect(body.error.code).toBe('INVOICE_RECURRING_UPDATE_PARTIAL')
    expect(body.error.message).toMatch(/halvsparat/)
  })

  it('writes no header row for an item-only edit', async () => {
    const { status } = await parseJsonResponse(await PATCH(patchReq({ items }), params))

    expect(status).toBe(200)
    expect(updatePayloads).toHaveLength(0)
    expect(itemsInserts).toHaveLength(1)
  })

  it('keeps the dimension bags the editor sends back: the item replace writes exactly them', async () => {
    // The edit dialog re-sends the whole item list on every save, so a bag it
    // carries must land verbatim and an item without one stores {}.
    removedItems = [{ ...storedItem, dimensions: { '6': 'P001' } }]

    const { status } = await parseJsonResponse(
      await PATCH(
        patchReq({
          default_dimensions: { '1': 'KS01' },
          items: [
            { description: 'Rad A', quantity: 1, unit: 'st', unit_price: 1000, dimensions: { '6': 'P001' } },
            { description: 'Rad B', quantity: 2, unit: 'st', unit_price: 50 },
          ],
        }),
        params,
      ),
    )

    expect(status).toBe(200)
    expect(updatePayloads[0]).toEqual({ default_dimensions: { '1': 'KS01' } })
    expect(itemsInserts).toHaveLength(1)
    expect(itemsInserts[0].map((row) => row.dimensions)).toEqual([{ '6': 'P001' }, {}])
  })

  it('keeps the article link on the replaced lines (accounted#52)', async () => {
    const article = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    articleRows = [{ id: article }]

    const { status } = await parseJsonResponse(
      await PATCH(
        patchReq({ items: [{ description: 'Hosting', quantity: 1, unit: 'st', unit_price: 500, article_id: article }] }),
        params,
      ),
    )

    expect(status).toBe(200)
    expect(itemsInserts[0][0]).toMatchObject({ article_id: article })
  })

  it('returns 400 for another company\'s article before writing anything', async () => {
    articleRows = []

    const { status, body } = await parseJsonResponse<{ type: string }>(
      await PATCH(
        patchReq({
          name: 'Nytt namn',
          items: [{ description: 'Hosting', quantity: 1, unit: 'st', unit_price: 500, article_id: '7c9e6679-7425-40de-944b-e07fc1f90ae7' }],
        }),
        params,
      ),
    )

    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
    expect(updatePayloads).toHaveLength(0)
    expect(itemsInserts).toHaveLength(0)
  })

  it('404s before writing the header when the schedule does not exist', async () => {
    headerExists = false

    const { status, body } = await parseJsonResponse<{ type: string }>(
      await PATCH(patchReq({ name: 'Nytt namn', items }), params),
    )

    expect(status).toBe(404)
    expect(body.type).toBe('not_found')
    expect(updatePayloads).toHaveLength(0)
  })
})

describe('PATCH /api/invoices/recurring/[id]: billing period placeholders', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    updatePayloads.length = 0
    customerRow = null
    failingRead = null
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
    scheduleRow = { id: 's-1', status: 'active', auto_send: false, customer_id: 'c-1' }
  })

  it('rejects notes that use a period placeholder when the stored schedule has no period_start', async () => {
    // The merged-row read goes through maybeSingle on the shared chain.
    customerRow = { notes: null, period_start: null, items: [{ description: 'Licens' }] }
    const { status, body } = await parseJsonResponse<{ errors?: Array<{ field: string }> }>(
      await PATCH(patchReq({ notes: 'Period {periodstart}' }), params),
    )
    expect(status).toBe(400)
    expect(body.errors?.[0]?.field).toBe('period_start')
    expect(updatePayloads).toHaveLength(0)
  })

  it('accepts the same notes when period_start is supplied in the same update', async () => {
    customerRow = { notes: null, period_start: null, items: [{ description: 'Licens' }] }
    const { status } = await parseJsonResponse(
      await PATCH(patchReq({ notes: 'Period {periodstart}', period_start: '2026-10-01' }), params),
    )
    expect(status).toBe(200)
    expect(updatePayloads[0]).toMatchObject({ notes: 'Period {periodstart}', period_start: '2026-10-01' })
  })

  it('counts a line that waits for the next invoice among the stored texts, and one on a draft, and not one an invoice has billed', async () => {
    for (const asks of [{ description: 'Avser {periodstart}' }, { description: 'Nyckel', accrue_to_period: true }]) {
      const oneOff = { ...asks, one_off: true, one_off_invoice_id: null as string | null }
      customerRow = { notes: null, period_start: '2026-10-01', items: [{ description: 'Licens' }, oneOff] }
      expect((await PATCH(patchReq({ period_start: null }), params)).status).toBe(400)
      oneOff.one_off_invoice_id = 'inv-1'
      expect((await PATCH(patchReq({ period_start: null }), params)).status).toBe(400)
      issuedRows = [{ id: 'inv-1' }]
      expect((await PATCH(patchReq({ period_start: null }), params)).status).toBe(200)
      issuedRows = []
    }
  })

  it('refuses another currency while a one-off line has a price that no issued invoice has billed', async () => {
    const oneOff = { description: 'Nyckelkvittens', unit_price: 400, one_off: true, one_off_invoice_id: null as string | null }
    const billed = { description: 'Deposition', unit_price: 900, one_off: true, one_off_invoice_id: 'inv-0' }
    const template = { description: 'Hyra', unit_price: 8000 }
    customerRow = { notes: null, period_start: null, currency: 'SEK', items: [template, billed, oneOff] }
    issuedRows = [{ id: 'inv-0' }]
    // The editor sends the currency with every save.
    const save = async (currency: string) =>
      parseJsonResponse(
        await PATCH(patchReq({ currency, items: [{ description: 'Hyra', quantity: 1, unit: 'st', unit_price: 700 }] }), params),
      )
    const { status, body } = await save('EUR')
    expect(status).toBe(400)
    expect(getErrorMessage(body)).toMatch(/pris i SEK som inte är fakturerade än: Nyckelkvittens\. Byt valuta när /)
    expect(getErrorMessage(body, { locale: 'en' })).toMatch(/priced in SEK that are not billed yet: Nyckelkvittens\. Change the currency once /)
    expect(updatePayloads).toHaveLength(0)
    expect((await save('SEK')).status).toBe(200)

    // On a draft it waits again once the draft is removed. Issued, it is billed for good.
    oneOff.one_off_invoice_id = 'inv-1'
    expect((await save('EUR')).status).toBe(400)
    // A proforma made of the draft bills nothing, sent or not.
    issuedRows = [{ id: 'inv-0' }, { id: 'inv-1', document_type: 'proforma' }]
    expect((await save('EUR')).status).toBe(400)
    issuedRows = [{ id: 'inv-0' }, { id: 'inv-1' }]
    expect((await save('EUR')).status).toBe(200)

    // A 0 is the same in every currency.
    customerRow = { ...customerRow, items: [template, { ...oneOff, unit_price: 0, one_off_invoice_id: null }] }
    expect((await save('EUR')).status).toBe(200)
    issuedRows = []
  })

  it('rejects clearing period_start while the stored texts still use it', async () => {
    customerRow = { notes: 'Period {periodslut}', period_start: '2026-10-01', items: [] }
    const { status } = await parseJsonResponse(await PATCH(patchReq({ period_start: null }), params))
    expect(status).toBe(400)
  })

  it('rejects clearing period_start while a stored line periodiserar to it', async () => {
    customerRow = { notes: null, period_start: '2026-10-01', items: [{ description: 'Hyra', accrue_to_period: true }] }
    const { status, body } = await parseJsonResponse<{ errors?: Array<{ field: string }> }>(
      await PATCH(patchReq({ period_start: null }), params),
    )
    expect(status).toBe(400)
    expect(body.errors?.[0]?.field).toBe('period_start')
    expect(updatePayloads).toHaveLength(0)
  })
})
