/**
 * Who a bank payment goes to, as the caller may read it.
 *
 * A payment to an employee's account is a salary or an utlägg: the database
 * holds payee_source 'employee' to those two. Who is paid, and to which
 * account, a key reads with payroll:read, as it reads the employees and the
 * payroll runs. A key without it reads the payment as the bank statement
 * shows it: the amount, the day, the reference and how far it has come.
 *
 * The object that names a payee says whose account it is, or which employee it
 * is about, so one walk finds it in every answer: the payee of a payment, a
 * line of an approval, a group of payments to one account, what a payroll run
 * would pay one employee or an earlier run has.
 *
 * No key scopes means a person in the app, or the app's own chat, which runs
 * as the person: nothing is cut.
 */
import { readsPayroll } from '@/lib/auth/scope-catalog'

/** Said where the name of an employee who is paid would be. */
export const EMPLOYEE_PAYEE = 'Anställd'

/** Said where the account would be: masked whole, as every other door masks all but its ending. */
const EMPLOYEE_ACCOUNT = '****'

const WITHHELD: Readonly<Record<string, string | null>> = {
  name: EMPLOYEE_PAYEE,
  label: EMPLOYEE_ACCOUNT,
  payee_name: EMPLOYEE_PAYEE,
  payee_account: EMPLOYEE_ACCOUNT,
  masked_account: EMPLOYEE_ACCOUNT,
  employee_id: null,
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Is the payee this object names an employee? */
function namesEmployee(held: Record<string, unknown>): boolean {
  return (
    held.source === 'employee' ||
    held.payee_source === 'employee' ||
    // A line of a person's approval says why they are asked (personApprovalReason), and this one is an employee's.
    held.reason === 'first_salary' ||
    // What a payroll run would pay, or has paid, names its employee.
    typeof held.employee_id === 'string'
  )
}

/** Does this answer name an employee among those who are paid? */
export function paysEmployee(answer: unknown): boolean {
  if (Array.isArray(answer)) return answer.some(paysEmployee)
  return isObject(answer) && (namesEmployee(answer) || Object.values(answer).some(paysEmployee))
}

function withoutEmployees(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEmployees)
  if (!isObject(value)) return value
  const employee = namesEmployee(value)
  return Object.fromEntries(Object.entries(value).map(([field, held]) => [field, employee && field in WITHHELD ? WITHHELD[field] : withoutEmployees(held)]))
}

/** An answer about bank payments as a caller with these scopes may read it. */
export function payeesAsReadBy<Answer>(keyScopes: readonly string[] | null | undefined, answer: Answer): Answer {
  return readsPayroll(keyScopes) || !paysEmployee(answer) ? answer : (withoutEmployees(answer) as Answer)
}
