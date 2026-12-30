import { roundOre } from '@/lib/money'

/**
 * When a counterpart rule books a bank line on its own: the one definition.
 *
 * Two halves, both read off the rule's own decision receipts (suggestion_log,
 * through lib/rules/track-record.ts readRuleRecentDecisions), never off its
 * counters:
 *
 *   - ruleEarnsAutopilot: the rule has earned it. At least
 *     AUTOPILOT_MIN_DECISIONS bank lines were decided with the rule first,
 *     and the newest AUTOPILOT_WINDOW of them (all of them, when fewer) were
 *     each booked as the rule proposed, on the rule as it is now. A decision
 *     recorded on another version of the rule does not vouch for this one.
 *     Nor has it while its reverse-charge box is unconfirmed: the newest
 *     decision says so (lib/transactions/reverse-charge-box-evidence.ts), and
 *     the next line opens a review for the same reason, whatever the rule's
 *     mode (lib/transactions/direct-booking.ts).
 *   - lineFitsRule: this bank line looks like the ones it earned it on. It
 *     names a counterparty one of them named, the money moves the way it did
 *     the last time, and the amount is within the rule's own limit: the
 *     window's smallest and largest amounts widened by 25 or 10 percent
 *     either way, or the same amount as the last time (0), for a bill where
 *     any difference is worth a look. Whoever lets the rule book on its own
 *     chooses it; 25 is what a rule has until someone does.
 *
 * Back-tested on the decision receipts of 2026-10-11 to 2026-12-07 (every
 * rule-first decision, each judged on the decisions before it): lines whose
 * rule passed the first half were booked as proposed 97.9 % of the time;
 * with the second half as well, at 25 percent, 99.2 %. Rules short of it scored 26 to
 * 74 %. A booking the autopilot makes leaves no receipt (it would vouch for
 * itself); a person's later booking of the line, after an Ångra, counts like
 * any other.
 *
 * A person still decides that a rule may book on its own (mode 'auto', set
 * by an owner or admin in the app, never by an agent); this gate is the
 * evidence that must hold on the day, line by line. Pure: no I/O.
 */

/** Decided lines the rule must have before it can earn booking on its own. */
export const AUTOPILOT_MIN_DECISIONS = 5
/** How many of the newest decisions must all have been booked as proposed. */
export const AUTOPILOT_WINDOW = 10
/**
 * How far outside the window's amounts a line may lie, in percent of them:
 * what a person can choose for a rule (categorization_templates.
 * auto_amount_limit). 0 is the same amount as the last time, to the öre.
 */
export const AUTOPILOT_AMOUNT_LIMITS = [0, 10, 25] as const
export type AutopilotAmountLimit = (typeof AUTOPILOT_AMOUNT_LIMITS)[number]
/** The limit of a rule nobody chose one for. */
export const AUTOPILOT_AMOUNT_LIMIT_DEFAULT: AutopilotAmountLimit = 25

/** The rule's limit as its row holds it; the default where the row has none. */
export function amountLimitOf(row: { auto_amount_limit?: number | null } | null | undefined): AutopilotAmountLimit {
  return AUTOPILOT_AMOUNT_LIMITS.find((limit) => limit === row?.auto_amount_limit) ?? AUTOPILOT_AMOUNT_LIMIT_DEFAULT
}

/**
 * Bump by hand when the gate decides differently for the same receipts. The
 * thresholds are spelled into the version, so changing one changes it.
 */
export const AUTOPILOT_GATE_REVISION = 2

/** Logged with every booking the autopilot makes, beside the rule's own amount limit. */
export const AUTOPILOT_GATE_VERSION =
  `rule-autopilot.${AUTOPILOT_GATE_REVISION};min=${AUTOPILOT_MIN_DECISIONS};window=${AUTOPILOT_WINDOW};slack=${AUTOPILOT_AMOUNT_LIMIT_DEFAULT / 100}`

/** One decided bank line where the rule was the first suggestion, newest first. */
export interface RuleDecision {
  /** Booked as the rule proposed, its reverse-charge box included (track-record.ts bookedAsProposed). */
  asProposed: boolean
  /** The rule proposed a reverse-charge box that nothing confirmed, so a person was asked for it. */
  boxUnconfirmed: boolean
  /** The bank line's amount, signed (negative: money out); null when unread. */
  amount: number | null
  /** Who the bank line names (track-record.ts lineCounterparty); null when it names no one or is unread. */
  counterparty: string | null
  /** The rule's version the suggestion was made on; null before versions were recorded. */
  version: number | null
}

