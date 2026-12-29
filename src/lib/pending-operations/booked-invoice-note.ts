/**
 * A staged booking of bank rows whose underlag is booked already, from
 * another copy of it (lib/operations/booked-invoice-warning.ts).
 *
 * The approver reads on which verifikat before the click: the note is the
 * staged compliance_warning, like the filed momsperiod's (./filed-vat-note.ts),
 * and the bookings it names ride beside it as data
 * (preview_data.already_booked_invoices), which a company rule reads before it
 * books a proposal without a person (lib/grants/enforce.ts).
 *
 * The approval asks again, since the invoice may be booked from another copy
 * while the card waits: a booking the card does not name is confirmed before
 * anything is written (commitPendingOperation). A row booked itself meanwhile
 * is not asked about: the booking refuses it and says so. Nor is a verifikat
 * the row's own duplicate question names (rowDuplicateOf): that one can also
 * match the row to it.
 *
 * Judged here are the types that book bank rows on lines their card states. A
 * typed verifikat is asked by the confirm-before-posting guard at both ends
 * (lib/bookkeeping/voucher-warnings-guard.ts), and inbox items booked in bulk
 * are held back one by one (bulkBookMatchedInboxItems).
 */
import { confirmVoucherWarnings, type VoucherWarningsGuardResult } from '@/lib/bookkeeping/voucher-warnings-guard'
import type { StructuredErrorRemediation } from '@/lib/errors/structured-errors'
import { bookedInvoiceWarnings, type BookingAsked } from '@/lib/operations/booked-invoice-warning'
import type { OperationContext } from '@/lib/operations/types'
import { detectBookingDuplicate } from '@/lib/transactions/booking-duplicate-detection'
import { bookingTargetOf, type BookingTargetRow } from '@/lib/transactions/booking-target'
import { resolveBookedJournalEntryIds } from '@/lib/transactions/inbox-underlag'

type NoteContext = Pick<OperationContext, 'supabase' | 'companyId' | 'log'>

/**
 * What an approver that has no "Bokför ändå" does next: an agent, an API key.
 * Staged again unchanged the proposal would be answered with the same card,
 * so the old one is rejected first.
 */
export const BOOKED_MEANWHILE_NEXT: StructuredErrorRemediation = {
  description:
    'Nothing was booked and the proposal still waits. Show the person the warnings. If this is a copy, reject the proposal. If they confirm it is a purchase of its own, they approve it in the app, or you reject it and stage the booking again: the new card names that verifikat, and its approval books.',
  tool: 'gnubok_reject_pending_operation',
}

interface StagedBooking {
  operation_type: string
  params?: Record<string, unknown> | null
  preview_data?: Record<string, unknown> | null
}

/** What a booking is told apart by: its verifikat, or the supplier invoice that is on none yet. */
type NamedBooking = { journal_entry_id?: string; supplier_invoice_id?: string } & Record<string, unknown>
const keyOf = (booking: NamedBooking) => booking.journal_entry_id ?? booking.supplier_invoice_id

/** The rows the approval books and the lines its card states; null for every other type, and for rows linked to a verifikat already posted. */
function bookingOf({ operation_type, params, preview_data }: StagedBooking): BookingAsked | null {
  const lines = preview_data?.lines
  if (!params || !Array.isArray(lines)) return null
  if (operation_type === 'categorize_transaction') {
    return { transactionIds: [params.transaction_id as string], documentId: (params.document_id as string | undefined) ?? null, lines }
  }
  if (operation_type === 'bulk_book_transactions' && preview_data?.mode === 'create_new') {
    return { transactionIds: params.tx_ids as string[], lines }
  }
  return null
}

const warningsOf = async ({ supabase, companyId, log }: NoteContext, op: StagedBooking) => {
  const booking = bookingOf(op)
  return booking ? bookedInvoiceWarnings(supabase, companyId, booking, log) : []
}

/** The note for the stager and the approver, in Swedish like the proposal it sits on, and the bookings it names. */
export async function stagedBookedInvoiceNote(ctx: NoteContext, op: StagedBooking): Promise<{ text: string; bookings: NamedBooking[] } | null> {
  const warnings = await warningsOf(ctx, op)
  if (warnings.length === 0) return null
  return { text: warnings.map((warning) => warning.message_sv).join(' '), bookings: warnings.map((warning) => warning.details) }
}

/** The bookings the card names. */
export function bookedInvoicesOnCard(preview: Record<string, unknown> | null | undefined): NamedBooking[] {
  const named = preview?.already_booked_invoices
  return Array.isArray(named) ? (named as NamedBooking[]) : []
}

/** The verifikat the row's own duplicate question names in this approval (booking-duplicate-guard.ts), or null when it asks nothing. */
async function rowDuplicateOf({ supabase, companyId, log }: NoteContext, { operation_type, params }: StagedBooking): Promise<string | null> {
  if (operation_type !== 'categorize_transaction' || params?.allow_duplicate === true) return null
  try {
    const { data: row, error } = await supabase.from('transactions').select('*').eq('company_id', companyId).eq('id', params?.transaction_id).maybeSingle()
    if (error) throw new Error(error.message)
    return (row && (await detectBookingDuplicate(supabase, companyId, bookingTargetOf(row as BookingTargetRow)))?.journal_entry_id) ?? null
  } catch (err) {
    log.warn('duplicate detection failed before an approval (continuing)', { error: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/**
 * Asked as the approval starts: refused until every booking the card does not
 * name is confirmed. `acknowledged` is every booking the approver went past,
 * read on the card or confirmed. `duplicateReview`: the door shows the row's
 * own duplicate question to the person (CommitOptions).
 */
export async function bookedInvoiceAtApproval(
  ctx: NoteContext,
  op: StagedBooking,
  { acknowledgedWarnings, duplicateReview }: { acknowledgedWarnings?: readonly string[]; duplicateReview?: object },
): Promise<VoucherWarningsGuardResult> {
  const found = await warningsOf(ctx, op)
  if (found.length === 0) return { ok: true, acknowledged: [] }
  const rows = [...(bookingOf(op)?.transactionIds ?? [])]
  const [ownEntries, duplicate] = await Promise.all([
    resolveBookedJournalEntryIds(ctx.supabase, ctx.companyId, rows),
    duplicateReview ? rowDuplicateOf(ctx, op) : null,
  ])
  const askedElsewhere = new Set<unknown>([...ownEntries.values(), ...(duplicate ? [duplicate] : [])])
  const warnings = found.filter((warning) => !askedElsewhere.has(warning.details.journal_entry_id))
  const onCard = new Set(bookedInvoicesOnCard(op.preview_data).map(keyOf))
  const asked = confirmVoucherWarnings(warnings.filter((warning) => !onCard.has(keyOf(warning.details))), acknowledgedWarnings)
  return asked.ok ? { ok: true, acknowledged: warnings } : asked
}
