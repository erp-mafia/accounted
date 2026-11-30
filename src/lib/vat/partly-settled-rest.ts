import type { VatSettlementProposal } from '@/lib/reports/vat-settlement'
import { VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS } from '@/lib/reports/vat-declaration'

/**
 * Whether what a partly settled period has left (the proposal's lines with
 * partly_settled) can be booked as a verifikat of its own and then count as
 * part of the period's momsredovisning, not as business the rutor read
 * (#3570). Pure and client-safe: the Moms page reads it.
 *
 * Two things must hold:
 *
 * - The verifikat is dated inside the period: the period's last day, which
 *   entry_date is when entry_date_reason is null. One dated after the period
 *   is outside its ledger, and the period keeps showing the same rest.
 * - Its lines have a momsredovisning shape (momsredovisningShapeOfLines in
 *   src/lib/vat/voucher-vat-impact.ts, not importable from the client). The
 *   rest lines are 26xx, 2650/1650 and 3740 and never a skattekonto line, so
 *   only the net-account shape applies, with the same two account lists the
 *   SQL is given: a 2650/1650 line (VAT_SETTLEMENT_NET_ACCOUNTS) and a line on
 *   a fixed declaration account (VAT_ACCOUNTS). The sides do not matter here:
 *   the SQL reads them only for a verifikat with a sales or purchase base
 *   line outside 26xx, and a rest never has one. Output and input VAT that net
 *   to zero (an EU purchase on 2614/2645) have no 2650/1650 line; posted
 *   alone the SQL reads them as the moms clearing shape, but this door stays
 *   with the net-account shape and offers reversing. A rest only on the company's
 *   own 26xx accounts routed to a ruta (vat_box) has no fixed declaration
 *   line, and posted alone it would count as business too.
 *
 * When it is false, the way out is to reverse the momsredovisning and book
 * the period again.
 */
export function partlySettledRestBooksAlone(
  proposal: Pick<VatSettlementProposal, 'lines' | 'entry_date_reason'>,
): boolean {
  const accounts = proposal.lines.map((line) => line.account_number)
  return (
    proposal.entry_date_reason === null &&
    accounts.some((account) => VAT_SETTLEMENT_NET_ACCOUNTS.includes(account)) &&
    accounts.some((account) => VAT_ACCOUNTS.includes(account))
  )
}
