import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  bookExpenseClaims,
  insertAuthUser,
  insertCashAccount,
  insertCompanyMember,
  insertPostedJournalEntry,
  insertTransaction,
  seedCompany,
  type PostedJournalEntryLine,
} from './fixtures'
import { getPool, runAsServiceRole, withUserContext } from './setup'

/**
 * Covers 20270101121900_expense_payout_asks_about_an_older_verifikat.
 *
 * Before a payout of utlägg books anything it asks whether an older verifikat
 * has repaid exactly what the claims are owed. Which one it names, and which
 * it leaves alone: a question that is mostly wrong is soon answered without
 * reading. What the doors do with the answer is in
 * src/lib/expenses/__tests__/payout-duplicate.test.ts.
 */

type Company = Awaited<ReturnType<typeof seedCompany>>

const debit = (accountNumber: string, amount: number): PostedJournalEntryLine => ({ accountNumber, debitAmount: amount, creditAmount: 0 })
const credit = (accountNumber: string, amount: number): PostedJournalEntryLine => ({ accountNumber, debitAmount: 0, creditAmount: amount })

/** A registered claim with its own verifikat, bought 10 March unless said otherwise. */
async function claim(
  c: Company,
  amount: number,
  opts: { date?: string; name?: string; liability?: string; employeeId?: string } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.expense_claims
       (id, company_id, user_id, claimant_name, description, expense_date, amount_sek, vat_sek, expense_account, liability_account, employee_id)
     VALUES ($1, $2, $3, $4, 'Kvitto', $5::date, $6, 0, '5410', $7, $8)`,
    [
      id,
      c.companyId,
      c.userId,
      opts.name ?? 'Anna Andersson',
      opts.date ?? '2026-03-10',
      amount,
      opts.liability ?? '2893',
      opts.employeeId ?? null,
    ],
  )
  await bookExpenseClaims([id])
  return id
}

async function employee(c: Company): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', $4, '0000', '2026-01-01')`,
    [id, c.companyId, c.userId, `enc-${id}`],
  )
  return id
}

let voucher = 500

/** A repayment booked by hand, 2 April unless said otherwise: the debt against the bank. */
const repaid = (
  c: Company,
  amount: number,
  opts: { date?: string; text?: string; sourceType?: string; lines?: PostedJournalEntryLine[] } = {},
): Promise<string> =>
  insertPostedJournalEntry({
    ...c,
    entryDate: opts.date ?? '2026-04-02',
    description: opts.text ?? 'Återbetalning',
    voucherNumber: voucher++,
    sourceType: opts.sourceType ?? 'manual',
    lines: opts.lines ?? [debit('2893', amount), credit('1930', amount)],
  })

const ASK = `SELECT journal_entry_id, to_char(entry_date, 'YYYY-MM-DD') AS entry_date, voucher_series, voucher_number, description, amount_sek::float8 AS amount_sek
               FROM public.expense_payout_already_booked($1, $2::uuid[], $3::date, $4, $5)`

/** What a payout on 20 June asks about. row: the account of the bank row it books. */
const asked = (c: Company, claimIds: string[], opts: { row?: string; userId?: string } = {}) =>
  withUserContext(opts.userId ?? c.userId, async (client) => {
    const { rows } = await client.query<{ journal_entry_id: string }>(ASK, [c.companyId, claimIds, '2026-06-20', opts.row ?? null, null])
    return rows
  })

const named = async (...args: Parameters<typeof asked>) => (await asked(...args))[0]?.journal_entry_id ?? null

async function link(c: Company, claimId: string, entryId: string) {
  const { rows } = await runAsServiceRole((client) =>
    client.query<{ r: { ok: boolean } }>('SELECT public.link_expense_claims_to_verifikat($1, ARRAY[$2::uuid], $3, $4) AS r', [
      c.companyId,
      claimId,
      entryId,
      c.userId,
    ]),
  )
  expect(rows[0]!.r.ok).toBe(true)
}

