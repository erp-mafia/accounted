import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from '@/tests/pg/fixtures'

// Tests for 20261216153127_invitee_asked_for_link.sql: an invitation keeps
// when the link in force was sent at the invited person's request, and when the
// last link the inviter sent ran out.
//
//   1. the write that replaces the link (lib/company/reissue-invitation.ts)
//      runs once per link: a second one with the same old link, at the same
//      time or later, finds no row
//   2. it leaves an invitation that is no longer pending alone
//   3. the company's admin reads both through RLS; a new row has neither

const DAY = 24 * 60 * 60 * 1000

async function insertInvitation(table: 'company_invitations' | 'team_invitations', scopeId: string, invitedBy: string, status = 'pending') {
  const tokenHash = randomUUID()
  const scope = table === 'company_invitations' ? 'company_id' : 'team_id'
  const { rows } = await getPool().query<{
    id: string
    expires_at: Date
    invitee_asked_for_link_at: Date | null
    inviter_link_expired_at: Date | null
  }>(
    `INSERT INTO public.${table} (${scope}, email, role, token_hash, invited_by, status, expires_at)
     VALUES ($1, $2, 'member', $3, $4, $5, now() - interval '1 day')
     RETURNING id, expires_at, invitee_asked_for_link_at, inviter_link_expired_at`,
    [scopeId, `${randomUUID()}@test.invalid`, tokenHash, invitedBy, status],
  )
  const row = rows[0]!
  expect(row.invitee_asked_for_link_at).toBeNull()
  expect(row.inviter_link_expired_at).toBeNull()
  return { id: row.id, expiresAt: row.expires_at, tokenHash }
}

async function replaceLink(table: 'company_invitations' | 'team_invitations', id: string, heldHash: string): Promise<number> {
  return runAsServiceRole(async (client) => {
    const { rowCount } = await client.query(
      `UPDATE public.${table}
          SET token_hash = $1, expires_at = $2, invitee_asked_for_link_at = now(),
              inviter_link_expired_at = coalesce(inviter_link_expired_at, expires_at)
        WHERE id = $3 AND token_hash = $4 AND status = 'pending'`,
      [randomUUID(), new Date(Date.now() + DAY), id, heldHash],
    )
    return rowCount ?? 0
  })
}

async function insertByraTeam(ownerId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [id, ownerId])
  return id
}

describe('a new link the invited person asked for (pg)', () => {
  it('replaces a company link once, however many ask with the same old link', async () => {
    const { companyId, userId } = await seedCompany()
    const invitation = await insertInvitation('company_invitations', companyId, userId)

    const replaced = await Promise.all([
      replaceLink('company_invitations', invitation.id, invitation.tokenHash),
      replaceLink('company_invitations', invitation.id, invitation.tokenHash),
      replaceLink('company_invitations', invitation.id, invitation.tokenHash),
    ])
    expect(replaced.reduce((sum, n) => sum + n, 0)).toBe(1)
    expect(await replaceLink('company_invitations', invitation.id, invitation.tokenHash)).toBe(0)
  })

  it('replaces a team link the same way', async () => {
    const owner = await insertAuthUser()
    const teamId = await insertByraTeam(owner)
    const invitation = await insertInvitation('team_invitations', teamId, owner)

    expect(await replaceLink('team_invitations', invitation.id, invitation.tokenHash)).toBe(1)
    expect(await replaceLink('team_invitations', invitation.id, invitation.tokenHash)).toBe(0)
  })

  it('leaves a revoked and an accepted invitation alone', async () => {
    const { companyId, userId } = await seedCompany()
    for (const status of ['revoked', 'accepted']) {
      const invitation = await insertInvitation('company_invitations', companyId, userId, status)
      expect(await replaceLink('company_invitations', invitation.id, invitation.tokenHash)).toBe(0)
    }
  })

  it('shows the mark to the company, and not to an outsider', async () => {
    const { companyId, userId } = await seedCompany()
    const admin = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: admin, role: 'admin' })
    await setActiveCompany(admin, companyId)
    const outsider = await insertAuthUser()
    const invitation = await insertInvitation('company_invitations', companyId, userId)
    await replaceLink('company_invitations', invitation.id, invitation.tokenHash)

    const read = (reader: string) =>
      withUserContext(reader, async (c) => {
        const { rows } = await c.query<{ invitee_asked_for_link_at: Date | null; inviter_link_expired_at: Date | null }>(
          `SELECT invitee_asked_for_link_at, inviter_link_expired_at FROM public.company_invitations WHERE id = $1`,
          [invitation.id],
        )
        return rows
      })
    const seen = await read(admin)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.invitee_asked_for_link_at).toBeInstanceOf(Date)
    expect(seen[0]!.inviter_link_expired_at).toEqual(invitation.expiresAt)
    expect(await read(outsider)).toHaveLength(0)
  })
})
