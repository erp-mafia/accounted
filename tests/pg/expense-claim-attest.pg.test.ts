/**
 * The attest of utlägg in the database (migration 20261215213000):
 *
 *   1. the switch on the policy is off by default, and turning it on is in
 *      the policy's audit like every other rule;
 *   2. a member reads the decisions of their own company and of no other;
 *      an invoicer reads none;
 *   3. no session writes, changes or deletes a decision: the service role
 *      records one, and the trail is append only for it too;
 *   4. a decision never names another company's claim, and a deleted claim
 *      takes its trail with it;
 *   5. each role holds exactly its verbs on the trail, anon none;
 *   6. the trail outlives its attester: the account cannot be deleted from
 *      under a decision, as on supplier_invoice_attestations;
 *   7. the facts the attest reads from a claim hold: a session registers a
 *      claim only in its own name (expense_claims_insert) and never changes
 *      who registered it, who it is owed to, the amount or the company
 *      (guard_expense_claim_attest_facts); the service role can.
 *
 * The rules that decide who may attest are TypeScript
 * (lib/supplier-invoices/expense-claim-attest.ts) and tested there.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'
import { getPool, runAsServiceRole, withUserContext } from './setup'

async function insertClaim(companyId: string, userId: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.expense_claims (id, company_id, user_id, claimant_name, description, expense_date,
       amount_sek, vat_sek, expense_account, liability_account, status)
     VALUES ($1, $2, $3, 'PG claimant', 'PG claim', '2026-06-01', 2500, 0, '5410', '2893', 'registered')`,
    [id, companyId, userId],
  )
  return id
}

async function insertDecision(companyId: string, claimId: string, userId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.expense_claim_attestations (company_id, expense_claim_id, user_id, decision, step)
     VALUES ($1, $2, $3, 'approved', 1) RETURNING id`,
    [companyId, claimId, userId],
  )
  return rows[0].id
}

/** The SQLSTATE a statement fails with, or null when it succeeds. */
async function failure(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run()
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown'
  }
}

describe('expense claim attest: the switch', () => {
  it('is off by default, and turning it on is in the policy audit', async () => {
    const { userId, companyId } = await seedCompany()
    await getPool().query(
      `INSERT INTO public.company_attest_policies (company_id, enabled, attesters, updated_by) VALUES ($1, true, $2::uuid[], $3)`,
      [companyId, [userId], userId],
    )
    const { rows } = await getPool().query<{ expense_claims: boolean }>(
      'SELECT expense_claims FROM public.company_attest_policies WHERE company_id = $1',
      [companyId],
    )
    expect(rows[0].expense_claims).toBe(false)

    await getPool().query('UPDATE public.company_attest_policies SET expense_claims = true WHERE company_id = $1', [companyId])
    const audit = await getPool().query<{ old_on: boolean; new_on: boolean }>(
      `SELECT (old_state->>'expense_claims')::boolean AS old_on, (new_state->>'expense_claims')::boolean AS new_on
         FROM public.audit_log
        WHERE company_id = $1 AND table_name = 'company_attest_policies' AND action = 'UPDATE'`,
      [companyId],
    )
    expect(audit.rows).toEqual([{ old_on: false, new_on: true }])
  })
})

describe('expense claim attest: the decisions', () => {
  it('are read by the members of their company only, and by no invoicer', async () => {
    const a = await seedCompany()
    const b = await seedCompany()
    const invoicer = await insertAuthUser()
    await insertCompanyMember({ companyId: a.companyId, userId: invoicer, role: 'invoicer' })
    const claim = await insertClaim(a.companyId, a.userId)
    const decision = await insertDecision(a.companyId, claim, a.userId)

    const read = (userId: string) =>
      withUserContext(userId, async (client) =>
        (await client.query<{ id: string }>('SELECT id FROM public.expense_claim_attestations WHERE expense_claim_id = $1', [claim])).rows.map((r) => r.id),
      )
    expect(await read(a.userId)).toEqual([decision])
    expect(await read(b.userId)).toEqual([])
    expect(await read(invoicer)).toEqual([])
  })

  it('are never written, changed or deleted from a session, a member\'s own included', async () => {
    const { userId, companyId } = await seedCompany()
    const claim = await insertClaim(companyId, userId)
    const decision = await insertDecision(companyId, claim, userId)

    expect(
      await failure(() =>
        withUserContext(userId, (client) =>
          client.query(
            `INSERT INTO public.expense_claim_attestations (company_id, expense_claim_id, user_id, decision) VALUES ($1, $2, $3, 'approved')`,
            [companyId, claim, userId],
          ),
        ),
      ),
    ).toBe('42501')
    expect(
      await failure(() =>
        withUserContext(userId, (client) => client.query(`UPDATE public.expense_claim_attestations SET decision = 'rejected' WHERE id = $1`, [decision])),
      ),
    ).toBe('42501')
    expect(
      await failure(() => withUserContext(userId, (client) => client.query('DELETE FROM public.expense_claim_attestations WHERE id = $1', [decision]))),
    ).toBe('42501')
  })

  it('are recorded by the service role, which can neither change nor delete one', async () => {
    const { userId, companyId } = await seedCompany()
    const claim = await insertClaim(companyId, userId)

    const recorded = await runAsServiceRole(async (client) =>
      (
        await client.query<{ id: string; source: string }>(
          `INSERT INTO public.expense_claim_attestations (company_id, expense_claim_id, user_id, decision, comment)
           VALUES ($1, $2, $3, 'rejected', 'Kvittot saknas') RETURNING id, source`,
          [companyId, claim, userId],
        )
      ).rows[0],
    )
    expect(recorded.source).toBe('app')
    expect(
      await failure(() => runAsServiceRole((client) => client.query(`UPDATE public.expense_claim_attestations SET comment = null WHERE id = $1`, [recorded.id]))),
    ).toBe('42501')
    expect(
      await failure(() => runAsServiceRole((client) => client.query('DELETE FROM public.expense_claim_attestations WHERE id = $1', [recorded.id]))),
    ).toBe('42501')
  })

  it('never name another company\'s claim', async () => {
    const a = await seedCompany()
    const b = await seedCompany()
    const claimOfB = await insertClaim(b.companyId, b.userId)
    expect(await failure(() => insertDecision(a.companyId, claimOfB, a.userId))).toBe('23503')
  })

  it('go with a deleted claim', async () => {
    const { userId, companyId } = await seedCompany()
    const claim = await insertClaim(companyId, userId)
    await insertDecision(companyId, claim, userId)
    await getPool().query('DELETE FROM public.expense_claims WHERE id = $1', [claim])
    const { rows } = await getPool().query('SELECT 1 FROM public.expense_claim_attestations WHERE expense_claim_id = $1', [claim])
    expect(rows).toEqual([])
  })
})

