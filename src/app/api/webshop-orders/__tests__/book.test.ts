import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeJournalEntry,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const { supabase: mockSupabase, enqueue: enqueueResult, reset, findCall, findCalls } =
  createQueuedMockSupabase()

/** The order row a test gave the door to read. */
let orderRead: Record<string, unknown> | undefined

function enqueue(result: Parameters<typeof enqueueResult>[0]) {
  const row = result.data as Record<string, unknown> | null | undefined
  if (row && !Array.isArray(row) && 'vat_breakdown' in row) orderRead = row
  enqueueResult(result)
}

/** The claim's answer: the row as it stands when it is frozen, unchanged since the door read it unless `changed` says so. */
const claimed = (changed: Record<string, unknown> = {}) => ({ data: [{ ...orderRead, ...changed }] })

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

const mockCreateDraftEntry = vi.fn()
const mockCommitEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createDraftEntry: (...args: unknown[]) => mockCreateDraftEntry(...args),
  commitEntry: (...args: unknown[]) => mockCommitEntry(...args),
}))

const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
}))

// Behaviour lives in lib/webshop-orders/__tests__/ensure-accounts.test.ts; here
// we only assert that the route hands it the accounts it is about to book.
const mockEnsureAccounts = vi.fn().mockResolvedValue(undefined)
vi.mock('@/lib/webshop-orders/ensure-accounts', () => ({
  ensureWebshopPrefillAccounts: (...args: unknown[]) => mockEnsureAccounts(...args),
}))

// Underlag rendering/archiving behaviour lives in
// lib/webshop-orders/__tests__/order-underlag.test.ts; here we only assert
// when the route archives and that a failure never breaks the booking.
const mockArchiveUnderlag = vi.fn()
vi.mock('@/lib/webshop-orders/order-underlag', () => ({
  archiveWebshopOrderUnderlag: (...args: unknown[]) => mockArchiveUnderlag(...args),
}))

import { POST } from '../[id]/book/route'
import { derivationFingerprint, type DerivationRow } from '@/lib/webshop-orders/derivation-fingerprint'

const PERIOD_UUID = '550e8400-e29b-41d4-a716-446655440000'

function makeOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    company_id: 'company-1',
    row_type: 'order',
    parent_order_id: null,
    external_id: 'woo_butik.example.se_order_1001',
    order_number: '1001',
    status: 'processing',
    is_paid: true,
    order_date: '2026-08-01',
    paid_date: '2026-08-01',
    currency: 'SEK',
    total: 500,
    total_tax: 100,
    total_sek: 500,
    exchange_rate: 1,
    vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
    line_items: [],
    payment_method: 'swish',
    journal_entry_id: null,
    invoice_id: null,
    legacy_transaction_id: null,
    manually_booked_at: null,
    ...overrides,
  }
}

const validBody = {
  fiscal_period_id: PERIOD_UUID,
  entry_date: '2026-08-01',
  description: 'Order 1001 (Swish)',
  lines: [
    { account_number: '1930', debit_amount: 500, credit_amount: 0 },
    { account_number: '3001', debit_amount: 0, credit_amount: 400 },
    { account_number: '2611', debit_amount: 0, credit_amount: 100 },
  ],
}

/** The dialog's body: made from the order as the door reads it, unless the test says another. */
function postBook(sent: Record<string, unknown> = validBody, id = 'order-1') {
  const madeFrom = derivationFingerprint((orderRead ?? makeOrderRow()) as unknown as DerivationRow)
  const body = { order_fingerprint: madeFrom, ...sent }
  const request = createMockRequest(`/api/webshop-orders/${id}/book`, {
    method: 'POST',
    body,
  })
  return POST(request, createMockRouteParams({ id }))
}

