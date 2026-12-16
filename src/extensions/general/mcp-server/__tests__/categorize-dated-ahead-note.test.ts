/**
 * gnubok_categorize_transaction: a bank row dated after today books a
 * verifikat dated after today, so the staged proposal carries the warning the
 * dashboard's categorize door asks (lib/bookkeeping/voucher-dated-ahead.ts)
 * in its compliance_warning, and the agent reads it in the answer. The
 * approval is the click past it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The filed-momsperiod note reads the filing record at staging: none here.
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({
  stagedFiledVatNote: async () => null,
}))
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

vi.mock('@/lib/transactions/booking-duplicate-detection', () => ({
  detectBookingDuplicate: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/bookkeeping/account-validation', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: vi.fn().mockResolvedValue([]),
  findAccountsAddedOnApproval: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn().mockResolvedValue({ locked: false }),
}))

import { tools } from '../server'

const categorize = tools.find((t) => t.name === 'gnubok_categorize_transaction')!
const TX_ID = '00000000-0000-4000-8000-0000000000bb'

beforeEach(() => {
  eventBus.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-16T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

/** Stages an own transfer to a SEK cash account (no other note) of a row on `date`. */
async function stage(date: string) {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({
    data: {
      id: TX_ID, date, amount: 1000, currency: 'SEK', amount_sek: 1000, exchange_rate: 1, description: 'Overforing',
      merchant_name: null, cash_account_id: null, document_id: null, journal_entry_id: null, is_business: true,
    },
  }) // core: transactions
  enqueue({ data: [] }) // the gate: no posted verifikat booked from the row
  enqueue({ data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1 } }) // core: company_settings
  enqueue({ data: [] }) // resolveSettlementAccount: no enabled cash accounts -> 1930
  enqueue({ data: { account_number: '1931', account_class: 1, is_active: true } }) // override chart hit
  enqueue({ data: [{ id: 'cash-other', ledger_account: '1931', currency: 'SEK', enabled: true, bank_connection_id: null }] }) // guardCounterLegs
  enqueue({ data: null }) // resolvePeriodStatusForDate: company_settings
  enqueue({ data: null }) // resolvePeriodStatusForDate: fiscal_periods
  enqueue({ data: [], error: null }) // open operations on these rows: none
  enqueue({ data: { id: 'op-1' } }) // pending_operations insert

  const result = (await categorize.execute(
    { transaction_id: TX_ID, category: 'income_other', vat_treatment: 'exempt', account_override: '1931' },
    'company-1',
    'user-1',
    supabase as never,
    { type: 'api_key' },
  )) as { staged: boolean; message: string }
  const insert = (findCall('pending_operations', 'insert') as unknown[])[0] as { preview_data?: { compliance_warning?: string } }
  return { result, warning: insert.preview_data?.compliance_warning }
}

describe('gnubok_categorize_transaction: a row dated after today', () => {
  it('stages with the warning for the approver and the agent', async () => {
    const { result, warning } = await stage('2027-01-20')

    expect(result.staged).toBe(true)
    expect(warning).toBe('Verifikationen är daterad 2027-01-20, efter dagens datum 2026-12-16. Stäm av datumet mot underlaget.')
    expect(result.message).toMatch(/WARNING: Verifikationen är daterad 2027-01-20/)
  })

  it('says nothing about a row dated today', async () => {
    const { result, warning } = await stage('2026-12-16')

    expect(result.staged).toBe(true)
    expect(warning).toBeUndefined()
  })
})
