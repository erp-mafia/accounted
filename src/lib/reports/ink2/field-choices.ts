import type { EntityType } from '@/types'
import { computeSRUCode, INK2R_FIELDS_FOUND_BY_RANGE, isKeepableInk2rCode } from '@/lib/bookkeeping/bas-data/sru-mapping'
import { K2_RR_MAPPINGS, k2BrMappingsFor, k2LegalFormFor } from '@/lib/bokslut/ixbrl/k2-mapper'
import { class8GroupOf } from '@/lib/reports/class-8-groups'
import { INK2R_ACCOUNT_MAPPINGS } from './account-mappings'
import {
  INK2R_ASSET_CODES,
  INK2R_EQUITY_LIABILITY_CODES,
  INK2R_INCOME_CODES,
  INK2R_SIGN_TWINS,
  type INK2RSRUCode,
} from './types'

/**
 * Where the company may put an account no BAS range covers on INK2R. The INK2
 * page saves the choice as the account's SRU code, which the engine then files
 * the account on (ink2-engine.ts findMappingForAccount).
 */
export interface Ink2rFieldChoice {
  /** The fields to choose between, in the form's order. None when the account is rebooked instead. */
  choices: INK2RSRUCode[]
  /**
   * The field of the post the årsredovisning shows the account under: the one
   * most of that post's BAS accounts are filed on. INK2R is the årsredovisning's
   * balance sheet and income statement, so this choice keeps the two alike.
   * Null when the årsredovisning has no post for the account, or its post's
   * accounts are split with no field taking most of them.
   */
  suggested: INK2RSRUCode | null
  /**
   * The kontogrupp holds a field only a BAS range gives (INK2R_FIELDS_FOUND_BY_RANGE):
   * a code typed for the account would put it on the form but outside the
   * figures that read that field by range, so it is rebooked instead.
   */
  rebook: boolean
}

const NONE: Ink2rFieldChoice = { choices: [], suggested: null, rebook: false }

const FORM_ORDER: ReadonlyMap<string, number> = new Map(
  [...INK2R_ASSET_CODES, ...INK2R_EQUITY_LIABILITY_CODES, ...INK2R_INCOME_CODES].map((code, index) => [code, index]),
)

/**
 * A row with a plus box and a minus box is chosen by its plus box: the engine
 * files a negative net in the minus box (INK2R_SIGN_TWINS), while an account
 * put straight on the minus box with a net the other way is refused (3.22).
 */
const PLUS_BOX_OF: ReadonlyMap<string, string> = new Map(INK2R_SIGN_TWINS.map(([plus, minus]) => [minus, plus]))
const rowOf = (code: string) => PLUS_BOX_OF.get(code) ?? code

function accountsBetween(start: string, end: string): string[] {
  const accounts: string[] = []
  for (let n = Number(start); n <= Number(end); n++) accounts.push(String(n))
  return accounts
}

const reachesRange = (ranges: readonly { start: string; end: string }[], start: string, end: string) =>
  ranges.some((range) => range.start <= end && range.end >= start)

/**
 * The fields the BAS ranges of class 8's finansiella poster (class-8-groups.ts)
 * file on. A kontogrupp of class 8 no BAS range reaches (85-87) is one of the
 * finansiella poster in the uppställningsform, so it takes these.
 */
let financialItemFields: ReadonlySet<string> | null = null
function fieldsOfFinancialItems(): ReadonlySet<string> {
  if (!financialItemFields) {
    financialItemFields = new Set(
      accountsBetween('8000', '8999')
        .filter((account) => class8GroupOf(account).key === 'finansiella_poster')
        .map((account) => computeSRUCode(account))
        .filter((code): code is string => code !== null)
        .map(rowOf),
    )
  }
  return financialItemFields
}

/** The field most BAS accounts of the account's årsredovisning post are filed on, or null. */
function suggestedField(accountNumber: string, entityType: EntityType): INK2RSRUCode | null {
  const post = [...K2_RR_MAPPINGS, ...k2BrMappingsFor(k2LegalFormFor(entityType))].find((mapping) =>
    mapping.ranges.some((range) => accountNumber >= range.start && accountNumber <= range.end),
  )
  if (!post) return null
  const tally = new Map<string, number>()
  let filed = 0
  for (const range of post.ranges) {
    for (const account of accountsBetween(range.start, range.end)) {
      const code = computeSRUCode(account)
      if (!code) continue
      filed += 1
      tally.set(rowOf(code), (tally.get(rowOf(code)) ?? 0) + 1)
    }
  }
  const [best, count] = [...tally].reduce<[string | null, number]>(
    (top, entry) => (entry[1] > top[1] ? entry : top),
    [null, 0],
  )
  if (!best || count * 2 <= filed || !isKeepableInk2rCode(accountNumber, best)) return null
  return best as INK2RSRUCode
}

/**
 * The fields an account no BAS range covers may go on: the keepable fields
 * (isKeepableInk2rCode) whose BAS ranges reach into the account's kontogrupp,
 * its first two digits (a 1601 gets 16xx's fields, a 1400 the lager fields),
 * or for a kontogrupp of class 8 no range reaches, the finansiella poster's
 * fields; with the årsredovisning's field (suggested) among them. None when a
 * field found by range lies in the kontogrupp: a 2141 may be a
 * periodiseringsfond, which only 2110-2139 put on INK2S 4.6a, so it is
 * rebooked instead (INK2R_FIELDS_FOUND_BY_RANGE).
 */
export function ink2rFieldChoice(accountNumber: string, entityType: EntityType): Ink2rFieldChoice {
  const account = String(accountNumber).trim()
  if (!/^[1-8]\d{3}$/.test(account)) return NONE
  const groupStart = `${account.slice(0, 2)}00`
  const groupEnd = `${account.slice(0, 2)}99`
  const inGroup = INK2R_ACCOUNT_MAPPINGS.filter((mapping) => reachesRange(mapping.accountRanges, groupStart, groupEnd))
  if (inGroup.some((mapping) => INK2R_FIELDS_FOUND_BY_RANGE.has(mapping.sruCode))) return { ...NONE, rebook: true }

  const block = account.startsWith('8') ? class8GroupOf(account).key : null
  const reached =
    inGroup.length > 0
      ? inGroup.map((mapping) => rowOf(mapping.sruCode))
      : block === 'finansiella_poster' || block === 'ovriga_finansiella_poster'
        ? [...fieldsOfFinancialItems()]
        : []
  const suggested = suggestedField(account, entityType)
  const codes = new Set(reached.filter((code) => isKeepableInk2rCode(account, code)))
  if (suggested) codes.add(suggested)
  const choices = [...codes].sort((a, b) => (FORM_ORDER.get(a) ?? Infinity) - (FORM_ORDER.get(b) ?? Infinity))
  return { choices: choices as INK2RSRUCode[], suggested, rebook: false }
}
