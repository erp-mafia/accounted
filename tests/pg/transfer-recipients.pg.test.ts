import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

const INSERT = `INSERT INTO public.transfer_recipients (company_id, name, clearing_number, account_number, created_by)
  VALUES ($1, $2, $3, $4, $5) RETURNING id`
async function seed() {
  const ctx = await seedCompany()
  await setActiveCompany(ctx.userId, ctx.companyId)
  return ctx
}
const add = async (ctx: { companyId: string; userId: string }) =>
  (await getPool().query<{ id: string }>(INSERT, [ctx.companyId, 'Anna', '9751', '1234567', ctx.userId])).rows[0]!.id

describe('transfer_recipients', () => {
  it('lets a writer add, rename and remove a recipient but never change its account', async () => {
    const ctx = await seed()
    await withUserContext(ctx.userId, async client => {
      const id = (await client.query(INSERT, [ctx.companyId, 'Anna', '9751', '1234567', ctx.userId])).rows[0].id
      expect((await client.query("UPDATE public.transfer_recipients SET name = 'Anna Ek' WHERE id = $1", [id])).rowCount).toBe(1)
      await client.query('SAVEPOINT account')
      await expect(client.query("UPDATE public.transfer_recipients SET account_number = '7654321' WHERE id = $1", [id])).rejects.toThrow(/permission denied/)
      await client.query('ROLLBACK TO SAVEPOINT account')
      expect((await client.query('DELETE FROM public.transfer_recipients WHERE id = $1', [id])).rowCount).toBe(1)
    })
  })
  it('lets a viewer read but not write, and shows another company nothing', async () => {
    const ctx = await seed(), other = await seed(), viewer = await insertAuthUser(), id = await add(ctx)
    await insertCompanyMember({ companyId: ctx.companyId, userId: viewer, role: 'viewer' })
    await setActiveCompany(viewer, ctx.companyId)
    await withUserContext(viewer, async client => {
      expect((await client.query('SELECT id FROM public.transfer_recipients WHERE id = $1', [id])).rowCount).toBe(1)
      expect((await client.query('DELETE FROM public.transfer_recipients WHERE id = $1', [id])).rowCount).toBe(0)
      await expect(client.query(INSERT, [ctx.companyId, 'Bo', '9751', '7654321', viewer])).rejects.toThrow(/row-level security/)
    })
    await withUserContext(other.userId, async client => {
      expect((await client.query('SELECT id FROM public.transfer_recipients WHERE id = $1', [id])).rowCount).toBe(0)
      expect((await client.query('DELETE FROM public.transfer_recipients WHERE id = $1', [id])).rowCount).toBe(0)
      await expect(client.query(INSERT, [ctx.companyId, 'Bo', '9751', '7654321', other.userId])).rejects.toThrow(/row-level security/)
    })
  })
  it('keeps one row per account and refuses an account that cannot be paid', async () => {
    const ctx = await seed()
    await add(ctx)
    await expect(add(ctx)).rejects.toThrow(/duplicate key/)
    for (const [clearing, account] of [['12', '1234567'], ['97512', '1234567'], ['9751', '1234'], ['9751', '12a4567']])
      await expect(getPool().query(INSERT, [ctx.companyId, 'Bo', clearing, account, ctx.userId])).rejects.toThrow(/check constraint/)
  })
})