export type AutopilotEarned =
  | { earned: true; decided: number; window: number }
  | {
      earned: false
      reason: 'too_few' | 'not_clean'
      /** Decided lines read (at most the window). */
      decided: number
      /** Of the window, how many in a row from the newest were booked as proposed. */
      clean: number
      /** Further clean decisions before it would be earned, all else equal. */
      needed: number
    }
  /** Its reverse-charge box is unconfirmed: no number of decisions says when that ends. */
  | { earned: false; reason: 'box_unconfirmed' }

/**
 * Whether a decision was made on the rule as it is now. A receipt from
 * another version of the rule was not; one from before versions were recorded
 * only for a rule not changed since (version 1).
 */
function onVersion(d: RuleDecision, currentVersion: number | null): boolean {
  return currentVersion === null || d.version === currentVersion || (d.version === null && currentVersion === 1)
}

/** Whether the rule has earned booking on its own. `decisions` newest first. */
export function ruleEarnsAutopilot(
  decisions: readonly RuleDecision[],
  currentVersion: number | null,
): AutopilotEarned {
  const window = decisions.slice(0, AUTOPILOT_WINDOW)
  if (window.length > 0 && window[0].boxUnconfirmed && onVersion(window[0], currentVersion)) {
    return { earned: false, reason: 'box_unconfirmed' }
  }
  let clean = 0
  while (clean < window.length && window[clean].asProposed && onVersion(window[clean], currentVersion)) clean += 1
  if (window.length >= AUTOPILOT_MIN_DECISIONS && clean === window.length) {
    return { earned: true, decided: window.length, window: AUTOPILOT_WINDOW }
  }
  if (clean < window.length) {
    // A decision that did not vouch sits at position `clean`, counted from
    // the newest. The window keeps the newest AUTOPILOT_WINDOW, so it leaves
    // after this many clean decisions; by then the window is full, which
    // also meets the minimum.
    return { earned: false, reason: 'not_clean', decided: window.length, clean, needed: AUTOPILOT_WINDOW - clean }
  }
  return {
    earned: false,
    reason: 'too_few',
    decided: window.length,
    clean,
    needed: AUTOPILOT_MIN_DECISIONS - window.length,
  }
}

export type AutopilotLineFit =
  | { fits: true }
  | { fits: false; reason: 'counterparty' | 'no_amounts' | 'direction' | 'amount' }

/**
 * Whether a bank line looks like the ones the rule earned it on. The rule
 * matches on more than a name (an alias a member can add, a name within a few
 * letters), and a person allowed it for the counterparties it was proven on:
 * a line naming another waits for a person, whose booking on the rule then
 * puts that name in the window.
 */
export function lineFitsRule(
  decisions: readonly RuleDecision[],
  line: Pick<RuleDecision, 'counterparty'> & { amount: number },
  limit: AutopilotAmountLimit = AUTOPILOT_AMOUNT_LIMIT_DEFAULT,
): AutopilotLineFit {
  const { amount, counterparty } = line
  const window = decisions.slice(0, AUTOPILOT_WINDOW)
  if (counterparty === null || !window.some((d) => d.counterparty === counterparty)) return { fits: false, reason: 'counterparty' }
  const amounts = window
    .map((d) => d.amount)
    .filter((a): a is number => a !== null && Number.isFinite(a) && a !== 0)
  if (amounts.length === 0 || !Number.isFinite(amount) || amount === 0) return { fits: false, reason: 'no_amounts' }
  // The newest decision with an amount says which way the money moves.
  if (Math.sign(amounts[0]) !== Math.sign(amount)) return { fits: false, reason: 'direction' }
  const sizes = amounts.map(Math.abs)
  const size = Math.abs(amount)
  // The newest decision is a person's: a new price books again once they have booked it.
  if (limit === 0) return roundOre(size) === roundOre(sizes[0]) ? { fits: true } : { fits: false, reason: 'amount' }
  const low = Math.min(...sizes) * (1 - limit / 100)
  const high = Math.max(...sizes) * (1 + limit / 100)
  if (size < low || size > high) return { fits: false, reason: 'amount' }
  return { fits: true }
}
