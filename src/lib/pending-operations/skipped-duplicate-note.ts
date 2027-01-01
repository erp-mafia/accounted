/**
 * The approval card's note when a proposal carries the caller's word to go
 * past a duplicate warning (allow_duplicate, force). The approval then books
 * without the check, so the person who approves reads that it is skipped and
 * what it warns about. The facts are the ones the same check found when the
 * proposal was staged; the approval looks nothing up for this. Swedish, like
 * every compliance_warning. Pure.
 */
import type { BookedRefundCandidate } from '@/lib/invoices/refund-credit-note'
import type { DuplicatePaymentCandidate } from '@/lib/invoices/duplicate-payment-candidates'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import { buildDuplicateBookingClaim } from '@/lib/transactions/categorize-core'
import { isSkattekontoTaxDouble } from '@/lib/transactions/skattekonto-tax-double'
import { formatAmount, formatCurrency } from '@/lib/utils'

/** What a skipped check answered at staging: what it found, or that it could not be read. */
export interface SkippedCheck<T> {
  found: T[]
  unread: boolean
}

/** The most verifikat or bank rows a note names before it counts the rest. */
const NAMED = 3

/** "a, b och c", or "a, b, c och 4 till" past NAMED. */
function listed(names: string[]): string {
  const shown = names.slice(0, NAMED)
  const rest = names.length - shown.length
  const parts = rest > 0 ? [...shown, `${rest} till`] : shown
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} och ${parts[parts.length - 1]}` : (parts[0] ?? '')
}

function nothingNamed(check: string, unread: boolean, lookYourself: string): string {
  return unread
    ? `${check} görs inte när du godkänner, och den kunde inte göras när förslaget skapades. ${lookYourself}`
    : `${check} görs inte när du godkänner. Den hittade inget när förslaget skapades.`
}

const voucherName = (label: string | null | undefined, date: string) => (label ? `verifikat ${label} (${date})` : `ett verifikat (${date})`)

function bookingClaim(candidate: BookedDuplicateCandidate, currency: string | null | undefined): string {
  if (!isSkattekontoTaxDouble(candidate)) return buildDuplicateBookingClaim(candidate, currency)
  const amount = formatAmount(Math.abs(candidate.amount ?? 0))
  return candidate.skattekonto.paid_from !== undefined
    ? `bokför redan ${amount} kr till eller från Skatteverket på bankkonto ${candidate.skattekonto.paid_from}`
    : `bokför redan ${amount} kr på ${candidate.skattekonto.tax_account} mot skattekontot samma månad`
}

/** One bank transaction booked past the duplicate-booking warning. */
export function skippedBookingDuplicateNote(
  check: SkippedCheck<BookedDuplicateCandidate>,
  transactionCurrency: string | null | undefined,
): string {
  const [candidate] = check.found
  if (!candidate) {
    return nothingNamed('Kontrollen mot dubbel bokföring', check.unread, 'Kontrollera att transaktionen inte redan är bokförd.')
  }
  return (
    `Varningen för dubbel bokföring hoppas över: ${voucherName(candidate.voucher_label, candidate.entry_date)} ` +
    `${bookingClaim(candidate, transactionCurrency)}. Godkänn bara om transaktionen är en annan affärshändelse.`
  )
}

/** Several bank transactions booked past it in one approval: the verifikat are named, the claims are not. */
export function skippedBulkDuplicateNote(check: SkippedCheck<BookedDuplicateCandidate>, rows: number): string {
  const { found, unread } = check
  if (found.length === 0) {
    return nothingNamed('Kontrollen mot dubbel bokföring', unread, 'Kontrollera att transaktionerna inte redan är bokförda.')
  }
  const names = [...new Set(found.map((c) => voucherName(c.voucher_label, c.entry_date)))]
  return (
    `Varningen för dubbel bokföring hoppas över för ${found.length} av ${rows} transaktioner, som redan kan vara bokförda på ${listed(names)}. ` +
    (unread ? 'Alla transaktioner kunde inte kontrolleras. ' : '') +
    'Godkänn bara om de är andra affärshändelser.'
  )
}

/** A customer payment booked past the duplicate-payment warning. */
export function skippedPaymentDuplicateNote(check: SkippedCheck<DuplicatePaymentCandidate>): string {
  const { found, unread } = check
  if (found.length === 0) {
    return nothingNamed('Kontrollen mot dubbel betalning', unread, 'Kontrollera att betalningen inte redan är bokförd.')
  }
  const names = found.map(
    (c) =>
      `${c.date} på ${formatCurrency(Math.abs(Number(c.amount)), c.currency)}` +
      (c.journal_entry_id ? ' (redan bokförd)' : ' (inte bokförd)'),
  )
  // A bank row that paid this invoice together with others: its amount differs, and says why.
  if (found.every((c) => c.aggregate_invoice_numbers?.length)) {
    const covers = found.map((c, i) => {
      const others = c.aggregate_invoice_numbers ?? []
      return `${names[i]} täcker exakt den här fakturan tillsammans med ${others.length > 1 ? 'fakturorna' : 'faktura'} ${listed(others)}`
    })
    return (
      `Varningen för dubbel betalning hoppas över: banktransaktionen ${listed(covers)}. ` +
      'Godkänn bara om det här är en annan betalning.'
    )
  }
  return (
    `Varningen för dubbel betalning hoppas över: ${found.length > 1 ? 'banktransaktionerna' : 'banktransaktionen'} ${listed(names)} ` +
    'ser ut att vara samma betalning. Godkänn bara om det här är en annan betalning.'
  )
}

/** The refund of a kreditfaktura booked past the already-booked warning. */
export function skippedRefundDuplicateNote(check: SkippedCheck<BookedRefundCandidate>): string {
  const { found, unread } = check
  if (found.length === 0) {
    return nothingNamed('Kontrollen mot dubbel återbetalning', unread, 'Kontrollera att återbetalningen inte redan är bokförd.')
  }
  return (
    `Varningen för dubbel återbetalning hoppas över: ${listed(found.map((c) => voucherName(c.voucher, c.entry_date)))} ` +
    'ser redan ut att bokföra återbetalningen. Godkänn bara om det här är en annan återbetalning.'
  )
}
