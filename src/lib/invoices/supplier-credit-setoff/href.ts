/**
 * The credit's page with Kvitta mot fakturor open, once: where a credit goes
 * right after it is registered, and where a payment that sees it sends the
 * person.
 */
export function creditSetoffHref(creditId: string): string {
  return `/supplier-invoices/${creditId}?action=setoff`
}
