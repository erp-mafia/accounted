/**
 * What the approval of an employee's expense report opens with: the fields
 * the form (RegisterExpenseDialog) shows filled in before the approver
 * touches anything, and so also what a booking proposed for the report is
 * made of (./employee-report-proposal.ts). One definition for both, so the
 * row's proposal is always what the form would have opened with.
 *
 * What it was for is the employee's own words, else the seller on the
 * receipt. The date and the amount are the report's own, which the server
 * kept from the reading only when they held (a day that exists and is not
 * after today, an amount in kronor). The moms is the reading's, for a
 * receipt in kronor; the VAT case is the one the receipt gives by itself
 * (vatCaseFromReceipt), or none.
 *
 * Pure, with nothing a browser cannot load: the form imports it.
 */
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { vatCaseFromReceipt, type ExpenseVatCase } from './expense-claim-vat'
import type { ReceiptReadingKept } from './employee-expense-reports'

export interface EmployeeReportToOpen {
  description: string | null
  expense_date: string | null
  amount_sek: number | null
  reading: ReceiptReadingKept | null
}

export interface EmployeeReportOpensWith {
  /** Empty when neither the employee nor the receipt says what it was. */
  description: string
  expenseDate: string | null
  amount: number | null
  /** The moms read off a receipt in kronor; null when none was read. */
  vatAmount: number | null
  vatCase: ExpenseVatCase | null
}

export function employeeReportOpensWith(report: EmployeeReportToOpen): EmployeeReportOpensWith {
  const reading = report.reading
  const currency = (reading?.invoice?.currency ?? 'SEK').toUpperCase()
  // Figures a receipt gives in another currency are not what the employee is repaid with.
  const vatAmount = isLedgerCurrency(currency) ? (reading?.totals?.vatAmount ?? null) : null
  return {
    description: report.description?.trim() || reading?.supplier?.name?.trim() || '',
    expenseDate: report.expense_date || null,
    amount: report.amount_sek != null && report.amount_sek > 0 ? report.amount_sek : null,
    vatAmount,
    vatCase: vatCaseFromReceipt({
      currency,
      vatAmount,
      sellerVatNumber: reading?.supplier?.vatNumber,
      sellerAddress: reading?.supplier?.address,
    }),
  }
}
