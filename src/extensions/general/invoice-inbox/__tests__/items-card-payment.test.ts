/**
 * GET /items: a purchase paid with one of the company's own cards carries
 * which bank row paid it (lib/inkorg/card-payment.ts), read for the whole
 * list at once, so the Inkorg asks which row instead of who paid.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/transactions/inbox-underlag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/inbox-underlag')>()),
  resolveBookedJournalEntryIds: vi.fn().mockResolvedValue(new Map()),
}))
vi.mock('@/lib/vendor-logos/read', () => ({ vendorLogoUrls: vi.fn().mockResolvedValue(new Map()) }))

const readKnownCards = vi.fn()
vi.mock('@/lib/documents/bank-match/known-cards', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/bank-match/known-cards')>()),
  readKnownCards: (...a: unknown[]) => readKnownCards(...a),
}))
const readInboxBookedPayments = vi.fn()
vi.mock('@/lib/operations/inbox-booked-payments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/operations/inbox-booked-payments')>()),
  readInboxBookedPayments: (...a: unknown[]) => readInboxBookedPayments(...a),
}))
const readInboxCardPayments = vi.fn()
vi.mock('@/lib/operations/inbox-card-payments', () => ({ readInboxCardPayments: (...a: unknown[]) => readInboxCardPayments(...a) }))
const readInkorgPaymentAccounts = vi.fn()
vi.mock('@/lib/inkorg/payment-accounts-read', () => ({ readInkorgPaymentAccounts: (...a: unknown[]) => readInkorgPaymentAccounts(...a) }))

import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { createTableMockSupabase, createMockRequest, makeInvoiceInboxItem, parseJsonResponse, testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

const route = testRoutes(invoiceInboxExtension).find((r) => r.method === 'GET' && r.path === '/items')!

function buildCtx(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'invoice-inbox',
    supabase: supabase as ExtensionContext['supabase'],
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ExtensionContext['log'],
    services: {},
  } as unknown as ExtensionContext
}

// Invented: sellers and cards no real company has.
const receipt = (id: string, card: string) =>
  makeInvoiceInboxItem({
    id,
    document_id: `doc-${id}`,
    extracted_data: {
      documentKind: 'receipt',
      supplier: { name: 'Lindblom Verktyg AB' },
      invoice: { invoiceDate: '2026-11-10', currency: 'SEK' },
      totals: { total: 459 },
      payment: { method: 'card', cardLast4: card },
    } as never,
  })

function list(rows: unknown[]) {
  return createTableMockSupabase({
    invoice_inbox_items: (calls) => (calls.some((c) => c.method === 'range') ? { data: rows } : { data: [] }),
    arrival_outputs: { data: [] },
  })
}

type Row = { id: string; card_payment: unknown }

async function read(supabase: unknown): Promise<{ status: number; byId: Record<string, Row> }> {
  const { status, body } = await parseJsonResponse<{ data: { items: Row[] } }>(
    await route.handler(createMockRequest('/items', { method: 'GET' }), buildCtx(supabase)),
  )
  return { status, byId: Object.fromEntries((body.data?.items ?? []).map((i) => [i.id, i])) }
}

beforeEach(() => {
  vi.clearAllMocks()
  readKnownCards.mockResolvedValue(new Set(['4821']))
  readInboxBookedPayments.mockResolvedValue(new Map())
  readInkorgPaymentAccounts.mockResolvedValue([])
  readInboxCardPayments.mockResolvedValue(new Map([['company', { kind: 'none', card: '4821' }]]))
})

describe('GET /items: purchases paid with a company card', () => {
  it('reads which row paid a purchase made with a company card, and never for a card the company does not know', async () => {
    const { status, byId } = await read(list([receipt('company', '4821'), receipt('private', '7302')]).supabase)
    expect(status).toBe(200)
    expect(readInboxCardPayments).toHaveBeenCalledTimes(1)
    const [, companyId, purchases, deps] = readInboxCardPayments.mock.calls[0]
    expect(companyId).toBe('company-1')
    expect((purchases as Array<{ id: string; card: string }>).map((p) => [p.id, p.card])).toEqual([['company', '4821']])
    expect(deps).toEqual({ paymentAccounts: [], taken: new Set() })
    expect(byId.company.card_payment).toEqual({ kind: 'none', card: '4821' })
    expect(byId.private.card_payment).toBeNull()
  })

  it('hands the company card to the booked-payment read too, and none for an unknown card', async () => {
    await read(list([receipt('company', '4821'), receipt('private', '7302')]).supabase)
    const [, , items] = readInboxBookedPayments.mock.calls[0]
    expect((items as Array<{ id: string; card: string | null }>).map((i) => [i.id, i.card])).toEqual([
      ['company', '4821'],
      ['private', null],
    ])
  })

  it('reads no row for a purchase a booked payment already answers', async () => {
    readInboxBookedPayments.mockResolvedValue(
      new Map([['company', { transaction_id: 'tx', journal_entry_id: 'je', voucher: 'A1', date: '2026-11-12', amount: -459, currency: 'SEK' }]]),
    )
    await read(list([receipt('company', '4821')]).supabase)
    expect(readInboxCardPayments).not.toHaveBeenCalled()
  })

  it('still answers the list when the read fails: the purchases ask as before', async () => {
    readInboxCardPayments.mockRejectedValue(new Error('read failed'))
    const { status, byId } = await read(list([receipt('company', '4821')]).supabase)
    expect(status).toBe(200)
    expect(byId.company.card_payment).toBeNull()
  })
})
