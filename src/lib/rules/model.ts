import type { CategorizationTemplateSource, TemplateVatTreatment } from '@/types'
import { invoicePairLedger } from '@/lib/bookkeeping/invoice-clearing'
import { rememberedReverseChargeKind } from '@/lib/bookkeeping/learned-reverse-charge-box'
import type { ReverseChargeKind } from '@/lib/bookkeeping/vat-entries'
import {
  COUNTERPART_SEEN_FOR_DIRECT,
  reviewReason,
  ruleReviewFlags,
  type DirectBookingSettings,
} from '@/lib/transactions/direct-booking'

/**
 * Regler (UI v2 PR 5): the pure view of a
 * counterparty template as a rule. The row is categorization_templates; this
 * module derives the ladder position, the origin, the direction and the
 * "when → then" tokens the pages translate. No database access, so both the
 * API and the client components share it.
 */

export type RuleMode = 'proposed' | 'propose' | 'auto' | 'paused'

/** The steps of the trust ladder, in order. Paused sits beside step 2. */
export const RULE_LADDER: readonly RuleMode[] = ['proposed', 'propose', 'auto'] as const

/**
 * The label the system actor commits a rule's own booking under
 * (lib/rules/autopilot.ts): what the verifikat says booked it, and how the
 * rule's page knows a match it booked itself.
 */
export const RULE_AUTOPILOT_ACTOR_LABEL = 'Regel som bokför själv'

/** Whether a rule booked a verifikat on its own, by the actor it was committed as. */
export function bookedByRule(entry: { committed_actor_type?: string | null; committed_actor_label?: string | null }): boolean {
  return entry.committed_actor_type === 'system' && entry.committed_actor_label === RULE_AUTOPILOT_ACTOR_LABEL
}

/** Hits without a correction before a rule may book on its own. */
export const AUTO_THRESHOLD = 5

export type RuleOrigin = 'repetition' | 'confirmation' | 'import' | 'system'

export type RuleDirection = 'out' | 'in' | 'transfer' | 'unknown'

export interface RuleRow {
  id: string
  counterparty_name: string
  counterparty_aliases: string[] | null
  debit_account: string
  credit_account: string
  vat_treatment: TemplateVatTreatment | null
  vat_account: string | null
  /** The box the rule was last booked in, for a reverse charge (learned-reverse-charge-box.ts). */
  reverse_charge_kind?: ReverseChargeKind | null
  category: string | null
  occurrence_count: number
  corrections: number
  confidence: number
  last_seen_date: string | null
  source: CategorizationTemplateSource
  mode: RuleMode
  paused_at: string | null
  /** Why a person paused the rule; read on the rule's own page only (getRule's route). */
  paused_reason?: string | null
  /** The rule's version (it changes when what the rule books does); absent before versions are recorded. */
  version?: number | null
  /** A person set the rule to ask for a review on every booking (accounted#130). */
  always_review: boolean
  created_at: string
  updated_at: string
}

export interface RuleToken {
  kind: 'counterparty' | 'direction' | 'account' | 'vat' | 'settlement' | 'category'
  value: string
}

/** Where a rule came from, in the user's terms. */
export function ruleOrigin(source: CategorizationTemplateSource): RuleOrigin {
  switch (source) {
    case 'sie_import':
      return 'import'
    case 'sni_default':
      return 'system'
    case 'auto_learned':
      return 'repetition'
    case 'user_approved':
    default:
      return 'confirmation'
  }
}

const isCashAccount = (a: string) => /^19\d\d$/.test(a)

/** Money leaving (debit cost, credit bank), arriving, or moving between own accounts. */
export function ruleDirection(debit: string, credit: string): RuleDirection {
  const debitCash = isCashAccount(debit)
  const creditCash = isCashAccount(credit)
  if (debitCash && creditCash) return 'transfer'
  if (creditCash) return 'out'
  if (debitCash) return 'in'
  return 'unknown'
}

