/**
 * How many proposals for the same counterparty a person has approved in a
 * row without a change, counted over their own decisions in the review of
 * proposals (Rutin, kept for the browser tab). The walk says it under the
 * proposal on screen ("Byggvaruhuset: 5 godkända i rad utan ändring") once it is a
 * run, and from AUTO_THRESHOLD on it names the counterparty's rule: with the
 * offer to let it book on its own, once it has earned that, else as a link.
 *
 * Only a categorisation of a bank row counts: a counterparty rule
 * (categorization_templates) books bank rows, and approving one teaches that
 * rule. A proposal is approved as staged (the review changes nothing in it),
 * so every approval is one without a change. The run of a counterparty is
 * its newest decisions back to the first that differs: a rejection, or an
 * approval that booked it on another account. Decisions about other
 * counterparties in between do not break it.
 *
 * Pure: the page records a decision when the server has answered, keeps the
 * list in memory for the tab (walk-decisions-store.ts) and reads the streak
 * back here.
 */
import { CATEGORIZE_AMOUNT_SUFFIX } from './categorize-title'
import type { PendingOperation } from '@/types'
import { TRANSACTION_FALLBACK_DESCRIPTION } from '@/types'
import { AUTO_THRESHOLD, autopilotHindrance, offersAutopilot, ruleCategoryAccount, type RuleRow } from '@/lib/rules/model'
import { DIRECT_BOOKING_ON, type DirectBookingSettings } from '@/lib/transactions/direct-booking'
import { isUuid } from '@/lib/invariants/uuid'

/** A run this long is said in the walk. */
export const WALK_STREAK_SHOWN_FROM = 3

/** From this many approvals in a row the walk names the counterparty's rule: the hits a rule needs before it may book on its own. */
export const WALK_STREAK_RULE_AT = AUTO_THRESHOLD

/** The newest decisions kept; a run longer than this is said as this long. */
export const WALK_DECISIONS_KEPT = 200

/** The counterparty a proposal books, and on which account. */
export interface WalkParty {
  /** The bank text, folded for comparison. */
  key: string
  /** The bank text as the proposal states it. */
  name: string
  /** The account the categorisation books the row on (not the bank side); null when the preview names none. */
  account: string | null
}

/** One decision a person made about a proposal in the review. */
export interface WalkDecision {
  /** The proposal. */
  id: string
  party: string
  account: string | null
  approved: boolean
}

const CATEGORIZE_PREFIX = 'Kategorisera: '
// The amount and the currency the title ends with (./categorize-title.ts).
const AMOUNT_SUFFIX = CATEGORIZE_AMOUNT_SUFFIX
// The text a title carries for a row that named no one.
const NAMELESS = new Set(['transaktion', TRANSACTION_FALLBACK_DESCRIPTION.toLowerCase()])

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * The counterparty of a proposal that categorises a bank row: the bank text
 * its title names. Both staging doors write the title as "Kategorisera:
 * <bank text> <amount> <currency>" (lib/booking-review/stage-categorization.ts
 * and the categorize tool of the MCP server), the bank text being the row's
 * merchant name or else its description. Null for any other proposal, for a
 * title in another form, and for a row whose text names no one.
 */
export function walkPartyOf(op: Pick<PendingOperation, 'operation_type' | 'title' | 'preview_data'>): WalkParty | null {
  if (op.operation_type !== 'categorize_transaction' || !op.title.startsWith(CATEGORIZE_PREFIX)) return null
  const rest = op.title.slice(CATEGORIZE_PREFIX.length)
  if (!AMOUNT_SUFFIX.test(rest)) return null
  const name = rest.replace(AMOUNT_SUFFIX, '').trim()
  const key = name.toLowerCase().replace(/\s+/g, ' ')
  if (!key || NAMELESS.has(key)) return null
  const preview: Record<string, unknown> = op.preview_data ?? {}
  const debit = text(preview.debit_account)
  const credit = text(preview.credit_account)
  const account = debit && credit ? ruleCategoryAccount({ debit_account: debit, credit_account: credit }) : null
  return { key, name, account }
}

