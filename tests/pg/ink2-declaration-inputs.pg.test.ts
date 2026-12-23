import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'

/**
 * 20261210014800_ink2_declaration_inputs.sql: RLS (members read, writing
 * members write in their own name, viewers and strangers do not, no DELETE
 * policy), a row that never moves to another company or räkenskapsår, the
 * shape CHECK on field_values, one row per räkenskapsår, the period
 * belonging to the same company, and the audit trail. And
 * 20261224023000_ink2_confirmed_against.sql: the bookings a figure was
 * confirmed for, empty for a row saved without them.
 */

async function insertInputs(companyId: string, periodId: string, userId: string, values = '{"8040":true,"8022":10000}'): Promise<string> {
  const res = await getPool().query<{ id: string }>(
    `INSERT INTO public.ink2_declaration_inputs (company_id, fiscal_period_id, field_values, updated_by)
     VALUES ($1, $2, $3::jsonb, $4)
     RETURNING id`,
    [companyId, periodId, values, userId],
  )
  return res.rows[0].id
}

describe('ink2_declaration_inputs RLS', () => {
  it('lets company members read, strangers see nothing', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await insertInputs(companyId, fiscalPeriodId, userId)
    const stranger = await insertAuthUser()

    const own = await withUserContext(userId, (client) =>
      client.query(`SELECT field_values FROM public.ink2_declaration_inputs WHERE fiscal_period_id = $1`, [fiscalPeriodId]),
    )
    expect(own.rows).toEqual([{ field_values: { '8040': true, '8022': 10000 } }])

    const theirs = await withUserContext(stranger, (client) =>
      client.query(`SELECT id FROM public.ink2_declaration_inputs WHERE fiscal_period_id = $1`, [fiscalPeriodId]),
    )
    expect(theirs.rows).toHaveLength(0)
  })

  it('lets a member write in their own name, upserting the one row per period', async () => {
    const { companyId, fiscalPeriodId } = await seedCompany()
    const member = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: member, role: 'member' })

    const res = await withUserContext(member, async (client) => {
      for (const values of ['{"8040":true}', '{"8041":true}']) {
        await client.query(
          `INSERT INTO public.ink2_declaration_inputs (company_id, fiscal_period_id, field_values, updated_by)
           VALUES ($1, $2, $3::jsonb, $4)
           ON CONFLICT (company_id, fiscal_period_id)
           DO UPDATE SET field_values = EXCLUDED.field_values, updated_by = EXCLUDED.updated_by`,
          [companyId, fiscalPeriodId, values, member],
        )
      }
      return client.query(`SELECT field_values FROM public.ink2_declaration_inputs WHERE fiscal_period_id = $1`, [fiscalPeriodId])
    })
    expect(res.rows).toEqual([{ field_values: { '8041': true } }])
  })

  it("refuses a write in someone else's name and a viewer's write", async () => {
    const { userId: owner, companyId, fiscalPeriodId } = await seedCompany()
    const member = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: member, role: 'member' })
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })

    await expect(
      withUserContext(member, (client) =>
        client.query(`INSERT INTO public.ink2_declaration_inputs (company_id, fiscal_period_id, updated_by) VALUES ($1, $2, $3)`, [
          companyId,
          fiscalPeriodId,
          owner,
        ]),
      ),
    ).rejects.toThrow(/row-level security/i)

    await expect(
      withUserContext(viewer, (client) =>
        client.query(`INSERT INTO public.ink2_declaration_inputs (company_id, fiscal_period_id, updated_by) VALUES ($1, $2, $3)`, [
          companyId,
          fiscalPeriodId,
          viewer,
        ]),
      ),
    ).rejects.toThrow(/row-level security|viewer|role/i)
  })

  it("refuses a viewer's move of a row into a company they write", async () => {
    const a = await seedCompany()
    const b = await seedCompany()
    const id = await insertInputs(a.companyId, a.fiscalPeriodId, a.userId)
    await insertCompanyMember({ companyId: a.companyId, userId: b.userId, role: 'viewer' })

    const res = await withUserContext(b.userId, (client) =>
      client.query(
        `UPDATE public.ink2_declaration_inputs
            SET company_id = $2, fiscal_period_id = $3, updated_by = $4
          WHERE id = $1`,
        [id, b.companyId, b.fiscalPeriodId, b.userId],
      ),
    )
    expect(res.rowCount).toBe(0)
    const row = await getPool().query(`SELECT company_id FROM public.ink2_declaration_inputs WHERE id = $1`, [id])
    expect(row.rows).toEqual([{ company_id: a.companyId }])
  })

  it('keeps a row on its company and räkenskapsår, also for a writer in both companies and without RLS', async () => {
    const a = await seedCompany()
    const b = await seedCompany()
    const id = await insertInputs(a.companyId, a.fiscalPeriodId, a.userId)
    await insertCompanyMember({ companyId: b.companyId, userId: a.userId, role: 'member' })
    const move = `UPDATE public.ink2_declaration_inputs SET company_id = $2, fiscal_period_id = $3 WHERE id = $1`

    await expect(
      withUserContext(a.userId, (client) => client.query(move, [id, b.companyId, b.fiscalPeriodId])),
    ).rejects.toThrow(/stays on its company and räkenskapsår/)
    await expect(getPool().query(move, [id, b.companyId, b.fiscalPeriodId])).rejects.toThrow(
      /stays on its company and räkenskapsår/,
    )
    const row = await getPool().query(`SELECT company_id, fiscal_period_id FROM public.ink2_declaration_inputs WHERE id = $1`, [id])
    expect(row.rows).toEqual([{ company_id: a.companyId, fiscal_period_id: a.fiscalPeriodId }])
  })

  it('is never deleted by a member: no DELETE grant or policy', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await insertInputs(companyId, fiscalPeriodId, userId)
    await expect(
      withUserContext(userId, (client) =>
        client.query(`DELETE FROM public.ink2_declaration_inputs WHERE fiscal_period_id = $1`, [fiscalPeriodId]),
      ),
    ).rejects.toThrow(/permission denied/i)
    const left = await getPool().query(`SELECT 1 FROM public.ink2_declaration_inputs WHERE fiscal_period_id = $1`, [fiscalPeriodId])
    expect(left.rowCount).toBe(1)
  })
})

