import { describe, it, expect } from 'vitest'
import { REVERSE_CHARGE_TREATMENT_KINDS } from '@/lib/bookkeeping/vat-entries'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * Covers 20261216161000_categorization_templates_reverse_charge_kind and its
 * validation in 20261216161010:
 *   - the column takes the boxes a bank booking can name and NULL, nothing
 *     else, and the constraint is validated;
 *   - code from before the column can insert and correct a row without
 *     naming it, also one that holds a box;
 *   - a changed box is a new version of the rule and is logged, a counted
 *     booking is neither.
 */

async function insertPair(companyId: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const cols = {
    company_id: companyId,
    counterparty_name: `cloudvendor ${Math.random().toString(36).slice(2, 8)}`,
    debit_account: '5420',
    credit_account: '1930',
    vat_treatment: 'reverse_charge',
    vat_account: '2645',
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

async function readPair(id: string) {
  const { rows } = await getPool().query<{ reverse_charge_kind: string | null; vat_treatment: string | null; version: number }>(
    `SELECT reverse_charge_kind, vat_treatment, version FROM public.categorization_templates WHERE id = $1`,
    [id],
  )
  return rows[0]!
}

async function loggedUpdates(id: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.audit_log
      WHERE table_name = 'categorization_templates' AND action = 'UPDATE' AND record_id = $1`,
    [id],
  )
  return rows[0]!.n
}

describe('categorization_templates.reverse_charge_kind', () => {
  it('takes every box a bank booking can name', async () => {
    const { companyId } = await seedCompany()
    for (const kind of Object.values(REVERSE_CHARGE_TREATMENT_KINDS)) {
      const id = await insertPair(companyId, { reverse_charge_kind: kind })
      expect((await readPair(id)).reverse_charge_kind).toBe(kind)
    }
  })

  it('refuses any other value, on insert and on update', async () => {
    const { companyId } = await seedCompany()
    for (const kind of ['domestic_services', 'ruta22', '']) {
      await expect(insertPair(companyId, { reverse_charge_kind: kind })).rejects.toThrow(
        /categorization_templates_reverse_charge_kind_check/,
      )
    }
    const id = await insertPair(companyId)
    await expect(
      getPool().query(`UPDATE public.categorization_templates SET reverse_charge_kind = 'ruta22' WHERE id = $1`, [id]),
    ).rejects.toThrow(/categorization_templates_reverse_charge_kind_check/)
  })

  it('is validated', async () => {
    const { rows } = await getPool().query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
        WHERE conname = 'categorization_templates_reverse_charge_kind_check'
          AND conrelid = 'public.categorization_templates'::regclass`,
    )
    expect(rows).toEqual([{ convalidated: true }])
  })

  it('lets code from before the column write: a pair without a box is NULL, and a correction leaves the box alone', async () => {
    const { companyId } = await seedCompany()
    const plain = await insertPair(companyId)
    expect((await readPair(plain)).reverse_charge_kind).toBeNull()

    const held = await insertPair(companyId, { reverse_charge_kind: 'non_eu_services' })
    await getPool().query(
      `UPDATE public.categorization_templates
          SET vat_treatment = 'standard_25', vat_account = '2641', occurrence_count = 1, corrections = corrections + 1
        WHERE id = $1`,
      [held],
    )
    expect(await readPair(held)).toMatchObject({ vat_treatment: 'standard_25', reverse_charge_kind: 'non_eu_services' })
  })

  it('a changed box is a new version of the rule and is logged, a counted booking is neither', async () => {
    const { companyId } = await seedCompany()
    const id = await insertPair(companyId, { reverse_charge_kind: 'non_eu_services' })
    const before = (await readPair(id)).version
    const loggedBefore = await loggedUpdates(id)

    await getPool().query(
      `UPDATE public.categorization_templates SET occurrence_count = occurrence_count + 1, confidence = 0.6 WHERE id = $1`,
      [id],
    )
    expect((await readPair(id)).version).toBe(before)
    expect(await loggedUpdates(id)).toBe(loggedBefore)

    await getPool().query(`UPDATE public.categorization_templates SET reverse_charge_kind = 'eu_services' WHERE id = $1`, [id])
    expect((await readPair(id)).version).toBe(before + 1)
    expect(await loggedUpdates(id)).toBe(loggedBefore + 1)
  })
})
