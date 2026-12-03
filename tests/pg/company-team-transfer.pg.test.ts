import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261129233000_company_team_transfer_requests.sql: a byrå asks to
// take a customer's existing company into its client list, and the owner's yes
// moves it (accept_company_team_transfer).
//
//   1. a yes moves the company to the byrå team, gives the byrå's all-company
//      members access, keeps every existing member, clears the old customer
//      number and marks the ask accepted
//   2. only the company's owner can say yes; an owner who also runs the byrå
//      asks and says yes themselves (lib/clients/take-in.ts moveOwnCompanyIn)
//   3. an answered ask, another byrå's client, or an ask from someone who no
//      longer runs the byrå is refused, and nothing moves
//   4. one open ask per company
//   5. neither the table nor the function is reachable from a user session

async function insertTeam(ownerId: string, kind: 'personal' | 'byra'): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Team', $2, $3)`, [id, ownerId, kind])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [id, ownerId])
  return id
}

async function insertCompany(ownerId: string, teamId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id, byra_client_number)
     VALUES ($1, 'Kund AB', 'aktiebolag', $2, $3, 'K-1')`,
    [id, ownerId, teamId],
  )
  await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`, [id, ownerId])
  return id
}

async function addCompanyMember(companyId: string, userId: string, role: string): Promise<void> {
  await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, $3, 'direct')`, [companyId, userId, role])
}

async function insertAsk(companyId: string, teamId: string, requestedBy: string, status = 'pending'): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.company_team_transfer_requests (company_id, team_id, requested_by, status, decided_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'pending' THEN NULL ELSE now() END) RETURNING id`,
    [companyId, teamId, requestedBy, status],
  )
  return rows[0]!.id
}

async function accept(requestId: string, userId: string): Promise<void> {
  await runAsServiceRole((client) => client.query(`SELECT public.accept_company_team_transfer($1, $2)`, [requestId, userId]))
}

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

async function companyRow(companyId: string) {
  const { rows } = await getPool().query<{ team_id: string; byra_client_number: string | null }>(
    `SELECT team_id, byra_client_number FROM public.companies WHERE id = $1`,
    [companyId],
  )
  return rows[0]!
}

async function membersOf(companyId: string): Promise<Map<string, { role: string; source: string }>> {
  const { rows } = await getPool().query<{ user_id: string; role: string; source: string }>(
    `SELECT user_id, role, source FROM public.company_members WHERE company_id = $1`,
    [companyId],
  )
  return new Map(rows.map((r) => [r.user_id, { role: r.role, source: r.source }]))
}

async function askStatus(requestId: string) {
  const { rows } = await getPool().query<{ status: string; decided_by: string | null; decided_at: Date | null }>(
    `SELECT status, decided_by, decided_at FROM public.company_team_transfer_requests WHERE id = $1`,
    [requestId],
  )
  return rows[0]!
}

/** A customer with their own company, and a byrå whose owner the customer invited. */
async function seed() {
  const customerId = await insertAuthUser()
  const personalTeam = await insertTeam(customerId, 'personal')
  const companyId = await insertCompany(customerId, personalTeam)
  const byraOwnerId = await insertAuthUser()
  const byraTeam = await insertTeam(byraOwnerId, 'byra')
  await addCompanyMember(companyId, byraOwnerId, 'member')
  return { customerId, personalTeam, companyId, byraOwnerId, byraTeam }
}

