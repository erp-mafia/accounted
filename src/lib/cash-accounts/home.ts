/**
 * The one home of a company's bank accounts: Pengar → Konton och saldo.
 * There an account is named, moved to another ledger account, made the
 * primary, switched off or on, and removed (components/accounts). A
 * settings page that needs bank accounts for its own purpose (which print
 * on invoices, which pays salaries, which payments can leave, which series
 * each books in) picks among them and links here instead of editing them.
 *
 * Client-safe: a constant, no imports.
 */
export const BANK_ACCOUNTS_HOME_HREF = '/accounts'
