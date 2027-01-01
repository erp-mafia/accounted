import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

/**
 * Imported annulment pairs (migration 20261230000000): link_annulled_entries
 * links only an exact mirror of the named verifikat in the same year,
 * annulled_pair and the amount sort hide both halves while both stand, and a
 * member reads but never writes the links.
 */

type Line = [account: string, debit: number, credit: number]
const OUT: Line[] = [['1350', 100, 0], ['1310', 0, 100]]
const BACK: Line[] = [['1350', 0, 100], ['1310', 100, 0]]

async function post(c: Awaited<ReturnType<typeof seedCompany>>, number: number, description: string, lines: Line[]): Promise<string> {
  const id = randomUUID()
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    // A pre-batch import, as the fixtures' legacyImport seeds one.
    await client.query('ALTER TABLE journal_entries DISABLE TRIGGER guard_sie_entry_provenance')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, status, source_voucher_series, source_voucher_number)
       VALUES ($1, $2, $3, $4, $5, 'A', (SELECT period_start FROM public.fiscal_periods WHERE id = $4), $6, 'import', 'posted', 'V', $5)`,
      [id, c.userId, c.companyId, c.fiscalPeriodId, number, description],
    )
    for (const [index, [account, debit, credit]] of lines.entries()) {
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, account, debit, credit, index],
      )
    }
    await client.query('SET CONSTRAINTS ALL IMMEDIATE')
    await client.query('ALTER TABLE journal_entries ENABLE TRIGGER guard_sie_entry_provenance')
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
  return id
}

const link = async (companyId: string): Promise<number> =>
  (await getPool().query<{ n: number }>('SELECT public.link_annulled_entries($1) AS n', [companyId])).rows[0].n

const hidden = async (companyId: string): Promise<string[]> =>
  (await getPool().query<{ id: string }>(
    'SELECT e.id FROM public.journal_entries e WHERE e.company_id = $1 AND public.annulled_pair(e) ORDER BY e.voucher_number',
    [companyId],
  )).rows.map((r) => r.id)

describe('link_annulled_entries', () => {
  it('links the mirrored pair once and leaves the rebooking standing', async () => {
    const c = await seedCompany()
    const original = await post(c, 307, 'omföring', OUT)
    const annulment = await post(c, 308, 'Annullering av V307: omföring', BACK)
    await post(c, 309, 'omföring', OUT)

    expect(await link(c.companyId)).toBe(1)
    expect(await link(c.companyId)).toBe(0)
    expect(await hidden(c.companyId)).toEqual([original, annulment])

    const listed = await withUserContext(c.userId, async (client) =>
      (await client.query<{ r: { total_count: number } }>(
        `SELECT public.list_verifikat_by_amount(p_company_id => $1, p_hide_reversed => true,
           p_order => ARRAY['display_amount.desc','id.desc'], p_limit => 10, p_offset => 0) AS r`,
        [c.companyId],
      )).rows[0].r)
    expect(listed.total_count).toBe(1)
  })

  it('links a pair that nets to nothing on every account', async () => {
    const c = await seedCompany()
    await post(c, 1, 'moms', [['2641', 10, 0], ['2641', 0, 10]])
    await post(c, 2, 'Annullering av V1: moms', [['2641', 0, 10], ['2641', 10, 0]])

    expect(await link(c.companyId)).toBe(1)
  })

  it('leaves an unmirrored or unnamed annulment alone', async () => {
    const c = await seedCompany()
    await post(c, 1, 'omföring', OUT)
    await post(c, 2, 'Annullering av V1: omföring', [['1350', 0, 90], ['1310', 90, 0]])
    await post(c, 3, 'Annullering av V99: omföring', BACK)

    expect(await link(c.companyId)).toBe(0)
    expect(await hidden(c.companyId)).toEqual([])
  })

  it('lets a member read the links and not write them', async () => {
    const c = await seedCompany()
    await post(c, 1, 'omföring', OUT)
    await post(c, 2, 'Annullering av V1: omföring', BACK)
    await link(c.companyId)

    const read = await withUserContext(c.userId, async (client) =>
      (await client.query('SELECT 1 FROM public.annulment_links WHERE company_id = $1', [c.companyId])).rowCount)
    expect(read).toBe(1)
    await expect(withUserContext(c.userId, (client) => client.query('DELETE FROM public.annulment_links'))).rejects.toThrow(/permission denied/)
    await expect(withUserContext(c.userId, (client) => client.query('SELECT public.link_annulled_entries($1)', [c.companyId]))).rejects.toThrow(/permission denied/)
  })
})
