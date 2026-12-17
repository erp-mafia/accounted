import { describe, expect, it } from 'vitest'
import {
  ASSET_ACCOUNT_FIELDS,
  assetAccountIssues,
  costAndDepreciationShareAccount,
  isBasFreeAccountName,
  offeredAssetAccount,
  typedAssetAccountIssues,
} from '../assets/asset-account-ranges'
import { DEFAULT_ACCOUNTS_BY_CATEGORY, OWN_DEVELOPMENT_ACCOUNTS } from '../assets/asset-service'
import type { AssetCategory } from '@/types'
import { CreateAssetSchema } from '../assets/asset-api'

describe('assetAccountIssues', () => {
  it('takes the pre-2026 installationer as inventarier', () => {
    expect(assetAccountIssues('equipment', { asset: '1230', accumulated: '1239', expense: '7833' })).toEqual([])
  })

  it('takes land on 1131 and leaves the empty accounts to the default', () => {
    expect(assetAccountIssues('land', { asset: '1131', accumulated: '', expense: undefined })).toEqual([])
  })

  it('names the window of each account outside it', () => {
    expect(assetAccountIssues('land', { asset: '1150', accumulated: '1239', expense: '7830' })).toEqual([
      { field: 'asset', kind: 'range', range: ['1130', '1149'] },
      { field: 'accumulated', kind: 'range', range: ['1100', '1199'] },
      { field: 'expense', kind: 'range', range: ['7820', '7829'] },
    ])
  })

  it('refuses one account for both the cost and its accumulated depreciation', () => {
    expect(assetAccountIssues('building', { asset: '1110', accumulated: '1110' })).toEqual([
      { field: 'accumulated', kind: 'same' },
    ])
  })
})

describe('costAndDepreciationShareAccount', () => {
  it('is true only for one account given for both', () => {
    expect(costAndDepreciationShareAccount('1229', '1229')).toBe(true)
    expect(costAndDepreciationShareAccount('1230', '1239')).toBe(false)
    expect(costAndDepreciationShareAccount('', '')).toBe(false)
    expect(costAndDepreciationShareAccount(undefined, undefined)).toBe(false)
  })
})

describe('offeredAssetAccount', () => {
  const offers = (category: AssetCategory, field: 'asset' | 'accumulated' | 'expense', account: string, ownDevelopment = false) =>
    offeredAssetAccount(category, field, account, { ownDevelopment })

  it('offers a contra account only for the accumulated depreciation', () => {
    expect(offers('equipment', 'asset', '1230')).toBe(true)
    expect(offers('equipment', 'accumulated', '1239')).toBe(true)
    // The cost on 1229 or the depreciation on 1226 Bilar is never a pick.
    expect(offers('equipment', 'asset', '1229')).toBe(false)
    expect(offers('vehicle', 'accumulated', '1226')).toBe(false)
    expect(offers('equipment', 'expense', '7833')).toBe(true)
  })

  it('keeps to the category window', () => {
    expect(offers('equipment', 'asset', '1210')).toBe(false)
    expect(offers('land', 'asset', '1131')).toBe(true)
  })

  it('offers group 101 only where the mark follows the account', () => {
    expect(offers('immaterial', 'asset', '1010')).toBe(false)
    expect(offers('immaterial', 'accumulated', '1019')).toBe(false)
    expect(offers('immaterial', 'asset', '1010', true)).toBe(true)
    expect(offers('immaterial', 'asset', '1090')).toBe(true)
  })

  it('offers every default the server can give, so no field hides its own default', () => {
    const triples: Array<[AssetCategory, Record<'asset' | 'accumulated' | 'expense', string>, boolean]> = [
      ...(Object.entries(DEFAULT_ACCOUNTS_BY_CATEGORY) as Array<[AssetCategory, Record<'asset' | 'accumulated' | 'expense', string>]>).map(
        ([category, triple]) => [category, triple, false] as [AssetCategory, Record<'asset' | 'accumulated' | 'expense', string>, boolean],
      ),
      ['immaterial', { ...OWN_DEVELOPMENT_ACCOUNTS }, true],
    ]
    for (const [category, triple, ownDevelopment] of triples) {
      for (const field of ASSET_ACCOUNT_FIELDS) {
        expect(offers(category, field, triple[field], ownDevelopment), `${category} ${field} ${triple[field]}`).toBe(true)
      }
    }
  })
})

describe('isBasFreeAccountName', () => {
  it('knows the BAS 2026 fria konton and their contras by name', () => {
    expect(isBasFreeAccountName('(Fritt konto för Maskiner och andra tekniska anläggningar)')).toBe(true)
    expect(isBasFreeAccountName('Ackumulerade avskrivningar på (fritt konto för inventarier)')).toBe(true)
    expect(isBasFreeAccountName('Installationer')).toBe(false)
  })
})

describe('typedAssetAccountIssues', () => {
  it('refuses a number that is not four digits, which a string compare alone lets through', () => {
    // '123' sorts between '1220' and '1239'.
    expect(assetAccountIssues('equipment', { asset: '123' })).toEqual([])
    expect(typedAssetAccountIssues('equipment', { asset: '123' })).toEqual([
      { field: 'asset', kind: 'range', range: ['1220', '1239'] },
    ])
    expect(typedAssetAccountIssues('equipment', { expense: '78330' })).toEqual([
      { field: 'expense', kind: 'range', range: ['7830', '7839'] },
    ])
  })

  it('judges four-digit accounts as the API does and ignores empty fields', () => {
    expect(typedAssetAccountIssues('equipment', { asset: '1230', accumulated: '', expense: '' })).toEqual([])
    expect(typedAssetAccountIssues('equipment', { asset: '1210' })).toEqual(
      assetAccountIssues('equipment', { asset: '1210' }),
    )
  })
})

describe('CreateAssetSchema on the shared rule', () => {
  const base = {
    name: 'Fiberinstallation',
    category: 'equipment' as const,
    acquisition_date: '2024-05-01',
    acquisition_cost: 250_000,
    useful_life_months: 120,
  }

  it('keeps its messages: the window in English, the pair in Swedish', () => {
    const outside = CreateAssetSchema.safeParse({ ...base, bas_asset_account: '1210' })
    expect(outside.success).toBe(false)
    expect(outside.error?.issues.map((issue) => [issue.path.join('.'), issue.message])).toEqual([
      ['bas_asset_account', 'Account must be in range 1220-1239 for equipment'],
    ])

    const same = CreateAssetSchema.safeParse({ ...base, bas_asset_account: '1230', bas_accumulated_account: '1230' })
    expect(same.success).toBe(false)
    expect(same.error?.issues.map((issue) => [issue.path.join('.'), issue.message])).toEqual([
      ['bas_accumulated_account', 'Anskaffningskonto och ackumulerade-avskrivningar-konto måste vara olika konton.'],
    ])
  })
})
