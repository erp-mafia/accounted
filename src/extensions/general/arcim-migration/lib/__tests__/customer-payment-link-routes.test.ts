import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionContext } from '@/lib/extensions/types'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { attachMigratedCustomerPayments, isProviderImportRunning } = vi.hoisted(() => ({
  attachMigratedCustomerPayments: vi.fn(),
  isProviderImportRunning: vi.fn(),
}))
vi.mock('@/lib/invoices/attach-migrated-customer-payments', () => ({ attachMigratedCustomerPayments }))
vi.mock('../deduction-backfill', () => ({ isProviderImportRunning }))

import { customerPaymentLinkRoutes } from '../customer-payment-link-routes'

const route = (method: string) => customerPaymentLinkRoutes.find((r) => r.method === method)!
const call = (method: string, ctx: ExtensionContext) =>
  (route(method).handler as (request: Request, ctx: ExtensionContext) => Promise<Response>)(
    new Request('https://example.test/customer-payment-links', { method }), ctx)

function context(role: string | null = 'owner') {
  const mock = createQueuedMockSupabase()
  mock.enqueue({ data: role ? { role } : null }) // company_members (requireWritePermission)
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const ctx = { supabase: mock.supabase, companyId: 'company', userId: 'user', log } as unknown as ExtensionContext
  return { ctx, log }
}

const RESULT = { scanned: 9, attached: 7, unmatched: 1, failed: 1, documents: 3, links: [] }

beforeEach(() => {
  vi.resetAllMocks()
  eventBus.clear()
  isProviderImportRunning.mockResolvedValue(false)
  attachMigratedCustomerPayments.mockResolvedValue(RESULT)
})

describe('GET /customer-payment-links', () => {
  it('declares the write gate for the dispatcher: the count is heavy, and only a writer is offered it', () => {
    expect((route('GET') as { requireWrite?: boolean }).requireWrite).toBe(true)
  })

  it('answers how many can be linked, writing nothing', async () => {
    const { ctx } = context()
    const response = await call('GET', ctx)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await parseJsonResponse(response)).toMatchObject({ status: 200, body: { data: { linkable: 7 } } })
    expect(attachMigratedCustomerPayments).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ companyId: 'company', userId: 'user', dryRun: true }))
  })

  it('offers nothing while an import is running', async () => {
    isProviderImportRunning.mockResolvedValue(true)
    expect(await parseJsonResponse(await call('GET', context().ctx))).toMatchObject({ status: 200, body: { data: { linkable: 0 } } })
    expect(attachMigratedCustomerPayments).not.toHaveBeenCalled()
  })

  it('answers a failed read with a structured error', async () => {
    attachMigratedCustomerPayments.mockRejectedValue(new Error('statement timeout'))
    const { ctx, log } = context()
    expect(await parseJsonResponse(await call('GET', ctx))).toMatchObject({
      status: 500, body: { error: { code: 'CUSTOMER_PAYMENT_LINKS_FAILED' } } })
    expect(log.error).toHaveBeenCalled()
  })
})

describe('POST /customer-payment-links', () => {
  it('declares the write gate for the dispatcher', () => {
    expect((route('POST') as { requireWrite?: boolean }).requireWrite).toBe(true)
  })

  it.each(['viewer', null])('refuses a caller without write access (%s) before running', async (role) => {
    expect((await call('POST', context(role).ctx)).status).toBe(403)
    expect(attachMigratedCustomerPayments).not.toHaveBeenCalled()
  })

  it('links the whole company and answers the counts', async () => {
    expect(await parseJsonResponse(await call('POST', context().ctx))).toMatchObject({
      status: 200, body: { data: { linked: 7, failed: 1, documents: 3 } } })
    const [options] = attachMigratedCustomerPayments.mock.calls[0]
    expect(options).toMatchObject({ companyId: 'company', userId: 'user' })
    expect(options.dryRun).toBeUndefined()
  })

  it('waits for an import that is running', async () => {
    isProviderImportRunning.mockResolvedValue(true)
    expect(await parseJsonResponse(await call('POST', context().ctx))).toMatchObject({
      status: 409, body: { error: { code: 'CUSTOMER_PAYMENT_LINKS_IMPORT_RUNNING' } } })
    expect(attachMigratedCustomerPayments).not.toHaveBeenCalled()
  })

  it('answers a failed run with a structured error', async () => {
    attachMigratedCustomerPayments.mockRejectedValue(new Error('statement timeout'))
    expect(await parseJsonResponse(await call('POST', context().ctx))).toMatchObject({
      status: 500, body: { error: { code: 'CUSTOMER_PAYMENT_LINKS_FAILED' } } })
  })
})
