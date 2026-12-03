/**
 * The one sentence an invoice list says about its register and the account
 * it is booked on: "3 obetalda, 45 230 kr, stämmer med 2440", or, when the
 * two disagree, the account's own figure ("2440 visar 44 000 kr") with the
 * way to the reskontra, where the difference is explained.
 *
 * Nothing is compared here: the comparison is the reconciliation the
 * reskontra pages show (generateReconciliation, generateARReconciliation),
 * read through their routes (/api/reports/supplier-ledger and
 * /api/reports/ar-ledger with a period_id). This only decides what the
 * sentence says about that answer. Pure and client-safe.
 */

import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'

/** The two registers a list can be tied to. */
export type ReskontraLedger = 'supplier' | 'customer'

/** A register total and a booked balance may differ by rounding inside an öre. */
const ORE_TOLERANCE = 0.005

/** What the sentence reads, under one set of names for both registers. */
export interface ReskontraFigures {
  /** The open invoices behind the register total. */
  count: number
  /** The register's total in SEK (supplier_ledger_total, ar_ledger_total). */
  registerTotal: number
  /** The booked balance of the control account (account_2440_balance, account_1510_balance). */
  accountBalance: number
  /** The reconciliation's own verdict (is_reconciled). */
  isReconciled: boolean
}

export type ReskontraTie =
  /** The register and the account agree. */
  | { kind: 'ties'; count: number; total: number; account: string }
  /** They do not: the account's figure is said beside the register's. */
  | { kind: 'differs'; count: number; total: number; account: string; accountBalance: number }
  /** Kontantmetoden: open invoices reach the account only with the bokslut entry, so the register stands alone. */
  | { kind: 'register_only'; count: number; total: number }

interface LedgerRouteLedger {
  unpaid_count: number
  total_outstanding: number
}

/** GET /api/reports/supplier-ledger?period_id=: the live register and the year's reconciliation. */
export interface SupplierLedgerRouteAnswer {
  ledger: LedgerRouteLedger | null
  reconciliation: {
    supplier_ledger_total: number
    as_of_date: string | null
    account_2440_balance: number
    is_reconciled: boolean
  } | null
}

/** GET /api/reports/ar-ledger?period_id=: the live register and the year's reconciliation. */
export interface CustomerLedgerRouteAnswer {
  ledger: LedgerRouteLedger | null
  reconciliation: {
    ar_ledger_total: number
    as_of_date: string | null
    account_1510_balance: number
    is_reconciled: boolean
  } | null
}

/**
 * The control account the sentence names: the one the reskontra page's
 * reconciliation card names (2440, and 1510 for the kundreskontra, which
 * also sums 1513).
 */
export function reskontraAccount(ledger: ReskontraLedger): string {
  return resolveAccountRole(PINNED_JURISDICTION, ledger === 'supplier' ? 'accounts_payable' : 'accounts_receivable')
}

/** Where the difference is explained: the register's own report. */
export function reskontraHref(ledger: ReskontraLedger): string {
  return ledger === 'supplier' ? '/reports/supplier-ledger' : '/reports/kundreskontra'
}

/**
 * The figures of the running year, or null. A year that has ended is
 * reconciled as of its last day (as_of_date set), and a list speaks of what
 * is open now, so only the live register is told. The count is the live
 * register the route answers beside the reconciliation (the same generator
 * without a date); when its total is not the reconciliation's own, the two
 * reads saw different registers and nothing is said.
 */
function liveFigures(
  ledger: LedgerRouteLedger | null,
  reconciliation: { as_of_date: string | null; is_reconciled: boolean } | null,
  registerTotal: number,
  accountBalance: number,
): ReskontraFigures | null {
  if (!ledger || !reconciliation || reconciliation.as_of_date !== null) return null
  if (Math.abs(ledger.total_outstanding - registerTotal) > ORE_TOLERANCE) return null
  return {
    count: ledger.unpaid_count,
    registerTotal,
    accountBalance,
    isReconciled: reconciliation.is_reconciled,
  }
}

export function supplierReskontraFigures(answer: SupplierLedgerRouteAnswer): ReskontraFigures | null {
  const rec = answer.reconciliation
  return rec ? liveFigures(answer.ledger, rec, rec.supplier_ledger_total, rec.account_2440_balance) : null
}

export function customerReskontraFigures(answer: CustomerLedgerRouteAnswer): ReskontraFigures | null {
  const rec = answer.reconciliation
  return rec ? liveFigures(answer.ledger, rec, rec.ar_ledger_total, rec.account_1510_balance) : null
}

/**
 * What the sentence says, or null when it has nothing worth a line: an empty
 * register that ties out says nothing. A difference is always said, also with
 * nothing open: then the account holds what no open invoice explains.
 *
 * Under kontantmetoden the register is not on the account during the year
 * (the bokslut readiness and the reskontra check skip the tie-out the same
 * way), so only the register is told.
 */
export function reskontraTie(
  figures: ReskontraFigures | null,
  account: string,
  accountingMethod: string | null | undefined,
): ReskontraTie | null {
  if (!figures) return null
  const { count, registerTotal: total } = figures
  if (accountingMethod === 'cash') return count > 0 ? { kind: 'register_only', count, total } : null
  if (figures.isReconciled) return count > 0 ? { kind: 'ties', count, total, account } : null
  return { kind: 'differs', count, total, account, accountBalance: figures.accountBalance }
}