/** The account the rule categorises to: the non-cash side. */
export function ruleCategoryAccount(row: Pick<RuleRow, 'debit_account' | 'credit_account'>): string {
  const dir = ruleDirection(row.debit_account, row.credit_account)
  if (dir === 'in') return row.credit_account
  return row.debit_account
}

/** The "Om" side: what a transaction must look like. */
export function ruleWhen(row: Pick<RuleRow, 'counterparty_name' | 'debit_account' | 'credit_account'>): RuleToken[] {
  const tokens: RuleToken[] = [{ kind: 'counterparty', value: row.counterparty_name }]
  const dir = ruleDirection(row.debit_account, row.credit_account)
  if (dir !== 'unknown') tokens.push({ kind: 'direction', value: dir })
  return tokens
}

/** The "Gör" side: what the rule does with a match. */
export function ruleThen(
  row: Pick<RuleRow, 'debit_account' | 'credit_account' | 'vat_treatment' | 'category'>,
): RuleToken[] {
  const tokens: RuleToken[] = [{ kind: 'account', value: ruleCategoryAccount(row) }]
  if (row.vat_treatment) tokens.push({ kind: 'vat', value: row.vat_treatment })
  const dir = ruleDirection(row.debit_account, row.credit_account)
  tokens.push({ kind: 'settlement', value: dir === 'in' ? row.debit_account : row.credit_account })
  return tokens
}

/** 0-based step on the ladder. A paused rule shows at the confirmed step. */
export function ruleStep(mode: RuleMode): number {
  if (mode === 'paused') return 1
  return RULE_LADDER.indexOf(mode)
}

/** Clean hits (hits minus corrections) still needed before the auto step. */
export function hitsUntilAuto(
  row: Pick<RuleRow, 'occurrence_count' | 'corrections'>,
  threshold = AUTO_THRESHOLD,
): number {
  return Math.max(0, threshold - (row.occurrence_count - row.corrections))
}

/**
 * Whether a hit of the rule books with the row's one click, and if not why,
 * by the same decision the transactions page and the categorize route make
 * (lib/transactions/direct-booking.ts reviewReason), read for the rule
 * alone. A row can still ask on its own evidence (a contested match, a
 * reverse-charge box the read disputes); the rule cannot tell that.
 */
export type RuleOneClick =
  | { kind: 'yes' }
  | { kind: 'company_off' | 'always_review' | 'import' | 'paused' | 'proposed' | 'vat_unknown' }
  | { kind: 'hits'; remaining: number }

export function ruleOneClick(
  row: Pick<RuleRow, 'mode' | 'occurrence_count' | 'source' | 'always_review' | 'debit_account' | 'credit_account'> &
    Partial<Pick<RuleRow, 'vat_treatment' | 'reverse_charge_kind'>>,
  settings: DirectBookingSettings,
): RuleOneClick {
  // Moms of no one rate (stored 'unknown'): the rule books none of its own,
  // and every hit is reviewed for the underlag's moms.
  const vatUnknown = row.vat_treatment === 'unknown'
  const rememberedKind = rememberedReverseChargeKind({ vat_treatment: row.vat_treatment ?? null, reverse_charge_kind: row.reverse_charge_kind })
  const reason = reviewReason(
    {
      source: 'counterparty',
      confidence: 1,
      seen_count: row.occurrence_count,
      rule_mode: row.mode,
      ...ruleReviewFlags(row),
      ...(vatUnknown ? { vat_unknown: true } : {}),
      ...(rememberedKind ? { remembered_reverse_charge_kind: rememberedKind } : {}),
    },
    settings,
  )
  if (reason === 'company_off') return { kind: 'company_off' }
  // Learned from the invoices' own verifikat: the payment is always reviewed.
  if (invoicePairLedger(row)) return { kind: 'always_review' }
  if (reason === null) return { kind: 'yes' }
  if (reason === 'rule_always_review') return { kind: 'always_review' }
  if (reason === 'rule_import_unconfirmed') return { kind: 'import' }
  if (vatUnknown) return { kind: 'vat_unknown' }
  // The evidence: not yet on the ladder's propose step, or not booked enough times.
  if (row.mode === 'paused' || row.mode === 'proposed') return { kind: row.mode }
  // Repeats the reverse-charge box it was last booked in: every hit is reviewed.
  if (rememberedKind) return { kind: 'always_review' }
  return { kind: 'hits', remaining: Math.max(1, COUNTERPART_SEEN_FOR_DIRECT - row.occurrence_count) }
}

