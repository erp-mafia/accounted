import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261203190000_byra_company_payers.sql: a byrå chooses which client
// companies keep full access and who pays (lib/byra-billing).
//
//   1. capability_grants takes source 'byra' on a company, never on a team
//   2. byra_company_payers: the byrå or the company pays; only an ask to the
//      company has a mail date; one row per company, gone with the company
//   3. team_subscriptions: one row per team, one team per subscription, gone
//      with the team
//   4. neither table is reachable from a user session, the byrå's owner included

async function seed() {
  const ownerId = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrån', $2, 'byra')`, [teamId, ownerId])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner')`, [teamId, ownerId])
  const companyId = randomUUID()
  await getPool().query(
    `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Kund AB', 'aktiebolag', $2, $3)`,
    [companyId, ownerId, teamId],
  )
  await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`, [companyId, ownerId])
  return { ownerId, teamId, companyId }
}

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (err) {
    return (err as { code?: string }).code
  }
  return undefined
}

describe('capability_grants source byra', () => {
  it('takes a byrå grant on a company', async () => {
    const { companyId } = await seed()
    await getPool().query(
      `INSERT INTO public.capability_grants (company_id, capability_key, source, expires_at) VALUES ($1, 'bank_sync', 'byra', now() + interval '30 days')`,
      [companyId],
    )
    const { rows } = await getPool().query(`SELECT source FROM public.capability_grants WHERE company_id = $1 AND source = 'byra'`, [companyId])
    expect(rows).toHaveLength(1)
  })

  it('refuses a byrå grant on a team: it would cover every client', async () => {
    const { teamId } = await seed()
    expect(
      await sqlstateOf(() =>
        getPool().query(`INSERT INTO public.capability_grants (team_id, capability_key, source) VALUES ($1, 'bank_sync', 'byra')`, [teamId]),
      ),
    ).toBe('23514')
  })

  it('holds both checks validated', async () => {
    const { rows } = await getPool().query(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conrelid = 'public.capability_grants'::regclass
          AND conname IN ('capability_grants_source_check', 'capability_grants_byra_on_company')
        ORDER BY conname`,
    )
    expect(rows).toEqual([
      { conname: 'capability_grants_byra_on_company', convalidated: true },
      { conname: 'capability_grants_source_check', convalidated: true },
    ])
  })

  it('still refuses a source nobody writes', async () => {
    const { companyId } = await seed()
    expect(
      await sqlstateOf(() =>
        getPool().query(`INSERT INTO public.capability_grants (company_id, capability_key, source) VALUES ($1, 'bank_sync', 'gift')`, [companyId]),
      ),
    ).toBe('23514')
  })
})

