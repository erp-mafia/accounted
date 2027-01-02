import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { beforeAll, describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember, setActiveCompany } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20270102134603_access_helpers_keep_their_plan: the functions row
 * security and the posting triggers ask who the caller is and what they may do.
 *
 * The first part is their contract, one table for each question. The second
 * keeps them cheap: a policy is asked in every statement, so no policy may ask
 * a function that Postgres plans anew in every statement.
 *
 * A request that names its company: request-company-pin.pg.test.ts.
 */

const ROLES = ['owner', 'admin', 'member', 'viewer', 'invoicer'] as const

/** Everything the helpers say about one company to one person, whose active company it is. */
const askAbout = (companyId: string) => async (client: PoolClient) => {
  const { rows } = await client.query(
    `SELECT $1::uuid IN (SELECT public.user_company_ids()) AS sees,
            $1::uuid IN (SELECT public.invoicer_company_ids()) AS invoices,
            public.caller_is_company_member($1) AS member,
            public.caller_can_write_company($1) AS "writesIt",
            public.user_is_company_admin($1) AS admin,
            public.current_active_company_id() = $1 AS active,
            public.current_user_can_write() AS "writesActive"`,
    [companyId],
  )
  return rows[0]
}

const answers = (sees: boolean, invoices: boolean, writes: boolean, admin: boolean) => ({
  sees,
  invoices,
  member: sees,
  writesIt: writes,
  admin,
  active: true,
  writesActive: writes,
})

