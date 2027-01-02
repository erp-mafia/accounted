/**
 * The logged changes that are about pay, and who reads what they held.
 *
 * audit_log keeps what a row held before and after a change, so one about an
 * employee holds a salary, hours, or why somebody was away. A key reads that
 * with payroll:read, as it reads the employees and the payroll runs
 * themselves. Without it, a key is told that something changed, when and by
 * whom: reports:read, which opens the log at every door, is a default scope.
 * The raw log also says in which columns, and keeps the id of the record,
 * which it is searched by.
 *
 * No key scopes means a person in the app, and nothing is cut.
 */
import { API_KEY_SCOPES, readsPayroll, scopeSatisfied } from '@/lib/auth/scope-catalog'
import { EMPLOYMENT } from '@/lib/auth/readable-agreement'
import type { AuditLogEntry } from '@/types'

export type LoggedRow = Pick<AuditLogEntry, 'table_name' | 'old_state' | 'new_state'>

/**
 * The logged tables that are about an employee's pay, whole: the card, the
 * pay, the time, what the person reports of it and the login they report it
 * with. One is known by the start of its name, so a new one is too. An
 * expense report is not: it is what somebody laid out, employed or not, as
 * the claim it becomes, which is read with suppliers:read. Beside them the
 * körjournal and the owner's K10 inputs, which the API answers with
 * payroll:read. salary_payroll_config, the year's statutory constants,
 * belongs to no company and is never asked about here.
 */
const PAY_TABLES = /^(employee(?!_expense_)|salary_)|^(mileage_trips|k10_owner_inputs)$/

/** The rows about an employee in the logged tables that are about more than that. */
const PAY_ROWS: Readonly<Record<string, (held: Record<string, unknown>) => boolean>> = {
  // A bank payment of a salary or an utlägg: the net pay, and the employee's account in full.
  payment_orders: (order) => (order.employee_id ?? null) !== null,
  // An employment agreement: who, and the salary.
  agreements: (agreement) => agreement.kind === EMPLOYMENT,
  // The fees a general meeting decided, by name: pay for the work on the board.
  corporate_decisions: (decision) => decision.kind === 'arvoden',
  // What Skatteverket answered about an arbetsgivardeklaration, which can be about one employee.
  extension_data: (stored) => String(stored.key).startsWith('agi_'),
}

/**
 * The columns of a document's row that hold what was read out of the file. It
 * can be a payslip, and the row does not say so until somebody has sorted it.
 */
const READINGS = ['extracted_data', 'model_reading'] as const

/** May a caller with these scopes read what this logged row held? */
export function readsLoggedRow(keyScopes: readonly string[] | null | undefined, row: LoggedRow): boolean {
  if (readsPayroll(keyScopes)) return true
  const table = row.table_name ?? ''
  if (PAY_TABLES.test(table)) return false
  const isPay = PAY_ROWS[table]
  return !isPay || ![row.old_state, row.new_state].some((held) => held && isPay(held))
}

/** A scope as a person reads it in the settings, and as a key holds it. */
const named = (scope: 'payroll:read' | 'documents:read') => `${API_KEY_SCOPES[scope].label} (${scope})`

/** Said where whose pay it was, and what changed, would be. */
export const PAY_CHANGE_WITHHELD = `Vem det gäller och vad som ändrades visas med behörigheten ${named('payroll:read')}`

/** Said where what was read out of a document would be. */
export const READING_WITHHELD = `Det som lästs ur dokumentet visas med behörigheten ${named('documents:read')} eller ${named('payroll:read')}`

/** The names of the columns that a logged change touched. */
function changedFields({ old_state, new_state }: LoggedRow): string[] {
  const before = old_state ?? {}
  const after = new_state ?? {}
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .sort()
}

/** A logged row with the names of the columns that changed in place of what they held. */
export function withoutSnapshots<Row extends LoggedRow>(row: Row): Row & { changed_fields: string[] } {
  return { ...row, old_state: null, new_state: null, changed_fields: changedFields(row) }
}

/**
 * A logged row with one line in place of what was read out of a document:
 * itself when it holds none. A reading that was corrected has the same line
 * before and after, so the columns that changed are named.
 */
function withoutReadings<Row extends LoggedRow>(row: Row): Row {
  const cut = (held: LoggedRow['old_state']) => {
    const read = READINGS.filter((column) => (held?.[column] ?? null) !== null)
    return read.length > 0 ? { ...held, ...Object.fromEntries(read.map((column) => [column, READING_WITHHELD])) } : held
  }
  const [before, after] = [cut(row.old_state), cut(row.new_state)]
  return before === row.old_state && after === row.new_state ? row : { ...row, old_state: before, new_state: after, changed_fields: changedFields(row) }
}

/**
 * A logged row as a caller with these scopes reads it: itself, or, about pay
 * and without payroll:read, a copy that says when, by whom and which columns.
 * The row's own text can say whose pay it was, so that is cut with the rest.
 * What was read out of a document takes documents:read, which the API reads a
 * document with, or payroll:read: without either a line stands in its place.
 */
export function loggedRowAsReadBy<Row extends LoggedRow>(keyScopes: readonly string[] | null | undefined, row: Row): Row {
  if (!readsLoggedRow(keyScopes, row)) return { ...withoutSnapshots(row), description: PAY_CHANGE_WITHHELD }
  return readsPayroll(keyScopes) || scopeSatisfied(keyScopes ?? [], 'documents:read') ? row : withoutReadings(row)
}
