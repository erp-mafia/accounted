/**
 * Payments out of the bank that no receipt exists for: what the bank row
 * itself, an authority's record or something the company already keeps in
 * Accounted backs, so a person is never asked to find a receipt for them.
 *
 *   - tax_account: a payment to Skatteverket (the skattekonto). Its record
 *     is the tax account's own statement;
 *   - bank_fee: the bank's own fees and charges, as the bank names them on
 *     the row ("Bankavgifter", "Avgifter <bank>", "Kostnad", "Pris
 *     banktjänster", "Bankgiro number fee"). The bank's statement or fee
 *     notice backs them;
 *   - salary: a salary payout ("Lön", "Löner", "Lön <månad>", "Fil lön"). Its
 *     underlag is the payroll, not a receipt;
 *   - supplier_payment_batch: a batch of supplier payments sent as a bank
 *     file ("Fil bet", "LBE 5050-..."). It pays supplier invoices, which are
 *     what it is matched with;
 *   - expense_payout: an employee's utlägg paid out ("Utlägg"), backed by
 *     the expense claim and the receipts in it.
 *
 * Read off the text the bank gives the row, anchored at its start so a
 * purchase that only mentions a word (a book called "Lön och skatt") is not
 * taken for one. A row this does not recognise is a purchase as before.
 *
 * Pure: no client, no I/O, no React.
 */

export type ReceiptlessPayment = 'tax_account' | 'bank_fee' | 'salary' | 'supplier_payment_batch' | 'expense_payout'

/** Not followed by a letter or digit: a word boundary that also knows å, ä and ö. */
const END = '(?![a-z0-9åäö])'

const RULES: ReadonlyArray<{ kind: ReceiptlessPayment; pattern: RegExp }> = [
  { kind: 'tax_account', pattern: new RegExp(`(?:^|[^a-z0-9åäö])(?:skatteverket|skattekonto(?:t)?)${END}`) },
  {
    kind: 'bank_fee',
    pattern: new RegExp(
      `^(?:bankavgift(?:er)?|avgifter|kontoavgift(?:er)?|kortavgift(?:er)?|månadsavgift|årsavgift|kostnad|pris banktjänster|bankgiro number fee)${END}`,
    ),
  },
  { kind: 'salary', pattern: new RegExp(`^(?:fil )?(?:lön|löner|lönesumma|löneutbetalning|nettolön)${END}`) },
  { kind: 'supplier_payment_batch', pattern: new RegExp(`^(?:fil bet${END}|lbe ?[0-9])`) },
  { kind: 'expense_payout', pattern: new RegExp(`^utlägg${END}`) },
]

/** The text as the rules read it: lower case, one space between words. */
function folded(text: string | null | undefined): string {
  return (text ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * What kind of receiptless payment a bank row is, or null for a purchase.
 * Only money going out: a row coming in is never one.
 */
export function receiptlessPayment(row: {
  amount: number
  description?: string | null
  merchant_name?: string | null
}): ReceiptlessPayment | null {
  if (!(row.amount < 0)) return null
  const texts = [folded(row.description), folded(row.merchant_name)].filter((text) => text !== '')
  for (const { kind, pattern } of RULES) {
    if (texts.some((text) => pattern.test(text))) return kind
  }
  return null
}
