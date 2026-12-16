/**
 * gnubok_categorize_transaction: the account_override parameter.
 *
 * Custom accounts (e.g. VMB accounts like 4020) are outside the fixed
 * category → account maps, so account_override is the ONLY path by which the
 * MCP categorize surface can book on them. These tests pin:
 *   - staging-time validation (unknown / inactive / malformed / private),
 *   - the override landing in both the staged params (for the commit
 *     executor) and the preview (for the approver),
 * Companion suites:
 *   - lib/bookkeeping/__tests__/account-override.test.ts (the shared helper)
 *   - lib/transactions/__tests__/categorize-core.override.test.ts (commit path)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// The filed-momsperiod note (lib/pending-operations/filed-vat-note.ts) reads
// the filing record at staging: none here, so the stubbed reads stay the
// tool's own. Its own tests and staging-approval-path.test.ts pin it.
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({
  stagedFiledVatNote: async () => null,
}))
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const mockDetectDup = vi.fn()
vi.mock('@/lib/transactions/booking-duplicate-detection', () => ({
  detectBookingDuplicate: (...args: unknown[]) => mockDetectDup(...args),
}))

// The booking service's chart pre-validation and period-lock pre-check have
// their own tests; complete and open here.
vi.mock('@/lib/bookkeeping/account-validation', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn().mockResolvedValue({ locked: false }),
}))

import { isStagingTool, tools } from '../server'
import { toolCallableVia } from '../tool-reach'
import { toToolError } from '../tool-result'

const categorize = tools.find((t) => t.name === 'gnubok_categorize_transaction')!

const TX_ID = '00000000-0000-4000-8000-0000000000bb'

/** `transactions` row for the booking service's read. Synthetic. */
const coreTxRow = (over: Record<string, unknown> = {}) => ({
  id: TX_ID,
  date: '2026-07-10',
  amount: -479,
  currency: 'SEK',
  amount_sek: -479,
  exchange_rate: 1,
  description: 'SECOND HAND BUTIK',
  merchant_name: null,
  cash_account_id: null,
  document_id: null,
  journal_entry_id: null,
  is_business: true,
  ...over,
})

const settingsRow = { entity_type: 'aktiebolag', fiscal_year_start_month: 1 }

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mockDetectDup.mockResolvedValue(null)
})

