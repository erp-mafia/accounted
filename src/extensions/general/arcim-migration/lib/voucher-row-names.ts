/**
 * The text of a row a provider read off an invoice's own booked voucher.
 *
 * A Björn Lundén invoice carries no rows of the document. Its mapper builds
 * them from the invoice's verifikat, one row per revenue or cost account
 * (SalesInvoiceLineDto.voucherRow), each named by what BL says of the account.
 * BL's detail form can say nothing: the first invoice the completion pass
 * filled this way got a row with an empty description. The rows of a sales
 * invoice are written without an account (complete_invoice_rows takes the
 * text, the amounts and the rate), so the description is all that says what
 * such a row is, and they are written at most once, so a blank one is never
 * revisited.
 *
 * The order, for a voucher row:
 *   1. what the provider sent (BL's accountName, else its text), kept as it is;
 *   2. the text a row takes from its account (accountNameForRow): the name the
 *      company itself has for the account in its chart, which the SIE import
 *      of a migrated company carried over from the source, else the reference
 *      chart's. nameVoucherRows, run by each writer before it maps the
 *      invoice, where a client and the company are at hand;
 *   3. the account number, which is always true: rowText, in the row mapper
 *      itself, so no writer stores such a row blank.
 *
 * A row a provider sent as a row of its own (Fortnox, Visma, Bokio, Briox,
 * WINT) is never touched: its description, an empty one included, is the
 * document's.
 */

import { accountNameForRow } from '@/lib/bookkeeping/account-descriptions'
import type { SalesInvoiceDto, SalesInvoiceLineDto, SupplierInvoiceDto, SupplierInvoiceLineDto } from '@/lib/providers/dto'

type Line = SalesInvoiceLineDto | SupplierInvoiceLineDto

/**
 * Reads the company's own names of the accounts asked, by account number:
 * chartAccountNamesLoader, or the same read under the caller's own deadline.
 */
export type AccountNamesLoader = (accounts: readonly string[]) => Promise<ReadonlyMap<string, string>>

/** What the provider sent as the row's text. */
function statedText(line: Line): string {
  return line.description || line.itemName || ''
}

/** A voucher row the provider sent no text for. */
function isUnnamedVoucherRow(line: Line): line is Line & { accountNumber: string } {
  return !!line.voucherRow && !!line.accountNumber && !statedText(line).trim()
}

/**
 * The invoice with each voucher row the provider sent no text for named by
 * its account (step 2 above). Nothing to name reads nothing, so an invoice of
 * any other provider, or one BL named itself, comes back as it is. A chart
 * that cannot be read throws: the caller fails the invoice for a later try,
 * and never writes the row without its name.
 */
export async function nameVoucherRows<T extends SalesInvoiceDto | SupplierInvoiceDto>(
  dto: T,
  loadNames: AccountNamesLoader,
): Promise<T> {
  const lines: Line[] = dto.lines
  const accounts = [...new Set(lines.filter(isUnnamedVoucherRow).map((line) => line.accountNumber))]
  if (accounts.length === 0) return dto
  // A name that is only whitespace is no name: the reference chart is asked instead.
  const chart = [...await loadNames(accounts)]
    .map(([account_number, name]) => ({ account_number, account_name: name.trim() }))
    .filter((account) => account.account_name)
  return {
    ...dto,
    lines: lines.map((line) => isUnnamedVoucherRow(line)
      ? { ...line, description: accountNameForRow(line.accountNumber, chart) || undefined }
      : line),
    // Both DTOs share the one field rewritten, so the spread keeps T.
  } as T
}

/**
 * The text one stored row gets: what the provider sent, and for a voucher row
 * that still has none, its account number (step 3 above).
 */
export function rowText(line: Line): string {
  return isUnnamedVoucherRow(line) ? line.accountNumber : statedText(line)
}