describe('expense claim attest: the grants', () => {
  it('give each role exactly its verbs, and anon none', async () => {
    const verbs = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
    const held = async (role: string) => {
      const { rows } = await getPool().query<{ verb: string }>(
        `SELECT verb FROM unnest($2::text[]) AS verb
          WHERE has_table_privilege($1, 'public.expense_claim_attestations', verb)`,
        [role, verbs],
      )
      return rows.map((r) => r.verb).sort()
    }
    expect(await held('anon')).toEqual([])
    expect(await held('authenticated')).toEqual(['SELECT'])
    expect(await held('service_role')).toEqual(['INSERT', 'SELECT'])
  })
})

describe('expense claim attest: the trail outlives its attester', () => {
  it('keeps the decision: neither the attester\'s account nor the one a substitute acted for can be deleted from under it', async () => {
    const { userId, companyId } = await seedCompany()
    const claim = await insertClaim(companyId, userId)
    const attester = await insertAuthUser()
    const absent = await insertAuthUser()
    await getPool().query(
      `INSERT INTO public.expense_claim_attestations (company_id, expense_claim_id, user_id, decision, step, on_behalf_of)
       VALUES ($1, $2, $3, 'approved', 1, $4)`,
      [companyId, claim, attester, absent],
    )

    const { rows: fks } = await getPool().query<{ conname: string; confdeltype: string }>(
      `SELECT conname, confdeltype FROM pg_constraint
        WHERE conname IN ('expense_claim_attestations_user_id_fkey', 'expense_claim_attestations_on_behalf_of_fkey')
        ORDER BY conname`,
    )
    expect(fks).toEqual([
      { conname: 'expense_claim_attestations_on_behalf_of_fkey', confdeltype: 'r' },
      { conname: 'expense_claim_attestations_user_id_fkey', confdeltype: 'r' },
    ])
    await expect(getPool().query('DELETE FROM auth.users WHERE id = $1', [attester])).rejects.toMatchObject({
      code: '23503',
      constraint: 'expense_claim_attestations_user_id_fkey',
    })
    await expect(getPool().query('DELETE FROM auth.users WHERE id = $1', [absent])).rejects.toMatchObject({
      code: '23503',
      constraint: 'expense_claim_attestations_on_behalf_of_fkey',
    })
    const { rows } = await getPool().query(
      'SELECT user_id, on_behalf_of FROM public.expense_claim_attestations WHERE expense_claim_id = $1',
      [claim],
    )
    expect(rows).toEqual([{ user_id: attester, on_behalf_of: absent }])
  })
})

describe('expense claim attest: the facts the attest reads from a claim', () => {
  const CLAIM_COLUMNS = `id, company_id, user_id, claimant_name, description, expense_date,
    amount_sek, vat_sek, expense_account, liability_account, status`

  it('are registered by a session only in its own name', async () => {
    const { userId, companyId } = await seedCompany()
    const colleague = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: colleague, role: 'member' })
    const register = (owner: string) =>
      withUserContext(userId, (client) =>
        client.query(
          `INSERT INTO public.expense_claims (${CLAIM_COLUMNS})
           VALUES ($1, $2, $3, 'PG claimant', 'PG claim', '2026-06-01', 2500, 0, '5410', '2893', 'registered')`,
          [randomUUID(), companyId, owner],
        ),
      )
    expect(await failure(() => register(colleague))).toBe('42501')
    expect(await failure(() => register(userId))).toBeNull()
  })

  it('are never changed by a session, while the rest of the claim is', async () => {
    const { userId, companyId } = await seedCompany()
    const colleague = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: colleague, role: 'member' })
    const claim = await insertClaim(companyId, userId)
    const change = (set: string, value: unknown) =>
      failure(() =>
        withUserContext(userId, (client) => client.query(`UPDATE public.expense_claims SET ${set} = $2 WHERE id = $1`, [claim, value])),
      )

    expect(await change('user_id', colleague)).toBe('42501')
    expect(await change('employee_id', randomUUID())).toBe('42501')
    expect(await change('amount_sek', 9999)).toBe('42501')
    expect(await change('amount_sek', 2500)).toBeNull()
    expect(await change('description', 'PG claim, renamed')).toBeNull()
  })

  it('stay open to the service role', async () => {
    const { userId, companyId } = await seedCompany()
    const claim = await insertClaim(companyId, userId)
    expect(
      await failure(() => runAsServiceRole((client) => client.query('UPDATE public.expense_claims SET amount_sek = 2600 WHERE id = $1', [claim]))),
    ).toBeNull()
  })
})
