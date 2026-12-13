import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createQueuedMockSupabase,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const { supabase: mockSupabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

import { GET, POST } from '../route'

const mockUser = { id: 'user-1', email: 'test@test.se' }

describe('GET /api/invoices/recurring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const response = await GET(createMockRequest('/api/invoices/recurring'), { params: Promise.resolve({}) })
    const { status } = await parseJsonResponse(response)
    expect(status).toBe(401)
  })

  it('returns schedule list', async () => {
    const schedules = [
      { id: 's-1', name: 'Acme retainer', day_of_month: 15, status: 'active' },
    ]
    enqueue({ data: schedules, error: null })

    const response = await GET(createMockRequest('/api/invoices/recurring'), { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ data: unknown[] }>(response)
    expect(status).toBe(200)
    expect(body.data).toEqual([{ ...schedules[0], items: [], one_off_items: [] }])
  })

  it('shows the lines for the next invoice only beside the template, and none an invoice has billed', async () => {
    const template = { id: 'l-1', sort_order: 0, description: 'Hyra', one_off: false, one_off_invoice_id: null }
    const waiting = { id: 'l-2', sort_order: 0, description: 'Nyckel', one_off: true, one_off_invoice_id: null }
    const billed = { id: 'l-3', sort_order: 1, description: 'Deposition', one_off: true, one_off_invoice_id: 'inv-1' }
    enqueue({ data: [{ id: 's-1', items: [billed, waiting, template] }], error: null })

    const response = await GET(createMockRequest('/api/invoices/recurring'), { params: Promise.resolve({}) })
    const { body } = await parseJsonResponse<{ data: unknown[] }>(response)
    expect(body.data).toEqual([{ id: 's-1', items: [template], one_off_items: [waiting] }])
  })
})

