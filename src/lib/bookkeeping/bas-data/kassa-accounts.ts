/**
 * BAS group 191 Kassa (1910 Kassa, 1911 Huvudkassa, 1912 Kassa 2, 1913
 * Kassa 3): the accounts a payment received in cash is booked to. The
 * rot, rut and grön teknik begäran reads it to warn about a cash payment
 * (lib/invoices/rot-rut-file.ts, paidToKassaAccount).
 */
export function isKassaAccount(accountNumber: string): boolean {
  return /^191\d$/.test(accountNumber)
}
