import { beforeAll, describe, expect, it } from 'vitest'
import { runAsServiceRole, withUserContext } from './setup'
import { insertPostedJournalEntry, seedCompany } from './fixtures'

/**
 * companies_with_dividend_decisions(from, to, decided_from, not_events): the
 * companies whose ledger decides a dividend between two days, a posted
 * verifikat of an event that credits 2898 and debits one of the accounts
 * given. The daily deadline run raises the KU31 reminder from it and from
 * companies_with_dividend_payouts.
 */
const DECIDED_FROM = ['2090', '2091', '2097', '2098', '2099']
const NOT_EVENTS = ['storno', 'opening_balance', 'year_end', 'system']
const SQL = 'SELECT company_id FROM public.companies_with_dividend_decisions($1, $2, $3, $4)'

async function companiesBetween(from: string, to: string): Promise<string[]> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ company_id: string }>(SQL, [from, to, DECIDED_FROM, NOT_EVENTS])
    return rows.map((r) => r.company_id)
  })
}

const DECISION = [
  { accountNumber: '2098', debitAmount: 50_000, creditAmount: 0 },
  { accountNumber: '2898', debitAmount: 0, creditAmount: 50_000 },
]
const PAYOUT = [
  { accountNumber: '2898', debitAmount: 50_000, creditAmount: 0 },
  { accountNumber: '1930', debitAmount: 0, creditAmount: 50_000 },
]

describe('companies_with_dividend_decisions', () => {
  const ids: Record<string, { userId: string; companyId: string }> = {}

  beforeAll(async () => {
    const decidedInDecember = await seedCompany()
    await insertPostedJournalEntry({ ...decidedInDecember, entryDate: '2026-12-10', lines: DECISION })
    await insertPostedJournalEntry({ ...decidedInDecember, entryDate: '2026-12-11', voucherNumber: 1, lines: DECISION })
    ids.decidedInDecember = decidedInDecember

    const fromRetainedEarnings = await seedCompany()
    await insertPostedJournalEntry({ ...fromRetainedEarnings, entryDate: '2026-05-20', lines: [{ accountNumber: '2091', debitAmount: 80_000, creditAmount: 0 }, { accountNumber: '2898', debitAmount: 0, creditAmount: 80_000 }] })
    ids.fromRetainedEarnings = fromRetainedEarnings

    const paidOnly = await seedCompany()
    await insertPostedJournalEntry({ ...paidOnly, entryDate: '2026-05-20', lines: PAYOUT })
    ids.paidOnly = paidOnly

    // A transfer that came back credits 2898 against the bank: no decision.
    const cameBack = await seedCompany()
    await insertPostedJournalEntry({ ...cameBack, entryDate: '2026-06-01', lines: [{ accountNumber: '1930', debitAmount: 5_000, creditAmount: 0 }, { accountNumber: '2898', debitAmount: 0, creditAmount: 5_000 }] })
    ids.cameBack = cameBack

    // A shareholder's contribution repaid through 2898 is no dividend: 2093 is not given.
    const contribution = await seedCompany()
    await insertPostedJournalEntry({ ...contribution, entryDate: '2026-06-01', lines: [{ accountNumber: '2093', debitAmount: 5_000, creditAmount: 0 }, { accountNumber: '2898', debitAmount: 0, creditAmount: 5_000 }] })
    ids.contribution = contribution

    const openingBalance = await seedCompany()
    await insertPostedJournalEntry({ ...openingBalance, entryDate: '2026-01-01', sourceType: 'opening_balance', lines: DECISION })
    ids.openingBalance = openingBalance

    const decidedEarlier = await seedCompany()
    await insertPostedJournalEntry({ ...decidedEarlier, entryDate: '2026-03-01', lines: DECISION })
    ids.decidedEarlier = decidedEarlier
  })

  it('answers a company whose posted verifikat decides a dividend in the range, once however many there are', async () => {
    const companies = await companiesBetween('2026-04-01', '2026-12-31')
    expect(companies.filter((id) => id === ids.decidedInDecember!.companyId)).toHaveLength(1)
    expect(companies).toContain(ids.fromRetainedEarnings!.companyId)
  })

  it('leaves out a payout, a credit on 2898 against another account, an opening balance and a decision outside the range', async () => {
    const companies = await companiesBetween('2026-01-01', '2026-12-31')
    expect(companies).not.toContain(ids.paidOnly!.companyId)
    expect(companies).not.toContain(ids.cameBack!.companyId)
    expect(companies).not.toContain(ids.contribution!.companyId)
    expect(companies).not.toContain(ids.openingBalance!.companyId)
    expect(await companiesBetween('2026-04-01', '2026-12-31')).not.toContain(ids.decidedEarlier!.companyId)
  })

  it('is not for a signed-in user: it answers across companies', async () => {
    await expect(
      withUserContext(ids.decidedInDecember!.userId, (client) => client.query(SQL, ['2026-01-01', '2026-12-31', DECIDED_FROM, NOT_EVENTS])),
    ).rejects.toThrow(/permission denied/)
  })
})
