import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

/**
 * A company's answer whether Accounted's question agent may ask it
 * (migration 20261204104500_agent_questions_consent.sql,
 * src/lib/questions/consent.ts): no until someone answers, a yes always says
 * when, the answer names a real person, and the owner's own session writes it
 * (writeCompanySettings) while a plain member's write matches no row.
 */

async function seedSettings(): Promise<{ companyId: string; userId: string }> {
  const seeded = await seedCompany()
  await getPool().query(`INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)`, [seeded.userId, seeded.companyId])
  return seeded
}

type Answer = { allowed: boolean; at: Date | null; by: string | null }

async function answerOf(companyId: string): Promise<Answer> {
  const { rows } = await getPool().query<{
    agent_questions_allowed: boolean
    agent_questions_decided_at: Date | null
    agent_questions_decided_by: string | null
  }>(
    `SELECT agent_questions_allowed, agent_questions_decided_at, agent_questions_decided_by
       FROM public.company_settings WHERE company_id = $1`,
    [companyId],
  )
  const row = rows[0]!
  return { allowed: row.agent_questions_allowed, at: row.agent_questions_decided_at, by: row.agent_questions_decided_by }
}

/**
 * Writes the answer as the person's own session does, and hands back the
 * rows it changed as they then stand (the session's transaction is rolled
 * back afterwards, so they are read inside it).
 */
async function answerAs(userId: string, companyId: string, allowed: boolean): Promise<Answer[]> {
  await setActiveCompany(userId, companyId)
  return withUserContext(userId, async (client) => {
    await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`)
    const { rows } = await client.query<{
      agent_questions_allowed: boolean
      agent_questions_decided_at: Date | null
      agent_questions_decided_by: string | null
    }>(
      `UPDATE public.company_settings
          SET agent_questions_allowed = $2, agent_questions_decided_at = now(), agent_questions_decided_by = $3
        WHERE company_id = $1
        RETURNING agent_questions_allowed, agent_questions_decided_at, agent_questions_decided_by`,
      [companyId, allowed, userId],
    )
    return rows.map((row) => ({ allowed: row.agent_questions_allowed, at: row.agent_questions_decided_at, by: row.agent_questions_decided_by }))
  })
}

describe('company_settings.agent_questions_allowed (pg)', () => {
  it('is no, with nobody having answered, for a new company', async () => {
    const { companyId } = await seedSettings()
    expect(await answerOf(companyId)).toEqual({ allowed: false, at: null, by: null })
  })

  it('refuses a yes that does not say when it was given', async () => {
    const { companyId } = await seedSettings()
    await expect(
      getPool().query(`UPDATE public.company_settings SET agent_questions_allowed = true WHERE company_id = $1`, [companyId]),
    ).rejects.toMatchObject({ code: '23514' })
    expect((await answerOf(companyId)).allowed).toBe(false)
  })

  it('refuses an answer by someone who is not a person in auth.users', async () => {
    const { companyId } = await seedSettings()
    await expect(
      getPool().query(
        `UPDATE public.company_settings
            SET agent_questions_allowed = true, agent_questions_decided_at = now(), agent_questions_decided_by = $2
          WHERE company_id = $1`,
        [companyId, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23503' })
  })

  it("is saved by the owner's own session, a yes or a no, each with who and when", async () => {
    const { companyId, userId } = await seedSettings()
    const [yes] = await answerAs(userId, companyId, true)
    expect(yes).toMatchObject({ allowed: true, by: userId })
    expect(yes!.at).toBeInstanceOf(Date)
    const [no] = await answerAs(userId, companyId, false)
    expect(no).toMatchObject({ allowed: false, by: userId })
    expect(no!.at).toBeInstanceOf(Date)
  })

  it("is not changed by a plain member's session", async () => {
    const { companyId } = await seedSettings()
    const member = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: member, role: 'member' })
    expect(await answerAs(member, companyId, true)).toEqual([])
    expect(await answerOf(companyId)).toEqual({ allowed: false, at: null, by: null })
  })
})
