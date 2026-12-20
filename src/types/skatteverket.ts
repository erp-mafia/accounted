/**
 * Skatteverket data shapes used by core UI (the /transactions page lives
 * in core, but renders skattekonto rows alongside bank tx). The DB table
 * `skattekonto_transactions` lives in core migrations even when the
 * skatteverket extension is disabled: the extension only owns the API
 * that populates it. Keeping these types in core means components can
 * render the table's shape without depending on the extension module.
 *
 * If skatteverket is disabled, the API returns 503 and the UI just sees
 * an empty list: the types remain valid descriptors of the schema.
 */
import type { RotRutPayoutLeg } from '@/lib/bookkeeping/rot-rut-entries'
import type { LinkBasis, LinkEvidence } from '@/lib/links/link-basis'

/** Row shape for the `skattekonto_transactions` table (DB → app). */
export interface StoredSkattekontoTransaction {
  id: string
  company_id: string
  transaktionsidentitet: number | null
  dedup_key: string
  transaktionsdatum: string
  forfallodatum: string | null
  ranteberakningsdatum: string | null
  transaktionstext: string
  belopp_skatteverket: number
  belopp_kronofogden: number | null
  /**
   * 'booked' carried out at Skatteverket, 'upcoming' still to come there,
   * 'kronofogden' an event on Kronofogden's side only, never a Skatteverket
   * event (lib/skatteverket/skattekonto-open-rows.ts: KRONOFOGDEN_ROW_STATUS).
   */
  status: 'booked' | 'upcoming' | 'kronofogden'
  journal_entry_id: string | null
  /** User's explicit "hide from the work list, never going to book it".
   *  Mirrors transactions.is_ignored; an ignored row never has a
   *  journal_entry_id (DB CHECK, migration 20260819200000). */
  is_ignored: boolean
  source: 'api' | 'file_import'
  file_import_id: string | null
  imported_at: string
  updated_at: string
  /**
   * Best exact-twin verifikat proposed by the sync (migration 20260823120000).
   * A proposal, never a link: journal_entry_id is the only link. Optional on
   * the type because rows fetched with a narrower select omit it.
   */
  suggested_journal_entry_id?: string | null
  suggested_at?: string | null
  /**
   * Why journal_entry_id is set (lib/links/link-basis.ts): 'rule_amount_date'
   * when the sync linked an exact match by itself. NULL when not recorded.
   */
  link_basis?: LinkBasis | null
  link_evidence?: LinkEvidence | null
  /** When a link was last removed from the row; the sync never links it by itself after that. */
  link_removed_at?: string | null
}

/**
 * Single best candidate verifikat for an unmatched SKV row. Attached by
 * the `/skattekonto/transaktioner` endpoint when exactly one strong match
 * exists, so the UI can offer a one-click "koppla till A12" hint instead
 * of forcing the user to open the full Matcha-dialog.
 */
export interface SkattekontoMatchSuggestion {
  journal_entry_id: string
  voucher_number: number | null
  voucher_series: string | null
  entry_date: string
  description: string
  status: 'draft' | 'posted' | 'reversed'
}

/**
 * The deterministic counter-account a "Bokför" on this row would use,
 * resolved from `skattekonto_rules` server-side. Lets the list show what a
 * booking will do ("Bokförs mot 8314 Skattefria ränteintäkter") and drives
 * bulk-booking eligibility. `account_name` comes from the BAS reference and
 * may be null for custom accounts; `label` is the matched rule's label.
 */
export interface SkattekontoBookingSuggestion {
  account: string
  account_name?: string | null
  label?: string | null
  /**
   * A VAT refund that clears 1650 within 1 kr: the refund minus the
   * receivable, booked as a third line on 3740 (positive = credit 3740). The
   * counter account then takes the receivable. Absent otherwise.
   */
  ore_rounding?: number
  /**
   * Kontantmetodens two steps (#93): the set-off is the payout of this
   * begäran, received on the skattekonto. Booking it posts the payout's own
   * lines (buildRotRutPayoutLines: Skatteverket's share as försäljning and
   * utgående moms, 1513 for any part already on it) and marks the begäran
   * paid. Absent otherwise.
   */
  rot_rut_payout?: { request_id: string; request_name: string; leg: RotRutPayoutLeg }
}

/**
 * API response variant: stored row plus optional auto-match suggestion.
 * `match_suggestion` is optional because kommande/upcoming rows skip the
 * enrichment step entirely (no journal entry can match a future event).
 * `booking_suggestion` is likewise only computed for unbooked genomförda
 * rows: undefined means "not computed", null means "no rule matched".
 */
export interface SkattekontoTransactionWithSuggestion extends StoredSkattekontoTransaction {
  match_suggestion?: SkattekontoMatchSuggestion | null
  booking_suggestion?: SkattekontoBookingSuggestion | null
  /** Why booking_suggestion is null when the reason is known (SkattekontoBookingGate). */
  booking_gate?: SkattekontoBookingGate | null
}

/**
 * Why a row gets no booking suggestion, when the reason is known; the UI
 * shows a distinct hint instead of the generic "no rule matched".
 * 'requires_employer': the matched rule is employer-gated and this is an
 * enskild firma without employer_registered, so "Avdragen skatt" is most
 * likely the owner's private A-skatt, not the firm's payroll liability.
 * 'deferral_not_booked': an ended anstånd while 2852 holds no anstånd, so it
 * needs no booking if the anstånd was never booked; the row can be ignored.
 */