describe('expense_payout_already_booked', () => {
  it('names the verifikat that has repaid exactly the sum since the last purchase', async () => {
    const c = await seedCompany()
    const ids = [await claim(c, 100, { date: '2026-03-01' }), await claim(c, 50)]
    const entryId = await repaid(c, 150)
    expect(await asked(c, ids)).toEqual([
      {
        journal_entry_id: entryId,
        entry_date: '2026-04-02',
        voucher_series: 'A',
        voucher_number: expect.any(Number),
        description: 'Återbetalning',
        amount_sek: 150,
      },
    ])
    expect(await named(c, [ids[0]!])).toBeNull()
  })

  it('leaves every verifikat that is not that repayment alone', async () => {
    const c = await seedCompany()
    const ids = [await claim(c, 100, { date: '2026-03-01' }), await claim(c, 50)]
    await repaid(c, 149)
    await repaid(c, 151)
    // Before the last purchase, and more than a week after the payout.
    await repaid(c, 150, { date: '2026-03-09' })
    await repaid(c, 150, { date: '2026-06-28' })
    // What Accounted booked has claims of its own.
    await repaid(c, 150, { sourceType: 'expense_payout' })
    await repaid(c, 150, { sourceType: 'salary_payment' })
    // Another debt; the debt moved; the debt set off against a customer's.
    await repaid(c, 0, { lines: [debit('2820', 150), credit('1930', 150)] })
    await repaid(c, 0, { lines: [debit('2893', 150), credit('2820', 150)] })
    await repaid(c, 0, { lines: [debit('2893', 150), credit('1510', 150)] })
    expect(await asked(c, ids)).toEqual([])

    const last = await repaid(c, 150, { date: '2026-06-27' })
    expect(await named(c, ids)).toBe(last)
  })

  it("names each month's own repayment when the amount is the same every month, and none that a claim is linked to", async () => {
    const c = await seedCompany()
    const january = await claim(c, 299, { date: '2026-01-05' })
    const february = await claim(c, 299, { date: '2026-02-05' })
    const march = await claim(c, 299, { date: '2026-03-05' })
    const repaidJanuary = await repaid(c, 299, { date: '2026-01-25' })
    const repaidFebruary = await repaid(c, 299, { date: '2026-02-25' })
    expect(await named(c, [march])).toBeNull()
    expect(await named(c, [february])).toBe(repaidFebruary)
    expect(await named(c, [january])).toBe(repaidJanuary)

    await link(c, january, repaidJanuary)
    await link(c, february, repaidFebruary)
    expect(await named(c, [await claim(c, 299, { date: '2026-01-07' })])).toBeNull()
  })

  it('on an account several people are owed on, leaves one that names somebody else', async () => {
    const c = await seedCompany()
    const anna = await claim(c, 500, { liability: '2820' })
    const bertil = await claim(c, 500, { liability: '2820', name: 'Bertil Berg' })
    const lines = [debit('2820', 500), credit('1930', 500)]
    const toBertil = await repaid(c, 0, { text: 'Överföring BERG, BERTIL', lines })
    expect(await named(c, [anna])).toBeNull()
    expect(await named(c, [bertil])).toBe(toBertil)

    const toNobodyNamed = await repaid(c, 0, { date: '2026-04-04', text: 'Utlägg mars, Bertil', lines })
    expect(await named(c, [anna])).toBe(toNobodyNamed)
    const toBoth = await repaid(c, 0, { date: '2026-04-03', text: 'Anna Andersson och Bertil Berg', lines })
    expect(await named(c, [anna])).toBe(toBoth)
  })

  it('does not take an owner whose claims stand under two names for two people', async () => {
    const c = await seedCompany()
    const unnamed = await claim(c, 500, { name: 'Ägare' })
    const byName = await claim(c, 600, { name: 'Karin Holm' })
    const inFull = await claim(c, 700, { name: 'Karin Maria Holm' })
    const toOwner = await repaid(c, 500, { text: 'Överföring Karin Holm' })
    const toName = await repaid(c, 600, { text: 'Utlägg ägare' })
    const toShorter = await repaid(c, 700, { text: 'Överföring Karin Holm' })
    expect(await named(c, [unnamed])).toBe(toOwner)
    expect(await named(c, [byName])).toBe(toName)
    expect(await named(c, [inFull])).toBe(toShorter)
  })

  it('tells employees apart by who they are: one under a former name, two whose names are alike', async () => {
    const c = await seedCompany()
    const sara = await employee(c)
    await claim(c, 800, { liability: '2820', name: 'Sara Lind', employeeId: sara })
    const renamed = await claim(c, 900, { liability: '2820', name: 'Sara Ek', employeeId: sara })
    const toFormerName = await repaid(c, 0, { text: 'Överföring Sara Lind', lines: [debit('2820', 900), credit('1930', 900)] })
    expect(await named(c, [renamed])).toBe(toFormerName)

    const shorter = await claim(c, 500, { liability: '2820', name: 'Maria Holm', employeeId: await employee(c) })
    const longer = await claim(c, 500, { liability: '2820', name: 'Karin Maria Holm', employeeId: await employee(c) })
    const toShorter = await repaid(c, 0, { text: 'Överföring Maria Holm', lines: [debit('2820', 500), credit('1930', 500)] })
    expect(await named(c, [longer])).toBeNull()
    expect(await named(c, [shorter])).toBe(toShorter)
  })

  it("for a payout that books a bank row, names one for the same sum on the row's account that has no row itself", async () => {
    const c = await seedCompany()
    const cashAccountId = await insertCashAccount({ companyId: c.companyId, ledgerAccount: '1930' })
    const id = await claim(c, 500)
    const row = (journalEntryId: string | null) =>
      insertTransaction({ companyId: c.companyId, userId: c.userId, amount: -500, date: '2026-04-02', cashAccountId, journalEntryId })

    const withMore = await repaid(c, 0, { date: '2026-04-01', lines: [debit('2893', 500), debit('5410', 300), credit('1930', 800)] })
    expect(await named(c, [id])).toBe(withMore)
    expect(await named(c, [id], { row: '1930' })).toBeNull()

    const pointed = await repaid(c, 500)
    expect(await named(c, [id], { row: '1940' })).toBeNull()
    expect(await named(c, [id], { row: '1930' })).toBe(pointed)
    await row(pointed)
    expect(await named(c, [id], { row: '1930' })).toBeNull()

    const linked = await repaid(c, 500)
    expect(await named(c, [id], { row: '1930' })).toBe(linked)
    await getPool().query(
      `INSERT INTO public.transaction_voucher_links (id, user_id, company_id, transaction_id, journal_entry_id, allocated_amount, role)
       VALUES ($1, $2, $3, $4, $5, -500, 'bank_line')`,
      [randomUUID(), c.userId, c.companyId, await row(null), linked],
    )
    expect(await named(c, [id], { row: '1930' })).toBeNull()
    // Recorded without its row, the payout may be either of those transfers.
    expect(await named(c, [id])).toBe(withMore)
  })

  it('compares each account the claims are owed on', async () => {
    const c = await seedCompany()
    const ids = [await claim(c, 100, { liability: '2820' }), await claim(c, 50)]
    await repaid(c, 150)
    expect(await named(c, ids)).toBeNull()
    const entryId = await repaid(c, 0, { lines: [debit('2820', 100), debit('2893', 50), credit('1930', 150)] })
    expect(await named(c, ids)).toBe(entryId)
  })

  it("reads what an enskild firma's owner is owed on 2018 as the withdrawal on 2013", async () => {
    const c = await seedCompany()
    const id = await claim(c, 100, { liability: '2018' })
    const entryId = await repaid(c, 0, { lines: [debit('2013', 100), credit('1930', 100)] })
    expect(await named(c, [id])).toBe(entryId)
  })

  it('answers those who write in the company, and the service role for the one it names', async () => {
    const c = await seedCompany()
    const id = await claim(c, 100)
    const entryId = await repaid(c, 100)
    const [viewer, outsider] = [await insertAuthUser(), await insertAuthUser()]
    await insertCompanyMember({ userId: viewer, companyId: c.companyId, role: 'viewer' })
    for (const userId of [viewer, outsider]) expect(await asked(c, [id], { userId })).toEqual([])

    const forPerson = (userId: string | null) =>
      runAsServiceRole(async (client) => {
        const { rows } = await client.query<{ journal_entry_id: string }>(ASK, [c.companyId, [id], '2026-06-20', null, userId])
        return rows.map((r) => r.journal_entry_id)
      })
    expect(await forPerson(null)).toEqual([])
    expect(await forPerson(c.userId)).toEqual([entryId])

    const { rows } = await getPool().query<{ anon: boolean }>(
      `SELECT has_function_privilege('anon', 'public.expense_payout_already_booked(uuid, uuid[], date, text, uuid)', 'EXECUTE') AS anon`,
    )
    expect(rows[0]!.anon).toBe(false)
  })
})
