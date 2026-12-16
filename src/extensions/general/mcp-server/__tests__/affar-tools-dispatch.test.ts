/**
 * gnubok_get_affar_context through the dispatcher with the real loader: a key
 * that holds transactions:read alone is given nothing the tools that read it
 * guard with another scope. No company settings (companies:read), no fiscal
 * year (reports:read), no claimant of an utlägg (suppliers:read), no salary
 * run (payroll:read). The readers below the loader are stubbed; the loader,
 * the bundle and the dispatcher's scope hand-over are real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createTableMockSupabase } from '@/tests/helpers'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const TX = '22222222-2222-4222-8222-222222222222'
const YEAR_ID = '55555555-5555-4555-8555-555555555555'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/transactions/read-with-vouchers', () => ({ readTransactionWithVouchers: vi.fn() }))
vi.mock('@/lib/transactions/own-transfer', () => ({ loadOwnTransferProposals: vi.fn(async () => new Map()) }))
vi.mock('@/lib/invoices/open-rot-rut-payout-requests', () => ({ loadOpenRotRutPayoutRequests: vi.fn(async () => ({ requests: [], error: null })) }))
vi.mock('@/lib/salary/expense-claim-payout-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/expense-claim-payout-state')>()),
  listExpenseClaimsAwaitingPayout: vi.fn(),
}))
vi.mock('@/lib/transactions/salary-run-payouts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/salary-run-payouts')>()),
  findSalaryRunPayouts: vi.fn(),
}))
vi.mock('@/lib/transactions/migration-coverage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/migration-coverage')>()),
  fetchMigrationCoverageEnd: vi.fn(async () => null),
}))
vi.mock('@/lib/modules/capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/modules/capabilities')>()),
  loadCompanyCapabilities: vi.fn(async () => null),
}))

const tables = {
  company_members: { data: { company_id: COMPANY_ID, role: 'owner' } },
  invoice_inbox_items: { data: [] },
  company_settings: {
    data: { entity_type: 'aktiebolag', accounting_method: 'cash', vat_registered: true, moms_period: 'quarterly', bookkeeping_locked_through: null },
  },
  fiscal_periods: { data: [{ id: YEAR_ID, name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }] },
  fiscal_period_frameworks: { data: { fiscal_period_id: YEAR_ID, framework: 'k2', source: 'election' } },
  transactions: { data: { id: TX, potential_rot_rut_payout_request_id: null } },
  open_bank_rows: { data: [] },
}

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(() => createTableMockSupabase(tables).supabase),
  }
})

import { validateApiKey, type ApiKeyScope } from '@/lib/auth/api-keys'
import { readTransactionWithVouchers, type TransactionWithVouchers } from '@/lib/transactions/read-with-vouchers'
import { listExpenseClaimsAwaitingPayout } from '@/lib/salary/expense-claim-payout-state'
import { findSalaryRunPayouts } from '@/lib/transactions/salary-run-payouts'
import { handleMcpRequest } from '../server'

function useKey(scopes: ApiKeyScope[]) {
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    scopes,
    apiKeyId: 'key-1',
    apiKeyName: 'Test Key',
  } as Awaited<ReturnType<typeof validateApiKey>>)
}

async function callTool(args: Record<string, unknown>) {
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gnubok_get_affar_context', arguments: args } }),
    }),
  )
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
  return { isError: body.result?.isError === true, text: body.result?.content?.[0]?.text ?? '' }
}

const row = {
  transaction_id: TX,
  date: '2026-11-03',
  description: 'Utbetalning',
  original_description: 'UTBETALNING',
  amount: -1250,
  currency: 'SEK',
  amount_sek: -1250,
  exchange_rate: null,
  merchant_name: null,
  reference: null,
  counterparty_account: null,
  counterparty_iban: null,
  cash_account_id: 'cash-1',
  is_ignored: false,
  is_business: null,
  journal_entry_id: null,
  document_id: null,
  invoice_id: null,
  supplier_invoice_id: null,
  potential_invoice_id: null,
  potential_supplier_invoice_id: null,
  potential_journal_entry_id: null,
  booked: false,
  verifikat: [],
  documents: [],
} as unknown as TransactionWithVouchers

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.mocked(readTransactionWithVouchers).mockResolvedValue(row)
  vi.mocked(listExpenseClaimsAwaitingPayout).mockResolvedValue([])
  vi.mocked(findSalaryRunPayouts).mockResolvedValue({ links: new Map(), to_book: new Map(), without_run: new Set() })
})

describe('gnubok_get_affar_context for a key with transactions:read alone', () => {
  it('gives no company settings and no fiscal year', async () => {
    useKey(['transactions:read'])
    const result = await callTool({ transaction_id: TX })
    expect(result.isError).toBe(false)
    for (const field of ['accounting_method', 'moms_period', 'vat_registered', 'accounting_framework', 'legal_form', 'fiscal_period_id', 'period_start', YEAR_ID]) {
      expect(result.text, field).not.toContain(field)
    }
    expect(result.text).toContain('companies:read')
    expect(result.text).toContain('reports:read')
  })

  it("gives no utlägg claimant's name, and the step it decides is unknown", async () => {
    useKey(['transactions:read'])
    vi.mocked(listExpenseClaimsAwaitingPayout).mockResolvedValue([
      { id: 'claim', employee_id: 'emp', claimant_name: 'Anna Andersson', liability_account: '2820', amount_sek: 1250, expense_date: '2026-10-20' },
    ] as unknown as Awaited<ReturnType<typeof listExpenseClaimsAwaitingPayout>>)
    const result = await callTool({ transaction_id: TX })
    expect(result.isError).toBe(false)
    expect(result.text).not.toContain('Anna')
    expect(result.text).toContain('suppliers:read')
    expect(result.text).toContain('"reason": "missing_scope"')
  })

  it('gives no salary run, its id, link or period', async () => {
    useKey(['transactions:read'])
    vi.mocked(findSalaryRunPayouts).mockResolvedValue({
      links: new Map([[TX, { journal_entry_id: 'je-salary-4711', salary_run_id: 'run-4711', voucher: 'L12', entry_date: '2026-11-03', period: '2026-10' }]]),
      to_book: new Map(),
      without_run: new Set(),
    })
    const result = await callTool({ transaction_id: TX })
    expect(result.isError).toBe(false)
    for (const field of ['run-4711', 'je-salary-4711', '/salary/runs', '2026-10']) expect(result.text, field).not.toContain(field)
    expect(result.text).toContain('payroll:read')
  })

  it('gives them all to a key that holds each scope', async () => {
    useKey(['transactions:read', 'companies:read', 'reports:read', 'suppliers:read', 'payroll:read'])
    vi.mocked(listExpenseClaimsAwaitingPayout).mockResolvedValue([
      { id: 'claim', employee_id: 'emp', claimant_name: 'Anna Andersson', liability_account: '2820', amount_sek: 1250, expense_date: '2026-10-20' },
    ] as unknown as Awaited<ReturnType<typeof listExpenseClaimsAwaitingPayout>>)
    const result = await callTool({ transaction_id: TX })
    expect(result.isError).toBe(false)
    for (const field of ['accounting_method', 'fiscal_period_id', 'Anna Andersson']) expect(result.text, field).toContain(field)
  })
})
