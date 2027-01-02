/**
 * The BAS ranges of the resultaträkning, and the interim accounts a manual
 * periodisering releases from, pure and safe in the browser (the
 * BAS chart in bas-data/ is not: client-server-only keeps it out of client
 * bundles). The resultatkonton are classes 3-8; the dimension cross report's
 * ready-made measures (accounted#133) are class 3, rörelsens intäkter, and
 * classes 4-7, rörelsens kostnader.
 */
export const RESULTATKONTO_FIRST = '3000'
export const RESULTATKONTO_LAST = '8999'

export const REVENUE_ACCOUNT_RANGE = { from: '3000', to: '3999' } as const
export const OPERATING_COST_ACCOUNT_RANGE = { from: '4000', to: '7999' } as const

/**
 * The interest-income groups among the finansiella poster that a customer
 * invoice line may book to (PH 246): 825x/826x (ränteintäkter från
 * långfristiga fordringar, e.g. a loan to another company) and 831x/836x
 * (ränteintäkter från omsättningstillgångar and from koncernföretag). The
 * rest of class 8 stays out of invoices: dividends, results on securities,
 * write-downs, exchange differences, interest costs, appropriations and tax
 * are never invoiced.
 */
const INTEREST_INCOME_ACCOUNT = /^8(25|26|31|36)\d$/

export function isBasInterestIncomeAccount(account: string): boolean {
  return INTEREST_INCOME_ACCOUNT.test(account)
}

/** True when the account is a balance-sheet account (BAS class 1-2). */
export function isBalanceSheetAccount(account: string): boolean {
  return /^[12]/.test(account)
}

/**
 * The balance sheet groups a purchase is rarely booked on: receivables, cash
 * and bank (15, 16, 18, 19) and equity and liabilities (20-28). A supplier
 * invoice line lands on a cost (classes 4-8), an anläggningstillgång or lager
 * bought (10-14), a förutbetald kostnad (17) or an upplupen kostnad the
 * invoice settles (29); a line here is most often a loan from an owner
 * (2893), the leverantörsskuld (2440) or the ingående moms (2641) that the
 * registration books on its own.
 */
const UNUSUAL_PURCHASE_ACCOUNT = /^(?:1[5689]|2[0-8])\d{2}$/

export function isBasUnusualPurchaseAccount(account: string): boolean {
  return UNUSUAL_PURCHASE_ACCOUNT.test(account)
}

const RESULT_ACCOUNT = /^[3-8]\d{3}$/

/** A resultatkonto, classes 3-8: what a manual periodisering dissolves into. */
export function isBasResultAccount(account: string): boolean {
  return RESULT_ACCOUNT.test(account)
}

const INTERNAL_ACCOUNT = /^9\d{3}$/

/**
 * An account in BAS class 9, internredovisning: "utanför den formella
 * kontoplanen" (bas.se, Kontoplanens uppbyggnad och användning). It is on
 * neither the balansräkning nor the resultaträkning, so the books tie only
 * while the class nets to zero.
 */
export function isBasInternalAccount(account: string): boolean {
  return INTERNAL_ACCOUNT.test(account)
}

/** BAS 2999 OBS-konto: where an import puts class 9 amounts that are not kept in class 9. */
export const OBS_ACCOUNT = '2999'

const REVENUE_ACCOUNT = /^3\d{3}$/

/** A resultatkonto for rörelsens intäkter, class 3, read on the first four digits. */
export function isBasRevenueAccount(account: string): boolean {
  return REVENUE_ACCOUNT.test(account.slice(0, 4))
}

const COST_ACCOUNT = /^[4-8]\d{3}$/

/** A resultatkonto for costs, classes 4-8: the account an utlägg is stored under (CreateExpenseClaimSchema). */
export function isBasCostAccount(account: string): boolean {
  return COST_ACCOUNT.test(account)
}

const PERSONNEL_COST_ACCOUNT = /^7[0-6]\d{2}$/

/** A personalkostnad, 70xx löner to 76xx övriga personalkostnader: what a net salary payout is booked against. */
export function isBasPersonnelCostAccount(account: string): boolean {
  return PERSONNEL_COST_ACCOUNT.test(account)
}

const SHORT_TERM_DEBT_ACCOUNT = /^28\d{2}$/

/**
 * BAS group 28, övriga kortfristiga skulder: where a person is owed for an
 * utlägg, as the CHECK on expense_claims.liability_account takes it
 * (migration 20261219214500).
 */
export function isBasShortTermDebtAccount(account: string): boolean {
  return SHORT_TERM_DEBT_ACCOUNT.test(account)
}

/** Outtagen vinstutdelning: the liability from a dividend's decision to its payout. */
export const DIVIDEND_LIABILITY_ACCOUNT = '2898'

/** The fritt eget kapital a dividend is decided from, whoever booked it. Not 2093: a shareholder's contribution repaid is no dividend. */
export const DECIDED_FROM_ACCOUNTS: readonly string[] = ['2090', '2091', '2097', '2098', '2099']

/** Where a limited company and an owner settle up: what the owner owes it, and what it owes the owner for an utlägg. */
export const OWNER_SETTLEMENT_ACCOUNT = '2893'
const CLAIM_ACCOUNT = new RegExp(`^(?:15|16(?!30)|${OWNER_SETTLEMENT_ACCOUNT})`)

/**
 * Money to get back from somebody: a receivable (groups 15 and 16), or the
 * account an owner settles up on. Not the skattekonto (1630), which a payment
 * to it is booked on.
 */
export function isBasClaimAccount(account: string): boolean {
  return CLAIM_ACCOUNT.test(account)
}

/**
 * The direction a line on a förutbetald (deferral) interim account is
 * periodiserad in, or null when the account holds no deferral by its BAS
 * 2026 name: 1710-1740 förutbetalda hyres-, leasing-, försäkrings- och
 * räntekostnader and 1790 Övriga förutbetalda kostnader och upplupna intäkter
 * carry a förutbetald kostnad (expense); 2970-2979 förutbetalda intäkter
 * carry a förutbetald intäkt (revenue). Upplupna intäkter (1750, 1760, 1780),
 * 1770 Tillgångar av kostnadsnatur and the upplupna kostnader (2910-2960,
 * 2980, 2990-2999) answer null: a line there is no amount waiting to be
 * released over months.
 */
export function basDeferralDirection(account: string): 'expense' | 'revenue' | null {
  if (/^17[1-4]\d$/.test(account) || /^179\d$/.test(account)) return 'expense'
  if (/^297\d$/.test(account)) return 'revenue'
  return null
}