describe('accept_company_team_transfer', () => {
  it("moves the company into the byrå's client list on the owner's yes", async () => {
    const { customerId, companyId, byraOwnerId, byraTeam } = await seed()
    const colleague = await insertAuthUser()
    await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'member')`, [byraTeam, colleague])
    const limited = await insertAuthUser()
    await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role, all_companies) VALUES ($1, $2, 'member', false)`, [byraTeam, limited])
    const bookkeeper = await insertAuthUser()
    await addCompanyMember(companyId, bookkeeper, 'member')
    const requestId = await insertAsk(companyId, byraTeam, byraOwnerId)

    await accept(requestId, customerId)

    expect(await companyRow(companyId)).toEqual({ team_id: byraTeam, byra_client_number: null })
    const members = await membersOf(companyId)
    // Nobody is lost, and the owner stays the owner.
    expect(members.get(customerId)).toEqual({ role: 'owner', source: 'direct' })
    expect(members.get(bookkeeper)).toEqual({ role: 'member', source: 'direct' })
    // The byrå owner's direct row stays as the customer gave it; the colleague comes through the team.
    expect(members.get(byraOwnerId)).toEqual({ role: 'member', source: 'direct' })
    expect(members.get(colleague)).toEqual({ role: 'member', source: 'team' })
    expect(members.has(limited)).toBe(false)
    expect(await askStatus(requestId)).toMatchObject({ status: 'accepted', decided_by: customerId })
  })

  it('moves a company whose owner runs the byrå on their own ask and yes', async () => {
    // A consultant's own client company, created in their personal team.
    const consultant = await insertAuthUser()
    const personalTeam = await insertTeam(consultant, 'personal')
    const byraTeam = await insertTeam(consultant, 'byra')
    const companyId = await insertCompany(consultant, personalTeam)
    const requestId = await insertAsk(companyId, byraTeam, consultant)

    await accept(requestId, consultant)

    expect(await companyRow(companyId)).toEqual({ team_id: byraTeam, byra_client_number: null })
    expect((await membersOf(companyId)).get(consultant)).toEqual({ role: 'owner', source: 'direct' })
    expect(await askStatus(requestId)).toMatchObject({ status: 'accepted', decided_by: consultant })
  })

  it('refuses anyone but the owner', async () => {
    const { personalTeam, companyId, byraOwnerId, byraTeam } = await seed()
    const admin = await insertAuthUser()
    await addCompanyMember(companyId, admin, 'admin')
    const requestId = await insertAsk(companyId, byraTeam, byraOwnerId)

    expect(await sqlstateOf(() => accept(requestId, admin))).toBe('42501')
    expect(await sqlstateOf(() => accept(requestId, byraOwnerId))).toBe('42501')
    expect((await companyRow(companyId)).team_id).toBe(personalTeam)
    expect((await askStatus(requestId)).status).toBe('pending')
  })

  it('refuses an answered ask', async () => {
    const { customerId, personalTeam, companyId, byraOwnerId, byraTeam } = await seed()
    const requestId = await insertAsk(companyId, byraTeam, byraOwnerId, 'declined')

    expect(await sqlstateOf(() => accept(requestId, customerId))).toBe('22023')
    expect((await companyRow(companyId)).team_id).toBe(personalTeam)
  })

  it("refuses to take another byrå's client", async () => {
    const { customerId, companyId, byraOwnerId, byraTeam } = await seed()
    const otherByraOwner = await insertAuthUser()
    const otherByra = await insertTeam(otherByraOwner, 'byra')
    await getPool().query(`UPDATE public.companies SET team_id = $2 WHERE id = $1`, [companyId, otherByra])
    const requestId = await insertAsk(companyId, byraTeam, byraOwnerId)

    expect(await sqlstateOf(() => accept(requestId, customerId))).toBe('22023')
    expect((await companyRow(companyId)).team_id).toBe(otherByra)
  })

  it('refuses an ask from someone who no longer runs the byrå', async () => {
    const { customerId, personalTeam, companyId, byraTeam } = await seed()
    const formerAdmin = await insertAuthUser()
    await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'member')`, [byraTeam, formerAdmin])
    const requestId = await insertAsk(companyId, byraTeam, formerAdmin)

    expect(await sqlstateOf(() => accept(requestId, customerId))).toBe('22023')
    expect((await companyRow(companyId)).team_id).toBe(personalTeam)
  })

  it('refuses a team that is not a byrå', async () => {
    const { customerId, personalTeam, companyId } = await seed()
    const stranger = await insertAuthUser()
    const strangersTeam = await insertTeam(stranger, 'personal')
    const requestId = await insertAsk(companyId, strangersTeam, stranger)

    expect(await sqlstateOf(() => accept(requestId, customerId))).toBe('22023')
    expect((await companyRow(companyId)).team_id).toBe(personalTeam)
  })
})

describe('company_team_transfer_requests', () => {
  it('holds one open ask per company', async () => {
    const { companyId, byraOwnerId, byraTeam } = await seed()
    await insertAsk(companyId, byraTeam, byraOwnerId)
    const otherOwner = await insertAuthUser()
    const otherByra = await insertTeam(otherOwner, 'byra')

    expect(await sqlstateOf(() => insertAsk(companyId, otherByra, otherOwner))).toBe('23505')
    // An answered ask leaves room for a new one.
    await getPool().query(`UPDATE public.company_team_transfer_requests SET status = 'declined', decided_at = now() WHERE company_id = $1`, [companyId])
    await expect(insertAsk(companyId, otherByra, otherOwner)).resolves.toBeTruthy()
  })

  it('is out of reach for a user session, the owner included', async () => {
    const { customerId, companyId, byraOwnerId, byraTeam } = await seed()
    const requestId = await insertAsk(companyId, byraTeam, byraOwnerId)

    const read = await withUserContext(customerId, (client) =>
      client.query(`SELECT id FROM public.company_team_transfer_requests WHERE company_id = $1`, [companyId]).then(
        (r) => r.rows.length,
        (err: { code?: string }) => err.code,
      ),
    )
    expect([0, '42501']).toContain(read)
    expect(
      await sqlstateOf(() =>
        withUserContext(customerId, (client) => client.query(`SELECT public.accept_company_team_transfer($1, $2)`, [requestId, customerId])),
      ),
    ).toBe('42501')
    expect((await askStatus(requestId)).status).toBe('pending')
  })
})
