import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { createMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

/**
 * POST /reconcile (#1463): the payment reconcile runs as before, and
 * `{ consentId }` adds the registration-voucher relink. The consent is
 * validated company-scoped BEFORE the payment reconcile writes anything (a
 * wrong id is a clean 404, not a 500 after a write), and a relink failure is
 * reported beside the payment result that was already persisted instead of
 * discarding it.
 */

vi.mock('../lib/migration-orchestrator', () => ({
  executeMigration: vi.fn(),
}))

vi.mock('../lib/provider-client', () => ({
  createConsent: vi.fn(),
  getConsent: vi.fn(),
  listConsents: vi.fn(),
  generateOtc: vi.fn(),
  consumeOAuthState: vi.fn(),
  getAuthUrl: vi.fn(),
  exchangeAuthToken: vi.fn(),
  submitProviderToken: vi.fn(),
  acceptConsent: vi.fn(),
  deleteConsent: vi.fn(),
  resolveConsent: vi.fn(),
  fetchCompanyInfoDirect: vi.fn(),
  ProviderTokenInvalidError: class ProviderTokenInvalidError extends Error {},
  ConsentNotFoundError: class ConsentNotFoundError extends Error {},
}))

vi.mock('@/lib/invoices/bulk-reconcile-supplier-vouchers', () => ({
  reconcileSupplierInvoiceVouchers: vi.fn(),
}))

vi.mock('@/lib/invoices/attach-migrated-supplier-payments', () => ({
  attachMigratedSupplierPayments: vi.fn(),
}))

vi.mock('../lib/relink-registration-vouchers', () => ({
  relinkRegistrationVouchers: vi.fn(),
}))

vi.mock('../lib/refresh-migrated-payment-state', () => ({
  refreshMigratedSupplierPaymentState: vi.fn(),
}))

vi.mock('../lib/complete-bokio-supplier-invoices', () => ({ completeBokioSupplierInvoices: vi.fn() }))
import { completeBokioSupplierInvoices } from '../lib/complete-bokio-supplier-invoices'
import { arcimMigrationExtension } from '../index'
import { getConsent, ConsentNotFoundError } from '../lib/provider-client'
import { attachMigratedSupplierPayments } from '@/lib/invoices/attach-migrated-supplier-payments'
import { reconcileSupplierInvoiceVouchers } from '@/lib/invoices/bulk-reconcile-supplier-vouchers'
import { relinkRegistrationVouchers } from '../lib/relink-registration-vouchers'
import { refreshMigratedSupplierPaymentState } from '../lib/refresh-migrated-payment-state'

const route = (arcimMigrationExtension.apiRoutes ?? []).find(
  (r) => r.method === 'POST' && r.path === '/reconcile',
)!
type RouteHandler = (request: Request, ctx?: ExtensionContext) => Promise<Response>
const handler = route.handler as RouteHandler

const mReconcile = reconcileSupplierInvoiceVouchers as Mock
const mPaidLinks = attachMigratedSupplierPayments as Mock
const mRelink = relinkRegistrationVouchers as Mock
const mRefresh = refreshMigratedSupplierPaymentState as Mock
const mGetConsent = getConsent as Mock

const PAYMENT_RESULT = { scanned: 3, autoLinked: 2, ambiguous: 0, unmatched: 1, links: [], review: [] }
const LINK_RESULT = {
  scanned: 2, linked: 1, noRef: 0, refNotFetched: 1, unresolved: 0, ambiguous: 0, amountMismatch: 0, alreadyLinked: 0,
  reports: [], providerInvoices: 2, matched: 2, unmatched: 0,
  hydration: {
    sales: { needed: 1, hydrated: 0, failed: 0, skippedForBudget: 1 },
    supplier: { needed: 0, hydrated: 0, failed: 0, skippedForBudget: 0 },
  },
}
const PAID_LINKS_RESULT = { scanned: 2, attached: 1, unmatched: 1, dismissed: 0, refused: {}, links: [] }
const REFRESH_RESULT = {
  providerInvoices: 4, matched: 3, updated: 2, unchanged: 1, unmatched: 1, dryRun: false,
}

function buildCtx(user: { id: string } | null = { id: 'user-1' }): ExtensionContext {
  const { supabase } = createMockSupabase()
  ;(supabase as unknown as { auth: unknown }).auth = {
    getUser: vi.fn().mockResolvedValue({ data: { user } }),
  }
  return { supabase, companyId: 'company-1', userId: user?.id, log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } } as unknown as ExtensionContext
}

