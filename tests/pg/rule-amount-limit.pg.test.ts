import { describe, it, expect } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'

/**
 * Covers 20261229194000_rule_amount_limit:
 *   - categorization_templates.auto_amount_limit is 25 on a new rule and
 *     takes 0, 10 and 25 only;
 *   - a wider limit on a rule on 'auto' takes the owner, an admin or the
 *     service role; a narrower one, and any on a rule that is not on 'auto',
 *     does not;
 *   - choosing a limit is not a new version of the rule and leaves it on
 *     'auto', while a change to what it books still ends 'auto'.
 */

async function insertRule(companyId: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const cols: Record<string, unknown> = {
    company_id: companyId,
    counterparty_name: `acme ${Math.random().toString(36).slice(2, 8)}`,
    debit_account: '6212',
    credit_account: '1930',
    ...overrides,
  }
  const keys = Object.keys(cols)
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.categorization_templates (${keys.join(', ')})
     VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})
     RETURNING id`,
    keys.map((k) => cols[k]),
  )
  return rows[0]!.id
}

interface RuleState {
  mode: string
  version: number
  auto_amount_limit: number
}

const setLimit = `UPDATE public.categorization_templates SET auto_amount_limit = $2 WHERE id = $1 RETURNING mode, version, auto_amount_limit`

async function companyWithMember(): Promise<{ companyId: string; ownerId: string; memberId: string }> {
  const { companyId, userId: ownerId } = await seedCompany()
  const memberId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: memberId, role: 'member' })
  return { companyId, ownerId, memberId }
}

describe('categorization_templates.auto_amount_limit', () => {
  it('is 25 on a new rule, and takes 0, 10 and 25 only', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    const { rows } = await getPool().query<RuleState>(`SELECT mode, version, auto_amount_limit FROM public.categorization_templates WHERE id = $1`, [id])
    expect(rows[0]?.auto_amount_limit).toBe(25)
    for (const limit of [0, 10, 25]) {
      const { rows: set } = await getPool().query<RuleState>(setLimit, [id, limit])
      expect(set[0]?.auto_amount_limit).toBe(limit)
    }
    for (const limit of [-1, 5, 26, 100]) {
      await expect(getPool().query(setLimit, [id, limit])).rejects.toThrow(/categorization_templates_auto_amount_limit_check/)
    }
  })

  it('is widened on a rule that books on its own by the owner, not by a member', async () => {
    const { companyId, ownerId, memberId } = await companyWithMember()
    const id = await insertRule(companyId, { mode: 'auto', auto_amount_limit: 0 })
    await expect(withUserContext(memberId, (client) => client.query(setLimit, [id, 10]))).rejects.toThrow(/RULE_AUTO_MODE_ADMIN_ONLY/)
    const { rows } = await withUserContext(ownerId, (client) => client.query<RuleState>(setLimit, [id, 25]))
    expect(rows[0]).toMatchObject({ mode: 'auto', auto_amount_limit: 25 })
  })

  it('is widened by the service role', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId, { mode: 'auto', auto_amount_limit: 0 })
    const { rows } = await runAsServiceRole((client) => client.query<RuleState>(setLimit, [id, 25]))
    expect(rows[0]?.auto_amount_limit).toBe(25)
  })

  it('is narrowed by a member, and changed freely while the rule only proposes', async () => {
    const { companyId, memberId } = await companyWithMember()
    const auto = await insertRule(companyId, { mode: 'auto' })
    const narrowed = await withUserContext(memberId, (client) => client.query<RuleState>(setLimit, [auto, 0]))
    expect(narrowed.rows[0]).toMatchObject({ mode: 'auto', auto_amount_limit: 0 })
    const proposing = await insertRule(companyId, { auto_amount_limit: 0 })
    const widened = await withUserContext(memberId, (client) => client.query<RuleState>(setLimit, [proposing, 25]))
    expect(widened.rows[0]).toMatchObject({ mode: 'propose', auto_amount_limit: 25 })
  })

  it('is no new version of the rule and leaves it on auto; what the rule books still ends it', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId, { mode: 'auto' })
    const { rows } = await getPool().query<RuleState>(setLimit, [id, 0])
    expect(rows[0]).toMatchObject({ mode: 'auto', version: 1, auto_amount_limit: 0 })
    const { rows: changed } = await getPool().query<RuleState>(
      `UPDATE public.categorization_templates SET debit_account = '5410' WHERE id = $1 RETURNING mode, version, auto_amount_limit`,
      [id],
    )
    // The chosen limit stands for the next time the rule is let.
    expect(changed[0]).toMatchObject({ mode: 'propose', version: 2, auto_amount_limit: 0 })
  })
})
