/**
 * KU31 over the whole books of a company with a dividend decided by hand on
 * 2898 and unpaid when the year ended: the real KU31 status and dividend
 * services read the rows below. Only the aktiebok and the people are faked.
 */
import { describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

const PARTIES = new Map([['anna', { party_id: 'anna', name: 'Anna Ek', kind: 'person', org_number: null, personnummer_masked: 'XXXXXXXX-1231', foreign_id_masked: null, birth_date: null, address: null, email: null }]])
vi.mock('@/lib/bolaget/share-register', () => ({
  loadShareRegisterData: vi.fn(async () => ({ as_of: '2026-12-31', events: [], classes: [], parties: PARTIES, summary: { total_shares: 1000, total_votes: 1000, classes: [], holders: [] } })),
}))
vi.mock('@/lib/bolaget/people', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/bolaget/people')>()), loadRegisterParties: vi.fn(async () => PARTIES) }))
vi.mock('../ku-file-identifiers', () => ({ loadKuWithdrawals: vi.fn(async () => []), loadKuBorttag: vi.fn(), recordKuFile: vi.fn() }))
vi.mock('../repayment-reporting', () => ({ loadRegisteredRepayments: vi.fn(async () => []), registeredRepaymentSv: vi.fn() }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/dates/iso')>()), todayIsoStockholm: () => '2027-01-20' }))

const { loadKu31Status } = await import('../ku31')

const COMPANY = 'company-1'
type Line = [account: string, debit: number, credit: number]
const decided = (id: string, day: string, amount: number) => ({ id, day, lines: [['2098', amount, 0], ['2898', 0, amount]] as Line[] })
const paid = (id: string, day: string, amount: number) => ({ id, day, lines: [['2898', amount, 0], ['1930', 0, amount]] as Line[] })
const dividend = (id: string, day: string, total: number, over: Record<string, unknown>) => ({
  id, company_id: COMPANY, origin: 'register', status: 'paid', decided_on: day, payment_date: day, paid_on: day, total_amount: total, decision_entry_id: null, payout_entry_id: null, created_at: `${day}T10:00:00Z`, ...over,
})

async function ku31(ledger: ReturnType<typeof decided>[], dividends: ReturnType<typeof dividend>[]) {
  const { supabase } = createRowsMockSupabase({
    companies: [{ id: COMPANY, name: 'Exempel AB', org_number: '5560000001' }],
    ku31_filings: [{ company_id: COMPANY, income_year: 2026, famansforetag: true, contact_name: 'Anna Ek', contact_phone: '0701234567', contact_email: 'anna@exempel.se', last_generated_at: null }],
    dividends,
    dividend_distributions: dividends.map((d) => ({ company_id: COMPANY, dividend_id: d.id, party_id: 'anna', share_count: 1000, amount: d.total_amount, by_class: [] })),
    journal_entries: ledger.map((e, i) => ({ id: e.id, company_id: COMPANY, entry_date: e.day, status: 'posted', source_type: 'manual', voucher_series: 'A', voucher_number: i + 1, description: e.id, correction_of_id: null, reverses_id: null })),
    journal_entry_lines: ledger.flatMap((e) => e.lines.map(([account_number, debit_amount, credit_amount], j) => ({ id: `${e.id}-${j}`, journal_entry_id: e.id, account_number, debit_amount, credit_amount }))),
  })
  const status = await loadKu31Status({ supabase: supabase as never, companyId: COMPANY, userId: 'user', log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }, 2026)
  return { asks: status.ledger_payouts.map((p) => p.voucher), warns: status.warnings.map((w) => [w.code, w.vouchers, w.amount]), reported: status.recipients.map((r) => r.reported_amount) }
}

const FIRST = [decided('decision', '2026-03-01', 100_000), paid('paid', '2026-03-10', 100_000)]
const REGISTERED = dividend('d1', '2026-03-01', 100_000, { decision_entry_id: 'decision', payout_entry_id: 'paid' })

describe('KU31 with a dividend decided by hand and unpaid when the year ended', () => {
  it('says that the dividend is not in the file, also once it is paid in January, until its recipients are entered for the year', async () => {
    const warning = ['KU31_UNPAID_DIVIDEND', 'A3 (2026-12-10)', 60_000]
    const ledger = [...FIRST, decided('hand', '2026-12-10', 60_000)]
    expect(await ku31(ledger, [REGISTERED])).toEqual({ asks: [], warns: [warning], reported: [100_000] })
    ledger.push(paid('january', '2027-01-10', 60_000))
    expect(await ku31(ledger, [REGISTERED])).toEqual({ asks: [], warns: [warning], reported: [100_000] })
    const entered = dividend('d2', '2026-12-10', 60_000, { origin: 'ledger', payout_entry_id: 'january' })
    expect(await ku31(ledger, [REGISTERED, entered])).toEqual({ asks: [], warns: [], reported: [160_000] })
  })

  it('says nothing when the register has every dividend', async () => {
    expect(await ku31(FIRST, [REGISTERED])).toEqual({ asks: [], warns: [], reported: [100_000] })
  })
})