describe('byra_company_payers', () => {
  it('holds one choice per company and lets it change', async () => {
    const { teamId, companyId, ownerId } = await seed()
    await getPool().query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer, chosen_by) VALUES ($1, $2, 'byra', $3)`, [companyId, teamId, ownerId])
    expect(
      await sqlstateOf(() => getPool().query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer) VALUES ($1, $2, 'company')`, [companyId, teamId])),
    ).toBe('23505')
    await getPool().query(
      `INSERT INTO public.byra_company_payers (company_id, team_id, payer, requested_at) VALUES ($1, $2, 'company', now())
       ON CONFLICT (company_id) DO UPDATE SET payer = excluded.payer, requested_at = excluded.requested_at`,
      [companyId, teamId],
    )
    const { rows } = await getPool().query(`SELECT payer, requested_at FROM public.byra_company_payers WHERE company_id = $1`, [companyId])
    expect(rows[0]).toMatchObject({ payer: 'company' })
    expect(rows[0].requested_at).not.toBeNull()
  })

  it('refuses another payer, and a mail date on a choice that mails nobody', async () => {
    const { teamId, companyId } = await seed()
    expect(
      await sqlstateOf(() => getPool().query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer) VALUES ($1, $2, 'someone')`, [companyId, teamId])),
    ).toBe('23514')
    expect(
      await sqlstateOf(() =>
        getPool().query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer, requested_at) VALUES ($1, $2, 'byra', now())`, [companyId, teamId]),
      ),
    ).toBe('23514')
  })

  it('goes with the company', async () => {
    const first = await seed()
    await getPool().query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer) VALUES ($1, $2, 'byra')`, [first.companyId, first.teamId])
    await getPool().query(`DELETE FROM public.company_members WHERE company_id = $1`, [first.companyId])
    await getPool().query(`DELETE FROM public.companies WHERE id = $1`, [first.companyId])
    expect((await getPool().query(`SELECT 1 FROM public.byra_company_payers WHERE company_id = $1`, [first.companyId])).rows).toHaveLength(0)
  })
})

describe('a migration reset', () => {
  it("moves the byrå's choice to the replacement company, as it moves the grants", async () => {
    const { teamId, companyId, ownerId } = await seed()
    const replacementId = randomUUID()
    await getPool().query(
      `INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, 'Kund AB', 'aktiebolag', $2, $3)`,
      [replacementId, ownerId, teamId],
    )
    await getPool().query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer) VALUES ($1, $2, 'byra')`, [companyId, teamId])
    await getPool().query(
      `INSERT INTO public.company_migration_resets (source_company_id, replacement_company_id, actor_id, reason, confirmation_snapshot, source_counts)
       VALUES ($1, $2, $3, 'Den första migreringen fick fel periodindelning.', '{}'::jsonb, '{}'::jsonb)`,
      [companyId, replacementId, ownerId],
    )
    const { rows } = await getPool().query(`SELECT company_id, payer FROM public.byra_company_payers WHERE team_id = $1`, [teamId])
    expect(rows).toEqual([{ company_id: replacementId, payer: 'byra' }])
  })
})

describe('team_subscriptions', () => {
  it('holds one row per team and one team per subscription', async () => {
    const a = await seed()
    const b = await seed()
    const subscriptionId = `sub_${randomUUID()}`
    await getPool().query(
      `INSERT INTO public.team_subscriptions (team_id, stripe_customer_id, stripe_subscription_id, status, quantity) VALUES ($1, 'cus_a', $2, 'active', 2)`,
      [a.teamId, subscriptionId],
    )
    expect(
      await sqlstateOf(() =>
        getPool().query(`INSERT INTO public.team_subscriptions (team_id, stripe_customer_id, stripe_subscription_id) VALUES ($1, 'cus_b', $2)`, [b.teamId, subscriptionId]),
      ),
    ).toBe('23505')
    // A customer made for a checkout has no subscription yet; several such rows may exist.
    await getPool().query(`INSERT INTO public.team_subscriptions (team_id, stripe_customer_id) VALUES ($1, 'cus_b')`, [b.teamId])
    expect(
      await sqlstateOf(() => getPool().query(`UPDATE public.team_subscriptions SET quantity = -1 WHERE team_id = $1`, [a.teamId])),
    ).toBe('23514')
  })
})

describe('reach from a user session', () => {
  it("is none, for the byrå's own owner", async () => {
    const { ownerId, teamId, companyId } = await seed()
    await getPool().query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer) VALUES ($1, $2, 'byra')`, [companyId, teamId])
    await getPool().query(`INSERT INTO public.team_subscriptions (team_id, stripe_customer_id) VALUES ($1, 'cus_x')`, [teamId])

    for (const table of ['byra_company_payers', 'team_subscriptions']) {
      const read = await withUserContext(ownerId, (client) =>
        client.query(`SELECT 1 FROM public.${table} WHERE team_id = $1`, [teamId]).then(
          (r) => r.rows.length,
          (err: { code?: string }) => err.code,
        ),
      )
      expect([0, '42501']).toContain(read)
    }
    expect(
      await sqlstateOf(() =>
        withUserContext(ownerId, (client) =>
          client.query(`INSERT INTO public.byra_company_payers (company_id, team_id, payer) VALUES ($1, $2, 'company') ON CONFLICT DO NOTHING`, [companyId, teamId]),
        ),
      ),
    ).toBe('42501')
  })
})
