import { isBASEquityGroupAccount } from '@/lib/bookkeeping/bas-data/class-2-equity-liabilities'
import { isInk3GiftOrGrantAccount } from '@/lib/bookkeeping/bas-data/forening-gift-and-grant-accounts'
import { isAccountNumber } from '@/lib/invariants/account-number'
import coupling from './bas-ink3r-coupling.json'
import { INK3_FIELD_TABLES } from './field-table'
import { INK3R_EQUITY } from './layout'

/**
 * Which INK3R box ("enligt redovisningen") an account's balance goes to.
 *
 * The base is BAS's own INK3R kopplingstabell (bas-ink3r-coupling.json,
 * INK3_P1_Intervall-241119.xlsx). Where its code disagrees with Skatteverket's
 * field table, the field table wins: BAS still names 8665 for 6.20 Årets
 * resultat, which the 2026P4 blankett files as 8663/8763, so 899x is marked
 * as the computed result here and never mapped.
 *
 * Kept apart from the INK2 mapping and from the förenklat årsbokslut
 * grouping on purpose: each follows its own published table.
 */

interface AccountRange {
  start: string
  end: string
}

interface CouplingPost {
  code: string
  row: string | null
  label: string | null
  accounts: string[]
  netSign?: string
  footnote?: number
  supersededBy?: string[]
}

/**
 * Accounts mapped although BAS leaves them to the company. BAS note 1: the
 * chart has no standard accounts for medlemsavgifter, gåvor or bidrag, and
 * the company must add the ones it couples to 8650-8652. Accounted seeds
 * 3901 Medlemsavgifter for an ideell förening, so it goes to 6.1 instead of
 * BAS's 39xx row (6.5 Övriga intäkter).
 */
export const INK3_ACCOUNT_EXTENSIONS: Readonly<Record<string, string>> = {
  '3901': '8650',
}

/**
 * INK3R 6.3 Gåvor och bidrag, "enligt redovisningen". Skatteverket: "Här
 * fyller du i intäkter från gåvor och bidrag." The förening's gåvor och
 * bidrag accounts (3980-3989, 3993) go here instead of BAS's 39xx row, all
 * but 3988, which stays on 6.5 until it is settled whether a bidrag for
 * personnel is one (INK3R_GIFT_AND_GRANT_EXCEPTIONS).
 */
export const INK3R_GIFTS_AND_GRANTS = '8652'

/**
 * INK3R 6.2 Serviceavgifter, "enligt redovisningen". BAS has no account for
 * them: an account reaches 6.2 only through the company's own coupling (SRU
 * code 8651). Skatteverket: "Föreningen, stiftelsen eller trossamfundet ska
 * alltid betala skatt på serviceavgifter."
 */
export const INK3R_SERVICE_FEES = '8651'

/**
 * The income rows 6.1 Medlemsavgifter, 6.2 Serviceavgifter, 6.3 Gåvor och
 * bidrag, 6.4 Nettoomsättning and 6.5 Övriga intäkter, "enligt
 * redovisningen". BAS couples no account to 8650-8652 and tells the company
 * to couple its own (note 1), so an income account whose SRU code in the
 * chart names one of these rows goes to that row: a serviceavgift account
 * with 8651, or 3988 moved to 6.3 with 8652.
 */
export const INK3R_COMPANY_COUPLED_INCOME_CODES: readonly string[] = ['8650', '8651', '8652', '8653', '8654']

/**
 * The row Accounted puts an account on although BAS leaves it to the company,
 * or null.
 *
 * Every account of kontogrupp 20, eget kapital, goes to 5.12 Eget kapital.
 * BAS couples only 206x-207x, the förening's own accounts, but INK3R has one
 * row for all of eget kapital, so an equity account BAS keeps for another form
 * (2000 to 2059, 2080 to 2099) that a chart brought along from an import or an
 * earlier program has no other row to go to. Left off the row, its balance was
 * off the underlag and the balance sheet could not tie. The INK2 mapping keeps
 * 2010 to 2079 for the same reason (ink2/account-mappings.ts, 7301).
 */
export function ink3AccountExtension(accountNumber: string): string | null {
  if (INK3_ACCOUNT_EXTENSIONS[accountNumber]) return INK3_ACCOUNT_EXTENSIONS[accountNumber]
  if (isInk3GiftOrGrantAccount(accountNumber)) return INK3R_GIFTS_AND_GRANTS
  if (isBASEquityGroupAccount(accountNumber) && resolveBasTarget(accountNumber) === null) return INK3R_EQUITY
  return null
}

