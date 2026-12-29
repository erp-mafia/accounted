/**
 * Account Mapping Engine
 *
 * Maps accounts from an imported SIE file to the user's BAS chart of accounts.
 * Uses exact account number matching against the BAS reference, with a fallback
 * for valid BAS-range sub-accounts (1000-8999) not in the reference.
 * This aligns with Swedish industry standard (e.g. Fortnox): exact match,
 * create new, or let the user map manually.
 */

import type {
  SIEAccount,
  AccountMapping,
  AccountMatchType,
  SIEAccountMappingRecord,
} from './types'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'

/**
 * Minimal account shape needed for mapping.
 * Both BASAccount (from user chart) and BASReferenceAccount (from reference data)
 * satisfy this interface.
 */
export type MappableAccount = {
  account_number: string
  account_name: string
}

// Group header accounts that should redirect to their posting sub-account.
// These are BAS group headers not meant for direct posting.
const GROUP_HEADER_REDIRECTS: Record<string, string> = {
  '2640': '2641', // Ingående moms → Debiterad ingående moms
}

/** Whether source → target is one of the group-header redirects above. */
export function isGroupHeaderRedirect(sourceAccount: string, targetAccount: string): boolean {
  return GROUP_HEADER_REDIRECTS[sourceAccount] === targetAccount
}

/**
 * Check if an account is a source-system internal account that should be
 * excluded from import. BAS accounts use classes 1-8 (1000-8999). Account
 * numbers starting with 0 (e.g. Fortnox 0099) are internal system accounts
 * with no BAS equivalent: they should be silently filtered out rather than
 * forcing the user to map them.
 */
export function isSystemAccount(accountNumber: string): boolean {
  if (!ACCOUNT_NUMBER_RE.test(accountNumber)) return false
  const num = parseInt(accountNumber, 10)
  return num < 1000
}

/**
 * Check if an account number is in the valid BAS range (1000-8999).
 * Standard Swedish BAS accounts are 4-digit numbers in classes 1-8.
 *
 * This is the auto-create boundary: a source account in this range can
 * always be carried into the chart under its own number (the importer derives
 * class and type from the number), so it never needs a manual target. Outside
 * it (class 9, 5-digit numbers) the user must pick a target.
 */
export function isValidBASRange(accountNumber: string): boolean {
  if (!ACCOUNT_NUMBER_RE.test(accountNumber)) return false
  const num = parseInt(accountNumber, 10)
  return num >= 1000 && num <= 8999
}

/**
 * Find the best matching BAS account for a source account.
 * First tries exact match against the reference, then falls back to
 * self-mapping for valid BAS-range accounts not in the reference
 * (common for sub-accounts like 1241 Personbilar under 1240).
 */
function findBestMatch(
  source: SIEAccount,
  basAccounts: MappableAccount[],
  existingOverride?: AccountMapping
): AccountMapping | null {
  // If there's a user override, use it
  if (existingOverride) {
    return {
      ...existingOverride,
      // The override remembers which TARGET was chosen, not what the account
      // was called the last time it was imported. The name belongs to the file
      // being imported now: a source system does rename an account between
      // fiscal years, and Spiris swapped the names of 3541 and 3542 between
      // 2022 and 2023 to match BAS. Keeping the stored name shows "Fakturerings-
      // avgifter, export" beside this year's EU momskod, which makes a correct
      // suggestion look wrong, and enrichAccountMappingsWithVat would read the
      // stale label for any renamed account the source chart has no code for.
      sourceName: source.name || existingOverride.sourceName,
      isOverride: true,
    }
  }

  // Exact account number match against reference
  const exactMatch = basAccounts.find(
    (target) => source.number === target.account_number
  )

  if (exactMatch) {
    // Redirect group header accounts to their posting sub-account
    const redirect = GROUP_HEADER_REDIRECTS[exactMatch.account_number]
    if (redirect) {
      const redirectTarget = basAccounts.find((a) => a.account_number === redirect)
      if (redirectTarget) {
        return {
          sourceAccount: source.number,
          sourceName: source.name,
          targetAccount: redirectTarget.account_number,
          targetName: redirectTarget.account_name,
          confidence: 1.0,
          matchType: 'exact',
          isOverride: false,
        }
      }
    }

    return {
      sourceAccount: source.number,
      sourceName: source.name,
      targetAccount: exactMatch.account_number,
      targetName: exactMatch.account_name,
      confidence: 1.0,
      matchType: 'exact',
      isOverride: false,
    }
  }

  // Fallback: if the account is a valid BAS-range number (1000-8999),
  // self-map it using the name from the SIE file. These are standard
  // BAS sub-accounts not in our reference (e.g. 1241 Personbilar), or
  // accounts a source system kept outside BAS (e.g. a Fortnox chart's 4599).
  //
  // A missing name is not a reason to refuse: an account referenced only by
  // #TRANS/#IB (no #KONTO row) arrives nameless, and the parser has already
  // told the user it will be created. The number alone determines class and
  // type; the importer names it "Konto <nr>" when the file has no name.
  // Leaving it unmapped offered no way forward except merging it into a
  // different account, which is wrong for a ledger migration (issue #2212).
  if (isValidBASRange(source.number)) {
    return {
      sourceAccount: source.number,
      sourceName: source.name,
      targetAccount: source.number,
      targetName: source.name,
      confidence: 0.7,
      matchType: 'bas_range',
      isOverride: false,
    }
  }

  // No match found
  return null
}

/**
 * Suggest mappings for all source accounts
 */
