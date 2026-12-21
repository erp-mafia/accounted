import { beforeAll, describe, expect, it } from 'vitest'
import { runAsServiceRole, withUserContext } from './setup'
import { insertPostedJournalEntry, seedCompany } from './fixtures'

/**
 * companies_with_equity_payouts(from, to, paid_from, decided_from,
 * not_events): the companies whose ledger pays from eget kapital between two
 * days with no 2898 between, a posted verifikat of an event that debits one
 * of the accounts paid from and credits an account outside fritt eget kapital
 * and 2898. The daily deadline run raises the KU31 reminder from it, beside
 * companies_with_dividend_payouts and companies_with_dividend_decisions.
 */
const PAID_FROM = ['2098', '2091']
const DECIDED_FROM = ['2090', '2091', '2097', '2098', '2099']
const NOT_EVENTS = ['storno', 'opening_balance', 'year_end', 'system']
const SQL = 'SELECT company_id FROM public.companies_with_equity_payouts($1, $2, $3, $4, $5)'

async function companiesBetween(from: string, to: string): Promise<string[]> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ company_id: string }>(SQL, [from, to, PAID_FROM, DECIDED_FROM, NOT_EVENTS])
    return rows.map((r) => r.company_id)
  })
}

const line = (accountNumber: string, debitAmount: number, creditAmount: number) => ({ accountNumber, debitAmount, creditAmount })
const TO_BANK = [line('2091', 50_000, 0), line('1930', 0, 50_000)]

describe('companies_with_equity_payouts', () => {
  const ids: Record<string, { userId: string; companyId: string }> = {}

  beforeAll(async () => {
    const toBank = await seedCompany()
    await insertPostedJournalEntry({ ...toBank, entryDate: '2026-06-01', lines: TO_BANK })
    await insertPostedJournalEntry({ ...toBank, entryDate: '2026-06-02', voucherNumber: 1, lines: TO_BANK })
    ids.toBank = toBank

    const toOwnerLoan = await seedCompany()
    await insertPostedJournalEntry({ ...toOwnerLoan, entryDate: '2026-06-01', lines: [line('2098', 30_000, 0), line('2893', 0, 30_000)] })
    ids.toOwnerLoan = toOwnerLoan

    // A move inside fritt eget kapital: no payout.
    const disposition = await seedCompany()
    await insertPostedJournalEntry({ ...disposition, entryDate: '2026-05-20', lines: [line('2098', 120_000, 0), line('2091', 0, 120_000)] })
    ids.disposition = disposition

    // Through 2898: the two other reads name these.
    const throughDebt = await seedCompany()
    await insertPostedJournalEntry({ ...throughDebt, entryDate: '2026-05-20', lines: [line('2098', 40_000, 0), line('2898', 0, 40_000)] })
    await insertPostedJournalEntry({ ...throughDebt, entryDate: '2026-05-25', voucherNumber: 1, lines: [line('2898', 40_000, 0), line('1930', 0, 40_000)] })
    ids.throughDebt = throughDebt

    // An owner's withdrawal booked to the loan account: no eget kapital.
    const ownerWithdrawal = await seedCompany()
    await insertPostedJournalEntry({ ...ownerWithdrawal, entryDate: '2026-06-01', lines: [line('2893', 20_000, 0), line('1930', 0, 20_000)] })
    ids.ownerWithdrawal = ownerWithdrawal

    const openingBalance = await seedCompany()
    await insertPostedJournalEntry({ ...openingBalance, entryDate: '2026-01-01', sourceType: 'opening_balance', lines: TO_BANK })
    ids.openingBalance = openingBalance

    const paidEarlier = await seedCompany()
    await insertPostedJournalEntry({ ...paidEarlier, entryDate: '2026-03-01', lines: TO_BANK })
    ids.paidEarlier = paidEarlier
  })

  it('answers a company that pays from eget kapital to the bank or the owner\'s loan account in the range, once however many there are', async () => {
    const companies = await companiesBetween('2026-04-01', '2026-12-31')
    expect(companies.filter((id) => id === ids.toBank!.companyId)).toHaveLength(1)
    expect(companies).toContain(ids.toOwnerLoan!.companyId)
  })

  it('leaves out a move inside fritt eget kapital, a dividend through 2898, an owner\'s withdrawal, an opening balance and a payout outside the range', async () => {
    const companies = await companiesBetween('2026-01-01', '2026-12-31')
    expect(companies).not.toContain(ids.disposition!.companyId)
    expect(companies).not.toContain(ids.throughDebt!.companyId)
    expect(companies).not.toContain(ids.ownerWithdrawal!.companyId)
    expect(companies).not.toContain(ids.openingBalance!.companyId)
    expect(await companiesBetween('2026-04-01', '2026-12-31')).not.toContain(ids.paidEarlier!.companyId)
  })

  it('is not for a signed-in user: it answers across companies', async () => {
    await expect(
      withUserContext(ids.toBank!.userId, (client) => client.query(SQL, ['2026-01-01', '2026-12-31', PAID_FROM, DECIDED_FROM, NOT_EVENTS])),
    ).rejects.toThrow(/permission denied/)
  })
})