/**
 * Whether every hit of the rule is reviewed whatever its switch and its count
 * say: its moms is unknown, it repeats a reverse-charge box, or it was
 * learned from invoices. The rules page then promises no one click.
 */
export function asksOnEveryHit(
  row: Pick<RuleRow, 'debit_account' | 'credit_account' | 'vat_treatment' | 'reverse_charge_kind'>,
): boolean {
  return row.vat_treatment === 'unknown' || rememberedReverseChargeKind(row) !== null || invoicePairLedger(row) !== null
}

/**
 * Why a rule asks on every hit, so that booking on its own is nothing to
 * offer it whatever it has earned: the row's one-click answer read as if the
 * rule were on 'auto' already. The company's switch, a rule set to always
 * ask, an import nobody confirmed here, moms of no one rate, a remembered
 * reverse-charge box and a pair learned from invoices. Null: nothing but the
 * gate (lib/rules/autopilot-gate.ts) stands in the way.
 */
export function autopilotHindrance(
  row: Parameters<typeof ruleOneClick>[0],
  settings: DirectBookingSettings,
): Exclude<RuleOneClick['kind'], 'yes'> | null {
  const { kind } = ruleOneClick({ ...row, mode: 'auto' }, settings)
  return kind === 'yes' ? null : kind
}

/**
 * Whether booking on its own is there to offer: the rule proposes today, has
 * earned it (lib/rules/autopilot-gate.ts) and is not reviewed on every hit.
 * The rules list, the rule's page and Att godkänna offer it on this one
 * answer; the route (PATCH /api/rules/[id]) checks the same three again.
 */
export function offersAutopilot(
  row: Parameters<typeof ruleOneClick>[0],
  settings: DirectBookingSettings,
  earned: boolean,
): boolean {
  return row.mode === 'propose' && earned && autopilotHindrance(row, settings) === null
}

/**
 * Modes an agent or an API client may set (the counterparty-templates.update
 * operation). Booking on its own ('auto') is not among them: like a grant
 * (lib/grants), it is a person's yes in the app.
 */
export const USER_SETTABLE_MODES: readonly RuleMode[] = ['propose', 'paused'] as const

/**
 * Modes a person may set on the rule's page (PATCH /api/rules/[id]). 'auto'
 * only by an owner or admin, only from propose, and only while the rule has
 * earned it (lib/rules/autopilot-gate.ts); the route checks all three.
 */
export const APP_SETTABLE_MODES: readonly RuleMode[] = ['propose', 'paused', 'auto'] as const

/** The longest reason a pause takes, in characters; the table's CHECK holds the same. */
export const PAUSED_REASON_MAX = 200

/**
 * Aliases as a safe PostgREST ilike filter list: only letters, digits, space,
 * dot and dash survive, so no alias can smuggle a filter operator.
 */
/**
 * A value for a PostgREST filter, double-quoted with backslash escapes, so a
 * period, comma or parenthesis inside a counterparty alias ("booking.com",
 * "Restaurang Nunnan (Bageriet)") is read as text and never as filter syntax.
 */
export function postgrestFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function aliasPatterns(row: Pick<RuleRow, 'counterparty_name' | 'counterparty_aliases'>): string[] {
  const raw = [row.counterparty_name, ...(row.counterparty_aliases ?? [])]
  const seen = new Set<string>()
  const out: string[] = []
  for (const r of raw) {
    const cleaned = r.replace(/[^\p{L}\p{N} .-]/gu, ' ').replace(/\s+/g, ' ').trim()
    if (cleaned.length < 2) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
    if (out.length >= 8) break
  }
  return out
}