export function suggestMappings(
  sourceAccounts: SIEAccount[],
  basAccounts: MappableAccount[],
  existingMappings?: SIEAccountMappingRecord[]
): AccountMapping[] {
  // Convert existing mappings to a lookup map
  const overrideMap = new Map<string, AccountMapping>()
  if (existingMappings) {
    for (const mapping of existingMappings) {
      const basAccount = basAccounts.find((a) => a.account_number === mapping.target_account)
      overrideMap.set(mapping.source_account, {
        sourceAccount: mapping.source_account,
        sourceName: mapping.source_name || '',
        targetAccount: mapping.target_account,
        targetName: basAccount?.account_name || mapping.target_account,
        confidence: mapping.confidence,
        matchType: mapping.match_type,
        isOverride: true,
      })
    }
  }

  const mappings: AccountMapping[] = []

  for (const source of sourceAccounts) {
    const existingOverride = overrideMap.get(source.number)
    const mapping = findBestMatch(source, basAccounts, existingOverride)

    if (mapping) {
      mappings.push(mapping)
    } else {
      // No match found - add with null target
      mappings.push({
        sourceAccount: source.number,
        sourceName: source.name,
        targetAccount: '',
        targetName: '',
        confidence: 0,
        matchType: 'manual',
        isOverride: false,
      })
    }
  }

  // Sort by confidence (low to high) so users see problematic mappings first
  mappings.sort((a, b) => a.confidence - b.confidence)

  return mappings
}

/**
 * What the mapper did with an account, as the mapping step names it. Null
 * only when there is no target at all, a state the unmapped filter owns.
 *
 * Read from matchType, isOverride and whether source and target are the same
 * number, never from a threshold on `confidence`: the mapper attaches one
 * fixed value per case (1 exact, 0.7 bas_range), so grading the number named
 * an identity mapping "likely".
 *
 * `from_file` is deliberately not "the company's own account": bas_range
 * covers both a source system's invention (a Fortnox 4599) and a standard
 * sub-account the BAS reference does not carry (1241 Personbilar), and
 * nothing here can tell them apart.
 *
 * `uncertain` is the one suggestion the mapper itself marks for review: a
 * class 9 account carrying amounts, placed on 2999 OBS-konto with matchType
 * 'class' (prepareSIEPreviewMappings).
 */
export type AccountMatchKind = 'bas' | 'from_file' | 'redirected' | 'uncertain' | 'manual'

export function resolveAccountMatch(mapping: AccountMapping): AccountMatchKind | null {
  if (!mapping.targetAccount) return null
  // Before the identity check: remapping an account to itself is still a choice.
  if (mapping.isOverride) return 'manual'
  if (mapping.matchType === 'class') return 'uncertain'
  if (mapping.targetAccount !== mapping.sourceAccount) return 'redirected'
  if (mapping.matchType === 'bas_range') return 'from_file'
  return 'bas'
}

/**
 * A mapped row the import asks a person to look at: the "osäkra" count on the
 * preview and mapping steps, the mapping step's filter and the import's
 * statistics. One threshold, so the steps agree (#2539): the mapping step
 * counted below 0.7 and the statistics below 0.5, which split on the 2999
 * OBS suggestion for a used class 9 account (0.5, prepareSIEPreviewMappings).
 */
export function isLowConfidenceMapping(mapping: Pick<AccountMapping, 'targetAccount' | 'confidence'>): boolean {
  return !!mapping.targetAccount && mapping.confidence < 0.7
}

/**
 * Get mapping statistics
 */
export function getMappingStats(mappings: AccountMapping[]): {
  total: number
  mapped: number
  unmapped: number
  exact: number
  basRange: number
  name: number
  class: number
  manual: number
  lowConfidence: number
  averageConfidence: number
} {
  const total = mappings.length
  const mapped = mappings.filter((m) => m.targetAccount).length
  const unmapped = total - mapped

  const exact = mappings.filter((m) => m.matchType === 'exact').length
  const basRange = mappings.filter((m) => m.matchType === 'bas_range').length
  const name = mappings.filter((m) => m.matchType === 'name').length
  const classMatch = mappings.filter((m) => m.matchType === 'class').length
  const manual = mappings.filter((m) => m.matchType === 'manual').length

  const lowConfidence = mappings.filter(isLowConfidenceMapping).length

  const confidenceSum = mappings
    .filter((m) => m.targetAccount)
    .reduce((sum, m) => sum + m.confidence, 0)
  const averageConfidence = mapped > 0 ? confidenceSum / mapped : 0

  return {
    total,
    mapped,
    unmapped,
    exact,
    basRange,
    name,
    class: classMatch,
    manual,
    lowConfidence,
    averageConfidence,
  }
}

/**
 * Apply a user override to the mappings
 */
export function applyMappingOverride(
  mappings: AccountMapping[],
  sourceAccount: string,
  targetAccount: string,
  targetName: string
): AccountMapping[] {
  return mappings.map((m) => {
    if (m.sourceAccount === sourceAccount) {
      return {
        ...m,
        targetAccount,
        targetName,
        confidence: 1.0,
        matchType: 'manual' as AccountMatchType,
        isOverride: true,
      }
    }
    return m
  })
}

/**
 * Whether an account both mappings name goes to another target in `after`:
 * amounts per company account measured through `before` then no longer hold.
 */
export function mappingTargetsDiffer(before: AccountMapping[], after: AccountMapping[]): boolean {
  const targets = new Map(before.map((mapping) => [mapping.sourceAccount, mapping.targetAccount || '']))
  return after.some(({ sourceAccount, targetAccount }) =>
    targets.has(sourceAccount) && targets.get(sourceAccount) !== (targetAccount || ''))
}

/**
 * Convert mappings to a lookup map for quick access during import
 */
export function mappingsToMap(mappings: AccountMapping[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const mapping of mappings) {
    if (mapping.targetAccount) {
      map.set(mapping.sourceAccount, mapping.targetAccount)
    }
  }
  return map
}
