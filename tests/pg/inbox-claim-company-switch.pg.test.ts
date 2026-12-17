import { afterEach, describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry, seedCompany, setActiveCompany } from './fixtures'

/**
 * What lib/documents/inbox-item-claim.ts rests on when the active company is
 * switched in another tab while a booking runs: the claim's UPDATE is then
 * answered with no row and no error, which is what a lost race looks like
 * too, while the item itself can still be read. Only the read tells the two
 * apart.
 */
describe('inbox item claim after a company switch (pg-real)', () => {
  const items: string[] = []
  afterEach(async () => {
    await getPool().query(`DELETE FROM public.invoice_inbox_items WHERE id = ANY($1::uuid[])`, [items.splice(0)])
  })

  async function seed() {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const otherCompanyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId: otherCompanyId, userId })
    await insertFiscalPeriod({ userId, companyId: otherCompanyId })
    const entryId = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId })
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.invoice_inbox_items (company_id, user_id, status, source)
       VALUES ($1, $2, 'received', 'upload') RETURNING id`,
      [companyId, userId],
    )
    items.push(rows[0]!.id)
    return { userId, companyId, otherCompanyId, entryId, itemId: rows[0]!.id }
  }

  const claim = (userId: string, companyId: string, itemId: string, entryId: string) =>
    withUserContext(userId, async (client) => {
      const updated = await client.query(
        `UPDATE public.invoice_inbox_items SET created_journal_entry_id = $1
          WHERE id = $2 AND company_id = $3
            AND created_journal_entry_id IS NULL AND created_supplier_invoice_id IS NULL
          RETURNING id`,
        [entryId, itemId, companyId],
      )
      const read = await client.query<{ created_journal_entry_id: string | null }>(
        `SELECT created_journal_entry_id FROM public.invoice_inbox_items WHERE id = $1 AND company_id = $2`,
        [itemId, companyId],
      )
      return { claimed: updated.rowCount, item: read.rows }
    })

  it('matches no row of a free item once the active company is another one, and the item can still be read', async () => {
    const s = await seed()
    await setActiveCompany(s.userId, s.otherCompanyId)
    expect(await claim(s.userId, s.companyId, s.itemId, s.entryId)).toEqual({
      claimed: 0,
      item: [{ created_journal_entry_id: null }],
    })
  })

  it('lands while the active company is the one the booking is made in', async () => {
    const s = await seed()
    await setActiveCompany(s.userId, s.companyId)
    expect(await claim(s.userId, s.companyId, s.itemId, s.entryId)).toEqual({
      claimed: 1,
      item: [{ created_journal_entry_id: s.entryId }],
    })
  })
})
