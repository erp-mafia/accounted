/**
 * Which accounts an asset of each category may sit on. Pure, without server
 * imports, so the asset dialogs check a chosen account against the same
 * table the API refuses with.
 */
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'
import { isAccumulatedContraAccount } from '@/lib/bookkeeping/accumulated-contra-accounts'
import type { AssetCategory } from '@/types'

/**
 * The legitimate BAS window per category, for the Zod refinement on
 * POST /api/assets, the defense-in-depth check in updateAsset() and the
 * account fields of the asset dialogs. One table: a second hand-maintained
 * copy is what let the BAS 2026 catalogue update (#2413) miss it.
 *
 * vehicle and computer span the whole maskiner-och-inventarier block
 * (1210-1269) on purpose. BAS 2026 puts a non-production car on 1226 and a
 * non-production computer on 1224, a production one on 1216 / 1214, and the
 * ackumulerade avskrivningar for either on 1219 or 1229, so no narrow
 * per-kind window exists any more. The span also keeps the assets booked on
 * the pre-2026 accounts (1240/1249, 1250/1259, now free accounts) valid on
 * read and update: they keep their stored accounts, and refusing them here
 * would block every edit to an asset created before BAS 2026 (#2414).
 *
 * equipment reaches 1239 for the same reason: before BAS 2026, 123x was
 * Installationer (1239 its ackumulerade avskrivningar, 7833 its avskrivningar),
 * part of the post Inventarier, verktyg och installationer that 1220 still
 * heads and the K2 balance sheet maps 1220-1279 to. A company that comes from
 * a system on the older chart carries its installations there.
 */
export const BAS_RANGES_BY_CATEGORY: Record<
  AssetCategory,
  { asset: [string, string]; accumulated: [string, string]; expense: [string, string] }
> = {
  immaterial:      { asset: ['1010', '1099'], accumulated: ['1010', '1099'], expense: ['7810', '7819'] },
  building:        { asset: ['1100', '1199'], accumulated: ['1100', '1199'], expense: ['7820', '7829'] },
  land:            { asset: ['1130', '1149'], accumulated: ['1100', '1199'], expense: ['7820', '7829'] },
  land_improvement:{ asset: ['1150', '1159'], accumulated: ['1150', '1159'], expense: ['7820', '7829'] },
  leasehold_improvement: { asset: ['1120', '1129'], accumulated: ['1120', '1129'], expense: ['7840', '7849'] },
  machinery:       { asset: ['1210', '1219'], accumulated: ['1210', '1219'], expense: ['7830', '7839'] },
  equipment:       { asset: ['1220', '1239'], accumulated: ['1220', '1239'], expense: ['7830', '7839'] },
  vehicle:         { asset: ['1210', '1269'], accumulated: ['1210', '1269'], expense: ['7830', '7839'] },
  computer:        { asset: ['1210', '1269'], accumulated: ['1210', '1269'], expense: ['7830', '7839'] },
  other_tangible:  { asset: ['1280', '1299'], accumulated: ['1280', '1299'], expense: ['7830', '7839'] },
}

export function inBasRange(account: string, range: [string, string]): boolean {
  return account >= range[0] && account <= range[1]
}

/** The three accounts of an asset, as the dialogs and the API name them. */
export type AssetAccountField = 'asset' | 'accumulated' | 'expense'

export const ASSET_ACCOUNT_FIELDS: readonly AssetAccountField[] = ['asset', 'accumulated', 'expense']

export type AssetAccountIssue =
  | { field: AssetAccountField; kind: 'range'; range: [string, string] }
  | { field: 'accumulated'; kind: 'same' }

/** BAS kontogrupp 101: balanserade utgifter för the company's own development. */
export function isOwnDevelopmentAccount(account: string | null | undefined): boolean {
  return typeof account === 'string' && /^101\d$/.test(account)
}

/**
 * Whether an asset dialog's picker offers the account for the field: inside
 * the category's window and on its own side of the pair. The accumulated
 * account is a contra account (isAccumulatedContraAccount) and the asset
 * account never is, so a pick cannot put the cost on 1229 or the
 * depreciation on 1226 Bilar. The own-development group 101 only where the
 * dialog lets the mark follow it (ownDevelopment).
 */
export function offeredAssetAccount(
  category: AssetCategory,
  field: AssetAccountField,
  account: string,
  options: { ownDevelopment: boolean },
): boolean {
  if (!inBasRange(account, BAS_RANGES_BY_CATEGORY[category][field])) return false
  if (!options.ownDevelopment && isOwnDevelopmentAccount(account)) return false
  if (field === 'asset') return !isAccumulatedContraAccount(account)
  if (field === 'accumulated') return isAccumulatedContraAccount(account)
  return true
}

/**
 * A BAS 2026 fritt konto ("(Fritt konto för ...)" and its contra): no
 * prescribed meaning, so a new asset is not booked there from the BAS
 * catalogue. A company's own account on the number keeps its own name and
 * stays on offer.
 */
export function isBasFreeAccountName(name: string): boolean {
  return /\(fritt konto/i.test(name)
}

/**
 * Whether one account would carry both the cost and its accumulated
 * depreciation, which would net the cost against its own depreciation in one
 * bucket and break the INK2R 720x mappings.
 */
export function costAndDepreciationShareAccount(
  asset: string | null | undefined,
  accumulated: string | null | undefined,
): boolean {
  return typeof asset === 'string' && asset !== '' && asset === accumulated
}

/**
 * What is wrong with the accounts chosen for an asset of this category: an
 * account outside its window, or the anskaffningskonto and the
 * ackumulerade-avskrivningar-konto being one account
 * (costAndDepreciationShareAccount). An account left out is the category
 * default and is not judged here: createAsset() and updateAsset() judge the
 * pair again on the row as it is stored.
 */
export function assetAccountIssues(
  category: AssetCategory,
  accounts: Partial<Record<AssetAccountField, string>>,
): AssetAccountIssue[] {
  const ranges = BAS_RANGES_BY_CATEGORY[category]
  const issues: AssetAccountIssue[] = []
  for (const field of ASSET_ACCOUNT_FIELDS) {
    const account = accounts[field]
    if (account && !inBasRange(account, ranges[field])) {
      issues.push({ field, kind: 'range', range: ranges[field] })
    }
  }
  if (costAndDepreciationShareAccount(accounts.asset, accounts.accumulated)) {
    issues.push({ field: 'accumulated', kind: 'same' })
  }
  return issues
}

/**
 * As assetAccountIssues, for accounts typed into a form: a number that is
 * not four digits is outside every window too (a string compare alone lets
 * "123" through between "1220" and "1239").
 */
export function typedAssetAccountIssues(
  category: AssetCategory,
  accounts: Partial<Record<AssetAccountField, string>>,
): AssetAccountIssue[] {
  const ranges = BAS_RANGES_BY_CATEGORY[category]
  const malformed: AssetAccountIssue[] = ASSET_ACCOUNT_FIELDS.filter((field) => {
    const account = accounts[field]
    return account !== undefined && account !== '' && !ACCOUNT_NUMBER_RE.test(account)
  }).map((field) => ({ field, kind: 'range' as const, range: ranges[field] }))
  if (malformed.length > 0) return malformed
  return assetAccountIssues(category, accounts)
}
