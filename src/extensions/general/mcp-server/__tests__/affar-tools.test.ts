/**
 * gnubok_get_affar_context: one affär's context bundle (lib/operations/
 * affar-context-load.ts, tested on its own) as a search-only MCP read. Here:
 * the arguments, the not-found answers, the text beside the bundle, and the
 * scopes: transactions:read to call it, pending_operations:read for the
 * refusals, both through the dispatcher.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { eventBus } from '@/lib/events/bus'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const TX = '22222222-2222-4222-8222-222222222222'
const ITEM = '33333333-3333-4333-8333-333333333333'

vi.mock('@/lib/operations/affar-context-load', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/operations/affar-context-load')>()),
  loadAffarContext: vi.fn(),
}))
vi.mock('@/lib/modules/capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/capabilities')>()),
  loadCompanyCapabilities: vi.fn(),
  capabilitySurface: vi.fn(),
}))

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(() => ({
      from: vi.fn((table: string) => {
        if (table === 'company_members') {
          const chain: Record<string, ReturnType<typeof vi.fn>> = {}
          for (const method of ['select', 'eq', 'is']) chain[method] = vi.fn(() => chain)
          chain.maybeSingle = vi.fn().mockResolvedValue({ data: { company_id: COMPANY_ID, role: 'owner' }, error: null })
          return chain
        }
        const chain: Record<string, ReturnType<typeof vi.fn>> = {}
        for (const method of ['select', 'eq', 'is', 'not', 'in']) chain[method] = vi.fn(() => chain)
        chain.order = vi.fn().mockResolvedValue({ data: [], error: null })
        chain.range = vi.fn().mockResolvedValue({ data: [], error: null })
        chain.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
        return chain
      }),
    })),
  }
})

import { validateApiKey, TOOL_SCOPE_MAP, type ApiKeyScope } from '@/lib/auth/api-keys'
import { loadAffarContext } from '@/lib/operations/affar-context-load'
import { capabilitySurface, loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { completeAffarContext, type AffarContext } from '@/lib/operations/affar-context'
import { handleMcpRequest, tools } from '../server'
import { moduleForTool } from '../tool-modules'

const tool = tools.find((t) => t.name === 'gnubok_get_affar_context')!
const supabase = {} as SupabaseClient

function context(): AffarContext {
  return completeAffarContext({
    anchor: { transaction_id: TX },
    date: '2026-11-03',
    counterparty: 'Clas Ohlson',
    transaction_id: TX,
    inbox_item_ids: [],
    evidence: {
      status: 'ok',
      bank_row: {
        transaction_id: TX,
        date: '2026-11-03',
        amount: -1250,
        currency: 'SEK',
        amount_sek: -1250,
        exchange_rate: null,
        bank_text: 'KORTKÖP CLAS OHLSON',
        description: 'Clas Ohlson',
        merchant_name: 'Clas Ohlson',
        reference: null,
        counterparty_account: null,
        cash_account_id: null,
        is_ignored: false,
        is_business: null,
      },
      documents: [],
    },
    company: { status: 'unavailable' },
    period: { status: 'ok', fiscal_year: null, verdict: null },
    how_you_book: { status: 'ok', as_last_time: null, earlier: [] },
    saved_facts: { status: 'ok', saved_account: null, facts: [] },
    why: { status: 'ok', questions: [] },
    left_out: [],
    state: {
      status: 'ok',
      booked: false,
      set_aside: null,
      undecided: [],
      left_out: [],
      verifikat: [],
      linked_documents: 0,
      own_transfer: null,
      supplier_invoice: null,
      customer_invoice: null,
      inkorg: null,
      to_book: { transaction_id: TX, underlag: 'missing', suggestion: null, door: 'screen' },
    },
  })
}

const execute = (args: Record<string, unknown>) =>
  tool.execute(args, COMPANY_ID, 'user-1', supabase) as Promise<Record<string, unknown>>

function useKey(scopes: ApiKeyScope[]) {
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    scopes,
    apiKeyId: 'key-1',
    apiKeyName: 'Test Key',
  } as Awaited<ReturnType<typeof validateApiKey>>)
}

async function callTool(name: string, args: Record<string, unknown>) {
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  )
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
  return { isError: body.result?.isError === true, text: body.result?.content?.[0]?.text ?? '' }
}

const ALL_BUT_REFUSALS = {
  inbox: true,
  company: true,
  periods: true,
  expenseClaims: true,
  payroll: true,
  facts: true,
  questions: true,
  supplierInvoices: true,
  customerInvoices: true,
  refusals: false,
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.mocked(loadAffarContext).mockResolvedValue(context())
  vi.mocked(loadCompanyCapabilities).mockResolvedValue(null)
  vi.mocked(capabilitySurface).mockReturnValue({ hidden: [], notForLegalForm: [] })
})

describe('gnubok_get_affar_context', () => {
  it('is a search-only read under transactions:read in the transactions module', () => {
    expect(tool.catalogVisibility).toBe('search')
    expect(tool.annotations.readOnlyHint).toBe(true)
    expect(TOOL_SCOPE_MAP.gnubok_get_affar_context).toBe('transactions:read')
    expect(moduleForTool('gnubok_get_affar_context')).toBe('transactions')
  })

  it('takes exactly one of transaction_id and inbox_item_id', async () => {
    await expect(execute({})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(execute({ transaction_id: TX, inbox_item_id: ITEM })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(loadAffarContext).not.toHaveBeenCalled()
  })

  it("answers the registry's not found for an unknown id, another company's or no uuid at all", async () => {
    vi.mocked(loadAffarContext).mockResolvedValue(null)
    await expect(execute({ transaction_id: TX })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(execute({ inbox_item_id: ITEM })).rejects.toMatchObject({ code: 'INBOX_ITEM_NOT_FOUND' })
    expect(loadAffarContext).toHaveBeenCalledWith(supabase, COMPANY_ID, { inboxItemId: ITEM }, { readable: ALL_BUT_REFUSALS })

    vi.mocked(loadAffarContext).mockClear()
    await expect(execute({ transaction_id: 'abc' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(loadAffarContext).not.toHaveBeenCalled()
  })

  it("answers the bundle with its text for the customer's AI", async () => {
    const result = await execute({ transaction_id: TX })
    expect(loadAffarContext).toHaveBeenCalledWith(supabase, COMPANY_ID, { transactionId: TX }, { readable: ALL_BUT_REFUSALS })
    expect(result).toMatchObject({ transaction_id: TX, missing: ['document'], next_step: { kind: 'bank_row', door: 'screen' } })
    expect(result.text).toContain('Saknas: underlag.')
    expect(result.text).toContain('Företaget:\n- Kunde inte läsas just nu.')
  })

  it("reads each part only under the scope its own tool takes, and refusals only for a key that may list proposals", async () => {
    await execute({ transaction_id: TX, __keyScopes: ['transactions:read'] })
    expect(loadAffarContext).toHaveBeenLastCalledWith(supabase, COMPANY_ID, { transactionId: TX }, {
      readable: {
        inbox: true,
        company: false,
        periods: false,
        expenseClaims: false,
        payroll: false,
        facts: false,
        questions: false,
        supplierInvoices: false,
        customerInvoices: false,
        refusals: false,
      },
    })
    await execute({
      transaction_id: TX,
      __keyScopes: ['transactions:read', 'companies:read', 'reports:read', 'payroll:read', 'agent:read', 'suppliers:read', 'invoices:read', 'pending_operations:read'],
    })
    expect(loadAffarContext).toHaveBeenLastCalledWith(supabase, COMPANY_ID, { transactionId: TX }, { readable: { ...ALL_BUT_REFUSALS, refusals: true } })
  })

  it('refuses an inbox item of a company whose package leaves the inbox out, as tools/list leaves out the inbox tools', async () => {
    vi.mocked(loadCompanyCapabilities).mockResolvedValue({} as never)
    vi.mocked(capabilitySurface).mockReturnValue({ hidden: ['inbox', 'spend'], notForLegalForm: [] })
    await expect(execute({ inbox_item_id: ITEM })).rejects.toMatchObject({
      code: 'PACKAGE_OFF',
      remediation: { tool: 'gnubok_enable_package', args: { package_id: 'receipts-and-documents' } },
    })
    expect(loadAffarContext).not.toHaveBeenCalled()
    // A bank row is read, with the inbox's parts left out.
    await execute({ transaction_id: TX })
    expect(loadAffarContext).toHaveBeenCalledWith(supabase, COMPANY_ID, { transactionId: TX }, { readable: { ...ALL_BUT_REFUSALS, inbox: false } })
  })
})

describe('gnubok_get_affar_context through the dispatcher', () => {
  it('is refused to a key without transactions:read', async () => {
    useKey(['documents:read', 'pending_operations:read'])
    const result = await callTool('gnubok_get_affar_context', { transaction_id: TX })
    expect(result.isError).toBe(true)
    expect(result.text).toContain('INSUFFICIENT_SCOPE')
    expect(result.text).toContain('transactions:read')
    expect(loadAffarContext).not.toHaveBeenCalled()
  })

  it("hands the key's scopes in, so each part follows its own scope", async () => {
    useKey(['transactions:read'])
    let result = await callTool('gnubok_get_affar_context', { transaction_id: TX })
    expect(result.isError).toBe(false)
    expect(vi.mocked(loadAffarContext).mock.calls.at(-1)?.[3]).toMatchObject({ readable: { facts: false, refusals: false } })

    useKey(['transactions:read', 'agent:read', 'pending_operations:read'])
    result = await callTool('gnubok_get_affar_context', { transaction_id: TX })
    expect(result.isError).toBe(false)
    expect(vi.mocked(loadAffarContext).mock.calls.at(-1)?.[3]).toMatchObject({ readable: { facts: true, questions: true, refusals: true } })
  })
})