function reconcileRequest(body?: Record<string, unknown>) {
  return createMockRequest('http://localhost/api/extensions/ext/arcim-migration/reconcile', {
    method: 'POST',
    ...(body ? { body } : {}),
  })
}

describe('POST /reconcile', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mReconcile.mockResolvedValue(PAYMENT_RESULT)
    mRelink.mockResolvedValue(LINK_RESULT)
    mRefresh.mockResolvedValue(REFRESH_RESULT)
    mPaidLinks.mockResolvedValue(PAID_LINKS_RESULT)
    mGetConsent.mockResolvedValue({ id: 'consent-1', status: 1, provider: 'fortnox' })
  })

  it('without consentId runs the passes over the books only: the payment reconcile and the paid invoices', async () => {
    const res = await handler(reconcileRequest({ dryRun: true }), buildCtx())
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(res)

    expect(status).toBe(200)
    expect(body).toEqual({ success: true, dryRun: true, result: PAYMENT_RESULT, paidLinks: PAID_LINKS_RESULT })
    expect(mReconcile).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1', dryRun: true }))
    expect(mGetConsent).not.toHaveBeenCalled()
    expect(mRelink).not.toHaveBeenCalled()
    expect(mRefresh).not.toHaveBeenCalled()
  })

  it('with consentId validates the consent, runs all four passes and returns their counts', async () => {
    const res = await handler(reconcileRequest({ consentId: 'consent-1', dryRun: true }), buildCtx())
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(res)

    expect(status).toBe(200)
    expect(body).toEqual({
      success: true,
      dryRun: true,
      result: PAYMENT_RESULT,
      registrationLinks: LINK_RESULT,
      paymentRefresh: REFRESH_RESULT,
      paidLinks: PAID_LINKS_RESULT,
    })
    expect(mGetConsent).toHaveBeenCalledWith('consent-1', 'company-1')
    expect(mRelink).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', consentId: 'consent-1', dryRun: true }))
    expect(mRefresh).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', consentId: 'consent-1', dryRun: true }))
  })

  it('refreshes payment state before a registration link makes the row ineligible, in dry run and apply', async () => {
    for (const dryRun of [true, false]) {
      let registrationLinked = false
      let paymentRefreshed = false
      mRefresh.mockImplementation(async () => {
        const updated = registrationLinked ? 0 : 1
        if (!dryRun && updated) paymentRefreshed = true
        return { ...REFRESH_RESULT, updated, dryRun }
      })
      mRelink.mockImplementation(async () => {
        if (!dryRun) registrationLinked = true
        return LINK_RESULT
      })

      const res = await handler(reconcileRequest({ consentId: 'consent-1', dryRun }), buildCtx())
      const { body } = await parseJsonResponse<{ paymentRefresh: { updated: number } }>(res)
      expect(body.paymentRefresh.updated).toBe(1)
      expect(paymentRefreshed).toBe(!dryRun)
      expect(registrationLinked).toBe(!dryRun)
    }
  })

  it('ties the paid invoices last, so a registration this run links is not a second verifikat', async () => {
    const order: string[] = []
    mRelink.mockImplementation(async () => { order.push('relink'); return LINK_RESULT })
    mPaidLinks.mockImplementation(async () => { order.push('paid'); return PAID_LINKS_RESULT })
    for (const dryRun of [true, false]) {
      await handler(reconcileRequest({ consentId: 'consent-1', dryRun }), buildCtx())
      expect(mPaidLinks).toHaveBeenLastCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1', dryRun }))
    }
    expect(order).toEqual(['relink', 'paid', 'relink', 'paid'])
  })

  it.each([[undefined], ['consent-1']])('keeps the other results when the paid invoices cannot be read (consent %s)', async (consentId) => {
    mPaidLinks.mockRejectedValue(new Error('statement timeout at 10.0.0.1'))
    const res = await handler(reconcileRequest({ ...(consentId ? { consentId } : {}) }), buildCtx())
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(res)
    expect(status).toBe(200)
    expect(body).toMatchObject({ success: true, result: PAYMENT_RESULT, paidLinksError: { code: 'PROVIDER_MIGRATE_FAILED' } })
    expect(body).not.toHaveProperty('paidLinks')
    expect(JSON.stringify(body)).not.toContain('10.0.0.1')
  })

  it('does not also refresh an invoice whose payment voucher the dry run already plans to link', async () => {
    mReconcile.mockResolvedValue({ ...PAYMENT_RESULT, links: [{ supplier_invoice_id: 'si-paid' }] })
    await handler(reconcileRequest({ consentId: 'consent-1', dryRun: true }), buildCtx())
    expect(mRefresh).toHaveBeenCalledWith(expect.objectContaining({ excludeInvoiceIds: ['si-paid'] }))
  })

  it('answers 404 PROVIDER_CONSENT_NOT_FOUND for a foreign or unknown consent, before any write', async () => {
    mGetConsent.mockRejectedValue(new ConsentNotFoundError())

    const res = await handler(reconcileRequest({ consentId: 'consent-x' }), buildCtx())
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(404)
    expect(body.error.code).toBe('PROVIDER_CONSENT_NOT_FOUND')
    expect(mReconcile).not.toHaveBeenCalled()
    expect(mRelink).not.toHaveBeenCalled()
    expect(mRefresh).not.toHaveBeenCalled()
  })

  it('keeps the persisted payment result when the relink itself fails, and names the failure', async () => {
    mRelink.mockRejectedValue({ status: 404, message: 'Consent not found' })

    const res = await handler(reconcileRequest({ consentId: 'consent-1' }), buildCtx())
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(res)

    expect(status).toBe(200)
    expect(body).toEqual({
      success: true,
      dryRun: false,
      result: PAYMENT_RESULT,
      registrationLinks: null,
      registrationLinksError: { code: 'PROVIDER_CONSENT_NOT_FOUND' },
      paymentRefresh: REFRESH_RESULT,
      paidLinks: PAID_LINKS_RESULT,
    })
  })

  it('classifies an unknown relink error as PROVIDER_MIGRATE_FAILED without leaking its message', async () => {
    mRelink.mockRejectedValue(new Error('socket hang up at 10.0.0.1'))

    const res = await handler(reconcileRequest({ consentId: 'consent-1' }), buildCtx())
    const { body } = await parseJsonResponse<{ registrationLinksError: { code: string } }>(res)

    expect(body.registrationLinksError).toEqual({ code: 'PROVIDER_MIGRATE_FAILED' })
    expect(JSON.stringify(body)).not.toContain('10.0.0.1')
  })

  it('leaves registration unlinked when payment refresh fails so the refresh can be retried', async () => {
    mRefresh.mockRejectedValue(new Error('socket hang up at 10.0.0.1'))

    const res = await handler(reconcileRequest({ consentId: 'consent-1' }), buildCtx())
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(res)

    expect(status).toBe(200)
    expect(body).toEqual({
      success: true,
      dryRun: false,
      result: PAYMENT_RESULT,
      registrationLinks: null,
      registrationLinksError: { code: 'PROVIDER_MIGRATE_FAILED' },
      paymentRefresh: null,
      paymentRefreshError: { code: 'PROVIDER_MIGRATE_FAILED' },
      paidLinks: PAID_LINKS_RESULT,
    })
    expect(mRelink).not.toHaveBeenCalled()
    expect(JSON.stringify(body)).not.toContain('10.0.0.1')
  })
})


