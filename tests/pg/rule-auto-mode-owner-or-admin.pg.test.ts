import { describe, it, expect } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'

/**
 * Covers 20261217160835_rule_auto_mode_owner_or_admin:
 *   - categorization_templates_auto_mode_guard: a signed-in caller who is
 *     not the owner or an admin of the company cannot put a rule on the
 *     ladder's 'auto' step, by UPDATE or by INSERT;
 *   - the owner, an admin and the service role can;
 *   - a rule already on 'auto' keeps every other write, and taking it off
 *     'auto' is never refused;
 *   - categorization_templates_auto_ends_on_change: a change to what a rule
 *     on 'auto' books takes it back to 'propose', whoever makes it, and a
 *     change to its state or learning counters does not.
 */

async function insertRule(companyId: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const cols = {
    company_id: companyId,
    counterparty_name: `acme ${Math.random().toString(36).slice(2, 8)}`,
    debit_account: '6540',
    credit_account: '1930',
    ...overrides,
  }
  const keys = Object.keys(cols)
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.categorization_templates (${keys.join(', ')})
     VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})
     RETURNING id`,
    keys.map((k) => cols[k as keyof typeof cols]),
  )
  return rows[0]!.id
}

async function companyWith(role: 'admin' | 'member' | 'viewer'): Promise<{ companyId: string; ownerId: string; userId: string }> {
  const { companyId, userId: ownerId } = await seedCompany()
  const userId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId, role })
  return { companyId, ownerId, userId }
}

const toAuto = `UPDATE public.categorization_templates SET mode = 'auto' WHERE id = $1 RETURNING mode`

describe('categorization_templates_auto_mode_guard', () => {
  it("lets the owner and an admin put a rule on 'auto'", async () => {
    const { companyId, ownerId, userId: adminId } = await companyWith('admin')
    const id = await insertRule(companyId)
    for (const userId of [ownerId, adminId]) {
      const { rows } = await withUserContext(userId, (client) => client.query<{ mode: string }>(toAuto, [id]))
      expect(rows[0]?.mode).toBe('auto')
    }
  })

  it("refuses a member who puts a rule on 'auto' through the Data API, by update or insert", async () => {
    const { companyId, userId: memberId } = await companyWith('member')
    const id = await insertRule(companyId)
    await expect(withUserContext(memberId, (client) => client.query(toAuto, [id]))).rejects.toThrow(/RULE_AUTO_MODE_ADMIN_ONLY/)
    await expect(
      withUserContext(memberId, (client) =>
        client.query(
          `INSERT INTO public.categorization_templates (company_id, counterparty_name, debit_account, credit_account, mode)
           VALUES ($1, 'born on auto', '6540', '1930', 'auto')`,
          [companyId],
        ),
      ),
    ).rejects.toThrow(/RULE_AUTO_MODE_ADMIN_ONLY/)
    // The member's other writes on the rule still go through.
    const { rows } = await withUserContext(memberId, (client) =>
      client.query<{ always_review: boolean }>(
        `UPDATE public.categorization_templates SET always_review = true WHERE id = $1 RETURNING always_review`,
        [id],
      ),
    )
    expect(rows[0]?.always_review).toBe(true)
  })

  it("lets a member change a rule already on 'auto', and take it off 'auto'", async () => {
    const { companyId, userId: memberId } = await companyWith('member')
    const id = await insertRule(companyId, { mode: 'auto' })
    const kept = await withUserContext(memberId, (client) =>
      client.query<{ mode: string; always_review: boolean }>(
        `UPDATE public.categorization_templates SET always_review = true WHERE id = $1 RETURNING mode, always_review`,
        [id],
      ),
    )
    expect(kept.rows[0]).toMatchObject({ mode: 'auto', always_review: true })
    const off = await withUserContext(memberId, (client) =>
      client.query<{ mode: string }>(`UPDATE public.categorization_templates SET mode = 'propose' WHERE id = $1 RETURNING mode`, [id]),
    )
    expect(off.rows[0]?.mode).toBe('propose')
  })

  it("takes a rule off 'auto' when what it books changes, whoever changes it", async () => {
    const { companyId, ownerId, userId: memberId } = await companyWith('member')
    const change = `UPDATE public.categorization_templates SET debit_account = '5420' WHERE id = $1 RETURNING mode, version`
    for (const userId of [ownerId, memberId]) {
      const id = await insertRule(companyId, { mode: 'auto' })
      const { rows } = await withUserContext(userId, (client) => client.query<{ mode: string; version: number }>(change, [id]))
      expect(rows[0]).toEqual({ mode: 'propose', version: 2 })
    }
    const id = await insertRule(companyId, { mode: 'auto' })
    const { rows } = await runAsServiceRole((client) => client.query<{ mode: string; version: number }>(change, [id]))
    expect(rows[0]).toEqual({ mode: 'propose', version: 2 })
  })

  it("keeps a rule on 'auto' when only its counters or aliases change, and leaves other steps alone", async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId, { mode: 'auto' })
    const counted = await runAsServiceRole((client) =>
      client.query<{ mode: string; version: number }>(
        `UPDATE public.categorization_templates
         SET occurrence_count = occurrence_count + 1, counterparty_aliases = ARRAY['acme ab'], last_seen_date = '2026-12-17'
         WHERE id = $1 RETURNING mode, version`,
        [id],
      ),
    )
    expect(counted.rows[0]).toEqual({ mode: 'auto', version: 1 })
    const proposed = await insertRule(companyId, { mode: 'proposed' })
    const { rows } = await runAsServiceRole((client) =>
      client.query<{ mode: string }>(`UPDATE public.categorization_templates SET debit_account = '5420' WHERE id = $1 RETURNING mode`, [proposed]),
    )
    expect(rows[0]?.mode).toBe('proposed')
  })

  it("lets the service role put a rule on 'auto'", async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    const { rows } = await runAsServiceRole((client) => client.query<{ mode: string }>(toAuto, [id]))
    expect(rows[0]?.mode).toBe('auto')
  })
})
