import { randomUUID } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertAuthUser, insertCompanyMember } from './fixtures'

// pg-real coverage for 20261212160000_salary_pay_code_maps: RLS (members read
// and write, viewers and strangers write nothing, strangers see nothing), one
// mapping per company, sender and code whatever its case, the code and
// source CHECKs, "leave out" as a null pay type, and a mapping that never
// names another company's pay type.

async function insertPayType(companyId: string, code = 'OB1'): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_pay_types (id, company_id, code, name, item_type, default_unit_price)
     VALUES ($1, $2, $3, 'OB kväll', 'other', 38.5)`,
    [id, companyId, code],
  )
  return id
}

async function insertMap(
  companyId: string,
  fields: Partial<{ source: string; code: string; payTypeId: string | null }> = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_pay_code_maps (id, company_id, source, external_code, pay_type_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, companyId, fields.source ?? 'planday', fields.code ?? '310', fields.payTypeId === undefined ? null : fields.payTypeId],
  )
  return id
}

describe('salary_pay_code_maps RLS', () => {
  it('lets a member read, write and delete, and a stranger see nothing', async () => {
    const { userId, companyId } = await seedCompany()
    const payTypeId = await insertPayType(companyId)
    const mapId = await insertMap(companyId, { payTypeId })
    const stranger = await insertAuthUser()

    const memberView = await withUserContext(userId, (client) =>
      client.query(`SELECT id FROM public.salary_pay_code_maps WHERE id = $1`, [mapId]),
    )
    expect(memberView.rows).toHaveLength(1)
    const strangerView = await withUserContext(stranger, (client) =>
      client.query(`SELECT id FROM public.salary_pay_code_maps WHERE id = $1`, [mapId]),
    )
    expect(strangerView.rows).toHaveLength(0)

    const created = await withUserContext(userId, (client) =>
      client.query(
        `INSERT INTO public.salary_pay_code_maps (company_id, source, external_code, pay_type_id) VALUES ($1, 'planday', '320', $2)`,
        [companyId, payTypeId],
      ),
    )
    expect(created.rowCount).toBe(1)
    const updated = await withUserContext(userId, (client) =>
      client.query(`UPDATE public.salary_pay_code_maps SET pay_type_id = NULL WHERE id = $1`, [mapId]),
    )
    expect(updated.rowCount).toBe(1)
    const deleted = await withUserContext(userId, (client) =>
      client.query(`DELETE FROM public.salary_pay_code_maps WHERE id = $1`, [mapId]),
    )
    expect(deleted.rowCount).toBe(1)
  })

  it("refuses a viewer's and a stranger's writes", async () => {
    const { companyId } = await seedCompany()
    const payTypeId = await insertPayType(companyId)
    const mapId = await insertMap(companyId, { payTypeId })
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
    const stranger = await insertAuthUser()

    for (const userId of [viewer, stranger]) {
      await expect(
        withUserContext(userId, (client) =>
          client.query(
            `INSERT INTO public.salary_pay_code_maps (company_id, source, external_code) VALUES ($1, 'planday', '999')`,
            [companyId],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' })
      const updated = await withUserContext(userId, (client) =>
        client.query(`UPDATE public.salary_pay_code_maps SET pay_type_id = NULL WHERE id = $1`, [mapId]),
      )
      expect(updated.rowCount).toBe(0)
      const deleted = await withUserContext(userId, (client) =>
        client.query(`DELETE FROM public.salary_pay_code_maps WHERE id = $1`, [mapId]),
      )
      expect(deleted.rowCount).toBe(0)
    }

    const stored = await getPool().query<{ pay_type_id: string | null }>(
      `SELECT pay_type_id FROM public.salary_pay_code_maps WHERE id = $1`,
      [mapId],
    )
    expect(stored.rows[0].pay_type_id).toBe(payTypeId)
  })
})

describe('salary_pay_code_maps constraints', () => {
  it('keeps one mapping per sender and code, whatever its case', async () => {
    const { companyId } = await seedCompany()
    await insertMap(companyId, { code: 'ob1' })
    await expect(insertMap(companyId, { code: 'OB1' })).rejects.toMatchObject({ code: '23505' })
    // Another sender's same code is its own mapping.
    await expect(insertMap(companyId, { code: 'OB1', source: 'timezynk' })).resolves.toBeTruthy()
  })

  it('refuses a blank or padded code, a code over 40 characters and a malformed source', async () => {
    const { companyId } = await seedCompany()
    await expect(insertMap(companyId, { code: '' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertMap(companyId, { code: ' 310' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertMap(companyId, { code: 'x'.repeat(41) })).rejects.toMatchObject({ code: '23514' })
    await expect(insertMap(companyId, { source: 'Planday' })).rejects.toMatchObject({ code: '23514' })
    await expect(insertMap(companyId, { code: 'ÖT1' })).resolves.toBeTruthy()
  })

  it('never names another company\'s pay type, and takes null for "leave the code out"', async () => {
    const { companyId } = await seedCompany()
    const other = await seedCompany()
    const foreignType = await insertPayType(other.companyId)
    await expect(insertMap(companyId, { payTypeId: foreignType })).rejects.toMatchObject({ code: '23503' })
    await expect(insertMap(companyId, { code: '510', payTypeId: null })).resolves.toBeTruthy()
  })
})
