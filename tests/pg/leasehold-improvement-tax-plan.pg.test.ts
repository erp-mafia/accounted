import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * Migration 20261207233000_leasehold_improvement_tax_plan: the tax plan of a
 * förbättringsutgift på annans fastighet (IL 19 kap. 26 §).
 *
 * Pinned here (assets_tax_depreciation_check):
 *   - a förbättringsutgift på annans fastighet takes a rate of at most 10
 *     percent (5 a year, 10 for täckdiken), and none at all;
 *   - it never takes the primäravdrag (a building's, IL 19 kap. 5 a §);
 *   - the building and the markanläggning keep the limits they had, and
 *     machinery still takes no tax plan;
 *   - set_asset_tax_plan_applies_from sets the first year the plan reaches,
 *     as for a building.
 */

type Seed = { userId: string; companyId: string }

async function insertAsset(
  seed: Seed,
  values: { category: string; rate?: number | null; primary?: boolean },
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.assets (
       id, user_id, company_id, name, category, acquisition_date,
       acquisition_cost, salvage_value, useful_life_months,
       depreciation_method, bas_asset_account, bas_accumulated_account,
       bas_expense_account, tax_depreciation_rate, tax_primary_allowance
     ) VALUES ($1, $2, $3, 'Ombyggnad hyrd lokal', $4, '2026-01-01', 400000, 0, 60, 'linear',
               '1120', '1129', '7840', $5, $6)`,
    [id, seed.userId, seed.companyId, values.category, values.rate ?? null, values.primary ?? false],
  )
  return id
}

describe('assets_tax_depreciation_check: leasehold_improvement', () => {
  it('takes a rate up to 10 percent on a förbättringsutgift på annans fastighet, and none at all', async () => {
    const seed = await seedCompany()
    await expect(insertAsset(seed, { category: 'leasehold_improvement', rate: 5 })).resolves.toEqual(expect.any(String))
    await expect(insertAsset(seed, { category: 'leasehold_improvement', rate: 10 })).resolves.toEqual(expect.any(String))
    await expect(insertAsset(seed, { category: 'leasehold_improvement' })).resolves.toEqual(expect.any(String))
  })

  it('refuses a rate above 10 percent and the primäravdrag on it', async () => {
    const seed = await seedCompany()
    await expect(insertAsset(seed, { category: 'leasehold_improvement', rate: 12 })).rejects.toMatchObject({ code: '23514' })
    await expect(
      insertAsset(seed, { category: 'leasehold_improvement', rate: 5, primary: true }),
    ).rejects.toMatchObject({ code: '23514' })
  })

  it('keeps the other categories as they were', async () => {
    const seed = await seedCompany()
    await expect(insertAsset(seed, { category: 'building', rate: 20, primary: true })).resolves.toEqual(expect.any(String))
    await expect(insertAsset(seed, { category: 'land_improvement', rate: 12 })).rejects.toMatchObject({ code: '23514' })
    await expect(insertAsset(seed, { category: 'machinery', rate: 20 })).rejects.toMatchObject({ code: '23514' })
  })

  it('sets the first year the plan reaches', async () => {
    const seed = await seedCompany()
    const id = await insertAsset(seed, { category: 'leasehold_improvement', rate: 5 })
    const { rows } = await getPool().query<{ from: string | null }>(
      `SELECT to_char(tax_plan_applies_from, 'YYYY-MM-DD') AS from FROM public.assets WHERE id = $1`,
      [id],
    )
    expect(rows[0].from).not.toBeNull()
  })
})
