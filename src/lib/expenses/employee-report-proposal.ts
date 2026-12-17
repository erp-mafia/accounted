/**
 * The whole booking of an employee's expense report, when the system can
 * propose it: then the approver's row shows it and "Godkänn" registers
 * exactly that, without the form. Otherwise null, and the form opens as
 * before.
 *
 * A proposal is made only of things already known and already shown:
 *   - what the form would open with (./employee-report-opens-with.ts): a
 *     description, the report's date, the report's amount in kronor, and
 *     moms the receipt itself shows from a Swedish seller;
 *   - the cost account the company booked this seller on before
 *     (./learned-account.ts).
 *
 * And it is withheld wherever a person has something to judge:
 *   - the picture was not read well, or the employee said the amount that
 *     was read is wrong;
 *   - the moms is not what one Swedish rate gives on the amount (a misread
 *     figure, or a receipt with several rates): the approver reads it;
 *   - a meal: what is deductible of it depends on who took part and why,
 *     which no receipt says;
 *   - an account that counts against the employee's wellness allowance:
 *     the form's registration answers with what is left of it.
 *
 * Pure. The account is found by the caller (lib/operations).
 */
import { rateOfStatedVat } from '@/lib/bookkeeping/gross-split'
import { isBasCostAccount } from '@/lib/bookkeeping/result-account-ranges'
import { roundOre } from '@/lib/money'
import { employeeReceiptKind, type ReceiptReadingKept } from './employee-expense-reports'
import { employeeReportOpensWith } from './employee-report-opens-with'
import { countsAsFriskvard } from './friskvard-allowance'

/** The approval a row's one press sends: the booking input of the decision, nothing else. */
export interface EmployeeReportApprovalProposal {
  description: string
  expense_date: string
  amount: number
  vat_amount: number
  expense_account: string
}

export interface EmployeeReportToPropose {
  /** Null for a person who is not employed: friskvård is an employee's benefit only. */
  employee_id: string | null
  description: string | null
  expense_date: string | null
  amount_sek: number | null
  stated_amount_sek: number | null
  reading: ReceiptReadingKept | null
}

/**
 * Whether the moms is what one Swedish rate gives on an amount that includes
 * it, within the rounding every stated VAT is read with (rateOfStatedVat in
 * lib/bookkeeping/gross-split.ts).
 */
export function vatIsOneRateOf(amount: number, vatAmount: number): boolean {
  return rateOfStatedVat(vatAmount, roundOre(amount - vatAmount)) !== null
}

/**
 * Everything of the proposal but its account, or null when the report gives
 * no proposal whatever the account: asked first, so no account is looked up
 * for a report that cannot use it.
 */
export function proposedFiguresOf(report: EmployeeReportToPropose): Omit<EmployeeReportApprovalProposal, 'expense_account'> | null {
  const reading = report.reading
  // Read well, or not proposed: a partly read picture is the approver's to check.
  if (!reading || reading.legibility !== 'good') return null
  // The employee says the amount that was read is wrong: the approver reads the receipt.
  if (report.stated_amount_sek !== null) return null
  if (employeeReceiptKind(reading) === 'meal') return null
  const opens = employeeReportOpensWith(report)
  if (!opens.description || !opens.expenseDate || opens.amount === null) return null
  if (opens.vatCase !== 'domestic' || opens.vatAmount === null) return null
  if (!(opens.vatAmount > 0) || !(opens.vatAmount < opens.amount)) return null
  if (!vatIsOneRateOf(opens.amount, opens.vatAmount)) return null
  return {
    description: opens.description,
    expense_date: opens.expenseDate,
    // To the öre, as the form sends what a person typed.
    amount: roundOre(opens.amount),
    vat_amount: roundOre(opens.vatAmount),
  }
}

export function proposeEmployeeReportApproval(
  report: EmployeeReportToPropose,
  /** The cost account the company booked this seller on before, or null. */
  learnedAccount: string | null,
): EmployeeReportApprovalProposal | null {
  const figures = proposedFiguresOf(report)
  // A cost account, as the claim schema takes one.
  if (!figures || !learnedAccount || !isBasCostAccount(learnedAccount)) return null
  if (countsAsFriskvard(learnedAccount, report.employee_id)) return null
  return { ...figures, expense_account: learnedAccount }
}
