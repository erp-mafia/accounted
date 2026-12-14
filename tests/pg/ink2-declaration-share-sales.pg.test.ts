import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'

/**
 * 20261214113917_ink2_declaration_share_sales.sql: share_sales on
 * ink2_declaration_inputs, the company's answer per verifikat for INK2S 4.7
 * (what was sold). The shape CHECK: journal entry ids (lower-case uuid) to
 * one of the five answers, nothing else. The column rides on the table's own
 * RLS: a writing member saves answers, a viewer does not, a stranger sees
 * nothing.
 */

const ENTRY_A = '6f1c2a5e-8b1d-4c3e-9f20-0a1b2c3d4e5f'
const ENTRY_B = '0d9e8f7a-6b5c-4d3e-8f21-1a2b3c4d5e6f'

async function insertShareSales(companyId: string, periodId: string, userId: string, shareSales: string): Promise<string> {
  const res = await getPool().query<{ id: string }>(
    `INSERT INTO public.ink2_declaration_inputs (company_id, fiscal_period_id, share_sales, updated_by)
     VALUES ($1, $2, $3::jsonb, $4)
     RETURNING id`,
    [companyId, periodId, shareSales, userId],
  )
  return res.rows[0].id
}

describe('ink2_declaration_inputs.share_sales shape', () => {
  it('defaults to no answers, for rows written before the column', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const res = await getPool().query<{ share_sales: unknown }>(
      `INSERT INTO public.ink2_declaration_inputs (company_id, fiscal_period_id, updated_by)
       VALUES ($1, $2, $3)
       RETURNING share_sales`,
      [companyId, fiscalPeriodId, userId],
    )
    expect(res.rows[0].share_sales).toEqual({})
  })

  it('accepts every answer, keyed by verifikat', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const answers = {
      [ENTRY_A]: 'naringsbetingad',
      [ENTRY_B]: 'kapitalplacering',
      'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d': 'naringsbetingad_inom_ett_ar',
      'b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d': 'handelsbolagsandel',
      'c1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d': 'annat',
    }
    const id = await insertShareSales(companyId, fiscalPeriodId, userId, JSON.stringify(answers))
    const res = await getPool().query(`SELECT share_sales FROM public.ink2_declaration_inputs WHERE id = $1`, [id])
    expect(res.rows[0].share_sales).toEqual(answers)
  })

  it.each([
    ['an answer that is not one of the five', `{"${ENTRY_A}":"lager"}`],
    ['a key that is not a uuid', '{"A12":"kapitalplacering"}'],
    ['an upper-case uuid', `{"${ENTRY_A.toUpperCase()}":"kapitalplacering"}`],
    ['a boolean answer', `{"${ENTRY_A}":true}`],
    ['null', `{"${ENTRY_A}":null}`],
    ['a nested object', `{"${ENTRY_A}":{"answer":"kapitalplacering"}}`],
    ['a list instead of an object', `["${ENTRY_A}"]`],
  ])('refuses share_sales with %s', async (_label, shareSales) => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await expect(insertShareSales(companyId, fiscalPeriodId, userId, shareSales)).rejects.toThrow(/share_sales_check/)
  })
})

describe('ink2_declaration_inputs.share_sales access', () => {
  it('lets a writing member save answers in their own name and keeps them from strangers', async () => {
    const { companyId, fiscalPeriodId } = await seedCompany()
    const member = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: member, role: 'member' })
    const stranger = await insertAuthUser()

    // One context: each withUserContext rolls back when it ends.
    const own = await withUserContext(member, async (client) => {
      await client.query(
        `INSERT INTO public.ink2_declaration_inputs (company_id, fiscal_period_id, share_sales, updated_by)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [companyId, fiscalPeriodId, `{"${ENTRY_A}":"naringsbetingad"}`, member],
      )
      return client.query(`SELECT share_sales FROM public.ink2_declaration_inputs WHERE fiscal_period_id = $1`, [fiscalPeriodId])
    })
    expect(own.rows).toEqual([{ share_sales: { [ENTRY_A]: 'naringsbetingad' } }])

    // A row the stranger could read, written outside any user's context.
    await insertShareSales(companyId, fiscalPeriodId, member, `{"${ENTRY_A}":"naringsbetingad"}`)
    const theirs = await withUserContext(stranger, (client) =>
      client.query(`SELECT share_sales FROM public.ink2_declaration_inputs WHERE fiscal_period_id = $1`, [fiscalPeriodId]),
    )
    expect(theirs.rows).toHaveLength(0)
  })

  it("refuses a viewer's answer", async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertShareSales(companyId, fiscalPeriodId, userId, '{}')
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })

    const res = await withUserContext(viewer, (client) =>
      client.query(
        `UPDATE public.ink2_declaration_inputs SET share_sales = $2::jsonb, updated_by = $3 WHERE id = $1`,
        [id, `{"${ENTRY_A}":"kapitalplacering"}`, viewer],
      ),
    )
    expect(res.rowCount).toBe(0)
    const row = await getPool().query(`SELECT share_sales FROM public.ink2_declaration_inputs WHERE id = $1`, [id])
    expect(row.rows).toEqual([{ share_sales: {} }])
  })

  it('writes a changed answer to audit_log with the company', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertShareSales(companyId, fiscalPeriodId, userId, `{"${ENTRY_A}":"naringsbetingad"}`)
    await getPool().query(`UPDATE public.ink2_declaration_inputs SET share_sales = $2::jsonb WHERE id = $1`, [
      id,
      `{"${ENTRY_A}":"kapitalplacering"}`,
    ])
    const rows = await getPool().query<{ action: string; company_id: string }>(
      `SELECT action, company_id FROM public.audit_log
        WHERE table_name = 'ink2_declaration_inputs' AND record_id = $1
        ORDER BY created_at, id`,
      [id],
    )
    expect(rows.rows).toEqual([
      { action: 'INSERT', company_id: companyId },
      { action: 'UPDATE', company_id: companyId },
    ])
  })
})
