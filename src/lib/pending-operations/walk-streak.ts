/**
 * How many proposals for the same counterparty a person has approved in a
 * row without a change, counted over their own decisions in the review of
 * proposals (Rutin, kept for the browser tab). The walk says it under the
 * proposal on screen ("Byggvaruhuset: 5 godkända i rad utan ändring") once it is a
 * run, and from AUTO_THRESHOLD on it links to the counterparty's rule.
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
 * list in sessionStorage and reads the streak back here.
 */
import type { PendingOperation } from '@/types'
import { TRANSACTION_FALLBACK_DESCRIPTION } from '@/types'
import { AUTO_THRESHOLD, ruleCategoryAccount } from '@/lib/rules/model'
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
// The amount and the currency the title ends with: the transaction's amount
// as a number, and its currency (the word null for a row stored without one).
const AMOUNT_SUFFIX = /\s+-?\d+(?:\.\d+)?\s+(?:[A-Z]{3}|null)$/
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

/** The record as kept for the browser tab. Anything that is not a list of decisions reads as none. */
export function parseWalkDecisions(raw: string | null): WalkDecision[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: WalkDecision[] = []
    for (const value of parsed) {
      const entry = value as Partial<WalkDecision> | null
      if (!entry || typeof entry !== 'object') continue
      if (typeof entry.id !== 'string' || typeof entry.party !== 'string' || typeof entry.approved !== 'boolean') continue
      if (entry.account !== null && typeof entry.account !== 'string') continue
      out.push({ id: entry.id, party: entry.party, account: entry.account, approved: entry.approved })
    }
    return out.slice(-WALK_DECISIONS_KEPT)
  } catch {
    // Only a copy of decisions already made: text that is not JSON is none.
    return []
  }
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
