import { rememberedReverseChargeKind } from '@/lib/bookkeeping/learned-reverse-charge-box'
import type { DirectBookingSettings } from '@/lib/transactions/direct-booking'
import type { AutopilotEarned } from './autopilot-gate'
import { autopilotHindrance, offersAutopilot, ruleOneClick, type RuleRow } from './model'

/**
 * How a rule's hits are booked, as the one choice the rules list and the
 * rule's page show: after a review, with one click, or on their own. The row
 * holds it in two columns, always_review (accounted#130) and the ladder step
 * mode 'auto' (lib/rules/autopilot-gate.ts); this module reads them as one
 * and says what to write for the other two. Pure: no I/O.
 */
export const RULE_WAYS = ['review', 'one_click', 'own'] as const
export type RuleWay = (typeof RULE_WAYS)[number]

type WayRow = Parameters<typeof ruleOneClick>[0]

/** What has every hit reviewed whatever is chosen: nothing on the rule's page lifts it. */
export type ReviewHeldBy = 'company_off' | 'vat_unknown' | 'box' | 'invoice'

/** The rule as it would be if nothing asked for a review of every hit. */
const lifted = <T extends WayRow>(row: T): T => ({ ...row, mode: 'propose', always_review: false })

export function reviewHeldBy(row: WayRow, settings: DirectBookingSettings): ReviewHeldBy | null {
  const { kind } = ruleOneClick(lifted(row), settings)
  if (kind === 'company_off' || kind === 'vat_unknown') return kind
  if (kind !== 'always_review') return null
  const remembered = rememberedReverseChargeKind({ vat_treatment: row.vat_treatment ?? null, reverse_charge_kind: row.reverse_charge_kind })
  return remembered ? 'box' : 'invoice'
}

/** The way a rule's hits are booked now. One click can still wait for its hits (ruleWays says for how many). */
export function ruleWay(row: WayRow, settings: DirectBookingSettings): RuleWay {
  if (row.always_review || reviewHeldBy(row, settings)) return 'review'
  return row.mode === 'auto' && autopilotHindrance(row, settings) === null ? 'own' : 'one_click'
}

/** What PATCH /api/rules/[id] is sent to book a rule's hits another way. */
export function ruleWayChange(row: Pick<RuleRow, 'mode' | 'always_review'>, way: RuleWay): { mode?: 'propose' | 'auto'; always_review?: boolean } {
  if (way === 'own') return { mode: 'auto', ...(row.always_review ? { always_review: false } : {}) }
  return {
    // Off the auto step, or the rule would book on its own again once the review is lifted.
    ...(row.mode === 'auto' ? { mode: 'propose' as const } : {}),
    ...(row.always_review !== (way === 'review') ? { always_review: way === 'review' } : {}),
  }
}

/**
 * Whether booking on its own is there to choose for a rule that does not do
 * it today. A rule set to always ask counts too: the choice lifts that.
 */
export function canChooseOwn(row: WayRow, settings: DirectBookingSettings, earned: boolean): boolean {
  if (row.mode === 'paused' || row.mode === 'proposed' || ruleWay(row, settings) === 'own') return false
  return offersAutopilot(lifted(row), settings, earned)
}

/** One of the three ways as the pages show it. The note is a key in the `rules` messages; null: nothing to add. */
export interface RuleWayOption {
  way: RuleWay
  enabled: boolean
  note: { key: string; count?: number } | null
}

/**
 * The three ways with what each means for this rule, or what it waits for.
 * `own`: whether the reader may choose the third now; `evidence`: the gate's
 * verdict where the page has read it (the list has only the answer, and the
 * verdict of a rule that waits for its reverse-charge box).
 */
export function ruleWays(
  row: WayRow,
  settings: DirectBookingSettings,
  own: { offered: boolean; canManage?: boolean; evidence?: AutopilotEarned | null },
): RuleWayOption[] {
  const held = reviewHeldBy(row, settings)
  if (held) {
    return [
      { way: 'review', enabled: true, note: { key: `way_review_${held}` } },
      { way: 'one_click', enabled: false, note: null },
      { way: 'own', enabled: false, note: null },
    ]
  }
  const current = ruleWay(row, settings)
  return [
    { way: 'review', enabled: true, note: { key: 'way_review_note' } },
    { way: 'one_click', enabled: true, note: oneClickNote(row, settings) },
    { way: 'own', enabled: current === 'own' || own.offered, note: ownNote(current, own) },
  ]
}

function oneClickNote(row: WayRow, settings: DirectBookingSettings): RuleWayOption['note'] {
  if (row.mode === 'proposed') return { key: 'way_one_click_proposed' }
  const oneClick = ruleOneClick(lifted(row), settings)
  if (oneClick.kind === 'hits') return { key: 'way_one_click_hits', count: oneClick.remaining }
  if (oneClick.kind === 'import') return { key: 'way_one_click_import' }
  return { key: 'way_one_click_note' }
}

function ownNote(current: RuleWay, own: Parameters<typeof ruleWays>[2]): RuleWayOption['note'] {
  const { evidence } = own
  // Neither chosen nor at work until the box is the same every time: no number of hits to count down.
  if (evidence && !evidence.earned && evidence.reason === 'box_unconfirmed') return { key: 'way_own_box' }
  if (current === 'own') {
    // Allowed once, but its evidence no longer holds: it waits until it does.
    return evidence && !evidence.earned ? { key: 'way_own_waiting', count: evidence.needed } : { key: 'way_own_note' }
  }
  if (evidence && !evidence.earned) return { key: 'way_own_needs', count: evidence.needed }
  if (evidence && own.canManage === false) return { key: 'way_own_ready_member' }
  if (evidence && own.offered) return { key: 'way_own_ready', count: evidence.decided }
  return { key: own.offered ? 'way_own_note' : 'way_own_needs_more' }
}
