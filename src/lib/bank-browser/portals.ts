/**
 * Document portals the browser-fetch card fronts beside the banks: the worker logs in with BankID
 * and hands over a JSON bundle of PDFs (Hallon's receipts, Tele2's invoices) that the caller takes
 * through onReady.
 */
export const PORTAL_NAMES = { hallon: 'Hallon', tele2: 'Tele2', 'northmill-payment-inspection': 'Northmill' } as const
export type PortalId = keyof typeof PORTAL_NAMES
