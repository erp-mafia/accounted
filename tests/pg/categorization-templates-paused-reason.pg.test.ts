import { describe, it, expect } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * Covers 20261130150000_categorization_templates_paused_reason:
 *   - categorization_templates.paused_reason holds why a person paused the
 *     rule, 1 to 200 characters, and is NULL otherwise;
 *   - categorization_templates_sync_mode() clears it whenever the mode
 *     leaves paused, as it clears paused_at, from either side of the ladder
 *     (mode or is_active);
 *   - categorization_templates_bump_version() keeps the version: a pause and
 *     its reason never change what the rule books.
 */

interface RuleState {
  mode: string
  is_active: boolean
  paused_at: string | null
  paused_reason: string | null
  version: number
}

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

async function readRule(id: string): Promise<RuleState> {
  const { rows } = await getPool().query<RuleState>(
    `SELECT mode, is_active, paused_at, paused_reason, version FROM public.categorization_templates WHERE id = $1`,
    [id],
  )
  return rows[0]!
}

async function pause(id: string, reason: string | null): Promise<void> {
  await getPool().query(
    `UPDATE public.categorization_templates SET mode = 'paused', paused_reason = $2 WHERE id = $1`,
    [id, reason],
  )
}

describe('categorization_templates.paused_reason', () => {
  it('is null on a new rule', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    expect((await readRule(id)).paused_reason).toBeNull()
  })

  it('keeps the reason a pause was written with, beside paused_at', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    await pause(id, 'Fel konto efter leverantörsbytet')
    const after = await readRule(id)
    expect(after.mode).toBe('paused')
    expect(after.is_active).toBe(false)
    expect(after.paused_at).not.toBeNull()
    expect(after.paused_reason).toBe('Fel konto efter leverantörsbytet')
  })

  it('is cleared when the rule is resumed through mode', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    await pause(id, 'Fel konto')
    await getPool().query(`UPDATE public.categorization_templates SET mode = 'propose' WHERE id = $1`, [id])
    const after = await readRule(id)
    expect(after.is_active).toBe(true)
    expect(after.paused_at).toBeNull()
    expect(after.paused_reason).toBeNull()
  })

  it('is cleared when the rule is switched back on through is_active', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    await pause(id, 'Fel konto')
    await getPool().query(`UPDATE public.categorization_templates SET is_active = true WHERE id = $1`, [id])
    const after = await readRule(id)
    expect(after.mode).toBe('propose')
    expect(after.paused_reason).toBeNull()
  })

  it('a rule paused again later carries only the new reason, or none', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    await pause(id, 'Första skälet')
    await getPool().query(`UPDATE public.categorization_templates SET mode = 'propose' WHERE id = $1`, [id])
    // The soft delete pauses without a reason.
    await getPool().query(`UPDATE public.categorization_templates SET is_active = false WHERE id = $1`, [id])
    const after = await readRule(id)
    expect(after.mode).toBe('paused')
    expect(after.paused_reason).toBeNull()
  })

  it('drops a reason written on a rule that is not paused, on insert and on update', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId, { paused_reason: 'Inget att pausa' })
    expect((await readRule(id)).paused_reason).toBeNull()
    await getPool().query(`UPDATE public.categorization_templates SET paused_reason = 'Inget att pausa' WHERE id = $1`, [id])
    expect((await readRule(id)).paused_reason).toBeNull()
  })

  it('a pause with its reason is not a new version of the rule', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    const before = (await readRule(id)).version
    await pause(id, 'Fel konto')
    expect((await readRule(id)).version).toBe(before)
    await getPool().query(`UPDATE public.categorization_templates SET mode = 'propose' WHERE id = $1`, [id])
    expect((await readRule(id)).version).toBe(before)
  })

  it('refuses an empty reason and one longer than 200 characters', async () => {
    const { companyId } = await seedCompany()
    const id = await insertRule(companyId)
    await expect(pause(id, '   ')).rejects.toThrow(/categorization_templates_paused_reason_check/)
    await expect(pause(id, 'x'.repeat(201))).rejects.toThrow(/categorization_templates_paused_reason_check/)
    await pause(id, 'x'.repeat(200))
    expect((await readRule(id)).paused_reason).toHaveLength(200)
  })
})
