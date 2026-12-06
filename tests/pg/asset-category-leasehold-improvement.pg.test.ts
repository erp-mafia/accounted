import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany } from './fixtures'

/**
 * Migration 20261206231500_asset_category_leasehold_improvement: the asset
 * register's category for förbättringsutgifter på annans fastighet.
 *
 * Pinned here:
 *   - an asset of category 'leasehold_improvement' on 1120/1129 with 7840 as
 *     its depreciation account is stored;
 *   - assets_category_check still refuses a category outside the list, and
 *     still accepts the categories it held before.
 */

async function insertAsset(params: {
  userId: string
  companyId: string
  category: string
  accounts: [string, string, string]
}): Promise<string> {
  const id = randomUUID()
  const [asset, accumulated, expense] = params.accounts
  await getPool().query(
    `INSERT INTO public.assets
       (id, user_id, company_id, name, category, acquisition_date, acquisition_cost,
        useful_life_months, bas_asset_account, bas_accumulated_account, bas_expense_account)
     VALUES ($1, $2, $3, 'Test Asset', $4, '2025-01-01', 80000, 60, $5, $6, $7)`,
    [id, params.userId, params.companyId, params.category, asset, accumulated, expense],
  )
  return id
}

describe('assets_category_check: leasehold_improvement', () => {
  it('stores a förbättringsutgift på annans fastighet on 1120/1129 and 7840', async () => {
    const seed = await seedCompany()
    const id = await insertAsset({
      userId: seed.userId,
      companyId: seed.companyId,
      category: 'leasehold_improvement',
      accounts: ['1120', '1129', '7840'],
    })
    const { rows } = await getPool().query(
      `SELECT category, bas_asset_account, bas_accumulated_account, bas_expense_account
         FROM public.assets WHERE id = $1`,
      [id],
    )
    expect(rows[0]).toEqual({
      category: 'leasehold_improvement',
      bas_asset_account: '1120',
      bas_accumulated_account: '1129',
      bas_expense_account: '7840',
    })
  })

  it('keeps the categories it held before', async () => {
    const seed = await seedCompany()
    await expect(
      insertAsset({
        userId: seed.userId,
        companyId: seed.companyId,
        category: 'building',
        accounts: ['1110', '1119', '7821'],
      }),
    ).resolves.toEqual(expect.any(String))
    await expect(
      insertAsset({
        userId: seed.userId,
        companyId: seed.companyId,
        category: 'other_tangible',
        accounts: ['1290', '1299', '7839'],
      }),
    ).resolves.toEqual(expect.any(String))
  })

  it('still refuses a category outside the list', async () => {
    const seed = await seedCompany()
    await expect(
      insertAsset({
        userId: seed.userId,
        companyId: seed.companyId,
        category: 'leasehold',
        accounts: ['1120', '1129', '7840'],
      }),
    ).rejects.toThrow(/assets_category_check/)
  })
})