/** Approvals of the party on its account, newest first, back to the first decision about it that was not one. */
export function approvalStreak(decisions: readonly WalkDecision[], party: Pick<WalkParty, 'key' | 'account'>): number {
  let count = 0
  for (let i = decisions.length - 1; i >= 0; i--) {
    const decision = decisions[i]
    if (decision.party !== party.key) continue
    if (!decision.approved || decision.account !== party.account) break
    count += 1
  }
  return count
}

/** What the walk says about the proposal on screen; null when it is no run. */
export interface WalkStreak {
  key: string
  name: string
  count: number
  /** Long enough to name the counterparty's rule. */
  namesRule: boolean
}

export function walkStreak(
  decisions: readonly WalkDecision[],
  op: Pick<PendingOperation, 'operation_type' | 'title' | 'preview_data'>,
): WalkStreak | null {
  const party = walkPartyOf(op)
  if (!party) return null
  const count = approvalStreak(decisions, party)
  if (count < WALK_STREAK_SHOWN_FROM) return null
  return { key: party.key, name: party.name, count, namesRule: count >= WALK_STREAK_RULE_AT }
}

/** The decision about a proposal, for the record: null for a proposal no streak counts. */
export function walkDecisionOf(
  op: Pick<PendingOperation, 'id' | 'operation_type' | 'title' | 'preview_data'>,
  approved: boolean,
): WalkDecision | null {
  const party = walkPartyOf(op)
  return party ? { id: op.id, party: party.key, account: party.account, approved } : null
}

/** The record with one more decision, newest last. A proposal decided again replaces its earlier entry. */
export function appendWalkDecision(decisions: readonly WalkDecision[], decision: WalkDecision): WalkDecision[] {
  const next = decisions.filter((entry) => entry.id !== decision.id)
  next.push(decision)
  return next.length > WALK_DECISIONS_KEPT ? next.slice(next.length - WALK_DECISIONS_KEPT) : next
}

/**
 * The rule GET /api/settings/counterparty-templates?counterparty= found for a
 * bank text (the matcher the booking flows use), by its id: the Regler page
 * opens it at /rules/<id>. Null when none matched or the answer is not one.
 */
export function matchedRuleId(answer: unknown): string | null {
  if (!answer || typeof answer !== 'object') return null
  const data = (answer as { data?: unknown }).data
  if (!data || typeof data !== 'object') return null
  const template = (data as { template?: unknown }).template
  if (!template || typeof template !== 'object') return null
  const id = (template as { id?: unknown }).id
  return isUuid(id) ? id : null
}

/** The rule of a run, and what the walk can say about it. */
export interface StreakRule {
  id: string
  /** offered: the reader can let it book on its own now. auto: it does already. other: it is there. */
  state: 'offered' | 'auto' | 'other'
  /** What the dialog names; null when the rule itself could not be read. */
  row: Pick<RuleRow, 'id' | 'counterparty_name' | 'debit_account' | 'credit_account' | 'mode' | 'always_review' | 'auto_amount_limit'> | null
}

/**
 * The rule as GET /api/rules/[id] answered it. The offer is the rules page's
 * own (offersAutopilot), and only for an owner or admin; an answer that is
 * not one leaves the rule as a link.
 */
export function streakRuleFrom(id: string, answer: unknown): StreakRule {
  const data = answer && typeof answer === 'object' ? (answer as { data?: unknown }).data : null
  const { rule, direct_booking, autopilot, can_manage } = (data && typeof data === 'object' ? data : {}) as {
    rule?: RuleRow
    direct_booking?: DirectBookingSettings
    autopilot?: { earned?: unknown } | null
    can_manage?: unknown
  }
  if (!rule || typeof rule !== 'object') return { id, state: 'other', row: null }
  const settings = direct_booking ?? DIRECT_BOOKING_ON
  const state =
    rule.mode === 'auto' && autopilotHindrance(rule, settings) === null
      ? 'auto'
      : can_manage === true && offersAutopilot(rule, settings, autopilot?.earned === true)
        ? 'offered'
        : 'other'
  return { id, state, row: rule }
}