describe('POST /api/webshop-orders/[id]/book', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    orderRead = undefined
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockCreateDraftEntry.mockResolvedValue(makeJournalEntry({ id: 'draft-1', status: 'draft' }))
    mockCommitEntry.mockResolvedValue(makeJournalEntry({ id: 'je-1' }))
    mockArchiveUnderlag.mockResolvedValue({ ok: true, documentId: 'doc-1' })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBe(401)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 403 when the caller is a viewer (requireWrite)', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBe(403)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 400 on invalid body', async () => {
    const { status } = await parseJsonResponse(
      await postBook({ fiscal_period_id: PERIOD_UUID }),
    )
    expect(status).toBe(400)
  })

  it('returns 404 when the order does not exist for the company', async () => {
    enqueue({ data: null, error: { message: 'not found' } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_FOUND')
  })

  it('returns 409 when already booked', async () => {
    enqueue({ data: makeOrderRow({ journal_entry_id: 'je-9' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_BOOKED')
  })

  it('returns 409 when linked to an invoice', async () => {
    enqueue({ data: makeOrderRow({ invoice_id: 'inv-1' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_INVOICED')
  })

  it('returns 409 when marked as booked outside the integration', async () => {
    enqueue({ data: makeOrderRow({ manually_booked_at: '2026-08-01T00:00:00Z' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_MANUALLY_BOOKED')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 409 when a person hid the order (Dölj)', async () => {
    enqueue({ data: makeOrderRow({ hidden_at: '2026-11-29T10:00:00Z' }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_HIDDEN')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('excludes manually marked and hidden rows in the atomic claim', async () => {
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBe(200)
    const isFilters = findCalls('webshop_orders', 'is')
    expect(isFilters).toEqual(
      expect.arrayContaining([
        ['journal_entry_id', null],
        ['invoice_id', null],
        ['manually_booked_at', null],
        ['hidden_at', null],
      ]),
    )
  })

  it('returns 409 for unpaid orders', async () => {
    enqueue({ data: makeOrderRow({ is_paid: false, paid_date: null }) })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_PAID')
  })

  it('returns 409 when the legacy feed transaction is still open', async () => {
    enqueue({ data: makeOrderRow({ legacy_transaction_id: 'txn-1' }) })
    enqueue({ data: { id: 'txn-1', journal_entry_id: null, is_ignored: false } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('books nothing when the legacy feed transaction cannot be read', async () => {
    enqueue({ data: makeOrderRow({ legacy_transaction_id: 'txn-1' }) })
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBeGreaterThanOrEqual(500)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 409 when the legacy feed transaction is already booked', async () => {
    enqueue({ data: makeOrderRow({ legacy_transaction_id: 'txn-1' }) })
    enqueue({ data: { id: 'txn-1', journal_entry_id: 'je-77', is_ignored: false } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_LEGACY_TRANSACTION_BOOKED')
  })

  it('books when the legacy feed transaction was IGNORED (the 409 message honored)', async () => {
    enqueue({ data: makeOrderRow({ legacy_transaction_id: 'txn-1' }) })
    enqueue({ data: { id: 'txn-1', journal_entry_id: null, is_ignored: true } }) // legacy check
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBe(200)
    expect(mockCommitEntry).toHaveBeenCalled()
  })

  it('ensures the prefill accounts exist in the chart before drafting', async () => {
    // Regression: seed_chart_of_accounts() does not seed 1686/3740/3004, so a
    // fresh company used to hit AccountsNotInChartError on its first Bokför.
    enqueue({ data: makeOrderRow() })
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBe(200)
    expect(mockEnsureAccounts).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      validBody.lines.map((l) => l.account_number),
      expect.anything(),
    )
    // Order matters: the chart must be repaired before the engine reads it.
    expect(mockEnsureAccounts.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateDraftEntry.mock.invocationCallOrder[0],
    )
  })

  it('returns 422 when a non-SEK order has no rate and the retry fails', async () => {
    enqueue({ data: makeOrderRow({ currency: 'EUR', total_sek: null, exchange_rate: null }) })
    mockFetchExchangeRate.mockResolvedValue(null)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(422)
    expect(body.error.code).toBe('WEBSHOP_ORDER_FX_UNRESOLVED')
  })

  it('books on the exchange rate as the row stored it, which keeps six decimals', async () => {
    enqueue({ data: makeOrderRow({ currency: 'JPY', total_sek: null, exchange_rate: null }) })
    mockFetchExchangeRate.mockResolvedValue({ rate: 0.07123000000000001 })
    enqueue({ data: [{ total_sek: 35.62, exchange_rate: 0.07123 }] }) // the rate, stored
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed({ total_sek: 35.62, exchange_rate: 0.07123 })) // claim
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBe(200)
    expect(mockCommitEntry).toHaveBeenCalled()
  })

  it('returns 409 before drafting when a store sync changed the order while its rate was fetched', async () => {
    enqueue({ data: makeOrderRow({ currency: 'EUR', total_sek: null, exchange_rate: null }) })
    mockFetchExchangeRate.mockResolvedValue({ rate: 11 })
    enqueue({ data: [] }) // the rate matched no row
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postBook())
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_CHANGED')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('drafts, claims atomically, then commits with source_type webshop_order', async () => {
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim matched one row
    const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(
      await postBook(),
    )
    expect(status).toBe(200)
    expect(body.journal_entry_id).toBe('je-1')
    expect(mockCreateDraftEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      expect.objectContaining({
        source_type: 'webshop_order',
        source_id: 'order-1',
        fiscal_period_id: PERIOD_UUID,
      }),
    )
    expect(mockCommitEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'user-1',
      'draft-1',
    )
  })

  it('archives the orderunderlag on the committed verifikat (#1881)', async () => {
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim
    const { status, body } = await parseJsonResponse<{ underlag_archived: boolean }>(
      await postBook(),
    )
    expect(status).toBe(200)
    expect(body.underlag_archived).toBe(true)
    expect(mockArchiveUnderlag).toHaveBeenCalledTimes(1)
    expect(mockArchiveUnderlag).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'company-1',
        userId: 'user-1',
        journalEntryId: 'je-1',
        order: expect.objectContaining({ id: 'order-1' }),
      }),
    )
    // Only after the commit: an underlag must never anchor to a draft that
    // could still be cancelled.
    expect(mockCommitEntry.mock.invocationCallOrder[0]).toBeLessThan(
      mockArchiveUnderlag.mock.invocationCallOrder[0],
    )
  })

  it('a failed underlag archive never breaks the booking', async () => {
    mockArchiveUnderlag.mockResolvedValueOnce({ ok: false, documentId: null })
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim
    const { status, body } = await parseJsonResponse<{
      journal_entry_id: string
      underlag_archived: boolean
      success: boolean
    }>(await postBook())
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.journal_entry_id).toBe('je-1')
    expect(body.underlag_archived).toBe(false)
  })

  it('does not archive an underlag when the commit fails', async () => {
    mockCommitEntry.mockRejectedValueOnce(new Error('period locked'))
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim
    enqueue({ data: null }) // unlink
    enqueue({ data: null }) // cancel draft
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBeGreaterThanOrEqual(400)
    expect(mockArchiveUnderlag).not.toHaveBeenCalled()
  })

  it('returns 409 and cancels the draft when another request wins the claim', async () => {
    enqueue({ data: makeOrderRow() }) // fetch (sees unbooked)
    enqueue({ data: null }) // store settings: no series of its own
    enqueue({ data: [] }) // claim matched ZERO rows: raced
    enqueue({ data: null }) // draft cancel update
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_BOOKED')
    expect(mockCommitEntry).not.toHaveBeenCalled()
    const cancel = findCall('journal_entries', 'update')
    expect(cancel).toBeDefined()
    expect((cancel![0] as Record<string, unknown>).status).toBe('cancelled')
  })

  it('returns 409 and posts nothing when a store sync changed the order between the read and the claim', async () => {
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed({ total: 1000, total_tax: 200, total_sek: 1000, vat_breakdown: [{ rate: 25, net: 800, tax: 200 }] }))
    enqueue({ data: null }) // unlink
    enqueue({ data: null }) // cancel draft
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_CHANGED')
    expect(body.error.details).toMatchObject({ order_number: '1001' })
    expect(mockCommitEntry).not.toHaveBeenCalled()
    expect(mockArchiveUnderlag).not.toHaveBeenCalled()
    // The claim answers the whole row: a column left out would read as changed.
    expect(findCalls('webshop_orders', 'select')).toEqual([['*'], ['*']])
    expect(findCalls('webshop_orders', 'update').map((args) => args[0])).toEqual([
      { journal_entry_id: 'draft-1' },
      { journal_entry_id: null },
    ])
    expect(findCall('journal_entries', 'update')).toEqual([{ status: 'cancelled' }])
  })

  it('asks a page loaded before the field existed to load again', async () => {
    const { status, body } = await parseJsonResponse<{ error: string }>(await postBook({ ...validBody, order_fingerprint: undefined }))
    expect(status).toBe(400)
    expect(body.error).toBe('Valideringsfel: Ordern: Ladda om sidan och bokför den igen.')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 409 on every press when a store sync changed the order after the dialog loaded it', async () => {
    const changed = { total: 1000, total_tax: 200, total_sek: 1000, vat_breakdown: [{ rate: 25, net: 800, tax: 200 }] }
    const asLoaded = derivationFingerprint(makeOrderRow() as unknown as DerivationRow)
    for (let press = 0; press < 2; press++) {
      reset()
      enqueue({ data: makeOrderRow(changed) }) // fetch: the row the sync left
      enqueue({ data: null }) // store settings: no series of its own
      enqueue(claimed()) // claim: unchanged since the fetch
      const { status, body } = await parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(
        await postBook({ ...validBody, order_fingerprint: asLoaded }),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_CHANGED')
      expect(body.error.details).toMatchObject({ order_number: '1001' })
    }
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    expect(mockCommitEntry).not.toHaveBeenCalled()
  })

  it('tries the release of a changed order again when it fails', async () => {
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed({ total: 1000 }))
    enqueue({ data: null, error: { message: 'statement timeout' } }) // unlink
    enqueue({ data: null }) // unlink again
    enqueue({ data: null }) // cancel draft
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postBook())
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_CHANGED')
    expect(findCalls('webshop_orders', 'update').map((args) => args[0])).toEqual([
      { journal_entry_id: 'draft-1' },
      { journal_entry_id: null },
      { journal_entry_id: null },
    ])
  })

  it('does not ask for a new try when the changed order could not be released', async () => {
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed({ total: 1000 }))
    enqueue({ data: null, error: { message: 'statement timeout' } }) // unlink
    enqueue({ data: null, error: { message: 'statement timeout' } }) // unlink again
    enqueue({ data: null }) // cancel draft
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBe(500)
    expect(mockCommitEntry).not.toHaveBeenCalled()
    expect(findCall('journal_entries', 'update')).toEqual([{ status: 'cancelled' }])
  })

  it('unlinks and cancels the draft when the commit fails', async () => {
    mockCommitEntry.mockRejectedValueOnce(new Error('period locked'))
    enqueue({ data: makeOrderRow() }) // fetch
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim
    enqueue({ data: null }) // unlink
    enqueue({ data: null }) // cancel draft
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBeGreaterThanOrEqual(400)
    const orderUpdates = findCalls('webshop_orders', 'update')
    expect(
      orderUpdates.some(
        (args) => (args[0] as Record<string, unknown>).journal_entry_id === null,
      ),
    ).toBe(true)
  })

  it('books a refund row whose parent is not invoiced', async () => {
    enqueue({
      data: makeOrderRow({
        row_type: 'refund',
        parent_order_id: 'parent-1',
        total: -500,
        total_sek: -500,
      }),
    })
    enqueue({ data: { invoice_id: null } }) // parent check
    enqueue({ data: null }) // store settings: no series of its own
    enqueue(claimed()) // claim
    const { status } = await parseJsonResponse(await postBook())
    expect(status).toBe(200)
  })

  it('refuses a refund row whose parent was invoiced', async () => {
    enqueue({
      data: makeOrderRow({
        row_type: 'refund',
        parent_order_id: 'parent-1',
        total: -500,
        total_sek: -500,
      }),
    })
    enqueue({ data: { invoice_id: 'inv-5' } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBook(),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('WEBSHOP_ORDER_REFUND_PARENT_INVOICED')
  })

  describe('the series the store books the payment method in', () => {
    const storeSettings = (voucher_series: string | null) => ({
      data: { payment_method_account_map: { swish: { mode: 'book', account: '1930', voucher_series } } },
    })

    it('numbers the verifikat in the store\'s series for the order\'s payment method', async () => {
      enqueue({ data: makeOrderRow() }) // fetch
      enqueue(storeSettings('S')) // store settings
      enqueue(claimed()) // claim
      const { status } = await parseJsonResponse(await postBook())
      expect(status).toBe(200)
      expect(mockCreateDraftEntry).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        'user-1',
        expect.objectContaining({ source_type: 'webshop_order', voucher_series: 'S' }),
      )
      expect(findCalls('webshop_store_settings', 'eq').map(([column]) => column)).toEqual([
        'company_id',
        'platform',
        'store_scope',
      ])
    })

    it('takes the company\'s series when the store names none', async () => {
      enqueue({ data: makeOrderRow() }) // fetch
      enqueue(storeSettings(null)) // store settings
      enqueue(claimed()) // claim
      const { status } = await parseJsonResponse(await postBook())
      expect(status).toBe(200)
      const input = mockCreateDraftEntry.mock.calls[0][3] as { voucher_series?: string }
      expect(input.voucher_series).toBeUndefined()
    })

    it('lets a series the caller names win, without reading the store', async () => {
      enqueue({ data: makeOrderRow() }) // fetch
      enqueue(claimed()) // claim
      const { status } = await parseJsonResponse(await postBook({ ...validBody, voucher_series: 'A' }))
      expect(status).toBe(200)
      expect(mockCreateDraftEntry).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        'user-1',
        expect.objectContaining({ voucher_series: 'A' }),
      )
      expect(findCalls('webshop_store_settings', 'eq')).toEqual([])
    })
  })

  describe('an order a storno released from its verifikat', () => {
    // je-rev: the order's verifikat, reversed by a plain storno in series L
    // of the period the body books in.
    const reversedEntry = (overrides: Record<string, unknown> = {}) => ({
      data: [{ id: 'je-rev', status: 'reversed', voucher_series: 'L', fiscal_period_id: PERIOD_UUID, ...overrides }],
    })
    // The guard and the placement each read the verifikat and its rättelser.
    const releasedReads = (entry = reversedEntry()) => {
      enqueue(entry) // guard: the verifikat
      enqueue({ data: [] }) // guard: no rättelse replaced it
      enqueue(entry) // placement: the verifikat
      enqueue({ data: [] }) // placement: no rättelse
    }

    it('books it again in the reversed verifikat\'s series, claimed from that verifikat', async () => {
      enqueue({ data: makeOrderRow({ journal_entry_id: 'je-rev' }) }) // fetch
      releasedReads()
      enqueue(claimed()) // claim
      const { status, body } = await parseJsonResponse<{ journal_entry_id: string }>(await postBook())
      expect(status).toBe(200)
      expect(body.journal_entry_id).toBe('je-1')
      expect(mockCreateDraftEntry).toHaveBeenCalledWith(
        expect.anything(),
        'company-1',
        'user-1',
        expect.objectContaining({ source_id: 'order-1', voucher_series: 'L', fiscal_period_id: PERIOD_UUID }),
      )
      expect(findCalls('webshop_orders', 'eq')).toEqual(expect.arrayContaining([['journal_entry_id', 'je-rev']]))
      expect(findCalls('webshop_orders', 'is')).not.toEqual(expect.arrayContaining([['journal_entry_id', null]]))
      expect(findCall('webshop_orders', 'update')).toEqual([{ journal_entry_id: 'draft-1' }])
    })

    it('gives the order its reversed verifikat back, never nothing, when the commit fails', async () => {
      mockCommitEntry.mockRejectedValueOnce(new Error('period locked'))
      enqueue({ data: makeOrderRow({ journal_entry_id: 'je-rev' }) }) // fetch
      releasedReads()
      enqueue(claimed()) // claim
      enqueue({ data: null }) // unlink
      enqueue({ data: null }) // cancel draft
      const { status } = await parseJsonResponse(await postBook())
      expect(status).toBeGreaterThanOrEqual(400)
      const unlinks = findCalls('webshop_orders', 'update').map((args) => args[0])
      expect(unlinks).toEqual([{ journal_entry_id: 'draft-1' }, { journal_entry_id: 'je-rev' }])
    })

    it('gives the order its reversed verifikat back when a store sync changed it before the claim', async () => {
      enqueue({ data: makeOrderRow({ journal_entry_id: 'je-rev' }) }) // fetch
      releasedReads()
      enqueue(claimed({ total: 1000, total_sek: 1000 }))
      enqueue({ data: null }) // unlink
      enqueue({ data: null }) // cancel draft
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postBook())
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_CHANGED')
      expect(mockCommitEntry).not.toHaveBeenCalled()
      expect(findCalls('webshop_orders', 'update').map((args) => args[0])).toEqual([
        { journal_entry_id: 'draft-1' },
        { journal_entry_id: 'je-rev' },
      ])
    })

    it('refuses to book it in another fiscal year than the reversed verifikat, before drafting', async () => {
      enqueue({ data: makeOrderRow({ journal_entry_id: 'je-rev' }) })
      releasedReads(reversedEntry({ fiscal_period_id: 'fp-2025' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(
        await postBook(),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('refuses another series than the reversed verifikat\'s', async () => {
      enqueue({ data: makeOrderRow({ journal_entry_id: 'je-rev' }) })
      releasedReads()
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
        await postBook({ ...validBody, voucher_series: 'A' }),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('stays booked when a rättelse replaced the reversed verifikat', async () => {
      enqueue({ data: makeOrderRow({ journal_entry_id: 'je-rev' }) })
      enqueue(reversedEntry())
      enqueue({ data: [{ correction_of_id: 'je-rev' }] })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postBook())
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_BOOKED')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('stays booked once the storno is deleted and the verifikat is posted again', async () => {
      enqueue({ data: makeOrderRow({ journal_entry_id: 'je-rev' }) })
      enqueue(reversedEntry({ status: 'posted' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postBook())
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_ALREADY_BOOKED')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('cancels the draft when the freeze trigger refuses the claim (the storno deleted after the read)', async () => {
      enqueue({ data: makeOrderRow({ journal_entry_id: 'je-rev' }) })
      releasedReads()
      enqueue({
        data: null,
        error: { code: 'P0001', message: 'webshop_orders row order-1 is booked; the journal link is immutable (use storno)' },
      }) // claim
      enqueue({ data: null }) // cancel draft
      const { status } = await parseJsonResponse(await postBook())
      expect(status).toBe(500)
      expect(mockCommitEntry).not.toHaveBeenCalled()
      expect(findCall('journal_entries', 'update')).toEqual([{ status: 'cancelled' }])
    })
  })

  // #3810: a Kustom Checkout sale comes both from the shop's feed and from
  // Kustom's settlement report, each row under its own external id.
  describe('one order from Kustom and from the shop feed', () => {
    const shopRow = (overrides: Record<string, unknown> = {}) =>
      makeOrderRow({ platform: 'woocommerce', order_number: '1001', ...overrides })
    const kustomRow = (overrides: Record<string, unknown> = {}) =>
      makeOrderRow({
        id: 'order-k',
        platform: 'kustom',
        external_id: 'kustom_M100_capture_cap-1',
        order_number: '1001',
        manually_voided: false,
        hidden_at: null,
        ...overrides,
      })

    it("refuses the shop's row once the Kustom row of the same order is booked, naming the order", async () => {
      enqueue({ data: shopRow() })
      enqueue({ data: [kustomRow({ journal_entry_id: 'je-k' })] }) // the Kustom rows of 1001
      enqueue({ data: [shopRow()] }) // the shop's rows of 1001
      enqueue({ data: [{ id: 'je-k', status: 'posted', voucher_series: 'A', fiscal_period_id: PERIOD_UUID }] })
      const { status, body } = await parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(
        await postBook(),
      )
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
      expect(body.error.details).toMatchObject({ order_number: '1001' })
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
      expect(findCalls('webshop_orders', 'in')).toContainEqual(['platform', ['kustom']])
    })

    it("refuses the Kustom row while the shop's row of the same order is open: the shop's row books it", async () => {
      enqueue({ data: kustomRow() })
      enqueue({ data: [shopRow({ id: 'order-1' })] }) // the shop's rows of 1001, none booked
      enqueue({ data: [kustomRow()] }) // the Kustom rows of 1001
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postBook(validBody, 'order-k'))
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_BOOKS_FROM_SHOP_FEED')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it("lets go of its claim when the Kustom row was posted between the guard and the claim, posting nothing", async () => {
      enqueue({ data: shopRow() })
      enqueue({ data: [] }) // the guard: no Kustom row of 1001 yet
      enqueue({ data: null }) // store settings: no series of its own
      enqueue(claimed()) // claim
      enqueue({ data: [kustomRow({ journal_entry_id: 'je-k' })] }) // read again: the Kustom row is posted now
      enqueue({ data: [shopRow({ journal_entry_id: 'draft-1' })] }) // the shop's rows: this one, claimed
      enqueue({
        data: [
          { id: 'je-k', status: 'posted', voucher_series: 'A', fiscal_period_id: PERIOD_UUID },
          { id: 'draft-1', status: 'draft', voucher_series: 'A', fiscal_period_id: PERIOD_UUID },
        ],
      })
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await postBook())
      expect(status).toBe(409)
      expect(body.error.code).toBe('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE')
      expect(mockCommitEntry).not.toHaveBeenCalled()
      // The claim let go (back to no verifikat), then the draft cancelled.
      expect(findCalls('webshop_orders', 'update')).toContainEqual([{ journal_entry_id: null }])
      expect(findCall('journal_entries', 'update')).toEqual([{ status: 'cancelled' }])
    })

    it("books the shop's row when no Kustom row has its order number", async () => {
      enqueue({ data: shopRow() })
      enqueue({ data: [] }) // no Kustom row of 1001
      enqueue({ data: null }) // store settings: no series of its own
      enqueue(claimed()) // claim
      const { status } = await parseJsonResponse(await postBook())
      expect(status).toBe(200)
      expect(mockCommitEntry).toHaveBeenCalled()
    })
  })
})