export type SkattekontoBookingGate = 'requires_employer' | 'deferral_not_booked'

/**
 * A live verifikat that already carries a Skatteverket event on 1630: a
 * candidate the match flow offers for the row (exact amount and side, inside
 * the match window, not cancelled by a storno pair). Booking the row would
 * record the event a second time, so the booking refuses with
 * LEDGER_TWIN_EXISTS and names these instead.
 */
export interface SkattekontoLedgerTwin {
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string
  status: 'draft' | 'posted' | 'reversed'
  /**
   * Present when the verifikat carries the event together with these other
   * open rows, of the same day or the days around it (a combined candidate):
   * linking links all of them.
   */
  combined_with?: Array<{
    id: string
    transaktionsdatum: string
    transaktionstext: string
    belopp_skatteverket: number
  }>
}

/**
 * Unbooked Skatteverket rows that the ledger already holds through verifikat
 * on 1630 no row is linked to: typically one summarised year-end or month-end
 * verifikat (crm#1043). The reconciliation proves it with arithmetic, never a
 * guess (findLedgerCoverPoint): up to `through_date` those verifikat
 * sum exactly to the open rows ('events_equal'), or 1630 already equals
 * Skatteverket although the rows are unbooked ('ledger_agrees', the rest of
 * the verifikat being events from before the fetched history). Booking such
 * a row would record it a second time, so the booking refuses with
 * LEDGER_COVER_EXISTS and names these instead; the rows are linked to the
 * verifikat (with a remainder when the sums differ).
 *
 * 'planned_link' is the same refusal for a row the ledger plan assigns to one
 * verifikat (PH 171), whatever its date: that verifikat holds exactly this
 * row and the other rows in `event_ids`, and the reconciliation proposes the
 * link. `through_date` is then the latest date of the link. More than one
 * entry: the rows could belong to any of those verifikat of the same amount,
 * so nothing is proposed and a person picks among `entries`.
 */
export interface SkattekontoLedgerCoverInfo {
  /** The skattekonto account the covering verifikat are on: 1630, or 2012 for an enskild firma that runs it there. */
  account_number: string
  through_date: string
  kind: 'events_equal' | 'ledger_agrees' | 'planned_link'
  /** Open rows up to through_date, this one included ('planned_link': the rows of the link). */
  event_count: number
  event_total: number
  /** 'planned_link' only: every row of the link, this one included. */
  event_ids?: string[]
  /** The covering verifikat, largest open amount first (at most 5); 'planned_link': every one, in date order. */
  entries: Array<SkattekontoLedgerTwin & { open_amount: number }>
  entry_count: number
}

/** Why one skattekonto row was not booked (SkattekontoBookingError's code). */
export type SkattekontoBookingErrorCode =
  | 'NO_COUNTER_ACCOUNT'
  | 'NO_FISCAL_PERIOD'
  | 'PERIOD_LOCKED'
  | 'ALREADY_BOOKED'
  | 'NOT_SETTLED'
  | 'ROW_IGNORED'
  | 'TRANSACTION_NOT_FOUND'
  | 'LEDGER_TWIN_EXISTS'
  | 'LEDGER_COVER_EXISTS'
  | 'LEDGER_DIRECT_EXISTS'
  /** A balance the counter account depends on could not be read: retry. */
  | 'SKATTEKONTO_LEDGER_READ_FAILED'
  /** The row could not be linked to its new verifikat; the draft was cancelled: retry. */
  | 'CLAIM_FAILED'
  /** The rot/rut begäran a set-off matched was deleted before it could be settled: book the row another way. */
  | 'ROT_RUT_REQUEST_NOT_FOUND'
  /** The rot/rut begäran a set-off matched was cancelled or rejected before it could be settled: book the row another way. */
  | 'ROT_RUT_REQUEST_CANCELLED_OR_REJECTED'

/**
 * Per-row outcome from POST /skattekonto/transaktioner/bokfor-batch.
 * `journal_entry_id` is present on success AND on COMMIT_FAILED (the draft
 * was created and stays linked; only the commit step failed).
 * `ledger_twins` is present on LEDGER_TWIN_EXISTS, `ledger_cover` on
 * LEDGER_COVER_EXISTS, `ledger_direct` on LEDGER_DIRECT_EXISTS: the bank
 * verifikat without any skattekonto line that already book the event
 * (PH 171). They cannot be linked; the row is left unbooked or booked anyway
 * with a reason.
 */
export interface SkattekontoBatchRowResult {
  id: string
  ok: boolean
  journal_entry_id?: string
  voucher_number?: number | null
  voucher_series?: string | null
  error_code?: SkattekontoBookingErrorCode | 'COMMIT_FAILED' | 'UNKNOWN'
  error_message?: string
  ledger_twins?: SkattekontoLedgerTwin[]
  ledger_cover?: SkattekontoLedgerCoverInfo
  ledger_direct?: SkattekontoLedgerTwin[]
}

/** Response envelope body for the bokfor-batch endpoint. */
export interface SkattekontoBatchResult {
  results: SkattekontoBatchRowResult[]
  summary: { total: number; succeeded: number; failed: number }
}