describe('what the access helpers answer', () => {
  let companyId: string
  const person = {} as Record<(typeof ROLES)[number], string>

  beforeAll(async () => {
    for (const role of ROLES) person[role] = await insertAuthUser()
    companyId = await insertCompany({ createdBy: person.owner })
    for (const role of ROLES) {
      await insertCompanyMember({ companyId, userId: person[role], role })
      await setActiveCompany(person[role], companyId)
    }
  })

  it.each([
    ['owner', answers(true, false, true, true)],
    ['admin', answers(true, false, true, true)],
    ['member', answers(true, false, true, false)],
    ['viewer', answers(true, false, false, false)],
    ['invoicer', answers(false, true, false, false)],
  ] as const)('%s', async (role, expected) => {
    expect(await withUserContext(person[role], askAbout(companyId))).toEqual(expected)
  })

  it('someone from outside, another company, and no company', async () => {
    const outsider = await insertAuthUser()
    const nothing = answers(false, false, false, false)
    expect(await withUserContext(outsider, askAbout(companyId))).toEqual({ ...nothing, active: null })
    const otherId = await insertCompany({ createdBy: outsider })
    await withUserContext(person.owner, async (client) => {
      expect(await askAbout(otherId)(client)).toEqual({ ...nothing, active: false, writesActive: true })
      const { rows } = await client.query(
        `SELECT public.caller_is_company_member(NULL) AS member, public.caller_can_write_company(NULL) AS writes,
                public.user_is_company_admin(NULL) AS admin, public.caller_is_team_owner(NULL) AS team`,
      )
      expect(rows[0]).toEqual({ member: false, writes: false, admin: false, team: false })
    })
  })

  it('an archived company is out of sight, and the next one is active', async () => {
    const userId = await insertAuthUser()
    const [first, second, archived] = [
      await insertCompany({ createdBy: userId }),
      await insertCompany({ createdBy: userId }),
      await insertCompany({ createdBy: userId }),
    ]
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role, created_at)
       VALUES ($1, $4, 'viewer', '2026-02-01'), ($2, $4, 'owner', '2026-03-01'), ($3, $4, 'owner', '2026-01-01')
       ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role, created_at = EXCLUDED.created_at`,
      [first, second, archived, userId],
    )
    await setActiveCompany(userId, second)
    expect(await withUserContext(userId, askAbout(second))).toEqual(answers(true, false, true, true))

    await setActiveCompany(userId, archived)
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [archived])
    await withUserContext(userId, async (client) => {
      // Still the owner of it: the triggers of an archived company give the refusal.
      expect(await askAbout(archived)(client)).toEqual({
        ...answers(false, false, true, true),
        active: false,
        writesActive: false,
      })
      // The oldest membership that is left, where this person only reads.
      expect(await askAbout(first)(client)).toMatchObject({ active: true, writesActive: false })
    })

    const invoicer = await insertAuthUser()
    await insertCompanyMember({ companyId: archived, userId: invoicer, role: 'invoicer' })
    expect(await withUserContext(invoicer, askAbout(archived))).toMatchObject({ invoices: false, active: null })
  })

  it('teams: who is in, who runs them, and which clients they reach', async () => {
    const [lead, limited, colleague] = [await insertAuthUser(), await insertAuthUser(), await insertAuthUser()]
    const [byra, personal] = [randomUUID(), randomUUID()]
    await getPool().query(
      `INSERT INTO public.teams (id, name, kind, created_by) VALUES ($1, 'Byrå', 'byra', $3), ($2, 'Egen', 'personal', $3)`,
      [byra, personal, lead],
    )
    await getPool().query(
      `INSERT INTO public.team_members (team_id, user_id, role, all_companies)
       VALUES ($1, $3, 'owner', true), ($1, $4, 'admin', false), ($1, $5, 'member', true), ($2, $5, 'owner', true)`,
      [byra, personal, lead, limited, colleague],
    )
    const [client, readOnly, invoicing, archived, own] = [
      await insertCompany({ createdBy: lead }),
      await insertCompany({ createdBy: lead }),
      await insertCompany({ createdBy: lead }),
      await insertCompany({ createdBy: lead }),
      await insertCompany({ createdBy: colleague }),
    ]
    await getPool().query(
      `UPDATE public.companies SET team_id = CASE WHEN id = $2 THEN $3::uuid ELSE $4::uuid END WHERE id = ANY ($1)`,
      [[client, readOnly, invoicing, archived, own], own, personal, byra],
    )
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role)
       VALUES ($1, $6, 'member'), ($2, $6, 'viewer'), ($3, $6, 'invoicer'), ($4, $6, 'member'), ($5, $6, 'owner')
       ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [client, readOnly, invoicing, archived, own, colleague],
    )
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [archived])

    const ask = async (db: PoolClient) => {
      const { rows } = await db.query(
        `SELECT ARRAY(SELECT t FROM public.user_team_ids() t ORDER BY t = $1 DESC) AS teams,
                public.user_is_team_admin($1) AS admin, public.caller_is_team_owner($1) AS owner,
                public.caller_is_team_owner($2) AS "ownsPersonal",
                (SELECT jsonb_object_agg(t.team_id, t.manages) FROM public.byra_time_teams() t) AS time,
                ARRAY(SELECT c.company_id FROM public.byra_task_clients() c
                      ORDER BY array_position($3::uuid[], c.company_id)) AS reads,
                ARRAY(SELECT c.company_id FROM public.byra_task_clients(true) c
                      ORDER BY array_position($3::uuid[], c.company_id)) AS writes`,
        [byra, personal, [client, readOnly, invoicing, archived, own]],
      )
      return rows[0]
    }
    const inByra = { teams: [byra], admin: false, owner: false, ownsPersonal: false, time: { [byra]: false } }
    expect(await withUserContext(lead, ask)).toMatchObject({ ...inByra, admin: true, owner: true, time: { [byra]: true } })
    expect(await withUserContext(limited, ask)).toMatchObject(inByra)
    expect(await withUserContext(colleague, ask)).toEqual({
      ...inByra,
      teams: [byra, personal],
      ownsPersonal: true,
      reads: [client, readOnly],
      writes: [client],
    })
  })

  it.each([
    ['{"role":"authenticated"}', true],
    ['{"role":"anon"}', true],
    ['{"role":"service_role"}', false],
    ['{}', false],
    ['', false],
  ])('the caller is an end user with the claims %j: %s', async (claims, expected) => {
    const { rows } = await getPool().query(
      `SELECT public.jwt_caller_is_end_user() AS answer FROM (SELECT set_config('request.jwt.claims', $1, true) OFFSET 0) claims`,
      [claims],
    )
    expect(rows[0].answer).toBe(expected)
  })
})

describe('what the access helpers cost', () => {
  /** SQL functions that cannot be inlined: each statement that calls one parses and plans its body again. */
  const PLANNED_ANEW = `l.lanname = 'sql' AND (p.prosecdef OR p.proconfig IS NOT NULL)`

  it('no policy asks a function that is planned anew in every statement', async () => {
    const { rows } = await getPool().query<{ fn: string }>(
      `SELECT DISTINCT p.oid::regprocedure::text AS fn
       FROM pg_depend d
       JOIN pg_proc p ON p.oid = d.refobjid
       JOIN pg_language l ON l.oid = p.prolang
       WHERE d.classid = 'pg_policy'::regclass AND d.refclassid = 'pg_proc'::regclass AND ${PLANNED_ANEW}
       ORDER BY 1`,
    )
    // Write the function in PL/pgSQL (RETURN ... / RETURN QUERY ...): it keeps the plan.
    expect(rows.map((row) => row.fn)).toEqual([])
  })

  it('nor does a policy or a posting trigger ask one through another function', async () => {
    const { rows } = await getPool().query<{ fn: string }>(
      `SELECT p.oid::regprocedure::text AS fn
       FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.pronamespace = 'public'::regnamespace AND ${PLANNED_ANEW}
         AND p.proname IN ('jwt_caller_is_end_user', 'caller_is_company_member', 'byra_task_clients_for')
       ORDER BY 1`,
    )
    expect(rows.map((row) => row.fn)).toEqual([])
  })
})
