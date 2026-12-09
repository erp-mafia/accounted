import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertAuthUser, insertCompanyMember, insertPostedJournalEntry } from './fixtures'

// pg-real coverage for 20261208150000_journal_entry_eu_buyers: writers name
// the buyer of an EU sale as themselves, members read it and strangers do
// not, viewers and invoicers cannot write, the verifikat and the customer
// must be the row's company's (also for the service role, which RLS does not
// see, and for a writer of both companies), a row never moves to another
// company or verifikat while its buyer can change, one buyer per verifikat,
// the verifikat itself is never touched, a customer named as buyer cannot
// be deleted, and every change reaches audit_log.
//
// withUserContext always rolls back, so rows a test reads are seeded on the
// superuser connection first; a write as a user is judged by its own result.

async function insertCustomer(userId: string, companyId: string, vatNumber = 'DK12345678'): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country, vat_number)
     VALUES ($1, $2, $3, 'DK Buyer ApS', 'eu_business', 'DK', $4)`,
    [id, userId, companyId, vatNumber],
  )
  return id
}

async function seedSale() {
  const company = await seedCompany()
  const entryId = await insertPostedJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    lines: [
      { accountNumber: '1930', debitAmount: 3070, creditAmount: 0 },
      { accountNumber: '3308', debitAmount: 0, creditAmount: 3070 },
    ],
  })
  const customerId = await insertCustomer(company.userId, company.companyId)
  return { ...company, entryId, customerId }
}

async function nameBuyerAs(userId: string, row: { entryId: string; companyId: string; customerId: string }, actor = userId) {
  return withUserContext(userId, async (client) => {
    const result = await client.query(
      `INSERT INTO public.journal_entry_eu_buyers (journal_entry_id, company_id, customer_id, user_id) VALUES ($1, $2, $3, $4)`,
      [row.entryId, row.companyId, row.customerId, actor],
    )
    return result.rowCount
  })
}

async function seedBuyer(row: { entryId: string; companyId: string; customerId: string; userId: string }) {
  await getPool().query(
    `INSERT INTO public.journal_entry_eu_buyers (journal_entry_id, company_id, customer_id, user_id) VALUES ($1, $2, $3, $4)`,
    [row.entryId, row.companyId, row.customerId, row.userId],
  )
}

describe('journal_entry_eu_buyers', () => {
  it('lets a writer name the buyer of a posted verifikat as themselves, without touching the verifikat', async () => {
    const sale = await seedSale()
    const before = await getPool().query(`SELECT updated_at, status FROM public.journal_entries WHERE id = $1`, [sale.entryId])

    expect(await nameBuyerAs(sale.userId, sale)).toBe(1)

    await seedBuyer(sale)
    const after = await getPool().query(`SELECT updated_at, status FROM public.journal_entries WHERE id = $1`, [sale.entryId])
    expect(after.rows[0]).toEqual(before.rows[0])
  })

  it('lets members read the buyer and strangers see nothing or write anything', async () => {
    const sale = await seedSale()
    await seedBuyer(sale)
    const member = await insertAuthUser()
    await insertCompanyMember({ companyId: sale.companyId, userId: member, role: 'member' })
    const stranger = await insertAuthUser()

    const read = (userId: string) =>
      withUserContext(userId, async (client) =>
        (await client.query(`SELECT customer_id FROM public.journal_entry_eu_buyers WHERE company_id = $1`, [sale.companyId])).rows.length,
      )
    expect(await read(member)).toBe(1)
    expect(await read(stranger)).toBe(0)

    const deleted = await withUserContext(stranger, (client) =>
      client.query(`DELETE FROM public.journal_entry_eu_buyers WHERE company_id = $1`, [sale.companyId]),
    )
    expect(deleted.rowCount).toBe(0)
  })

  it('refuses a viewer, and a writer naming the buyer in someone else\'s name', async () => {
    const sale = await seedSale()
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: sale.companyId, userId: viewer, role: 'viewer' })
    await expect(nameBuyerAs(viewer, sale)).rejects.toThrow(/row-level security/)

    const colleague = await insertAuthUser()
    await insertCompanyMember({ companyId: sale.companyId, userId: colleague, role: 'member' })
    await expect(nameBuyerAs(sale.userId, sale, colleague)).rejects.toThrow(/row-level security/)
  })

  it("refuses another company's customer or verifikat, for the service role too", async () => {
    const mine = await seedSale()
    const theirs = await seedSale()

    // As a member: the other company's customer is invisible, so the check fails.
    await expect(nameBuyerAs(mine.userId, { ...mine, customerId: theirs.customerId })).rejects.toThrow(/not a customer of company/)
    // As the superuser, which no policy sees: the trigger holds alone.
    await expect(seedBuyer({ ...mine, customerId: theirs.customerId })).rejects.toThrow(/not a customer of company/)
    await expect(seedBuyer({ ...mine, entryId: theirs.entryId })).rejects.toThrow(/not a verifikat of company/)

    // Moving an existing row to the other company's customer fails the same way.
    await seedBuyer(mine)
    await expect(
      getPool().query(`UPDATE public.journal_entry_eu_buyers SET customer_id = $1 WHERE journal_entry_id = $2`, [theirs.customerId, mine.entryId]),
    ).rejects.toThrow(/not a customer of company/)
  })

  it('refuses an invoicer, who neither reads the buyer nor names one', async () => {
    const sale = await seedSale()
    const named = await seedSale()
    await seedBuyer(named)
    const invoicer = await insertAuthUser()
    await insertCompanyMember({ companyId: sale.companyId, userId: invoicer, role: 'invoicer' })
    await insertCompanyMember({ companyId: named.companyId, userId: invoicer, role: 'invoicer' })

    const read = await withUserContext(invoicer, async (client) =>
      (await client.query(`SELECT 1 FROM public.journal_entry_eu_buyers WHERE company_id = $1`, [named.companyId])).rows.length,
    )
    expect(read).toBe(0)
    await expect(nameBuyerAs(invoicer, sale)).rejects.toThrow(/row-level security|not a verifikat of company/)
  })

  it('keeps a writer of two companies from linking or moving a buyer across them', async () => {
    const mine = await seedSale()
    const theirs = await seedSale()
    await insertCompanyMember({ companyId: theirs.companyId, userId: mine.userId, role: 'member' })

    // This writer sees both companies' verifikat and customers; the company check holds all the same.
    await expect(nameBuyerAs(mine.userId, { ...mine, customerId: theirs.customerId })).rejects.toThrow(/not a customer of company/)
    await expect(nameBuyerAs(mine.userId, { ...theirs, entryId: mine.entryId })).rejects.toThrow(/not a verifikat of company/)

    // A row is never moved to the other company, even onto its own verifikat and customer there.
    await seedBuyer(mine)
    await expect(
      withUserContext(mine.userId, (client) =>
        client.query(
          `UPDATE public.journal_entry_eu_buyers SET company_id = $1, journal_entry_id = $2, customer_id = $3 WHERE journal_entry_id = $4`,
          [theirs.companyId, theirs.entryId, theirs.customerId, mine.entryId],
        ),
      ),
    ).rejects.toThrow(/stays on its verifikat and company/)
  })

  it('changes the buyer in place, and never moves a row to another verifikat, for the service role too', async () => {
    const sale = await seedSale()
    await seedBuyer(sale)
    const other = await insertCustomer(sale.userId, sale.companyId, 'DK87654321')

    // The upsert the write path sends: every column set again, only the buyer differs.
    const changed = await withUserContext(sale.userId, (client) =>
      client.query(
        `INSERT INTO public.journal_entry_eu_buyers (journal_entry_id, company_id, customer_id, user_id) VALUES ($1, $2, $3, $4)
         ON CONFLICT (journal_entry_id) DO UPDATE SET journal_entry_id = EXCLUDED.journal_entry_id,
           company_id = EXCLUDED.company_id, customer_id = EXCLUDED.customer_id, user_id = EXCLUDED.user_id`,
        [sale.entryId, sale.companyId, other, sale.userId],
      ),
    )
    expect(changed.rowCount).toBe(1)

    const second = await insertPostedJournalEntry({
      userId: sale.userId,
      companyId: sale.companyId,
      fiscalPeriodId: sale.fiscalPeriodId,
      lines: [
        { accountNumber: '1930', debitAmount: 1000, creditAmount: 0 },
        { accountNumber: '3308', debitAmount: 0, creditAmount: 1000 },
      ],
    })
    await expect(
      getPool().query(`UPDATE public.journal_entry_eu_buyers SET journal_entry_id = $1 WHERE journal_entry_id = $2`, [second, sale.entryId]),
    ).rejects.toThrow(/stays on its verifikat and company/)
  })

  it('keeps one buyer per verifikat', async () => {
    const sale = await seedSale()
    await seedBuyer(sale)
    await expect(seedBuyer(sale)).rejects.toThrow(/duplicate key/)
  })

  it('keeps a customer named as buyer: deleting it is refused, so a filed sale never loses its buyer', async () => {
    const sale = await seedSale()
    await seedBuyer(sale)
    await expect(
      getPool().query(`DELETE FROM public.customers WHERE id = $1`, [sale.customerId]),
    ).rejects.toThrow(/journal_entry_eu_buyers/)
    const left = await getPool().query(`SELECT customer_id FROM public.journal_entry_eu_buyers WHERE journal_entry_id = $1`, [sale.entryId])
    expect(left.rows).toEqual([{ customer_id: sale.customerId }])
  })

  it('writes every change to audit_log', async () => {
    const sale = await seedSale()
    await seedBuyer(sale)
    await getPool().query(`DELETE FROM public.journal_entry_eu_buyers WHERE journal_entry_id = $1`, [sale.entryId])
    const audit = await getPool().query<{ action: string }>(
      `SELECT action FROM public.audit_log WHERE table_name = 'journal_entry_eu_buyers' AND company_id = $1 ORDER BY created_at`,
      [sale.companyId],
    )
    expect(audit.rows.map((r) => r.action)).toEqual(['INSERT', 'DELETE'])
  })
})
