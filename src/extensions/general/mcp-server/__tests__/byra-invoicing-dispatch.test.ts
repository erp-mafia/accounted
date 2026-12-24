/**
 * gnubok_invoice_byra_time through the dispatcher: a key that holds
 * invoices:write alone makes no customer card, on a direct call and through
 * the staging bridge alike. The draft writer and the firm lookup are stubbed;
 * the dispatcher's scope hand-over and the operation are real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createTableMockSupabase } from '@/tests/helpers'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/clients/fetch-client-overview')>()),
  getByraMembership: vi.fn(async () => ({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })),
}))
vi.mock('@/lib/byra/time/invoicing/load', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/byra/time/invoicing/load')>()),
  invoicingScope: vi.fn(async () => ({ ok: true, data: { companyId: COMPANY_ID } })),
}))
vi.mock('@/lib/byra/time/invoicing/create', () => ({ createTimeInvoices: vi.fn() }))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  extractBearerToken: vi.fn().mockReturnValue('test-token'),
  validateApiKey: vi.fn(),
  createServiceClientNoCookies: vi.fn(() => createTableMockSupabase({ company_members: { data: { company_id: COMPANY_ID, role: 'owner' } } }).supabase),
}))

import { validateApiKey, type ApiKeyScope } from '@/lib/auth/api-keys'
import { createTimeInvoices } from '@/lib/byra/time/invoicing/create'
import { byraInvoicingCreateInvoices } from '@/lib/operations/byra-invoicing'
import { createLogger } from '@/lib/logger'
import { handleMcpRequest } from '../server'

const ARGS = { through: '2026-11-30', clients: [{ client_name: 'Alfa AB' }], dry_run: true }
const mayCreate = () => vi.mocked(createTimeInvoices).mock.calls.map(([, , options]) => options.mayCreateCustomer)

async function call(scopes: ApiKeyScope[], name: string, args: Record<string, unknown>) {
  vi.mocked(validateApiKey).mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes, apiKeyId: 'key-1', apiKeyName: 'Test Key' } as Awaited<ReturnType<typeof validateApiKey>>)
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  )
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
  expect(body.result?.isError, body.result?.content?.[0]?.text).not.toBe(true)
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.mocked(createTimeInvoices).mockResolvedValue({
    clients: [{ company_id: null, client_name: 'Alfa AB', status: 'would_create', invoice_id: null, customer_id: null, customer_name: 'Alfa AB', customer_created: true, hours: 1, amount: 900, lines: [], refusal: null }],
  })
})

describe('gnubok_invoice_byra_time and the customer card', () => {
  it.each([
    ['a direct call', 'gnubok_invoice_byra_time', ARGS],
    ['the staging bridge', 'gnubok_stage_tool', { tool: 'gnubok_invoice_byra_time', arguments: ARGS }],
  ])('takes customers:write as well, on %s', async (_, name, args) => {
    await call(['invoices:write'], name, args)
    await call(['invoices:write', 'customers:write'], name, args)
    expect(mayCreate()).toEqual([false, true])
  })

  it('is made by an approval, and never by a door that says nothing of the caller', async () => {
    const ctx = { supabase: {} as never, companyId: COMPANY_ID, userId: 'user-1', log: createLogger('test/byra-invoicing-dispatch') }
    const input = byraInvoicingCreateInvoices.input.parse({ through: ARGS.through, clients: ARGS.clients })
    await byraInvoicingCreateInvoices.run(ctx, input, { dryRun: true })
    await byraInvoicingCreateInvoices.run({ ...ctx, pendingOperationId: 'op-1' }, input, { dryRun: false })
    expect(mayCreate()).toEqual([false, true])
  })
})
