import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'

// Tests for 20261216113000_transfer_company_ownership.sql: the owner hands the
// owner role to a direct admin of the company in one step, the old owner
// becomes an admin, and the function refuses everything else. Only the
// service role runs it (POST /api/company/members/[id]/owner).

const TRANSFER = `SELECT public.transfer_company_ownership($1, $2, $3) AS new_owner`

async function memberId(companyId: string, userId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.company_members WHERE company_id = $1 AND user_id = $2`,
    [companyId, userId],
  )
  return rows[0]!.id
}

async function roles(companyId: string): Promise<Record<string, string>> {
  const { rows } = await getPool().query<{ user_id: string; role: string }>(
    `SELECT user_id, role FROM public.company_members WHERE company_id = $1`,
    [companyId],
  )
  return Object.fromEntries(rows.map((r) => [r.user_id, r.role]))
}

/** A company with its owner and one direct admin. */
async function seedOwnerAndAdmin(): Promise<{ companyId: string; owner: string; admin: string }> {
  const { userId: owner, companyId } = await seedCompany()
  const admin = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: admin, role: 'admin' })
  return { companyId, owner, admin }
}

function transfer(companyId: string, fromUserId: string, toMemberId: string) {
  return runAsServiceRole((c) => c.query<{ new_owner: string }>(TRANSFER, [companyId, fromUserId, toMemberId]))
}

describe('transfer_company_ownership hands the company over', () => {
  it('makes the admin the owner and the old owner an admin, leaving one owner', async () => {
    const { companyId, owner, admin } = await seedOwnerAndAdmin()

    const { rows } = await transfer(companyId, owner, await memberId(companyId, admin))

    expect(rows[0]!.new_owner).toBe(admin)
    expect(await roles(companyId)).toEqual({ [owner]: 'admin', [admin]: 'owner' })
  })

  it('lets the new owner hand it back', async () => {
    const { companyId, owner, admin } = await seedOwnerAndAdmin()
    await transfer(companyId, owner, await memberId(companyId, admin))

    await transfer(companyId, admin, await memberId(companyId, owner))

    expect(await roles(companyId)).toEqual({ [owner]: 'owner', [admin]: 'admin' })
  })

  it('frees the old owner to erase their account, which an owned company blocks', async () => {
    const { companyId, owner, admin } = await seedOwnerAndAdmin()
    const owned = `SELECT count(*)::int AS n FROM public.company_members cm
                     JOIN public.companies c ON c.id = cm.company_id
                    WHERE cm.user_id = $1 AND cm.role = 'owner' AND c.archived_at IS NULL`
    expect((await getPool().query<{ n: number }>(owned, [owner])).rows[0]!.n).toBe(1)

    await transfer(companyId, owner, await memberId(companyId, admin))

    expect((await getPool().query<{ n: number }>(owned, [owner])).rows[0]!.n).toBe(0)
  })
})

describe('transfer_company_ownership refuses, and changes nothing', () => {
  it('a caller who is not the owner, an admin included (42501)', async () => {
    const { companyId, owner, admin } = await seedOwnerAndAdmin()
    const other = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: other, role: 'admin' })
    const before = await roles(companyId)

    await expect(transfer(companyId, admin, await memberId(companyId, other))).rejects.toMatchObject({
      code: '42501',
    })
    // A person outside the company is no owner either.
    await expect(
      transfer(companyId, await insertAuthUser(), await memberId(companyId, admin)),
    ).rejects.toMatchObject({ code: '42501' })
    expect(await roles(companyId)).toEqual(before)
    expect(before[owner]).toBe('owner')
  })

  it('a member of another company (P0002)', async () => {
    const { companyId, owner } = await seedOwnerAndAdmin()
    const elsewhere = await seedOwnerAndAdmin()
    const before = await roles(companyId)

    await expect(
      transfer(companyId, owner, await memberId(elsewhere.companyId, elsewhere.admin)),
    ).rejects.toMatchObject({ code: 'P0002' })
    expect(await roles(companyId)).toEqual(before)
  })

  it.each(['member', 'viewer', 'invoicer'] as const)('the role %s, which must be raised to admin first', async (role) => {
    const { companyId, owner } = await seedOwnerAndAdmin()
    const person = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: person, role })
    const before = await roles(companyId)

    await expect(transfer(companyId, owner, await memberId(companyId, person))).rejects.toMatchObject({
      code: '22023',
      detail: 'not_admin',
    })
    expect(await roles(companyId)).toEqual(before)
  })

  it("the owner's own row", async () => {
    const { companyId, owner } = await seedOwnerAndAdmin()

    await expect(transfer(companyId, owner, await memberId(companyId, owner))).rejects.toMatchObject({
      code: '22023',
      detail: 'self',
    })
    expect((await roles(companyId))[owner]).toBe('owner')
  })

  it("a team-sourced admin, whose role the team's role would overwrite", async () => {
    const { companyId, owner } = await seedOwnerAndAdmin()
    const consultant = await insertAuthUser()
    await getPool().query(
      `INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'admin', 'team')`,
      [companyId, consultant],
    )
    const before = await roles(companyId)

    await expect(transfer(companyId, owner, await memberId(companyId, consultant))).rejects.toMatchObject({
      code: '22023',
      detail: 'team',
    })
    expect(await roles(companyId)).toEqual(before)
  })
})

describe('only the service role runs it', () => {
  it("refuses the owner's own session", async () => {
    const { companyId, owner, admin } = await seedOwnerAndAdmin()
    const adminRow = await memberId(companyId, admin)

    await expect(
      withUserContext(owner, (c) => c.query(TRANSFER, [companyId, owner, adminRow])),
    ).rejects.toMatchObject({ code: '42501' })
    expect(await roles(companyId)).toEqual({ [owner]: 'owner', [admin]: 'admin' })
  })

  it('grants EXECUTE to service_role and to neither anon nor authenticated', async () => {
    const { rows } = await getPool().query<{ grantee: string; allowed: boolean }>(
      `SELECT r.grantee,
              has_function_privilege(r.grantee, 'public.transfer_company_ownership(uuid, uuid, uuid)', 'EXECUTE') AS allowed
         FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(grantee)
        ORDER BY 1`,
    )
    expect(rows).toEqual([
      { grantee: 'anon', allowed: false },
      { grantee: 'authenticated', allowed: false },
      { grantee: 'service_role', allowed: true },
    ])
  })
})
