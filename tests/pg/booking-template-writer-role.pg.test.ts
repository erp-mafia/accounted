/**
 * 20270101130200_booking_template_writer_role.sql: a company's own booking
 * templates are changed by those who keep that company's books (owner, admin,
 * member), and read by every member. A template the byrå shares has no company
 * and follows its own policies.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

type Role = 'admin' | 'member' | 'viewer'

const INSERT = `INSERT INTO public.booking_template_library (company_id, created_by, name, lines)
                VALUES ($1, $2, 'Hyra', '[]'::jsonb) RETURNING id`
const UPDATE = `UPDATE public.booking_template_library SET name = 'Annat namn' WHERE id = $1`
const DELETE = `DELETE FROM public.booking_template_library WHERE id = $1`

/** A template in one company, and the owner of another, working there, who has `role` in the first. */
async function seedTemplate(role: Role) {
  const books = await seedCompany()
  const own = await seedCompany()
  await insertCompanyMember({ companyId: books.companyId, userId: own.userId, role })
  await setActiveCompany(own.userId, own.companyId)
  const { rows } = await getPool().query<{ id: string }>(INSERT, [books.companyId, books.userId])
  return { caller: own.userId, own, templateId: rows[0]!.id }
}

describe("a company's own booking templates (pg)", () => {
  it.each([
    ['a change', UPDATE],
    ['a removal', DELETE],
  ])('refuses %s from someone who only reads those books', async (_what, sql) => {
    const s = await seedTemplate('viewer')
    await expect(withUserContext(s.caller, (c) => c.query(sql, [s.templateId]))).rejects.toMatchObject({ code: '42501' })
  })

  it('still shows them to someone who only reads those books', async () => {
    const s = await seedTemplate('viewer')
    const seen = await withUserContext(s.caller, (c) =>
      c.query<{ name: string }>(`SELECT name FROM public.booking_template_library WHERE id = $1`, [s.templateId]),
    )
    expect(seen.rows).toEqual([{ name: 'Hyra' }])
  })

  it.each(['admin', 'member'] as const)('still takes a change and a removal from a %s', async (role) => {
    const s = await seedTemplate(role)
    for (const sql of [UPDATE, DELETE]) {
      expect((await withUserContext(s.caller, (c) => c.query(sql, [s.templateId]))).rowCount).toBe(1)
    }
  })

  it('still takes a new template from the one who keeps the books', async () => {
    const s = await seedTemplate('viewer')
    expect((await withUserContext(s.caller, (c) => c.query(INSERT, [s.own.companyId, s.caller]))).rowCount).toBe(1)
  })

  it('still takes a change on the service path', async () => {
    const s = await seedTemplate('viewer')
    expect((await runAsServiceRole((c) => c.query(UPDATE, [s.templateId]))).rowCount).toBe(1)
  })
})

describe('a booking template the byrå shares (pg)', () => {
  it('is changed by its team as before', async () => {
    const { userId, companyId } = await seedCompany()
    await setActiveCompany(userId, companyId)
    const teamId = randomUUID()
    await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [teamId, userId])
    await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [teamId, userId])
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.booking_template_library (team_id, created_by, name, lines)
       VALUES ($1, $2, 'Byråmall', '[]'::jsonb) RETURNING id`,
      [teamId, userId],
    )
    expect((await withUserContext(userId, (c) => c.query(UPDATE, [rows[0]!.id]))).rowCount).toBe(1)
  })
})