describe('Bokio supplier completion opt-in', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mGetConsent.mockResolvedValue({ id: 'consent-1', status: 1, provider: 'bokio' })
  })
  it('rejects a consent from another provider', async () => {
    mGetConsent.mockResolvedValue({ id: 'consent-1', status: 1, provider: 'fortnox' })
    expect((await handler(reconcileRequest({ completeBokioSupplierInvoices: true, consentId: 'consent-1' }), buildCtx())).status).toBe(400)
    expect(completeBokioSupplierInvoices).not.toHaveBeenCalled()
  })
  it('requires a consent and validates the flag before work', async () => {
    expect((await handler(reconcileRequest({ completeBokioSupplierInvoices: true }), buildCtx())).status).toBe(400)
    expect((await handler(reconcileRequest({ consentId: 'consent-1', completeBokioSupplierInvoices: 'yes' }), buildCtx())).status).toBe(400)
  })
  it('defaults to preview and does not enroll historical repair', async () => {
    vi.mocked(completeBokioSupplierInvoices).mockResolvedValue({ dryRun: true } as never)
    const response = await handler(reconcileRequest({ consentId: 'consent-1', completeBokioSupplierInvoices: true }), buildCtx())
    expect(response.status).toBe(200)
    expect(completeBokioSupplierInvoices).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: true, start: false }))
  })
  it('enrolls only an explicit live request', async () => {
    const response = await handler(reconcileRequest({ consentId: 'consent-1', completeBokioSupplierInvoices: true, dryRun: false }), buildCtx())
    expect(response.status).toBe(200)
    expect(completeBokioSupplierInvoices).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: false, start: true }))
  })
})
