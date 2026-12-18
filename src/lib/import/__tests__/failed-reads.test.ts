/**
 * A read that fails for a moment answers `{ data: null, error }`. On these
 * import paths that answer decided whether books are written, so a failed
 * read must stop (or, after a write, take the cautious branch) instead of
 * reading as "there is nothing".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const ingestTransactions = vi.fn()
vi.mock('@/lib/transactions/ingest', () => ({ ingestTransactions: (...a: unknown[]) => ingestTransactions(...a) }))
vi.mock('@/lib/bookkeeping/imported-entries', () => ({ mailedFileSyncOverlap: vi.fn(async () => false) }))
vi.mock('@/lib/import/opening-balance/existing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/opening-balance/existing')>()),
  findExistingOpeningBalance: vi.fn(async () => null),
}))

import { importBankFile } from '@/lib/import/bank-file/import-file'
import { importSkattekontoFile } from '@/lib/import/skattekonto-file/import-file'
import { setOpeningBalances } from '@/lib/import/opening-balance/service'

const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), child() { return this } }
const ctx = (supabase: unknown) => ({ supabase: supabase as SupabaseClient, companyId: 'c1', userId: 'u1', log }) as never

beforeEach(() => {
  vi.clearAllMocks()
})

describe('importSkattekontoFile', () => {
  it('stops when the earlier import of the file cannot be read, instead of importing it as new', async () => {
    const { supabase } = createTableMockSupabase({
      skattekonto_file_imports: { data: null, error: TIMEOUT },
    })
    const text = [
      '"Testbolaget AB";"556677-8899";""',
      '"";"Ingående saldo 2026-05-03";"-500"',
      '"2026-06-06";"Kostnadsränta";"-10"',
      '"";"Utgående saldo 2026-08-01";"-510"',
    ].join('\r\n')
    const result = await importSkattekontoFile(
      ctx(supabase),
      { filename: 'skattekonto.csv', content_base64: Buffer.from(text).toString('base64') } as never,
      { dryRun: true },
    )
    expect(result).toMatchObject({ ok: false, code: 'SKATTEKONTO_FILE_PARSE_FAILED' })
  })
})

describe('importBankFile', () => {
  it('counts an unreadable SIE import as an overlap, so no row is auto-categorized', async () => {
    const { supabase } = createTableMockSupabase({
      bank_file_imports: { data: { id: 'imp-1' } },
      sie_imports: { data: null, error: TIMEOUT },
    })
    ingestTransactions.mockRejectedValue(new Error('stop after the options are seen'))
    await importBankFile(ctx(supabase), {
      transactions: [{ date: '2026-05-05', description: 'Kaffe', amount: -50, currency: 'SEK' }],
      format: 'generic_csv',
      filename: 'bank.csv',
      fileHash: 'hash-1',
      settlementAccount: '1930',
      arrival: { fetchedBy: { kind: 'user', userId: 'u1' }, via: 'app' },
    } as never)
    expect(ingestTransactions).toHaveBeenCalledTimes(1)
    expect(ingestTransactions.mock.calls[0][4]).toMatchObject({ skipAutoCategorization: true })
  })
})

describe('setOpeningBalances', () => {
  it('stops when the company lock date cannot be read, instead of treating the year as open', async () => {
    const { supabase } = createTableMockSupabase({
      fiscal_periods: {
        data: { id: 'fp-1', period_start: '2026-01-01', is_closed: false, locked_at: null, opening_balances_set: false, opening_balance_entry_id: null },
      },
      company_settings: { data: null, error: TIMEOUT },
    })
    const result = await setOpeningBalances(
      ctx(supabase),
      {
        fiscal_period_id: 'fp-1',
        lines: [
          { account_number: '1930', debit_amount: 100, credit_amount: 0 },
          { account_number: '2081', debit_amount: 0, credit_amount: 100 },
        ],
      },
      { dryRun: true },
    )
    expect(result).toMatchObject({ ok: false, code: 'OB_EXECUTE_FAILED' })
  })
})
