import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createQueuedMockSupabase,
  makeJournalEntry,
} from '@/tests/helpers'
import { eventBus } from '@/lib/events'

// The same order from Kustom and from the shop's feed (#3810): the rule and
// its reads are tested in lib/webshop-orders/__tests__/same-order.test.ts;
// here the door asks it, and it answers that the row may book unless a test
// says otherwise.
const mockSameOrderRefusal = vi.fn(async (..._args: unknown[]): Promise<string | null> => null)
vi.mock('@/lib/webshop-orders/same-order', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webshop-orders/same-order')>()),
  sameOrderRefusalOf: (...args: unknown[]) => mockSameOrderRefusal(...args),
}))

const { supabase: mockSupabase, enqueue: enqueueResult, reset, findCalls } = createQueuedMockSupabase()

/** The order rows a test gave the sweep to read, by id. */
const rowsRead = new Map<unknown, Record<string, unknown>>()

function enqueue(result: Parameters<typeof enqueueResult>[0]) {
  for (const row of Array.isArray(result.data) ? (result.data as Record<string, unknown>[]) : []) {
    if (row && 'vat_breakdown' in row) rowsRead.set(row.id, row)
  }
  enqueueResult(result)
}

/** The claim's answer: the row as it stands when it is frozen, here unchanged since the sweep read it. */
const claimOf = (id: unknown) => ({ data: [rowsRead.get(id)] })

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
const mockFindFiscalPeriod = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createDraftEntry: (...args: unknown[]) => mockCreateDraftEntry(...args),
  commitEntry: (...args: unknown[]) => mockCommitEntry(...args),
  findFiscalPeriod: (...args: unknown[]) => mockFindFiscalPeriod(...args),
}))

const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args),
}))

const mockEnsureAccounts = vi.fn().mockResolvedValue(undefined)
vi.mock('@/lib/webshop-orders/ensure-accounts', () => ({
  ensureWebshopPrefillAccounts: (...args: unknown[]) => mockEnsureAccounts(...args),
}))

// Underlag rendering/archiving behaviour lives in
// lib/webshop-orders/__tests__/order-underlag.test.ts; here we only assert
// that every booked order gets one archive call through the shared flow.
const mockArchiveUnderlag = vi.fn()
vi.mock('@/lib/webshop-orders/order-underlag', () => ({
  archiveWebshopOrderUnderlag: (...args: unknown[]) => mockArchiveUnderlag(...args),
}))

import { getActiveCompanyId } from '@/lib/company/context'
import { BY_THE_PERSON, lockedThroughJanuary, lookupsOver, opened, TODAY, unopenedYear } from '@/lib/bookkeeping/__tests__/unopened-year'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { createFakeDb } from '@/lib/pos-sales/__tests__/fake-db'
import { upsertWebshopOrders } from '@/lib/webshop-orders/ingest'
import type { WebshopOrderUpsert } from '@/lib/webshop-orders/types'
import { POST } from '../bulk-book/route'

const PERIOD_UUID = '550e8400-e29b-41d4-a716-446655440000'
const ORDER_1 = '11111111-1111-4111-8111-111111111111'
const ORDER_2 = '22222222-2222-4222-8222-222222222222'
const ORDER_3 = '33333333-3333-4333-8333-333333333333'

function makeOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_1,
    company_id: 'company-1',
    platform: 'woocommerce',
    store_scope: 'butik.example.se',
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
    payment_method_title: 'Swish',
    journal_entry_id: null,
    invoice_id: null,
    manually_booked_at: null,
    legacy_transaction_id: null,
    ...overrides,
  }
}

interface BulkResult {
  order_id: string
  order_number: string | null
  success: boolean
  journal_entry_id?: string
  underlag_archived?: boolean
  error?: {
    code: string
    message: string
    message_en: string
    details?: Record<string, unknown>
  }
}

interface BulkResponse {
  data: { results: BulkResult[]; booked_count: number; failed_count: number }
}

function postBulk(body: unknown = { order_ids: [ORDER_1, ORDER_2] }) {
  const request = createMockRequest('/api/webshop-orders/bulk-book', {
    method: 'POST',
    body,
  })
  return POST(request)
}