describe('gnubok_categorize_transaction: account_override', () => {
  it('declares account_override in the input schema with a 4-digit pattern', () => {
    const schema = categorize.inputSchema as {
      properties: { account_override?: { type: string; pattern?: string } }
      required?: string[]
    }
    expect(schema.properties.account_override).toBeDefined()
    expect(schema.properties.account_override?.type).toBe('string')
    expect(schema.properties.account_override?.pattern).toBe('^\\d{4}$')
    expect(schema.required ?? []).not.toContain('account_override')
  })

  it('rejects a malformed override before any DB work', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      categorize.execute(
        { transaction_id: TX_ID, category: 'expense_other', account_override: '40a0' },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/4 digits/)
  })

  it('rejects at staging when the override account is not in the chart (TX_CATEGORIZE_INVALID_ACCOUNT, as v1)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: coreTxRow() }) // core: transactions
    enqueue({ data: [] }) // the gate: no posted verifikat booked from the row (#203)
    enqueue({ data: settingsRow }) // core: company_settings
    enqueue({ data: [] }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: null }) // applyAccountOverride: chart_of_accounts miss

    await expect(
      categorize.execute(
        { transaction_id: TX_ID, category: 'expense_other', account_override: '4020' },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'TX_CATEGORIZE_INVALID_ACCOUNT', message: expect.stringMatching(/finns inte i kontoplanen/) })
  })

  // A standard BAS number the chart lacks: agents answered "create it or pick
  // another account" booked on an account that happened to be active.
  it('names the one step that adds a BAS account the chart lacks, and says to keep the account', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: coreTxRow() })
    enqueue({ data: [] }) // the gate: no posted verifikat booked from the row (#203)
    enqueue({ data: settingsRow })
    enqueue({ data: [] }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: null }) // applyAccountOverride: chart_of_accounts miss

    const refused = await categorize
      .execute({ transaction_id: TX_ID, category: 'expense_other', account_override: '6310' }, 'company-1', 'user-1', supabase as never)
      .catch((err: unknown) => err)
    const { error } = toToolError(refused)
    expect(error).toMatchObject({
      code: 'TX_CATEGORIZE_INVALID_ACCOUNT',
      details: { accountNumber: '6310' },
      remediation: { tool: 'gnubok_activate_accounts', args: { account_numbers: ['6310'] } },
    })
    expect(error.message_en).toContain('Do not pick another account because this one is missing.')
    expect(error.message_sv).toContain('Konto 6310 finns inte i kontoplanen än')
    expect(JSON.stringify(error)).not.toContain('gnubok_create_account')
    // The text sends a client that sees tools/list only through the bridge that carries the tool.
    const activate = tools.find((t) => t.name === 'gnubok_activate_accounts')!
    expect(toolCallableVia(activate, { listed: false, stages: isStagingTool(activate) })).toBe('stage_tool')
    expect(error.remediation?.description).toContain('gnubok_stage_tool({ tool: "gnubok_activate_accounts", arguments: { account_numbers: ["6310"] } })')
  })

  it('rejects at staging when the override account is inactive', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: coreTxRow() })
    enqueue({ data: [] }) // the gate: no posted verifikat booked from the row (#203)
    enqueue({ data: settingsRow })
    enqueue({ data: [] }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { account_number: '4020', account_class: 4, is_active: false } })

    await expect(
      categorize.execute(
        { transaction_id: TX_ID, category: 'expense_other', account_override: '4020' },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/inaktivt/)
  })

  it('rejects account_override combined with category "private"', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: coreTxRow() })
    enqueue({ data: [] }) // the gate: no posted verifikat booked from the row (#203)
    enqueue({ data: settingsRow })
    enqueue({ data: [] }) // resolveSettlementAccount: no enabled cash accounts -> 1930

    await expect(
      categorize.execute(
        { transaction_id: TX_ID, category: 'private', account_override: '4020' },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/private/)
  })

  it('stages with the override in params AND preview when the account is active', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: coreTxRow() }) // core: transactions
    enqueue({ data: [] }) // the gate: no posted verifikat booked from the row (#203)
    enqueue({ data: settingsRow }) // core: company_settings
    enqueue({ data: [] }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { account_number: '4020', account_class: 4, is_active: true } }) // override chart hit
    enqueue({ data: null }) // resolvePeriodStatusForDate: company_settings
    enqueue({ data: null }) // resolvePeriodStatusForDate: fiscal_periods
    enqueue({ data: [], error: null }) // open operations on these rows: none (crm#1264)
    enqueue({ data: { id: 'op-override-1' } }) // pending_operations insert

    const result = (await categorize.execute(
      {
        transaction_id: TX_ID,
        category: 'expense_other',
        vat_treatment: 'exempt',
        account_override: '4020',
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )) as { staged: boolean; operation_id?: string; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    expect(result.operation_id).toBe('op-override-1')
    // The preview must show the account that will actually be posted, not the
    // category default (6991 for expense_other).
    expect(result.preview.debit_account).toBe('4020')
    expect(result.preview.account_override).toBe('4020')

    // The staged params must carry the override so the commit executor books
    // on it after approval.
    const insertArgs = findCall('pending_operations', 'insert')
    expect(insertArgs).toBeDefined()
    const payload = (insertArgs as unknown[])[0] as { params?: { account_override?: string | null } }
    expect(payload.params?.account_override).toBe('4020')
  })

  // An own transfer booked from the SEK row onto another cash account's ledger
  // (the production shape, 2026-11): on a USD account the line is kronor
  // only, so the account cannot be reconciled in USD until its own row is
  // linked. guardCounterLegs reads the cash accounts already; nothing else is read.
  async function stageTransfer(ledger: string, currency: string, amount: number) {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: coreTxRow({ amount, amount_sek: amount, description: 'Overforing' }) }) // core: transactions
    enqueue({ data: [] }) // the gate: no posted verifikat booked from the row (#203)
    enqueue({ data: settingsRow }) // core: company_settings
    enqueue({ data: [] }) // resolveSettlementAccount: no enabled cash accounts -> 1930
    enqueue({ data: { account_number: ledger, account_class: 1, is_active: true } }) // override chart hit
    enqueue({ data: [{ id: 'cash-other', ledger_account: ledger, currency, enabled: true, bank_connection_id: null }] }) // guardCounterLegs: the topology
    enqueue({ data: null }) // resolvePeriodStatusForDate: company_settings
    enqueue({ data: null }) // resolvePeriodStatusForDate: fiscal_periods
    enqueue({ data: [], error: null }) // open operations on these rows: none (crm#1264)
    enqueue({ data: { id: 'op-transfer' } }) // pending_operations insert

    const result = (await categorize.execute(
      { transaction_id: TX_ID, category: 'income_other', vat_treatment: 'exempt', account_override: ledger },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )) as { staged: boolean; message: string; preview: Record<string, unknown> }
    const insert = (findCall('pending_operations', 'insert') as unknown[])[0] as { preview_data?: { compliance_warning?: string } }
    return { result, warning: insert.preview_data?.compliance_warning }
  }

  it('tells the approver and the agent to link the USD row when the override is a USD cash account', async () => {
    const { result, warning } = await stageTransfer('1982', 'USD', 47250)
    expect(result.staged).toBe(true)
    expect(result.preview.credit_account).toBe('1982')
    expect(warning).toMatch(/Konto 1982 förs i USD, men raden på kontot bokförs bara i kronor/)
    expect(result.message).toMatch(/WARNING: .*Koppla kontots egen transaktion i USD till verifikatet/)
  })

  it('says nothing when the override is a SEK cash account', async () => {
    const { result, warning } = await stageTransfer('1931', 'SEK', 1000)
    expect(result.staged).toBe(true)
    expect(warning).toBeUndefined()
    expect(result.message).not.toMatch(/WARNING/)
  })
})
