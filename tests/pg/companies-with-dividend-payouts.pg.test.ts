import { beforeAll, describe, expect, it } from 'vitest'
import { runAsServiceRole, withUserContext } from './setup'
import { insertPostedJournalEntry, seedCompany } from './fixtures'

/**
 * companies_with_dividend_payouts(from, to): the companies whose ledger pays
 * a dividend between two days, a posted verifikat that is not a storno and
 * debits 2898. The daily deadline run raises the KU31 reminder from it.
 */
async function companiesBetween(from: string, to: string): Promise<string[]> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ company_id: string }>('SELECT company_id FROM public.companies_with_dividend_payouts($1, $2)', [from, to])
    return rows.map((r) => r.company_id)
  })
}

const PAYOUT = [
  { accountNumber: '2898', debitAmount: 50_000, creditAmount: 0 },
  { accountNumber: '1930', debitAmount: 0, creditAmount: 50_000 },
]
const DECISION = [
  { accountNumber: '2098', debitAmount: 50_000, creditAmount: 0 },
  { accountNumber: '2898', debitAmount: 0, creditAmount: 50_000 },
]

describe('companies_with_dividend_payouts', () => {
  const ids: Record<string, { userId: string; companyId: string }> = {}

  beforeAll(async () => {
    const paid = await seedCompany()
    await insertPostedJournalEntry({ ...paid, entryDate: '2026-05-15', lines: PAYOUT })
    await insertPostedJournalEntry({ ...paid, entryDate: '2026-06-15', voucherNumber: 1, lines: PAYOUT })
    ids.paid = paid

    const decidedOnly = await seedCompany()
    await insertPostedJournalEntry({ ...decidedOnly, entryDate: '2026-05-01', lines: DECISION })
    ids.decidedOnly = decidedOnly

    const paidOnNewYearsEve = await seedCompany()
    await insertPostedJournalEntry({ ...paidOnNewYearsEve, entryDate: '2026-12-31', lines: PAYOUT })
    ids.paidOnNewYearsEve = paidOnNewYearsEve

    const paidEarlier = await seedCompany()
    await insertPostedJournalEntry({ ...paidEarlier, entryDate: '2026-03-01', lines: PAYOUT })
    ids.paidEarlier = paidEarlier

    // The storno of a decision debits 2898 too, and pays nothing.
    const decisionReversed = await seedCompany()
    await insertPostedJournalEntry({ ...decisionReversed, entryDate: '2026-05-01', lines: DECISION })
    await insertPostedJournalEntry({ ...decisionReversed, entryDate: '2026-05-02', voucherNumber: 1, sourceType: 'storno', lines: DECISION.map((l) => ({ ...l, debitAmount: l.creditAmount, creditAmount: l.debitAmount })) })
    ids.decisionReversed = decisionReversed
  })

  it('answers a company whose posted verifikat debits 2898 in the range, once however many there are', async () => {
    const companies = await companiesBetween('2026-04-01', '2026-12-31')
    expect(companies.filter((id) => id === ids.paid!.companyId)).toHaveLength(1)
    expect(companies).toContain(ids.paidOnNewYearsEve!.companyId)
  })

  it('leaves out a credit on 2898 (the decision), a storno debiting it and a payout outside the range', async () => {
    const companies = await companiesBetween('2026-04-01', '2026-12-31')
    expect(companies).not.toContain(ids.decidedOnly!.companyId)
    expect(companies).not.toContain(ids.decisionReversed!.companyId)
    expect(companies).not.toContain(ids.paidEarlier!.companyId)
  })

  it('is not for a signed-in user: it answers across companies', async () => {
    await expect(
      withUserContext(ids.paid!.userId, (client) => client.query('SELECT company_id FROM public.companies_with_dividend_payouts($1, $2)', ['2026-01-01', '2026-12-31'])),
    ).rejects.toThrow(/permission denied/)
  })
})
