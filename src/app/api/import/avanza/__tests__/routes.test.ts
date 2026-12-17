import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const auth = vi.fn()
const write = vi.fn()
const browser = vi.fn()
const orgCheck = vi.fn()
vi.mock('@/lib/bank-browser/start-checks', () => ({ bankSessionOrganizationNumber: (...args: unknown[]) => orgCheck(...args) }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => auth(...args) }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => write(...args),
}))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserConfigured: () => true,
  bankBrowserOriginAllowed: (request: Request) => request.headers.get('origin') === 'https://accounted-dev.example.test',
  bankBrowserRequest: (...args: unknown[]) => browser(...args),
}))
import { GET as available, POST as start } from '../route'

const origin = 'https://accounted-dev.example.test'
const request = (method = 'GET', requestOrigin = origin, body?: unknown) => new Request(`${origin}/api/import/avanza`, {
  method, headers: { Origin: requestOrigin, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const params = () => ({ params: Promise.resolve({}) }) as never
const depa = { id: 'acct-1', name: 'Avanza depå', ledger_account: '1940', account_number: '3100456', bank_name: 'Avanza Bank', enabled: true, kind: 'bank', bank_connection_id: null }
const second = { ...depa, id: '11111111-1111-4111-8111-111111111111', name: 'Avanza ISK', ledger_account: '1941', account_number: '9988776' }

beforeEach(() => {
  vi.clearAllMocks(); reset()
  vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  write.mockResolvedValue({ ok: true })
  browser.mockImplementation(() => Promise.resolve(Response.json({ id: 'x' }, { status: 201 })))
})

describe('Avanza browser routes', () => {
  it('starts an Avanza session with the company depå number only', async () => {
    orgCheck.mockResolvedValueOnce('5560001234')
    enqueue({ data: [depa], error: null })
    enqueue({ data: null, error: null })
    expect((await start(request('POST'), params())).status).toBe(201)
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST',
      { organizationNumber: '5560001234', bank: 'avanza', accountNumber: '3100456' })
  })
  it('asks only for rows from the day before the newest one on the depå', async () => {
    orgCheck.mockResolvedValueOnce('5560001234')
    enqueue({ data: [depa], error: null })
    enqueue({ data: { date: '2026-11-30' }, error: null })
    await start(request('POST'), params())
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST',
      { organizationNumber: '5560001234', bank: 'avanza', accountNumber: '3100456', fromDate: '2026-11-29' })
  })
  it('requires exactly one Avanza bank account with an account number', async () => {
    orgCheck.mockResolvedValueOnce('5560001234')
    enqueue({ data: [], error: null })
    const response = await start(request('POST'), params())
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'AVANZA_ACCOUNT_REQUIRED' })
    expect(browser).not.toHaveBeenCalled()
  })
  it('refuses a foreign origin before creating a bank session', async () => {
    expect((await start(request('POST', 'https://evil.test'), params())).status).toBe(403)
    expect(browser).not.toHaveBeenCalled()
  })
  it('reports availability and a missing depå account', async () => {
    enqueue({ data: [], error: null })
    expect(await (await available(request(), params())).json()).toEqual({ enabled: true, accounts: [], error: 'AVANZA_ACCOUNT_REQUIRED' })
  })
  it('with several depåer starts only the chosen one and asks when none is chosen', async () => {
    orgCheck.mockResolvedValueOnce('5560001234')
    enqueue({ data: [depa, second], error: null })
    const ask = await start(request('POST'), params())
    expect(ask.status).toBe(400)
    expect(await ask.json()).toEqual({ error: 'ACCOUNT_CHOICE_REQUIRED' })
    orgCheck.mockResolvedValueOnce('5560001234')
    enqueue({ data: [depa, second], error: null })
    enqueue({ data: null, error: null })
    expect((await start(request('POST', origin, { cash_account_id: second.id }), params())).status).toBe(201)
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST',
      { organizationNumber: '5560001234', bank: 'avanza', accountNumber: '9988776' })
  })
  it('lists the depåer for the picker', async () => {
    enqueue({ data: [depa, second], error: null })
    expect(await (await available(request(), params())).json()).toEqual({ enabled: true, accounts: [{ id: 'acct-1', name: 'Avanza depå', number: '3100456' }, { id: second.id, name: 'Avanza ISK', number: '9988776' }] })
  })
})