describe('POST /api/invoices/recurring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  it('returns 400 on validation error (missing items)', async () => {
    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Test',
        day_of_month: 15,
        payment_terms_days: 30,
        currency: 'SEK',
        auto_send: false,
        items: [],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ type: string }>(response)
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
  })

  it('returns 404 when customer does not exist', async () => {
    enqueue({ data: null, error: null }) // customer lookup → null

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Test',
        day_of_month: 15,
        payment_terms_days: 30,
        currency: 'SEK',
        auto_send: false,
        items: [
          { description: 'Service', quantity: 1, unit: 'st', unit_price: 1000 },
        ],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ type: string }>(response)
    expect(status).toBe(404)
    expect(body.type).toBe('not_found')
  })

  it('rejects auto_send when the customer has no email', async () => {
    // customer lookup: exists but without email
    enqueue({ data: { id: '550e8400-e29b-41d4-a716-446655440000', email: null }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Test',
        day_of_month: 15,
        payment_terms_days: 30,
        currency: 'SEK',
        auto_send: true,
        items: [
          { description: 'Service', quantity: 1, unit: 'st', unit_price: 1000 },
        ],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ type: string }>(response)
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
  })

  it('rejects a malformed dimensions bag with 400', async () => {
    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Test',
        day_of_month: 15,
        payment_terms_days: 30,
        currency: 'SEK',
        auto_send: false,
        // Key must be a SIE dim number: 'projekt' is not.
        default_dimensions: { projekt: 'P001' },
        items: [
          { description: 'Service', quantity: 1, unit: 'st', unit_price: 1000 },
        ],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ type: string }>(response)
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
  })

  it('persists schedule and item dimension bags', async () => {
    // The queued mock's chain proxy discards call args by design, so capture
    // .insert/.update payloads per table with a thin wrapper.
    const inserted: Record<string, unknown[]> = {}
    const originalFrom = mockSupabase.from.getMockImplementation()!
    mockSupabase.from.mockImplementation((table: string) => {
      const chain = originalFrom(table) as object
      return new Proxy(chain, {
        get(target, prop, receiver) {
          if (prop === 'insert') {
            return (rows: unknown) => {
              ;(inserted[table] ??= []).push(rows)
              return (Reflect.get(target, prop, receiver) as (r: unknown) => unknown)(rows)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })
    })

    const createdSchedule = { id: 's-1', name: 'Acme retainer' }
    enqueue({ data: { id: '550e8400-e29b-41d4-a716-446655440000' }, error: null })
    enqueue({ data: createdSchedule, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { ...createdSchedule, items: [] }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Acme retainer',
        day_of_month: 15,
        payment_terms_days: 30,
        currency: 'SEK',
        auto_send: false,
        default_dimensions: { '1': 'KS1', '6': 'P001' },
        items: [
          {
            description: 'Konsultarvode',
            quantity: 10,
            unit: 'tim',
            unit_price: 1200,
            dimensions: { '6': 'P002' },
          },
          { description: 'Resor', quantity: 1, unit: 'st', unit_price: 500 },
        ],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status } = await parseJsonResponse(response)
    expect(status).toBe(201)

    expect(inserted['recurring_invoice_schedules'][0]).toMatchObject({
      default_dimensions: { '1': 'KS1', '6': 'P001' },
    })
    const itemRows = inserted['recurring_invoice_schedule_items'][0] as Array<
      Record<string, unknown>
    >
    expect(itemRows[0].dimensions).toEqual({ '6': 'P002' })
    expect(itemRows[1].dimensions).toEqual({})
  })

  it('rejects a start_date that is not on the day_of_month grid', async () => {
    enqueue({ data: { id: '550e8400-e29b-41d4-a716-446655440000' }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Årsavgift',
        day_of_month: 15,
        interval_months: 12,
        start_date: '2999-02-14',
        items: [{ description: 'Licens', quantity: 1, unit: 'st', unit_price: 12000 }],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ type: string; error: string }>(response)
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
    expect(body.error).toMatch(/day_of_month/)
    expect(findCall('recurring_invoice_schedules', 'insert')).toBeUndefined()
  })

  it('rejects a start_date in the past', async () => {
    enqueue({ data: { id: '550e8400-e29b-41d4-a716-446655440000' }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Årsavgift',
        day_of_month: 15,
        interval_months: 12,
        start_date: '2020-02-15',
        items: [{ description: 'Licens', quantity: 1, unit: 'st', unit_price: 12000 }],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ type: string; error: string }>(response)
    expect(status).toBe(400)
    expect(body.error).toMatch(/past/)
    expect(findCall('recurring_invoice_schedules', 'insert')).toBeUndefined()
  })

  it('rejects an end_date before the first run, before any write', async () => {
    enqueue({ data: { id: '550e8400-e29b-41d4-a716-446655440000' }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Hyra',
        day_of_month: 15,
        start_date: '2999-02-15',
        end_date: '2999-02-14',
        items: [{ description: 'Hyra', quantity: 1, unit: 'st', unit_price: 12000 }],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ type: string; error: string }>(response)
    expect(status).toBe(400)
    expect(body.error).toMatch(/end_date/)
    expect(findCall('recurring_invoice_schedules', 'insert')).toBeUndefined()
  })

  it('stores the end_date with the schedule', async () => {
    const createdSchedule = { id: 's-3', next_run_date: '2999-02-15', end_date: '2999-12-31', status: 'active' }
    enqueue({ data: { id: '550e8400-e29b-41d4-a716-446655440000' }, error: null })
    enqueue({ data: createdSchedule, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { ...createdSchedule, items: [] }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Hyra',
        day_of_month: 15,
        start_date: '2999-02-15',
        end_date: '2999-12-31',
        items: [{ description: 'Hyra', quantity: 1, unit: 'st', unit_price: 12000 }],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    expect(response.status).toBe(201)
    expect(findCall('recurring_invoice_schedules', 'insert')?.[0]).toMatchObject({
      next_run_date: '2999-02-15',
      end_date: '2999-12-31',
    })
  })

  it('uses an explicit start_date as the first run so a yearly schedule keeps its month', async () => {
    const createdSchedule = {
      id: 's-2',
      company_id: 'company-1',
      customer_id: '550e8400-e29b-41d4-a716-446655440000',
      name: 'Årsavgift',
      day_of_month: 15,
      interval_months: 12,
      next_run_date: '2999-02-15',
      status: 'active',
    }
    enqueue({ data: { id: '550e8400-e29b-41d4-a716-446655440000' }, error: null })
    enqueue({ data: createdSchedule, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { ...createdSchedule, items: [] }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Årsavgift',
        day_of_month: 15,
        interval_months: 12,
        start_date: '2999-02-15',
        items: [{ description: 'Licens', quantity: 1, unit: 'st', unit_price: 12000 }],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status } = await parseJsonResponse<{ data: { id: string } }>(response)
    expect(status).toBe(201)
    const insertArgs = findCall('recurring_invoice_schedules', 'insert')
    expect(insertArgs?.[0]).toMatchObject({ next_run_date: '2999-02-15', interval_months: 12 })
  })

  it('creates a schedule on the happy path', async () => {
    const createdSchedule = {
      id: 's-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: '550e8400-e29b-41d4-a716-446655440000',
      name: 'Acme retainer',
      day_of_month: 15,
      next_run_date: '2026-05-15',
      status: 'active',
    }
    // 1. customer lookup ok
    enqueue({ data: { id: '550e8400-e29b-41d4-a716-446655440000' }, error: null })
    // 2. schedule insert returns the row
    enqueue({ data: createdSchedule, error: null })
    // 3. items insert ok
    enqueue({ data: null, error: null })
    // 4. final re-fetch
    enqueue({ data: { ...createdSchedule, items: [] }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Acme retainer',
        day_of_month: 15,
        payment_terms_days: 30,
        currency: 'SEK',
        auto_send: false,
        items: [
          { description: 'Konsultarvode', quantity: 10, unit: 'tim', unit_price: 1200 },
        ],
      },
    })
    const response = await POST(request, { params: Promise.resolve({}) })
    const { status, body } = await parseJsonResponse<{ data: { id: string } }>(response)
    expect(status).toBe(201)
    expect(body.data.id).toBe('s-1')
  })
})

describe('POST /api/invoices/recurring: text rows and billing period', () => {
  const CUSTOMER_ID = '550e8400-e29b-41d4-a716-446655440000'

  function captureInserts() {
    const inserted: Record<string, unknown[]> = {}
    const originalFrom = mockSupabase.from.getMockImplementation()!
    mockSupabase.from.mockImplementation((table: string) => {
      const chain = originalFrom(table) as object
      return new Proxy(chain, {
        get(target, prop, receiver) {
          if (prop === 'insert') {
            return (rows: unknown) => {
              ;(inserted[table] ??= []).push(rows)
              return (Reflect.get(target, prop, receiver) as (r: unknown) => unknown)(rows)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })
    })
    return inserted
  }

  it('stores a text row as description-only and persists period_start', async () => {
    const inserted = captureInserts()
    enqueue({ data: { id: CUSTOMER_ID }, error: null })
    enqueue({ data: { id: 's-1', name: 'Årsavgift' }, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { id: 's-1', name: 'Årsavgift', items: [] }, error: null })

    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: CUSTOMER_ID,
        name: 'Årsavgift',
        day_of_month: 1,
        interval_months: 12,
        period_start: '2026-10-01',
        notes: 'Fakturaperioden avser {periodstart} - {periodslut}',
        items: [
          { line_type: 'text', description: 'Avser {månad} {år}', quantity: 99, unit: 'st', unit_price: 500 },
          { description: 'Licens', quantity: 1, unit: 'st', unit_price: 12000 },
        ],
      },
    })
    const { status } = await parseJsonResponse(await POST(request, { params: Promise.resolve({}) }))
    expect(status).toBe(201)

    expect(inserted['recurring_invoice_schedules'][0]).toMatchObject({ period_start: '2026-10-01' })
    const rows = inserted['recurring_invoice_schedule_items'][0] as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({ line_type: 'text', description: 'Avser {månad} {år}', quantity: 0, unit: '', unit_price: 0, vat_rate: null })
    expect(rows[1]).toMatchObject({ line_type: 'product', description: 'Licens', quantity: 1 })
  })

  it('rejects a schedule with only text rows', async () => {
    enqueue({ data: { id: CUSTOMER_ID }, error: null })
    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: CUSTOMER_ID,
        name: 'Bara text',
        day_of_month: 1,
        items: [{ line_type: 'text', description: 'Hej', quantity: 0, unit: '', unit_price: 0 }],
      },
    })
    const { status } = await parseJsonResponse(await POST(request, { params: Promise.resolve({}) }))
    expect(status).toBe(400)
  })

  it('rejects period placeholders without a period_start', async () => {
    enqueue({ data: { id: CUSTOMER_ID }, error: null })
    const request = createMockRequest('/api/invoices/recurring', {
      method: 'POST',
      body: {
        customer_id: CUSTOMER_ID,
        name: 'Period utan start',
        day_of_month: 1,
        notes: 'Period {periodstart} - {periodslut}',
        items: [{ description: 'Licens', quantity: 1, unit: 'st', unit_price: 12000 }],
      },
    })
    const { status, body } = await parseJsonResponse<{ errors?: Array<{ field: string; message: string }> }>(
      await POST(request, { params: Promise.resolve({}) }),
    )
    expect(status).toBe(400)
    expect(JSON.stringify(body)).toContain('Periodstart')
  })

  describe('lines that periodiserar to the invoice period', () => {
    beforeEach(() => reset())

    const post = (extra: Record<string, unknown>, item: Record<string, unknown> = {}) =>
      POST(
        createMockRequest('/api/invoices/recurring', {
          method: 'POST',
          body: {
            customer_id: CUSTOMER_ID,
            name: 'Hyra',
            day_of_month: 1,
            items: [{ description: 'Hyra', quantity: 1, unit: 'mån', unit_price: 8000, accrue_to_period: true, ...item }],
            ...extra,
          },
        }),
        { params: Promise.resolve({}) },
      )

    it('stores the choice on the line', async () => {
      const inserted = captureInserts()
      enqueue({ data: { id: CUSTOMER_ID }, error: null })
      enqueue({ data: { id: 's-1', name: 'Hyra' }, error: null })
      enqueue({ data: null, error: null })
      enqueue({ data: { id: 's-1', name: 'Hyra', items: [] }, error: null })
      expect((await post({ period_start: '2027-01-01' })).status).toBe(201)
      const rows = inserted['recurring_invoice_schedule_items'][0] as Array<Record<string, unknown>>
      expect(rows[0]).toMatchObject({ accrue_to_period: true })
    })

    it('leaves the column out of a save no line asks for it in', async () => {
      const inserted = captureInserts()
      enqueue({ data: { id: CUSTOMER_ID }, error: null })
      enqueue({ data: { id: 's-1', name: 'Hyra' }, error: null })
      enqueue({ data: null, error: null })
      enqueue({ data: { id: 's-1', name: 'Hyra', items: [] }, error: null })
      expect((await post({}, { accrue_to_period: false })).status).toBe(201)
      const rows = inserted['recurring_invoice_schedule_items'][0] as Array<Record<string, unknown>>
      expect(rows[0]).not.toHaveProperty('accrue_to_period')
    })

    it('refuses one without a period_start, and one on a line with no positive amount', async () => {
      const inserted = captureInserts()
      const noPeriod = await parseJsonResponse<{ errors: Array<{ field: string }> }>(await post({}))
      expect(noPeriod.status).toBe(400)
      expect(noPeriod.body.errors.map((e) => e.field)).toEqual(['period_start'])
      const rebate = await parseJsonResponse<{ errors: Array<{ field: string }> }>(
        await post({ period_start: '2027-01-01' }, { unit_price: -500 }),
      )
      expect(rebate.status).toBe(400)
      expect(rebate.body.errors.map((e) => e.field)).toEqual(['items.0.accrue_to_period'])
      expect(inserted).toEqual({})
    })
  })
})

describe('POST /api/invoices/recurring: article links (accounted#52)', () => {
  const CUSTOMER = '550e8400-e29b-41d4-a716-446655440000'
  const ARTICLE = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  function body() {
    return {
      customer_id: CUSTOMER,
      name: 'Hosting',
      day_of_month: 15,
      payment_terms_days: 30,
      currency: 'SEK',
      auto_send: false,
      items: [
        { description: 'Hosting', quantity: 1, unit: 'st', unit_price: 500, article_id: ARTICLE },
        { line_type: 'text', description: 'Avser drift', quantity: 0, unit: '', unit_price: 0, article_id: ARTICLE },
      ],
    }
  }

  it('stores the article on the product line and never on a text row', async () => {
    enqueue({ data: { id: CUSTOMER }, error: null }) // customer
    enqueue({ data: [{ id: ARTICLE }], error: null }) // articles (company-scoped)
    enqueue({ data: { id: 's-1' }, error: null }) // schedule insert
    enqueue({ data: null, error: null }) // items insert
    enqueue({ data: { id: 's-1', items: [] }, error: null }) // re-fetch

    const response = await POST(
      createMockRequest('/api/invoices/recurring', { method: 'POST', body: body() }),
      { params: Promise.resolve({}) },
    )
    expect((await parseJsonResponse(response)).status).toBe(201)

    expect(findCalls('articles', 'eq')).toContainEqual(['company_id', 'company-1'])
    const rows = findCall('recurring_invoice_schedule_items', 'insert')![0] as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({ line_type: 'product', article_id: ARTICLE })
    expect(rows[1]).toMatchObject({ line_type: 'text', article_id: null })
  })

  it('returns 400 for an article that is not this company\'s, before any write', async () => {
    enqueue({ data: { id: CUSTOMER }, error: null }) // customer
    enqueue({ data: [], error: null }) // articles: none in this company

    const response = await POST(
      createMockRequest('/api/invoices/recurring', { method: 'POST', body: body() }),
      { params: Promise.resolve({}) },
    )
    const { status, body: res } = await parseJsonResponse<{ type: string }>(response)
    expect(status).toBe(400)
    expect(res.type).toBe('validation_error')
    expect(findCall('recurring_invoice_schedules', 'insert')).toBeUndefined()
  })

  it('saves the lines without the link while the column is not migrated yet', async () => {
    enqueue({ data: { id: CUSTOMER }, error: null }) // customer
    enqueue({ data: [{ id: ARTICLE }], error: null }) // articles
    enqueue({ data: { id: 's-1' }, error: null }) // schedule insert
    enqueue({ data: null, error: { code: 'PGRST204', message: "Could not find the 'article_id' column" } })
    enqueue({ data: null, error: null }) // retry without article_id
    enqueue({ data: { id: 's-1', items: [] }, error: null }) // re-fetch

    const response = await POST(
      createMockRequest('/api/invoices/recurring', { method: 'POST', body: body() }),
      { params: Promise.resolve({}) },
    )
    expect((await parseJsonResponse(response)).status).toBe(201)

    const inserts = findCalls('recurring_invoice_schedule_items', 'insert')
    expect(inserts).toHaveLength(2)
    const retried = inserts[1][0] as Array<Record<string, unknown>>
    expect(retried.every((row) => !('article_id' in row))).toBe(true)
    expect(findCall('recurring_invoice_schedules', 'delete')).toBeUndefined()
  })
})
