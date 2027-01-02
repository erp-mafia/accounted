import { beforeEach, describe, expect, it, vi } from 'vitest'
const { statements, auth, write, browser, enabled, apply, prepare, find, log } = vi.hoisted(() => ({ statements: vi.fn(), find: vi.fn(), log: vi.fn(), auth: vi.fn(), write: vi.fn(), browser: vi.fn(), enabled: vi.fn(), apply: vi.fn(), prepare: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: auth }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: write }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: async () => 'company-1' }))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserOriginAllowed: (r: Request) => r.headers.get('origin') === 'https://app.example.test', bankBrowserRequest: browser }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({}) }))
vi.mock('@/lib/payments/northmill/flags', () => ({ northmillPaymentsEnabled: enabled }))
vi.mock('@/lib/company/org-number', () => ({ companyOrgNumber: async () => '5566778899' }))
vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: async () => false }))
vi.mock('@/lib/payments/northmill/sync', async original => ({ ...await original<object>(), applyNorthmillPaymentList: apply, northmillSyncRequest: prepare, bankMadePayment: find }))
vi.mock('@/lib/payments/orders/types', async original => ({ ...await original<object>(), logPaymentOrderEvents: log }))
vi.mock('@/lib/payments/northmill/sync-statements', () => ({ importNorthmillStatements: statements }))
const { details } = vi.hoisted(() => ({ details: vi.fn() }))
vi.mock('@/lib/payments/northmill/sync-details', () => ({ applyNorthmillDetails: details }))
import { POST } from '../route'
import { northmillSyncResource } from '@/lib/payments/northmill/sync-route'
const id = '11111111-1111-4111-8111-111111111111'
const call = (method: string, origin = 'https://app.example.test', body?: unknown) => new Request('https://app.example.test/api', { method, headers: { Origin: origin }, ...(body ? { body: JSON.stringify(body) } : {}) })
const params = (resource?: string, key = id): never => ({ params: Promise.resolve({ id: key, ...(resource ? { resource } : {}) }) }) as never
beforeEach(() => {
  vi.resetAllMocks(); enabled.mockReturnValue(true); auth.mockResolvedValue({ user: { id: 'user-1' }, supabase: {} }); write.mockResolvedValue({ ok: true })
  prepare.mockResolvedValue({ sync: { accounts: [] } })
  browser.mockImplementation(async () => Response.json({ id, state: 'accounts', payments: { requests: [], checked: [] } }))
  apply.mockResolvedValue({ added: 1 })
  details.mockResolvedValue({ counterparties: 0, receipts: 0 })
})
describe('Northmill payment sync routes', () => {
  it('needs login, write permission, our origin and the feature', async () => {
    for (const route of [POST, northmillSyncResource]) {
      auth.mockResolvedValueOnce({ error: Response.json({}, { status: 401 }) }); expect((await route(call('POST'), params())).status).toBe(401)
      write.mockResolvedValueOnce({ ok: false, response: Response.json({}, { status: 403 }) }); expect((await route(call('POST'), params())).status).toBe(403)
      expect((await route(call('POST', 'https://evil.test'), params())).status).toBe(403)
      enabled.mockReturnValueOnce(false); expect((await route(call('POST'), params())).status).toBe(403)
    }
    expect(browser).not.toHaveBeenCalled()
  })
  it('opens the login as the signed-in user with the server-resolved accounts', async () => {
    expect((await POST(call('POST'), params())).status).toBe(200)
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST', { organizationNumber: '5566778899', bank: 'northmill-payment', sync: { accounts: [] } })
    prepare.mockResolvedValueOnce(null); expect((await POST(call('POST'), params())).status).toBe(409)
  })
  it('asks for a cancel only of a payment the bank made and holds', async () => {
    expect((await POST(call('POST', undefined, { cancel_order_id: 'x' }), params())).status).toBe(400)
    expect((await POST(call('POST', undefined, { transactionId: 'x' }), params())).status).toBe(400)
    find.mockResolvedValueOnce(null); expect((await POST(call('POST', undefined, { cancel_order_id: id }), params())).status).toBe(409)
    expect(browser).not.toHaveBeenCalled(); expect(log).not.toHaveBeenCalled()
    const order = { id, status: 'accepted', provider_payment_id: 'tx' }
    find.mockResolvedValueOnce(order); expect((await POST(call('POST', undefined, { cancel_order_id: id }), params())).status).toBe(200)
    expect(find.mock.calls[1].slice(1)).toEqual(['company-1', id])
    expect(prepare.mock.calls[0][3]).toBe(order)
    expect(log.mock.calls[0][1]).toEqual([expect.objectContaining({ event_type: 'cancel_requested', payment_order_id: id, actor_user_id: 'user-1' })])
  })
  it('only reports on GET and writes the bank list on POST', async () => {
    expect(await (await northmillSyncResource(call('GET'), params())).json()).toEqual({ id, state: 'accounts', ready: true })
    expect(apply).not.toHaveBeenCalled()
    browser.mockImplementation(async (...args: unknown[]) => String(args[2]).endsWith('/statements') ? Response.json({ error: 'FILE_NOT_READY' }, { status: 409 }) : Response.json({ id, state: 'accounts', payments: { requests: [], checked: [] } }))
    expect(await (await northmillSyncResource(call('POST'), params())).json()).toEqual({ data: { added: 1 } })
    expect(apply.mock.calls[0][1]).toMatchObject({ companyId: 'company-1', userId: 'user-1' })
    browser.mockResolvedValueOnce(Response.json({ id, state: 'accounts', payments: { requests: [{}] } })); expect((await northmillSyncResource(call('POST'), params())).status).toBe(409)
    browser.mockResolvedValueOnce(Response.json({ id, state: 'login' })); expect((await northmillSyncResource(call('POST'), params())).status).toBe(409)
    expect(apply).toHaveBeenCalledTimes(1)
  })
  it('brings in the rows after the payments, and looks again for payments that seemed gone', async () => {
    statements.mockResolvedValue({ imported: 1, unread: 0, failed: [] })
    apply.mockResolvedValueOnce({ added: 2, missing: 1 }).mockResolvedValueOnce({ added: 0, missing: 0 })
    expect(await (await northmillSyncResource(call('POST'), params())).json()).toEqual({ data: { added: 2, missing: 0, statement: { imported: 1, unread: 0, failed: [] }, documents: { counterparties: 0, receipts: 0 } } })
    expect(apply.mock.invocationCallOrder[0]).toBeLessThan(statements.mock.invocationCallOrder[0])
  })
  it('after the rows, reads the details and asks only for the receipts the rows need', async () => {
    statements.mockResolvedValue({ imported: 1, unread: 0, failed: [] })
    details.mockImplementation(async (_ctx: unknown, report: unknown, fetchReceipts: (asked: unknown[]) => Promise<unknown[]>) => {
      expect(report).toEqual({ from: '2026-10-15', to: '2026-12-14', accounts: [] })
      expect(await fetchReceipts([{ cashAccountId: id, transactionId: id }])).toEqual([{ cashAccountId: id, transactionId: id, pdf: 'x' }])
      return { counterparties: 1, receipts: 1 }
    })
    browser.mockImplementation(async (...args: unknown[]) => {
      const path = String(args[2])
      if (path.endsWith('/details')) return Response.json({ from: '2026-10-15', to: '2026-12-14', accounts: [] })
      if (path.endsWith('/receipts')) { expect(args[3]).toBe('POST'); expect(args[4]).toEqual({ transactions: [{ cashAccountId: id, transactionId: id }] }); return Response.json({ receipts: [{ cashAccountId: id, transactionId: id, pdf: 'x' }] }) }
      return Response.json({ id, state: 'accounts', payments: { requests: [], checked: [] } })
    })
    expect((await (await northmillSyncResource(call('POST'), params())).json()).data.documents).toEqual({ counterparties: 1, receipts: 1 })
    expect(statements.mock.invocationCallOrder[0]).toBeLessThan(details.mock.invocationCallOrder[0])
  })
  it('ends the bank login once the payments and rows are written, and not before', async () => {
    const closed = () => browser.mock.calls.filter(c => c[3] === 'DELETE' && String(c[2]) === `/sessions/${id}`)
    browser.mockResolvedValueOnce(Response.json({ id, state: 'login' }))
    expect((await northmillSyncResource(call('POST'), params())).status).toBe(409)
    expect(closed()).toHaveLength(0)
    statements.mockResolvedValue({ imported: 1, unread: 0, failed: [] })
    expect((await northmillSyncResource(call('POST'), params())).status).toBe(200)
    expect(closed()).toHaveLength(1)
    expect(browser.mock.invocationCallOrder.at(-1)).toBeGreaterThan(statements.mock.invocationCallOrder[0])
  })
  it('refuses an account whose rows are not read', async () => {
    expect((await POST(call('POST', undefined, { cash_account_id: id }), params())).status).toBe(409)
    prepare.mockResolvedValueOnce({ sync: { accounts: [], statements: [{ cashAccountId: id }] } })
    expect((await POST(call('POST', undefined, { cash_account_id: id }), params())).status).toBe(200)
  })
  it('passes on nothing but the screen and the same-device login', async () => {
    expect((await northmillSyncResource(call('GET'), params('payment'))).status).toBe(404)
    expect((await northmillSyncResource(call('GET'), params(undefined, 'x'))).status).toBe(404)
    expect((await northmillSyncResource(call('POST', undefined, { type: 'navigate' }), params('action'))).status).toBe(400)
    expect(browser).not.toHaveBeenCalled()
    expect((await northmillSyncResource(call('POST', undefined, { type: 'same_device' }), params('action'))).status).toBe(200)
  })
})
