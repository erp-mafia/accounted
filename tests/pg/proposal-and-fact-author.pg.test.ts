import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from '@/tests/pg/fixtures'

// Tests for 20261213121810_proposals_and_facts_keep_their_author.sql: a
// proposal (pending_operations.user_id) and a saved fact
// (agent_memory.created_by_user_id) name the person they were written for, and
// go on naming that person. A session writes in its own name only; the server
// names the person it writes for. Colleagues still decide each other's
// proposals and edit each other's facts.

/** One statement as the person's own session, rolled back. */
const asSession = (userId: string, sql: string, params: unknown[]) =>
  withUserContext(userId, async (c) => (await c.query(sql, params)).rows)

/** One statement as the server (the service role), committed. */
const asServer = (sql: string, params: unknown[]) => runAsServiceRole(async (c) => (await c.query(sql, params)).rows)

/** A company with two people who may write in it, both with it as their active company. */
async function seedColleagues(): Promise<{ companyId: string; author: string; colleague: string }> {
  const { userId: author, companyId } = await seedCompany()
  const colleague = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: colleague, role: 'member' })
  await setActiveCompany(author, companyId)
  await setActiveCompany(colleague, companyId)
  return { companyId, author, colleague }
}

describe('a proposal keeps the person it was staged for', () => {
  const STAGE = `INSERT INTO public.pending_operations (company_id, user_id, operation_type, title, params, actor_type)
                 VALUES ($1, $2, 'create_supplier', 'Skapa leverantör', '{}', $3) RETURNING id, user_id`
  const GIVE = `UPDATE public.pending_operations SET user_id = $2 WHERE id = $1`
  const FROZEN = { code: '23514', message: 'pending_operations.user_id is frozen after insert' }

  it('a session stages in its own name only, and the server for the person it names', async () => {
    const { companyId, author, colleague } = await seedColleagues()

    await expect(asSession(author, STAGE, [companyId, colleague, 'agent_chat'])).rejects.toMatchObject({ code: '42501' })
    expect(await asSession(author, STAGE, [companyId, author, 'agent_chat'])).toMatchObject([{ user_id: author }])
    expect(await asServer(STAGE, [companyId, colleague, 'api_key'])).toMatchObject([{ user_id: colleague }])
  })

  it('takes no other name, from the person, a colleague or the server', async () => {
    const { companyId, author, colleague } = await seedColleagues()
    const [{ id }] = await asServer(STAGE, [companyId, author, 'api_key'])

    await expect(asSession(author, GIVE, [id, colleague])).rejects.toMatchObject(FROZEN)
    await expect(asSession(colleague, GIVE, [id, colleague])).rejects.toMatchObject(FROZEN)
    await expect(asServer(GIVE, [id, colleague])).rejects.toMatchObject(FROZEN)
  })

  it('a colleague still decides it, and it names the same person', async () => {
    const { companyId, author, colleague } = await seedColleagues()
    const [{ id }] = await asServer(STAGE, [companyId, author, 'api_key'])

    expect(
      await asSession(
        colleague,
        `UPDATE public.pending_operations SET status = 'rejected', resolved_at = now(), rejection_reason = 'Dubblett'
          WHERE id = $1 RETURNING status, user_id`,
        [id],
      ),
    ).toEqual([{ status: 'rejected', user_id: author }])
  })
})

describe('a saved fact keeps the person who saved it', () => {
  const SAVE = `INSERT INTO public.agent_memory (company_id, created_by_user_id, kind, content, source)
                VALUES ($1, $2, 'fact', 'Hyran betalas den 25:e.', 'user_taught') RETURNING id, created_by_user_id`
  const GIVE = `UPDATE public.agent_memory SET created_by_user_id = $2 WHERE id = $1`
  const FROZEN = { code: '23514', message: 'agent_memory.created_by_user_id is frozen after insert' }

  it('a session saves in its own name only, and the server for the person it names', async () => {
    const { companyId, author, colleague } = await seedColleagues()

    await expect(asSession(author, SAVE, [companyId, colleague])).rejects.toMatchObject({ code: '42501' })
    await expect(asSession(author, SAVE, [companyId, null])).rejects.toMatchObject({ code: '42501' })
    expect(await asSession(author, SAVE, [companyId, author])).toMatchObject([{ created_by_user_id: author }])
    expect(await asServer(SAVE, [companyId, colleague])).toMatchObject([{ created_by_user_id: colleague }])
  })

  it('takes no other name, and is not left without one, by the person, a colleague or the server', async () => {
    const { companyId, author, colleague } = await seedColleagues()
    const [{ id }] = await asServer(SAVE, [companyId, author])

    await expect(asSession(author, GIVE, [id, colleague])).rejects.toMatchObject(FROZEN)
    await expect(asSession(author, GIVE, [id, null])).rejects.toMatchObject(FROZEN)
    await expect(asSession(colleague, GIVE, [id, colleague])).rejects.toMatchObject(FROZEN)
    await expect(asServer(GIVE, [id, colleague])).rejects.toMatchObject(FROZEN)
  })

  it('a colleague still edits and pins it, and it names the same person', async () => {
    const { companyId, author, colleague } = await seedColleagues()
    const [{ id }] = await asServer(SAVE, [companyId, author])

    expect(
      await asSession(
        colleague,
        `UPDATE public.agent_memory SET content = 'Hyran betalas den 28:e.', is_pinned = true
          WHERE id = $1 RETURNING content, is_pinned, created_by_user_id`,
        [id],
      ),
    ).toEqual([{ content: 'Hyran betalas den 28:e.', is_pinned: true, created_by_user_id: author }])
  })

  it("where the author's auth.users row is deleted, the fact stays, with no name on it", async () => {
    const { companyId, colleague } = await seedColleagues()
    const [{ id }] = await asServer(SAVE, [companyId, colleague])

    await getPool().query(`DELETE FROM auth.users WHERE id = $1`, [colleague])
    const { rows } = await getPool().query(`SELECT created_by_user_id FROM public.agent_memory WHERE id = $1`, [id])
    expect(rows).toEqual([{ created_by_user_id: null }])
  })
})