describe('ink2_declaration_inputs constraints and audit', () => {
  it('keeps one row per räkenskapsår', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await insertInputs(companyId, fiscalPeriodId, userId)
    await expect(insertInputs(companyId, fiscalPeriodId, userId)).rejects.toThrow(/period_key/)
  })

  it('refuses a fiscal period of another company', async () => {
    const own = await seedCompany()
    const other = await seedCompany()
    await expect(insertInputs(own.companyId, other.fiscalPeriodId, own.userId)).rejects.toThrow(/fiscal_period_fkey/)
  })

  it.each([
    ['a code that is not four digits', '{"80400":true}'],
    ['öre', '{"8022":10000.5}'],
    ['an amount above the field range', '{"8022":1000000000000}'],
    ['an unticked box', '{"8040":false}'],
    ['text', '{"8040":"ja"}'],
    ['a nested object', '{"8022":{"value":1}}'],
    ['null', '{"8022":null}'],
    ['a list instead of an object', '["8040"]'],
  ])('refuses field_values with %s', async (_label, values) => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await expect(insertInputs(companyId, fiscalPeriodId, userId, values)).rejects.toThrow(/field_values_check/)
  })

  it('accepts negative whole kronor and a ticked box', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertInputs(companyId, fiscalPeriodId, userId, '{"8041":true,"8022":-5}')
    const res = await getPool().query(`SELECT field_values FROM public.ink2_declaration_inputs WHERE id = $1`, [id])
    expect(res.rows[0].field_values).toEqual({ '8041': true, '8022': -5 })
  })

  it('keeps what a figure was confirmed for: empty by default, and an object', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertInputs(companyId, fiscalPeriodId, userId, '{"7658":45000}')
    const against = (values: string) =>
      getPool().query(`UPDATE public.ink2_declaration_inputs SET confirmed_against = $2::jsonb WHERE id = $1`, [id, values])
    const read = async () =>
      (await getPool().query(`SELECT confirmed_against FROM public.ink2_declaration_inputs WHERE id = $1`, [id])).rows[0].confirmed_against

    expect(await read()).toEqual({})
    await against('{"7658":"9f86d081"}')
    expect(await read()).toEqual({ '7658': '9f86d081' })
    await expect(against('["7658"]')).rejects.toThrow(/confirmed_against_check/)
  })

  it('stays editable after the räkenskapsår is closed', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany({ isClosed: true })
    const id = await insertInputs(companyId, fiscalPeriodId, userId)
    const res = await withUserContext(userId, (client) =>
      client.query(`UPDATE public.ink2_declaration_inputs SET field_values = '{}'::jsonb, updated_by = $2 WHERE id = $1`, [id, userId]),
    )
    expect(res.rowCount).toBe(1)
  })

  it('writes every change to audit_log with the company', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const id = await insertInputs(companyId, fiscalPeriodId, userId)
    await getPool().query(`UPDATE public.ink2_declaration_inputs SET field_values = '{}'::jsonb WHERE id = $1`, [id])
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
