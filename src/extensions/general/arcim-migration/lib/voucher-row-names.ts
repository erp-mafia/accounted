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
 * A Fortnox or Visma supplier invoice sends its rows as the legs of its
 * registration voucher (account and amount), and their mappers mark them the
 * same way: most such legs carry no text, and were stored blank.
 *
 * The order, for a voucher row:
 *   1. what the provider sent (BL's accountName, else its text; a Fortnox or
 *      Visma row's own text, else the provider's name for the account), kept
 *      as it is;
 *   2. the name the company itself has for the account in its chart, which
 *      the SIE import of a migrated company carried over from the source.
 *      nameVoucherRows, run by each writer before it maps the invoice, where
 *      a client and the company are at hand;
 *   3. the account number, which is always true: rowText, in the row mapper
 *      itself, so no writer stores such a row blank.
 *
 * Never the reference chart's name for the number (accountNameForRow's second
 * step, for a row a person is about to read and edit): it says what the
 * account usually is, down to a VAT rate, and a company whose own chart does
 * not hold the account may book something else on it. A row written once
 * says only what is known.
 *
 * A row a provider sent as a line of the document (any sales invoice row
 * Fortnox, Visma, Bokio, Briox or WINT sends) is never touched: its
 * description, an empty one included, is the document's.
 */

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
 * The invoice with each voucher row the provider sent no text for named as
 * the company's chart names its account (step 2 above); a row whose account
 * the chart has no name for is left to rowText. Nothing to name reads
 * nothing, so an invoice of any other provider, or one BL named itself, comes
 * back as it is. A chart that cannot be read throws: the caller fails the
 * invoice for a later try, and never writes the row without its name.
 */
export async function nameVoucherRows<T extends SalesInvoiceDto | SupplierInvoiceDto>(
  dto: T,
  loadNames: AccountNamesLoader,
): Promise<T> {
  const lines: Line[] = dto.lines
  const accounts = [...new Set(lines.filter(isUnnamedVoucherRow).map((line) => line.accountNumber))]
  if (accounts.length === 0) return dto
  const names = await loadNames(accounts)
  return {
    ...dto,
    // A name that is only whitespace is no name.
    lines: lines.map((line) => isUnnamedVoucherRow(line)
      ? { ...line, description: names.get(line.accountNumber)?.trim() || undefined }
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