/** Where one account's balance lands on INK3R. */
export type Ink3AccountTarget =
  /** One box. */
  | { kind: 'field'; code: string }
  /**
   * BAS lists the account on a plus box and a minus box: the accounts sharing
   * this pair are netted, and the net goes to the box its sign names (6.11,
   * 6.12, 8810 between 6.16 and 6.17, 885x/8860/889x on 6.18).
   */
  | { kind: 'net'; plusCode: string; minusCode: string }
  /** 899x: årets resultat, computed from the other boxes (6.20), never read from the account. */
  | { kind: 'result' }

/** 'NNNN', 'NNNN-NNNN', 'NNNx', 'NNxx', 'NNNx-NNNx', 'NNxx-NNxx' as a string range. */
export function parseAccountSpec(spec: string): AccountRange {
  const trimmed = spec.trim()
  if (!/^\d[\dx]{3}(\s*-\s*\d[\dx]{3})?$/.test(trimmed)) {
    throw new Error(`Unparsed account spec in bas-ink3r-coupling.json: "${spec}"`)
  }
  const [low, high = low] = trimmed.split('-').map((part) => part.trim())
  return { start: low.replace(/x/g, '0'), end: high.replace(/x/g, '9') }
}

const POSTS = (coupling.posts as CouplingPost[]).map((post) => ({
  ...post,
  ranges: post.accounts.map(parseAccountSpec),
}))

function fieldSign(code: string): string | null {
  for (const table of Object.values(INK3_FIELD_TABLES)) {
    const field = table.byCode.get(code)
    if (field) return field.sign
  }
  return null
}

/** BAS's own kopplingstabell alone: no extension of Accounted's, no coupling of the company's. */
function resolveBasTarget(accountNumber: string): Ink3AccountTarget | null {
  const codes: string[] = []
  for (const post of POSTS) {
    if (!post.ranges.some((r) => accountNumber >= r.start && accountNumber <= r.end)) continue
    if (post.supersededBy) return { kind: 'result' }
    if (!codes.includes(post.code)) codes.push(post.code)
  }
  if (codes.length === 0) return null
  if (codes.length === 1) return { kind: 'field', code: codes[0] }
  const plus = codes.filter((code) => fieldSign(code) === '+')
  const minus = codes.filter((code) => fieldSign(code) === '-')
  if (codes.length === 2 && plus.length === 1 && minus.length === 1) {
    return { kind: 'net', plusCode: plus[0], minusCode: minus[0] }
  }
  throw new Error(`Account ${accountNumber} sits on ${codes.join(', ')} in the INK3R coupling`)
}

function resolveTarget(accountNumber: string): Ink3AccountTarget | null {
  const extension = ink3AccountExtension(accountNumber)
  if (extension) return { kind: 'field', code: extension }
  return resolveBasTarget(accountNumber)
}

const cache = new Map<string, Ink3AccountTarget | null>()
const basCache = new Map<string, Ink3AccountTarget | null>()

/**
 * The INK3R target BAS's own kopplingstabell gives the account, before
 * Accounted's extensions (3901, the gåvor och bidrag accounts, eget kapital
 * outside 206x-207x) and the company's coupling. The engine reads it to warn about a figure saved on that
 * row, which may still count an account that now sits on another one.
 */
export function ink3BasAccountTarget(accountNumber: string): Ink3AccountTarget | null {
  if (!isAccountNumber(accountNumber)) return null
  if (!basCache.has(accountNumber)) basCache.set(accountNumber, resolveBasTarget(accountNumber))
  return basCache.get(accountNumber) ?? null
}

/**
 * The INK3R target of a four-digit account number, or null when the coupling
 * has none. `sruCode` is the account's SRU code in the company's chart: when
 * the account is an income account (6.1-6.5) and the code names another
 * income row, the company's own coupling wins (INK3R_COMPANY_COUPLED_INCOME_CODES).
 * Any other SRU code, such as the INK2R code BAS seeds, is ignored.
 */
export function ink3AccountTarget(accountNumber: string, sruCode?: string | null): Ink3AccountTarget | null {
  if (!isAccountNumber(accountNumber)) return null
  if (!cache.has(accountNumber)) cache.set(accountNumber, resolveTarget(accountNumber))
  const target = cache.get(accountNumber) ?? null
  const coupled = sruCode?.trim()
  if (
    coupled
    && target?.kind === 'field'
    && INK3R_COMPANY_COUPLED_INCOME_CODES.includes(target.code)
    && INK3R_COMPANY_COUPLED_INCOME_CODES.includes(coupled)
  ) {
    return { kind: 'field', code: coupled }
  }
  return target
}