describe('POST /api/webshop-orders/bulk-book', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }
  let draftCounter = 0

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    rowsRead.clear()
    eventBus.clear()
    draftCounter = 0
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase })
    requireWriteMock.mockResolvedValue({ ok: true })
    vi.mocked(getActiveCompanyId).mockResolvedValue('company-1')
    mockEnsureAccounts.mockResolvedValue(undefined)
    mockArchiveUnderlag.mockResolvedValue({ ok: true, documentId: 'doc-1' })
    mockCreateDraftEntry.mockImplementation(() => {
      draftCounter += 1
      return Promise.resolve(
        makeJournalEntry({ id: `draft-${draftCounter}`, status: 'draft' }),
      )
    })
    mockCommitEntry.mockImplementation((_s, _c, _u, entryId: string) =>
      Promise.resolve(
        makeJournalEntry({
          id: `je-${entryId}`,
          voucher_series: 'A',
          voucher_number: 100 + draftCounter,
        }),
      ),
    )
    mockFindFiscalPeriod.mockResolvedValue(PERIOD_UUID)
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const { status } = await parseJsonResponse(await postBulk())
    expect(status).toBe(401)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 403 when the caller is a viewer (requireWrite)', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    const { status } = await parseJsonResponse(await postBulk())
    expect(status).toBe(403)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 400 on invalid body (empty selection)', async () => {
    const { status } = await parseJsonResponse(await postBulk({ order_ids: [] }))
    expect(status).toBe(400)
  })

  it('returns 400 on a non-uuid order id', async () => {
    const { status } = await parseJsonResponse(
      await postBulk({ order_ids: ['not-a-uuid'] }),
    )
    expect(status).toBe(400)
  })

  it('returns 404 when none of the orders exist for the company', async () => {
    enqueue({ data: [] }) // orders fetch
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await postBulk(),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('WEBSHOP_ORDER_NOT_FOUND')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('books every selected order as its own verifikat (happy path)', async () => {
    enqueue({
      data: [
        makeOrderRow(),
        makeOrderRow({ id: ORDER_2, order_number: '1002', external_id: 'x2' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_1)) // claim order 1
    enqueue(claimOf(ORDER_2)) // claim order 2
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(2)
    expect(body.data.failed_count).toBe(0)
    expect(body.data.results).toHaveLength(2)
    expect(body.data.results.every((r) => r.success)).toBe(true)
    expect(mockCreateDraftEntry).toHaveBeenCalledTimes(2)
    expect(mockCommitEntry).toHaveBeenCalledTimes(2)
    const firstInput = mockCreateDraftEntry.mock.calls[0][3] as {
      source_type: string
      source_id: string
      fiscal_period_id: string
      description: string
      lines: { account_number: string; debit_amount: number }[]
    }
    expect(firstInput.source_type).toBe('webshop_order')
    expect(firstInput.source_id).toBe(ORDER_1)
    expect(firstInput.fiscal_period_id).toBe(PERIOD_UUID)
    expect(firstInput.description).toBe('Order 1001 (Swish)')
    // No mapping saved: the payment leg defaults to the 1686 clearing account.
    expect(firstInput.lines[0]).toMatchObject({
      account_number: '1686',
      debit_amount: 500,
    })
    const secondInput = mockCreateDraftEntry.mock.calls[1][3] as { source_id: string }
    expect(secondInput.source_id).toBe(ORDER_2)
    // Each booked order gets its orderunderlag through the shared flow
    // (#1881); the per-order result reports it.
    expect(mockArchiveUnderlag).toHaveBeenCalledTimes(2)
    expect(mockArchiveUnderlag).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'company-1',
        userId: 'user-1',
        order: expect.objectContaining({ id: ORDER_1 }),
      }),
    )
    expect(body.data.results.every((r) => r.underlag_archived === true)).toBe(true)
  })

  it('applies the payment_account override to every order', async () => {
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_1)) // claim
    const { status } = await parseJsonResponse(
      await postBulk({ order_ids: [ORDER_1], payment_account: '1930' }),
    )
    expect(status).toBe(200)
    const input = mockCreateDraftEntry.mock.calls[0][3] as {
      lines: { account_number: string }[]
    }
    expect(input.lines[0].account_number).toBe('1930')
  })

  it('uses the per-store payment-method mapping when no override is sent', async () => {
    enqueue({ data: [makeOrderRow()] })
    enqueue({
      data: [
        {
          id: 'settings-1',
          company_id: 'company-1',
          platform: 'woocommerce',
          store_scope: 'butik.example.se',
          payment_method_account_map: { swish: { mode: 'book', account: '1580' } },
        },
      ],
    })
    enqueue(claimOf(ORDER_1)) // claim
    const { status } = await parseJsonResponse(await postBulk({ order_ids: [ORDER_1] }))
    expect(status).toBe(200)
    const input = mockCreateDraftEntry.mock.calls[0][3] as {
      lines: { account_number: string }[]
    }
    expect(input.lines[0].account_number).toBe('1580')
  })

  it('numbers each verifikat in the series the store names for the method, without a second settings read', async () => {
    enqueue({ data: [makeOrderRow()] })
    enqueue({
      data: [
        {
          id: 'settings-1',
          company_id: 'company-1',
          platform: 'woocommerce',
          store_scope: 'butik.example.se',
          payment_method_account_map: { swish: { mode: 'book', account: '1930', voucher_series: 'S' } },
        },
      ],
    })
    enqueue(claimOf(ORDER_1)) // claim
    const { status } = await parseJsonResponse(await postBulk({ order_ids: [ORDER_1] }))
    expect(status).toBe(200)
    expect(mockCreateDraftEntry.mock.calls[0][3]).toMatchObject({ source_type: 'webshop_order', voucher_series: 'S' })
    expect(findCalls('webshop_store_settings', 'select')).toHaveLength(1)
  })

  it('routes revenue through the revenue template and keeps VAT derived', async () => {
    enqueue({
      data: [
        makeOrderRow(),
        makeOrderRow({
          id: ORDER_2,
          order_number: '1002',
          external_id: 'x2',
          total: 112,
          total_tax: 12,
          total_sek: 112,
          vat_breakdown: [{ rate: 12, net: 100, tax: 12 }],
        }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3041',
          account_name: 'Försäljning tjänster',
          is_active: true,
          default_vat_rate: 0.25,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    enqueue(claimOf(ORDER_1)) // claim order 1
    enqueue(claimOf(ORDER_2)) // claim order 2
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({
        order_ids: [ORDER_1, ORDER_2],
        revenue_accounts: { '25': '3041' },
      }),
    )
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(2)
    const firstLines = (
      mockCreateDraftEntry.mock.calls[0][3] as {
        lines: { account_number: string; credit_amount: number }[]
      }
    ).lines
    // 25% revenue re-routed to the chosen account; VAT stays on 2611.
    expect(firstLines.find((l) => l.account_number === '3041')?.credit_amount).toBe(400)
    expect(firstLines.some((l) => l.account_number === '3001')).toBe(false)
    expect(firstLines.find((l) => l.account_number === '2611')?.credit_amount).toBe(100)
    // The 12% order is untouched by a 25%-only template.
    const secondLines = (
      mockCreateDraftEntry.mock.calls[1][3] as {
        lines: { account_number: string; credit_amount: number }[]
      }
    ).lines
    expect(secondLines.find((l) => l.account_number === '3002')?.credit_amount).toBe(100)
  })

  it('aborts the whole sweep when a template account is not active in the chart', async () => {
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3041',
          account_name: 'Försäljning tjänster',
          is_active: false,
          default_vat_rate: 0.25,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { accounts?: string[] } }
    }>(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '25': '3041' },
      }),
    )
    expect(status).toBe(422)
    expect(body.error.code).toBe('WEBSHOP_ORDER_REVENUE_ACCOUNT_UNKNOWN')
    expect(body.error.details?.accounts).toEqual(['3041'])
    // Nothing may book on a template the user has to fix first.
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 400 for a non-class-3 revenue-template account', async () => {
    const { status } = await parseJsonResponse(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '25': '1930' },
      }),
    )
    expect(status).toBe(400)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('returns 400 for 3740 as a revenue-template account (residual guard integrity)', async () => {
    // Skeptic counterexample: a 3740 revenue line would be found first by an
    // account-keyed residual lookup and let a mangled order book its gap as
    // öresavrundning. The schema bans it outright.
    const { status } = await parseJsonResponse(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '25': '3740' },
      }),
    )
    expect(status).toBe(400)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses a default-set account templated onto the wrong rate', async () => {
    // 3002 is the 12% default; routing 25% revenue to it would book a
    // taxable 25% sale on a 12% account while VAT still books 2611.
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { accounts?: unknown[] } }
    }>(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '25': '3002' },
      }),
    )
    expect(status).toBe(422)
    expect(body.error.code).toBe('WEBSHOP_ORDER_REVENUE_ACCOUNT_RATE_MISMATCH')
    expect(body.error.details?.accounts).toEqual([{ rate: 25, account: '3002' }])
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses a custom account not configured for the rate (ruta 05 integrity)', async () => {
    // Swedish accounting review finding: an account with no momssats, no
    // treatment and no rate-conforming name drops the sale's base out of
    // ruta 05 while the VAT books ruta 10. The sweep refuses and names it.
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3051',
          account_name: 'Försäljning tjänster',
          is_active: true,
          default_vat_rate: null,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { accounts?: unknown[] } }
    }>(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '25': '3051' },
      }),
    )
    expect(status).toBe(422)
    expect(body.error.code).toBe('WEBSHOP_ORDER_REVENUE_ACCOUNT_RATE_MISMATCH')
    expect(body.error.details?.accounts).toEqual([{ rate: 25, account: '3051' }])
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses when an explicit momssats contradicts the rate, despite a conforming name', async () => {
    // Swedish review finding: explicit configuration must take precedence
    // over number+name inference, mirroring fetchDynamicVatAccounts. An
    // account set to 6% never qualifies for a 25% slot on its name alone.
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3041',
          account_name: 'Försäljning tjänster 25 % moms',
          is_active: true,
          default_vat_rate: 0.06,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    const { status, body } = await parseJsonResponse<{
      error: { code: string }
    }>(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '25': '3041' },
      }),
    )
    expect(status).toBe(422)
    expect(body.error.code).toBe('WEBSHOP_ORDER_REVENUE_ACCOUNT_RATE_MISMATCH')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses a rate-0 slot for an account explicitly configured as taxable', async () => {
    // Swedish review finding: rate 0 carries no VAT amount, but a taxable-
    // configured account in the 0% slot still distorts the ruta 05 base.
    enqueue({
      data: [
        makeOrderRow({
          total: 500,
          total_sek: 500,
          total_tax: 0,
          vat_breakdown: [{ rate: 0, net: 500, tax: 0 }],
        }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3051',
          account_name: 'Försäljning varor',
          is_active: true,
          default_vat_rate: 0.25,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    const { status, body } = await parseJsonResponse<{
      error: { code: string }
    }>(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '0': '3051' },
      }),
    )
    expect(status).toBe(422)
    expect(body.error.code).toBe('WEBSHOP_ORDER_REVENUE_ACCOUNT_RATE_MISMATCH')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('accepts an unconfigured momsfri account in the rate-0 slot', async () => {
    // Export/EU/momsfri accounts are usually unconfigured; only a resolved
    // TAXABLE rate contradicts the 0% slot.
    enqueue({
      data: [
        makeOrderRow({
          total: 500,
          total_sek: 500,
          total_tax: 0,
          vat_breakdown: [{ rate: 0, net: 500, tax: 0 }],
        }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3105',
          account_name: 'Försäljning varor till land utanför EU',
          is_active: true,
          default_vat_rate: null,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    enqueue(claimOf(ORDER_1)) // claim
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '0': '3105' },
      }),
    )
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(1)
    const lines = (
      mockCreateDraftEntry.mock.calls[0][3] as {
        lines: { account_number: string; credit_amount: number }[]
      }
    ).lines
    expect(lines.find((l) => l.account_number === '3105')?.credit_amount).toBe(500)
  })

  it('accepts a custom account qualified by its rate-conforming number and name', async () => {
    // No explicit momssats, but 3041 + a name naming exactly "25 % moms"
    // is what the ruta 05 report logic itself accepts (inferDomesticSalesRate).
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3041',
          account_name: 'Försäljning tjänster 25 % moms',
          is_active: true,
          default_vat_rate: null,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    enqueue(claimOf(ORDER_1)) // claim
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '25': '3041' },
      }),
    )
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(1)
  })

  it('still bounds the residual when the revenue is templated (mangled order)', async () => {
    // Skeptic scenario, post-fix: gift-card order whose gross (500) exceeds
    // its VAT breakdown (0.80 + 0.20). The residual line is identified
    // structurally (last line), so the templated revenue line can never
    // shadow it and the order is refused, exactly as without a template.
    enqueue({
      data: [
        makeOrderRow({
          total: 500,
          total_sek: 500,
          total_tax: 0.2,
          vat_breakdown: [{ rate: 25, net: 0.8, tax: 0.2 }],
        }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3041',
          account_name: 'Försäljning tjänster',
          is_active: true,
          default_vat_rate: 0.25,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({
        order_ids: [ORDER_1],
        revenue_accounts: { '25': '3041' },
      }),
    )
    expect(status).toBe(200)
    expect(body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_RESIDUAL_TOO_LARGE')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('composes the revenue template with the payment_account override', async () => {
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    enqueue({
      data: [
        {
          account_number: '3041',
          account_name: 'Försäljning tjänster',
          is_active: true,
          default_vat_rate: 0.25,
          default_vat_treatment: null,
        },
      ],
    }) // chart check
    enqueue(claimOf(ORDER_1)) // claim
    const { status } = await parseJsonResponse(
      await postBulk({
        order_ids: [ORDER_1],
        payment_account: '1930',
        revenue_accounts: { '25': '3041' },
      }),
    )
    expect(status).toBe(200)
    const lines = (
      mockCreateDraftEntry.mock.calls[0][3] as {
        lines: { account_number: string; debit_amount: number; credit_amount: number }[]
      }
    ).lines
    expect(lines[0]).toMatchObject({ account_number: '1930', debit_amount: 500 })
    expect(lines.find((l) => l.account_number === '3041')?.credit_amount).toBe(400)
  })

  it('reports per-order failure without aborting the batch (guard failure)', async () => {
    enqueue({
      data: [
        makeOrderRow({ journal_entry_id: 'je-existing' }),
        makeOrderRow({ id: ORDER_2, order_number: '1002' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    // Order 1's verifikat stands: no storno released the order.
    enqueue({ data: [{ id: 'je-existing', status: 'posted', voucher_series: 'L', fiscal_period_id: 'fp-1' }] })
    enqueue(claimOf(ORDER_2)) // claim order 2
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(1)
    expect(body.data.failed_count).toBe(1)
    const failed = body.data.results.find((r) => r.order_id === ORDER_1)
    expect(failed?.success).toBe(false)
    expect(failed?.error?.code).toBe('WEBSHOP_ORDER_ALREADY_BOOKED')
    expect(failed?.error?.message).toBeTruthy()
    // Guard details survive into the per-order envelope (skeptic finding).
    expect(failed?.error?.details?.journal_entry_id).toBe('je-existing')
    const succeeded = body.data.results.find((r) => r.order_id === ORDER_2)
    expect(succeeded?.success).toBe(true)
    expect(mockCommitEntry).toHaveBeenCalledTimes(1)
  })

  it('fails one order, not the batch, when its fiscal period cannot be read', async () => {
    enqueue({
      data: [
        makeOrderRow(),
        makeOrderRow({ id: ORDER_2, order_number: '1002', external_id: 'x2' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_2)) // claim order 2
    mockFindFiscalPeriod
      .mockRejectedValueOnce(Object.assign(new Error('Database operation "find_fiscal_period" failed'), { code: 'BOOKKEEPING_DATABASE_ERROR' }))
      .mockResolvedValueOnce(PERIOD_UUID)
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(1)
    expect(body.data.failed_count).toBe(1)
    const failed = body.data.results.find((r) => r.order_id === ORDER_1)
    expect(failed?.success).toBe(false)
    expect(failed?.error?.code).toBe('BOOKKEEPING_DATABASE_ERROR')
    expect(body.data.results.find((r) => r.order_id === ORDER_2)?.success).toBe(true)
    expect(mockCommitEntry).toHaveBeenCalledTimes(1)
  })

  it("refuses per order a row whose order the Kustom report already booked (#3810), and books the rest", async () => {
    enqueue({
      data: [makeOrderRow(), makeOrderRow({ id: ORDER_2, order_number: '1002', external_id: 'x2' })],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_2)) // claim order 2
    mockSameOrderRefusal.mockResolvedValueOnce('WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE') // order 1, asked first
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(1)
    const refused = body.data.results.find((r) => r.order_id === ORDER_1)
    expect(refused).toMatchObject({
      success: false,
      order_number: '1001',
      error: { code: 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE', details: { order_number: '1001' } },
    })
    expect(refused?.error?.message).toContain('Kustom')
    expect(refused?.error?.message_en).toContain('Kustom')
    expect(mockSameOrderRefusal.mock.calls[0][2]).toMatchObject({ id: ORDER_1 })
    expect(mockCommitEntry).toHaveBeenCalledTimes(1)
  })

  it('books an order a storno released again in its series and year, and refuses one released in another year', async () => {
    const reversed = (id: string, fiscal_period_id: string) => ({ data: [{ id, status: 'reversed', voucher_series: 'L', fiscal_period_id }] })
    enqueue({
      data: [
        makeOrderRow({ journal_entry_id: 'je-rev' }),
        makeOrderRow({ id: ORDER_2, order_number: '1002', journal_entry_id: 'je-last-year' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(reversed('je-rev', PERIOD_UUID)) // order 1: the guard reads its verifikat
    enqueue({ data: [] }) // ...which no rättelse replaced
    enqueue(reversed('je-rev', PERIOD_UUID)) // order 1: the placement reads it again
    enqueue({ data: [] })
    enqueue(claimOf(ORDER_1)) // claim order 1 from je-rev
    enqueue(reversed('je-last-year', 'fp-2025')) // order 2: the guard
    enqueue({ data: [] })
    enqueue(reversed('je-last-year', 'fp-2025')) // order 2: the placement
    enqueue({ data: [] })
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(1)
    expect(mockCreateDraftEntry).toHaveBeenCalledTimes(1)
    expect(mockCreateDraftEntry.mock.calls[0][3]).toMatchObject({ source_id: ORDER_1, voucher_series: 'L' })
    expect(findCalls('webshop_orders', 'eq')).toEqual(expect.arrayContaining([['journal_entry_id', 'je-rev']]))
    const refused = body.data.results.find((r) => r.order_id === ORDER_2)
    expect(refused?.success).toBe(false)
    expect(refused?.error?.code).toBe('WEBSHOP_ORDER_REBOOK_OTHER_SERIES_OR_YEAR')
    expect(refused?.error?.details).toMatchObject({ journal_entry_id: 'je-last-year', fiscal_period_id: 'fp-2025' })
  })

  it('refuses an order with no VAT breakdown instead of booking the guessed split', async () => {
    // Skeptic counterexample: 25%+6% mixed sale whose sync stored no per-rate
    // breakdown; the ratio fallback would classify it as a 12% sale. The
    // sweep must refuse it (only the single dialog may show the guess) and
    // still book the healthy order.
    enqueue({
      data: [
        makeOrderRow({ total: 1117, total_tax: 117, vat_breakdown: [] }),
        makeOrderRow({ id: ORDER_2, order_number: '1002' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_2)) // claim order 2
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    const failed = body.data.results.find((r) => r.order_id === ORDER_1)
    expect(failed?.error?.code).toBe('WEBSHOP_ORDER_VAT_BREAKDOWN_MISSING')
    expect(body.data.booked_count).toBe(1)
    // The guessed lines must never have reached the engine.
    expect(mockCreateDraftEntry).toHaveBeenCalledTimes(1)
    const input = mockCreateDraftEntry.mock.calls[0][3] as { source_id: string }
    expect(input.source_id).toBe(ORDER_2)
  })

  it('refuses a refund row with no VAT breakdown (zero-moms reversal guard)', async () => {
    enqueue({
      data: [
        makeOrderRow({
          row_type: 'refund',
          parent_order_id: null,
          total: -500,
          total_sek: -500,
          total_tax: 0,
          vat_breakdown: [],
        }),
      ],
    })
    enqueue({ data: [] }) // store settings
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({ order_ids: [ORDER_1] }),
    )
    expect(status).toBe(200)
    expect(body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_VAT_BREAKDOWN_MISSING')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses a bucket with a non-Swedish VAT rate (foreign OSS bucket)', async () => {
    // Skeptic counterexample: a German 19% bucket passes the non-empty gate
    // and yields zero residual, but REVENUE/VAT_ACCOUNT_BY_RATE[19] would
    // fall back to the 25% accounts and book German VAT as Swedish
    // utgaende moms. The sweep must refuse; only the single dialog may show
    // that prefill for correction.
    enqueue({
      data: [
        makeOrderRow({
          total: 1190,
          total_tax: 190,
          vat_breakdown: [{ rate: 19, net: 1000, tax: 190 }],
        }),
        makeOrderRow({ id: ORDER_2, order_number: '1002' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_2)) // claim order 2
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    const failed = body.data.results.find((r) => r.order_id === ORDER_1)
    expect(failed?.error?.code).toBe('WEBSHOP_ORDER_UNSUPPORTED_VAT_RATE')
    expect(failed?.error?.details?.rates).toEqual([19])
    expect(body.data.booked_count).toBe(1)
    // The 19% prefill must never have reached the engine.
    expect(mockCreateDraftEntry).toHaveBeenCalledTimes(1)
    const input = mockCreateDraftEntry.mock.calls[0][3] as { source_id: string }
    expect(input.source_id).toBe(ORDER_2)
  })

  it.each([
    ['invoice', 'WEBSHOP_ORDER_INVOICE_MODE_METHOD'],
    ['not_booked', 'WEBSHOP_ORDER_NOT_BOOKED_HERE_METHOD'],
  ])('refuses %s payment methods even with an account override', async (mode, code) => {
    enqueue({
      data: [
        makeOrderRow({ payment_method: 'bacs', payment_method_title: 'Bank transfer' }),
      ],
    })
    enqueue({
      data: [
        {
          id: 'settings-1',
          company_id: 'company-1',
          platform: 'woocommerce',
          store_scope: 'butik.example.se',
          payment_method_account_map: { bacs: { mode } },
        },
      ],
    })
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({ order_ids: [ORDER_1], payment_account: '1930' }),
    )
    expect(status).toBe(200)
    expect(body.data.results[0].error?.code).toBe(code)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses an order whose 3740 residual is above ore scale', async () => {
    // Gift-card-style gap: gross 880 but the breakdown sums to 1000, so the
    // builder would dump 120 kr on 3740 "oresavrundning". Not öre: refuse.
    enqueue({
      data: [
        makeOrderRow({
          total: 880,
          total_tax: 200,
          vat_breakdown: [{ rate: 25, net: 800, tax: 200 }],
        }),
      ],
    })
    enqueue({ data: [] }) // store settings
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({ order_ids: [ORDER_1] }),
    )
    expect(status).toBe(200)
    expect(body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_RESIDUAL_TOO_LARGE')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('aborts the whole sweep when the settings fetch fails (no silent 1686 fallback)', async () => {
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: null, error: { message: 'connection reset' } }) // settings fetch fails
    const { status } = await parseJsonResponse(await postBulk({ order_ids: [ORDER_1] }))
    expect(status).toBe(500)
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('refuses an order marked as booked outside the integration (per-order)', async () => {
    enqueue({
      data: [
        makeOrderRow({ manually_booked_at: '2026-08-01T00:00:00Z' }),
        makeOrderRow({ id: ORDER_2, order_number: '1002' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_2)) // claim order 2
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    const failed = body.data.results.find((r) => r.order_id === ORDER_1)
    expect(failed?.error?.code).toBe('WEBSHOP_ORDER_MANUALLY_BOOKED')
    expect(body.data.booked_count).toBe(1)
  })

  it('continues after an engine failure and cleans up that order alone', async () => {
    mockCommitEntry.mockRejectedValueOnce(new Error('period locked'))
    enqueue({
      data: [
        makeOrderRow(),
        makeOrderRow({ id: ORDER_2, order_number: '1002' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_1)) // claim order 1
    enqueue({ data: null }) // unlink order 1
    enqueue({ data: null }) // cancel draft 1
    enqueue(claimOf(ORDER_2)) // claim order 2
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(1)
    expect(body.data.failed_count).toBe(1)
    expect(body.data.results[0].success).toBe(false)
    expect(body.data.results[1].success).toBe(true)
    // The failed order was unlinked so it does not point at a cancelled draft.
    const orderUpdates = findCalls('webshop_orders', 'update')
    expect(
      orderUpdates.some(
        (args) => (args[0] as Record<string, unknown>).journal_entry_id === null,
      ),
    ).toBe(true)
  })

  /** What the engine throws when journal_entries_insert refuses the session's draft. */
  const refusedDraft = () =>
    new BookkeepingDatabaseError(
      'create_draft_entry',
      'new row violates row-level security policy for table "journal_entries"',
      '42501',
    )

  it('goes on past a refused draft while the company is still the active one', async () => {
    mockCreateDraftEntry.mockImplementationOnce(() => Promise.reject(refusedDraft()))
    enqueue({
      data: [
        makeOrderRow(),
        makeOrderRow({ id: ORDER_2, order_number: '1002', external_id: 'x2' }),
        makeOrderRow({ id: ORDER_3, order_number: '1003', external_id: 'x3' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_2)) // claim order 2
    enqueue(claimOf(ORDER_3)) // claim order 3
    const { status, body } = await parseJsonResponse<BulkResponse & { data: { stopped?: string } }>(
      await postBulk({ order_ids: [ORDER_1, ORDER_2, ORDER_3] }),
    )
    expect(status).toBe(200)
    expect(body.data.stopped).toBeUndefined()
    expect(body.data.booked_count).toBe(2)
    expect(body.data.results[0].error?.code).not.toBe('ACTIVE_COMPANY_CHANGED')
    expect(mockCreateDraftEntry).toHaveBeenCalledTimes(3)
  })

  it('stops at a company switch in another tab instead of failing every order left', async () => {
    let activeCompany = 'company-1'
    vi.mocked(getActiveCompanyId).mockImplementation(() => Promise.resolve(activeCompany))
    let draftCalls = 0
    mockCreateDraftEntry.mockImplementation(() => {
      draftCalls += 1
      // The person switches company in another tab after order 1 is booked:
      // the database refuses the session's insert in a company it no longer
      // has active.
      if (draftCalls === 2) activeCompany = 'company-2'
      if (activeCompany !== 'company-1') return Promise.reject(refusedDraft())
      return Promise.resolve(makeJournalEntry({ id: `draft-${draftCalls}`, status: 'draft' }))
    })
    enqueue({
      data: [
        makeOrderRow(),
        makeOrderRow({ id: ORDER_2, order_number: '1002', external_id: 'x2' }),
        makeOrderRow({ id: ORDER_3, order_number: '1003', external_id: 'x3' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_1)) // claim order 1
    const { status, body } = await parseJsonResponse<BulkResponse & { data: { stopped?: string } }>(
      await postBulk({ order_ids: [ORDER_1, ORDER_2, ORDER_3] }),
    )
    expect(status).toBe(200)
    expect(body.data.stopped).toBe('ACTIVE_COMPANY_CHANGED')
    expect(body.data.booked_count).toBe(1)
    expect(body.data.failed_count).toBe(2)
    expect(body.data.results.map((r) => [r.order_id, r.success, r.error?.code])).toEqual([
      [ORDER_1, true, undefined],
      [ORDER_2, false, 'ACTIVE_COMPANY_CHANGED'],
      [ORDER_3, false, 'ACTIVE_COMPANY_CHANGED'],
    ])
    // The batch stopped at order 2: order 3 was never tried.
    expect(mockCreateDraftEntry).toHaveBeenCalledTimes(2)
  })

  it('reports ids that do not exist for the company as per-order failures', async () => {
    enqueue({ data: [makeOrderRow()] }) // only ORDER_1 exists
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_1)) // claim order 1
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({ order_ids: [ORDER_1, ORDER_3] }),
    )
    expect(status).toBe(200)
    expect(body.data.booked_count).toBe(1)
    const missing = body.data.results.find((r) => r.order_id === ORDER_3)
    expect(missing?.success).toBe(false)
    expect(missing?.error?.code).toBe('WEBSHOP_ORDER_NOT_FOUND')
  })

  it('fails the order when no open fiscal period covers its date', async () => {
    mockFindFiscalPeriod.mockResolvedValue(null)
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({ order_ids: [ORDER_1] }),
    )
    expect(status).toBe(200)
    expect(body.data.failed_count).toBe(1)
    expect(body.data.results[0].error?.code).toBe('NO_OPEN_PERIOD_FOR_DATE')
    expect(mockCreateDraftEntry).not.toHaveBeenCalled()
  })

  it('opens no year for an order behind the lock date, and refuses it with the code of the lock', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
    try {
      const db = createFakeDb({
        webshop_orders: [makeOrderRow({ customer_country: 'SE', paid_date: '2027-01-04' })],
        webshop_store_settings: [],
        ...unopenedYear('company-1'),
        company_settings: lockedThroughJanuary('company-1'),
      })
      requireAuthMock.mockResolvedValue({ user: mockUser, supabase: db.client })
      mockFindFiscalPeriod.mockImplementation(lookupsOver(() => db.tables.fiscal_periods).findFiscalPeriod)

      const { body } = await parseJsonResponse<BulkResponse>(await postBulk({ order_ids: [ORDER_1] }))

      expect(body.data.results.map((r) => [r.success, r.error?.code])).toEqual([[false, 'PERIOD_LOCKED']])
      expect(opened(db.tables.fiscal_periods)).toEqual([])
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens the räkenskapsår nobody has opened once, books every order in it there, and no year after it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
    try {
      const db = createFakeDb({
        webshop_orders: [
          makeOrderRow({ customer_country: 'SE', paid_date: '2027-01-04' }),
          makeOrderRow({ id: ORDER_2, customer_country: 'SE', order_number: '1002', paid_date: '2027-01-05' }),
          makeOrderRow({ id: ORDER_3, customer_country: 'SE', order_number: '1003', paid_date: '2028-01-04' }),
        ],
        webshop_store_settings: [],
        ...unopenedYear('company-1'),
      })
      requireAuthMock.mockResolvedValue({ user: mockUser, supabase: db.client })
      mockFindFiscalPeriod.mockImplementation(lookupsOver(() => db.tables.fiscal_periods).findFiscalPeriod)

      const { body } = await parseJsonResponse<BulkResponse>(await postBulk({ order_ids: [ORDER_1, ORDER_2, ORDER_3] }))

      expect(body.data.results.map((r) => [r.success, r.error?.code])).toEqual([
        [true, undefined],
        [true, undefined],
        [false, 'NO_OPEN_PERIOD_FOR_DATE'],
      ])
      expect(opened(db.tables.fiscal_periods)).toEqual(BY_THE_PERSON)
      const year = db.tables.fiscal_periods[1].id
      expect(mockCreateDraftEntry.mock.calls.map((call) => call[3].fiscal_period_id)).toEqual([year, year])
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails a non-SEK order whose rate cannot be resolved, books the rest', async () => {
    mockFetchExchangeRate.mockResolvedValue(null)
    enqueue({
      data: [
        makeOrderRow({
          currency: 'EUR',
          total_sek: null,
          exchange_rate: null,
        }),
        makeOrderRow({ id: ORDER_2, order_number: '1002' }),
      ],
    })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_2)) // claim order 2
    const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
    expect(status).toBe(200)
    const failed = body.data.results.find((r) => r.order_id === ORDER_1)
    expect(failed?.error?.code).toBe('WEBSHOP_ORDER_FX_UNRESOLVED')
    const succeeded = body.data.results.find((r) => r.order_id === ORDER_2)
    expect(succeeded?.success).toBe(true)
  })

  it('reports a raced claim as WEBSHOP_ORDER_ALREADY_BOOKED and cancels that draft', async () => {
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    enqueue({ data: [] }) // claim matched ZERO rows: raced
    enqueue({ data: null }) // draft cancel update
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({ order_ids: [ORDER_1] }),
    )
    expect(status).toBe(200)
    expect(body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_ALREADY_BOOKED')
    expect(mockCommitEntry).not.toHaveBeenCalled()
    const cancels = findCalls('journal_entries', 'update')
    expect(cancels.length).toBeGreaterThan(0)
    expect((cancels[0][0] as Record<string, unknown>).status).toBe('cancelled')
  })

  // The sweep reads every row once and books them one at a time, so a store
  // sync can reach a row that waits its turn. The sync here is the real one,
  // on rows both sides share.
  describe('a store sync during the sweep', () => {
    const storeRow = (overrides: Record<string, unknown> = {}) => ({
      ...makeOrderRow({ id: ORDER_2, order_number: '1002', external_id: 'woo_butik.example.se_order_1002' }),
      platform_order_id: '1002',
      store_label: null,
      connection_id: null,
      parent_external_id: null,
      customer_name: null,
      customer_company: null,
      customer_email: null,
      customer_orgnr: null,
      customer_country: 'SE',
      gateway_reference: null,
      refunded_total: 0,
      ...overrides,
    })

    /** Books orders 1 and 2, with the store sending order 2 as `sent` while order 1 is posted. */
    async function sweepWhileStoreSends(
      sent: Record<string, unknown>,
      { stored = {}, transactions = [] }: { stored?: Record<string, unknown>; transactions?: Record<string, unknown>[] } = {},
    ) {
      const db = createFakeDb({
        webshop_orders: [makeOrderRow({ customer_country: 'SE' }), storeRow(stored)],
        webshop_store_settings: [],
        transactions,
        journal_entries: [],
      })
      requireAuthMock.mockResolvedValue({ user: mockUser, supabase: db.client })
      mockCreateDraftEntry.mockImplementation(async () => {
        draftCounter += 1
        db.tables.journal_entries.push({ id: `draft-${draftCounter}`, status: 'draft' })
        return makeJournalEntry({ id: `draft-${draftCounter}`, status: 'draft' })
      })
      mockCommitEntry.mockImplementationOnce(async (_s, _c, _u, entryId: string) => {
        const synced = await upsertWebshopOrders(db.client as never, 'company-1', 'user-1', [
          storeRow({ ...stored, ...sent }) as unknown as WebshopOrderUpsert,
        ])
        expect(synced).toMatchObject({ updated: 1, errors: 0 })
        return makeJournalEntry({ id: entryId, voucher_series: 'A', voucher_number: 101 })
      })
      const { status, body } = await parseJsonResponse<BulkResponse>(await postBulk())
      expect(status).toBe(200)
      return {
        body,
        row: db.tables.webshop_orders.find((r) => r.id === ORDER_2)!,
        draft: db.tables.journal_entries.find((e) => e.id === 'draft-2'),
      }
    }

    it.each([
      ['total and VAT', { total: 1000, total_tax: 200, vat_breakdown: [{ rate: 25, net: 800, tax: 200 }] }],
      ['VAT split', { total_tax: 53.57, vat_breakdown: [{ rate: 12, net: 446.43, tax: 53.57 }] }],
      ['paid date', { paid_date: '2026-09-01' }],
      ['payment method', { payment_method: 'stripe', payment_method_title: 'Kort' }],
      ['country', { customer_country: 'DE' }],
      ['cancel without a refund', { status: 'cancelled' }],
      ['order number', { order_number: '1002-B' }],
    ])('posts nothing on an order whose %s the store changed, and leaves it to book', async (_what, sent) => {
      const { body, row, draft } = await sweepWhileStoreSends(sent)
      expect(body.data.results[0]).toMatchObject({ order_id: ORDER_1, success: true })
      expect(body.data.results[1]).toMatchObject({
        order_id: ORDER_2,
        success: false,
        error: { code: 'WEBSHOP_ORDER_CHANGED' },
      })
      expect(mockCommitEntry).toHaveBeenCalledTimes(1)
      expect(row).toMatchObject({ ...sent, journal_entry_id: null })
      expect(draft?.status).toBe('cancelled')
      expect(mockArchiveUnderlag).toHaveBeenCalledTimes(1)
    })

    it('posts nothing on an order the sync found in the transactions feed', async () => {
      const { body, row } = await sweepWhileStoreSends(
        {},
        { transactions: [{ id: 'tx-1', company_id: 'company-1', external_id: 'woo_butik.example.se_order_1002' }] },
      )
      expect(body.data.results[1].error?.code).toBe('WEBSHOP_ORDER_CHANGED')
      expect(row).toMatchObject({ legacy_transaction_id: 'tx-1', journal_entry_id: null })
    })

    it('never writes the rate of the day it read over the one the sync stored for the new day', async () => {
      mockFetchExchangeRate.mockImplementation(async (_currency: string, date: Date) => ({
        rate: date.toISOString().startsWith('2026-09-01') ? 12 : 11,
      }))
      const { body, row } = await sweepWhileStoreSends(
        { paid_date: '2026-09-01' },
        { stored: { currency: 'EUR', total_sek: null, exchange_rate: null } },
      )
      expect(body.data.results[1].error?.code).toBe('WEBSHOP_ORDER_CHANGED')
      expect(row).toMatchObject({ paid_date: '2026-09-01', total_sek: 6000, exchange_rate: 12, journal_entry_id: null })
    })

    it('archives the order as it was frozen when only what it holds changed', async () => {
      const items = [{ name: 'Mössa', quantity: 1, total: 400, total_tax: 100, vat_rate: 25 }]
      const { body } = await sweepWhileStoreSends({ line_items: items, customer_name: 'Ny Köpare' })
      expect(body.data.booked_count).toBe(2)
      expect(mockArchiveUnderlag).toHaveBeenLastCalledWith(
        expect.objectContaining({ order: expect.objectContaining({ id: ORDER_2, line_items: items, customer_name: 'Ny Köpare' }) }),
      )
    })

    it('books an order whose status moved on with the same figures', async () => {
      const { body, row } = await sweepWhileStoreSends({ status: 'completed' })
      expect(body.data.booked_count).toBe(2)
      expect(row).toMatchObject({ status: 'completed', journal_entry_id: 'draft-2' })
    })
  })

  it('deduplicates repeated ids in the selection', async () => {
    enqueue({ data: [makeOrderRow()] })
    enqueue({ data: [] }) // store settings
    enqueue(claimOf(ORDER_1)) // claim once
    const { status, body } = await parseJsonResponse<BulkResponse>(
      await postBulk({ order_ids: [ORDER_1, ORDER_1] }),
    )
    expect(status).toBe(200)
    expect(body.data.results).toHaveLength(1)
    expect(mockCreateDraftEntry).toHaveBeenCalledTimes(1)
  })

  describe('rate-0 slot order context (#1912)', () => {
    const ZERO_RATE_ORDER = {
      total: 500,
      total_sek: 500,
      total_tax: 0,
      vat_breakdown: [{ rate: 0, net: 500, tax: 0 }],
    }
    const zeroRateOrder = (
      id: string,
      customer_country: string | null,
      extra: Record<string, unknown> = {},
    ) => makeOrderRow({ id, ...ZERO_RATE_ORDER, customer_country, ...extra })

    const chartRow = (
      account_number: string,
      account_name: string,
      default_vat_treatment: string | null = null,
    ) => ({
      account_number,
      account_name,
      is_active: true,
      default_vat_rate: null,
      default_vat_treatment,
    })
    const EXPORT_GOODS = chartRow('3105', 'Försäljning varor till land utanför EU')
    const EU_GOODS = chartRow('3108', 'Försäljning varor till annat EU-land')
    const EXPORT_SERVICES = chartRow('3305', 'Försäljning tjänster utanför EU')

    async function runOne(
      order: Record<string, unknown>,
      chart: Record<string, unknown>,
      account: string,
      claim: boolean,
    ) {
      enqueue({ data: [order] })
      enqueue({ data: [] }) // store settings
      enqueue({ data: [chart] }) // chart check
      if (claim) enqueue(claimOf(order.id))
      return parseJsonResponse<BulkResponse>(
        await postBulk({ order_ids: [order.id], revenue_accounts: { '0': account } }),
      )
    }

    it('refuses an export goods account (ruta 36) for a Swedish billing country', async () => {
      const { status, body } = await runOne(
        zeroRateOrder(ORDER_1, 'SE'),
        EXPORT_GOODS,
        '3105',
        false,
      )
      expect(status).toBe(200)
      expect(body.data.failed_count).toBe(1)
      expect(body.data.results[0].error?.code).toBe(
        'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH',
      )
      expect(body.data.results[0].error?.details).toEqual({
        account: '3105',
        box: '36',
        customer_country: 'SE',
      })
      expect(body.data.results[0].error?.message).toContain('ruta 35-42')
      // The check keys on the order's country, which on some rows is the
      // billing country; the copy must say which and must not assert that
      // the account is wrong (a Swedish-billed order shipped outside the EU
      // is a legitimate ruta 36 export).
      expect(body.data.results[0].error?.message).toContain('faktureringslandet')
      expect(body.data.results[0].error?.message).toContain('leveranslandet')
      expect(body.data.results[0].error?.message).not.toContain('välj rätt konto')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('refuses an export goods account (ruta 36) for an EU billing country', async () => {
      // Varuförsäljning to another EU country is ruta 35, never ruta 36.
      const { body } = await runOne(zeroRateOrder(ORDER_1, 'de'), EXPORT_GOODS, '3105', false)
      expect(body.data.results[0].error?.code).toBe(
        'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH',
      )
      expect(body.data.results[0].error?.details?.customer_country).toBe('DE')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('books an export goods account for a non-EU billing country', async () => {
      const { status, body } = await runOne(
        zeroRateOrder(ORDER_1, 'US'),
        EXPORT_GOODS,
        '3105',
        true,
      )
      expect(status).toBe(200)
      expect(body.data.booked_count).toBe(1)
      const lines = (
        mockCreateDraftEntry.mock.calls[0][3] as {
          lines: { account_number: string; credit_amount: number }[]
        }
      ).lines
      expect(lines.find((l) => l.account_number === '3105')?.credit_amount).toBe(500)
    })

    it('refuses an EU goods account (ruta 35) for a non-EU or Swedish billing country', async () => {
      const us = await runOne(zeroRateOrder(ORDER_1, 'US'), EU_GOODS, '3108', false)
      expect(us.body.data.results[0].error?.code).toBe(
        'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH',
      )
      expect(us.body.data.results[0].error?.details?.box).toBe('35')

      reset()
      const se = await runOne(zeroRateOrder(ORDER_1, 'SE'), EU_GOODS, '3108', false)
      expect(se.body.data.results[0].error?.code).toBe(
        'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH',
      )
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('books an EU goods account for another EU billing country', async () => {
      const { body } = await runOne(zeroRateOrder(ORDER_1, 'DE'), EU_GOODS, '3108', true)
      expect(body.data.booked_count).toBe(1)
    })

    it('refuses a services-abroad account (ruta 40) only for Sweden, not for EU', async () => {
      // Ruta 40 is "omsatta utom landet": outside Sweden, which includes
      // EU countries for services outside huvudregeln. Only SE contradicts.
      const se = await runOne(zeroRateOrder(ORDER_1, 'SE'), EXPORT_SERVICES, '3305', false)
      expect(se.body.data.results[0].error?.code).toBe(
        'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH',
      )
      expect(se.body.data.results[0].error?.details?.box).toBe('40')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()

      reset()
      const de = await runOne(zeroRateOrder(ORDER_1, 'DE'), EXPORT_SERVICES, '3305', true)
      expect(de.body.data.booked_count).toBe(1)
    })

    it('resolves the box from a configured treatment on a custom account', async () => {
      // A company-specific 3060 with treatment export_goods is ruta 36
      // even though the static BAS map knows nothing about it.
      const { body } = await runOne(
        zeroRateOrder(ORDER_1, 'SE'),
        chartRow('3060', 'Konsultarvode utland', 'export_goods'),
        '3060',
        false,
      )
      expect(body.data.results[0].error?.code).toBe(
        'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH',
      )
      expect(body.data.results[0].error?.details?.box).toBe('36')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('lets a configured treatment override the static box', async () => {
      // 3105 is statically ruta 36, but the company configured it as
      // exempt (ruta 42): a domestic order is then fine.
      const { body } = await runOne(
        zeroRateOrder(ORDER_1, 'SE'),
        chartRow('3105', 'Momsfri försäljning', 'exempt'),
        '3105',
        true,
      )
      expect(body.data.booked_count).toBe(1)
    })

    it('books when the country is unknown (e.g. a Shopify order without a shipping address)', async () => {
      const { body } = await runOne(zeroRateOrder(ORDER_1, null), EXPORT_GOODS, '3105', true)
      expect(body.data.booked_count).toBe(1)
    })

    it('sends a Shopify row shipped abroad to the country rules, never the 0% template (crm#1032)', async () => {
      // The template slot is for orders on the Swedish accounts. A Shopify row
      // carries where the goods go, and an order shipped outside Sweden books
      // only through the store's country rules, so without one it is refused
      // before the template's context check could book it on 3105.
      const shopify = {
        platform: 'shopify',
        store_scope: 'minbutik.myshopify.com',
        external_id: 'shopify_minbutik.myshopify.com_order_1042',
      }
      const toNorway = await runOne(
        zeroRateOrder(ORDER_1, 'NO', shopify),
        EXPORT_GOODS,
        '3105',
        false,
      )
      expect(toNorway.body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_COUNTRY_NOT_ROUTED')
      expect(toNorway.body.data.results[0].error?.details).toEqual({
        customer_country: 'NO',
        rates: [0],
      })
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('ignores the rate-0 template when the order has no 0% bucket', async () => {
      // 25%-only order: the 3105 slot is never used, so no context to check.
      const { body } = await runOne(
        makeOrderRow({ customer_country: 'SE' }),
        EXPORT_GOODS,
        '3105',
        true,
      )
      expect(body.data.booked_count).toBe(1)
    })

    it('ignores a 0% bucket with zero net', async () => {
      const { body } = await runOne(
        zeroRateOrder(ORDER_1, 'SE', {
          total: 500,
          total_sek: 500,
          total_tax: 100,
          vat_breakdown: [
            { rate: 25, net: 400, tax: 100 },
            { rate: 0, net: 0, tax: 0 },
          ],
        }),
        EXPORT_GOODS,
        '3105',
        true,
      )
      expect(body.data.booked_count).toBe(1)
    })

    it('keeps the domestic direction advisory: exempt account + foreign country books', async () => {
      // The dialog already warns (zero_rate_foreign); refusing here would
      // regress every untemplated sweep, so 3004/ruta 42 is never blocked.
      const { body } = await runOne(
        zeroRateOrder(ORDER_1, 'DE'),
        chartRow('3060', 'Momsfri försäljning', 'exempt'),
        '3060',
        true,
      )
      expect(body.data.booked_count).toBe(1)
    })

    it('never blocks the default 3004 slot on billing country', async () => {
      enqueue({ data: [zeroRateOrder(ORDER_1, 'US')] })
      enqueue({ data: [] }) // store settings
      // 3004 is in the prefill set: no chart check query.
      enqueue(claimOf(ORDER_1)) // claim
      const { body } = await parseJsonResponse<BulkResponse>(
        await postBulk({ order_ids: [ORDER_1], revenue_accounts: { '0': '3004' } }),
      )
      expect(body.data.booked_count).toBe(1)
    })

    it('leaves an unclassified custom account unchecked (no box)', async () => {
      // Neither treatment nor the static BAS map classifies 3060; there is
      // nothing to contradict, so the sweep books (deferred item 1).
      const { body } = await runOne(
        zeroRateOrder(ORDER_1, 'SE'),
        chartRow('3060', 'Konsultarvode utland'),
        '3060',
        true,
      )
      expect(body.data.booked_count).toBe(1)
    })

    it('refuses per order inside a mixed batch and books the rest', async () => {
      enqueue({
        data: [zeroRateOrder(ORDER_1, 'SE'), zeroRateOrder(ORDER_2, 'US', { order_number: '1002' })],
      })
      enqueue({ data: [] }) // store settings
      enqueue({ data: [EXPORT_GOODS] }) // chart check
      enqueue(claimOf(ORDER_2)) // claim order 2
      const { status, body } = await parseJsonResponse<BulkResponse>(
        await postBulk({
          order_ids: [ORDER_1, ORDER_2],
          revenue_accounts: { '0': '3105' },
        }),
      )
      expect(status).toBe(200)
      expect(body.data.booked_count).toBe(1)
      expect(body.data.failed_count).toBe(1)
      expect(body.data.results[0]).toMatchObject({
        order_id: ORDER_1,
        success: false,
        error: { code: 'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH' },
      })
      expect(body.data.results[1]).toMatchObject({ order_id: ORDER_2, success: true })
      expect(mockCreateDraftEntry).toHaveBeenCalledTimes(1)
    })
  })

  describe('country rules for Shopify orders shipped abroad (crm#1032)', () => {
    const SHOP = 'minbutik.myshopify.com'
    const shopifyOrder = (overrides: Record<string, unknown> = {}) =>
      makeOrderRow({
        platform: 'shopify',
        store_scope: SHOP,
        external_id: `shopify_${SHOP}_order_1042`,
        order_number: '#1042',
        payment_method: 'shopify_payments',
        payment_method_title: 'Shopify Payments',
        ...overrides,
      })
    const storeSettings = (country_account_rules: unknown[]) => ({
      id: 'settings-1',
      company_id: 'company-1',
      user_id: 'user-1',
      platform: 'shopify',
      store_scope: SHOP,
      payment_method_account_map: {},
      country_account_rules,
    })
    const OSS_RULES = [
      { country: 'EU', vat_rate: null, mode: 'accounts', revenue_account: '3106', vat_account: '2670' },
      { country: 'NON_EU', vat_rate: 0, mode: 'accounts', revenue_account: '3105', vat_account: null },
    ]
    const VOEC_RULE = {
      country: 'NO',
      vat_rate: 25,
      mode: 'accounts',
      revenue_account: '3105',
      vat_account: '2890',
    }

    async function runRouted(
      order: Record<string, unknown>,
      rules: unknown[],
      claim: boolean,
    ) {
      enqueue({ data: [order] })
      enqueue({ data: rules.length > 0 ? [storeSettings(rules)] : [] }) // store settings
      if (claim) enqueue(claimOf(order.id))
      return parseJsonResponse<BulkResponse>(await postBulk({ order_ids: [order.id] }))
    }

    function bookedLines() {
      const input = mockCreateDraftEntry.mock.calls[0][3] as {
        lines: { account_number: string; debit_amount: number; credit_amount: number }[]
      }
      return input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
    }

    it('refuses a Danish order at a Swedish-looking 25 % without a rule instead of booking 3001/2611', async () => {
      const { status, body } = await runRouted(shopifyOrder({ customer_country: 'DK' }), [], false)
      expect(status).toBe(200)
      expect(body.data.failed_count).toBe(1)
      expect(body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_COUNTRY_NOT_ROUTED')
      expect(body.data.results[0].error?.details).toEqual({ customer_country: 'DK', rates: [25] })
      expect(body.data.results[0].error?.message).toContain('Inställningar > Källor')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('books a Danish order on the OSS accounts when the store reports OSS', async () => {
      const { body } = await runRouted(shopifyOrder({ customer_country: 'DK' }), OSS_RULES, true)
      expect(body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 500, 0],
        ['3106', 0, 400],
        ['2670', 0, 100],
      ])
    })

    it('books a German 19 % order through the EU rule although the rate is not Swedish', async () => {
      const order = shopifyOrder({
        customer_country: 'DE',
        total: 476,
        total_sek: 476,
        total_tax: 76,
        vat_breakdown: [{ rate: 19, net: 400, tax: 76 }],
      })
      const { body } = await runRouted(order, OSS_RULES, true)
      expect(body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 476, 0],
        ['3106', 0, 400],
        ['2670', 0, 76],
      ])
    })

    it('books a Norwegian VOEC order on the store\'s own VAT account and a VAT-free one as export', async () => {
      const voec = await runRouted(shopifyOrder({ customer_country: 'NO' }), [...OSS_RULES, VOEC_RULE], true)
      expect(voec.body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 500, 0],
        ['3105', 0, 400],
        ['2890', 0, 100],
      ])

      reset()
      mockCreateDraftEntry.mockClear()
      const vatFree = shopifyOrder({
        customer_country: 'US',
        total_tax: 0,
        vat_breakdown: [{ rate: 0, net: 500, tax: 0 }],
      })
      const exported = await runRouted(vatFree, OSS_RULES, true)
      expect(exported.body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 500, 0],
        ['3105', 0, 500],
      ])
    })

    it('refuses a Norwegian 25 % order when only the 0 % catch-all exists', async () => {
      // "Every rate with VAT" and "0 %" are different treatments: the export
      // rule must not swallow a VOEC order and drop its VAT line.
      const { body } = await runRouted(shopifyOrder({ customer_country: 'NO' }), OSS_RULES, false)
      expect(body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_COUNTRY_NOT_ROUTED')
      expect(body.data.results[0].error?.details).toEqual({ customer_country: 'NO', rates: [25] })
    })

    it('books an EU order on the Swedish accounts when the store charges Swedish VAT', async () => {
      const rules = [{ country: 'EU', vat_rate: null, mode: 'swedish' }]
      const { body } = await runRouted(shopifyOrder({ customer_country: 'DK' }), rules, true)
      expect(body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 500, 0],
        ['3001', 0, 400],
        ['2611', 0, 100],
      ])
    })

    it('still refuses a foreign rate that a Swedish-VAT rule would put on the 25 % accounts', async () => {
      const rules = [{ country: 'EU', vat_rate: null, mode: 'swedish' }]
      const order = shopifyOrder({
        customer_country: 'DE',
        total: 476,
        total_sek: 476,
        total_tax: 76,
        vat_breakdown: [{ rate: 19, net: 400, tax: 76 }],
      })
      const { body } = await runRouted(order, rules, false)
      expect(body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_UNSUPPORTED_VAT_RATE')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('mirrors a refund to Denmark on the OSS accounts', async () => {
      const refund = shopifyOrder({
        customer_country: 'DK',
        row_type: 'refund',
        total: -500,
        total_sek: -500,
        total_tax: -100,
        // Refund buckets are stored as magnitudes; the row type sets the side.
        vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
      })
      const { body } = await runRouted(refund, OSS_RULES, true)
      expect(body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 0, 500],
        ['3106', 400, 0],
        ['2670', 100, 0],
      ])
    })

    it('keeps the 25 % template on Swedish orders in the same store', async () => {
      enqueue({ data: [shopifyOrder({ customer_country: 'SE' })] })
      enqueue({ data: [storeSettings(OSS_RULES)] })
      enqueue({
        data: [
          {
            account_number: '3011',
            account_name: 'Försäljning webbshop 25 % moms',
            is_active: true,
            default_vat_rate: null,
            default_vat_treatment: null,
          },
        ],
      }) // chart check
      enqueue(claimOf(ORDER_1))
      const { body } = await parseJsonResponse<BulkResponse>(
        await postBulk({ order_ids: [ORDER_1], revenue_accounts: { '25': '3011' } }),
      )
      expect(body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 500, 0],
        ['3011', 0, 400],
        ['2611', 0, 100],
      ])
    })

    describe('a Sverige row (crm#1449)', () => {
      const SE_ROW = { country: 'SE', vat_rate: null, mode: 'swedish', revenue_account: '3011' }

      it("books an order to Sweden on the store's own sales account without a template", async () => {
        // The reporting store's rules plus the Sverige row it asked for, and
        // its order of 94.50 kr incl. 25 %.
        const rules = [
          { country: 'EU', vat_rate: null, mode: 'swedish', revenue_account: '3011' },
          { country: 'NON_EU', vat_rate: 0, mode: 'accounts', revenue_account: '3105', vat_account: null },
          SE_ROW,
        ]
        const order = shopifyOrder({
          customer_country: 'SE',
          total: 94.5,
          total_sek: 94.5,
          total_tax: 18.9,
          vat_breakdown: [{ rate: 25, net: 75.6, tax: 18.9 }],
        })
        const { body } = await runRouted(order, rules, true)
        expect(body.data.booked_count).toBe(1)
        expect(bookedLines()).toEqual([
          ['1686', 94.5, 0],
          ['3011', 0, 75.6],
          ['2611', 0, 18.9],
        ])
      })

      it('books an order without a country on the row when the store has no rules for abroad', async () => {
        // A Sverige row says nothing about sales abroad: the order is Swedish, not unknown.
        const { body } = await runRouted(shopifyOrder({ customer_country: null }), [SE_ROW], true)
        expect(body.data.booked_count).toBe(1)
        expect(bookedLines()).toEqual([
          ['1686', 500, 0],
          ['3011', 0, 400],
          ['2611', 0, 100],
        ])
      })
    })

    it('refuses a Shopify order without a destination country when the store has country rules', async () => {
      // The store sells abroad, so a missing country (withheld addresses, a
      // local pickup, an old row) is unknown, not Sweden: never 3001/2611
      // without a reviewing user.
      const { status, body } = await runRouted(shopifyOrder({ customer_country: null }), OSS_RULES, false)
      expect(status).toBe(200)
      expect(body.data.failed_count).toBe(1)
      expect(body.data.results[0].error?.code).toBe('WEBSHOP_ORDER_COUNTRY_UNKNOWN')
      expect(body.data.results[0].error?.message).toContain('Inställningar > Källor > Shopify')
      expect(body.data.results[0].error?.message_en).toContain('Settings > Sources > Shopify')
      expect(mockCreateDraftEntry).not.toHaveBeenCalled()
    })

    it('refuses the unknown country under a Swedish-VAT rule set too, and books the rest of the batch', async () => {
      const rules = [{ country: 'EU', vat_rate: null, mode: 'swedish' }]
      enqueue({
        data: [
          shopifyOrder({ customer_country: null }),
          shopifyOrder({ id: ORDER_2, order_number: '#1043', customer_country: 'SE' }),
        ],
      })
      enqueue({ data: [storeSettings(rules)] })
      enqueue(claimOf(ORDER_2))
      const { body } = await parseJsonResponse<BulkResponse>(
        await postBulk({ order_ids: [ORDER_1, ORDER_2] }),
      )
      expect(body.data.results.map((r) => [r.order_id, r.success, r.error?.code])).toEqual([
        [ORDER_1, false, 'WEBSHOP_ORDER_COUNTRY_UNKNOWN'],
        [ORDER_2, true, undefined],
      ])
      expect(mockCreateDraftEntry).toHaveBeenCalledTimes(1)
    })

    it('books a Shopify order without a country on the Swedish accounts when the store has no rules', async () => {
      // A domestic-only store keeps today's booking: nothing regresses.
      enqueue({ data: [shopifyOrder({ customer_country: null })] })
      enqueue({ data: [storeSettings([])] })
      enqueue(claimOf(ORDER_1))
      const { body } = await parseJsonResponse<BulkResponse>(
        await postBulk({ order_ids: [ORDER_1] }),
      )
      expect(body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 500, 0],
        ['3001', 0, 400],
        ['2611', 0, 100],
      ])

      // No settings row at all: the same.
      reset()
      mockCreateDraftEntry.mockClear()
      const noRow = await runRouted(shopifyOrder({ customer_country: null }), [], true)
      expect(noRow.body.data.booked_count).toBe(1)
    })

    it('leaves a WooCommerce order with a foreign billing country on today\'s booking', async () => {
      // WooCommerce stores the billing country, which does not say where the
      // goods went; the rules and their guard are Shopify only.
      enqueue({ data: [makeOrderRow({ customer_country: 'DK' })] })
      enqueue({ data: [] }) // store settings
      enqueue(claimOf(ORDER_1))
      const { body } = await parseJsonResponse<BulkResponse>(
        await postBulk({ order_ids: [ORDER_1] }),
      )
      expect(body.data.booked_count).toBe(1)
      expect(bookedLines()).toEqual([
        ['1686', 500, 0],
        ['3001', 0, 400],
        ['2611', 0, 100],
      ])
    })
  })
})
