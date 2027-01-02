import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { ALL_SCOPES } from '@/lib/auth/api-keys'
import { PAY_CHANGE_WITHHELD, READING_WITHHELD, loggedRowAsReadBy, readsLoggedRow } from '../logged-pay'

/** Every scope but the one: payroll:write, and the reads of the books, open nothing of it. */
const WITHOUT = ALL_SCOPES.filter((scope) => scope !== 'payroll:read')

const row = (table_name: string | null, state: Record<string, unknown> | null = { id: 'x' }) => ({ table_name, old_state: null, new_state: state })

/** Logged tables that point at an employee and are not about pay: what the person laid out, answered with suppliers:read. */
const NOT_PAY = ['employee_expense_reports', 'expense_claims', 'expense_payout_batches']

/** The tables whose changes are logged and whose rows point at an employee or a salary run, from the migrations. */
function loggedAboutAnEmployee(): string[] {
  const dir = path.join(process.cwd(), 'supabase', 'migrations')
  const sql = readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => readFileSync(path.join(dir, file), 'utf-8').replace(/--[^\n]*/g, ''))
    .join('\n')
  const logged = new Set(
    [...sql.matchAll(/create\s+(?:or\s+replace\s+)?trigger\s+\S+\s+after\s[^;]*?\son\s+(?:public\.)?(\w+)[^;]*?execute\s+(?:function|procedure)\s+(?:public\.)?write_audit_log\(/gi)].map((match) => match[1]),
  )
  const column = /\b(?:employee_id|salary_run_id)\s+uuid/i
  const pointing = [
    ...sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?(\w+)\s*\(([\s\S]*?)\n\)/gi),
    ...sql.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:public\.)?(\w+)\s+([^;]*)/gi),
  ].filter((match) => column.test(match[2]))
  return [...new Set(pointing.map((match) => match[1]))].filter((table) => logged.has(table))
}

describe('readsLoggedRow', () => {
  it.each([
    'employees', 'employee_absence_requests', 'employee_worked_hours_reports', 'employee_logins', 'salary_runs', 'salary_line_items', 'mileage_trips', 'k10_owner_inputs',
  ])('what a row of %s held takes payroll:read', (table) => {
    expect(readsLoggedRow(WITHOUT, row(table))).toBe(false)
    expect(readsLoggedRow(['payroll:read'], row(table))).toBe(true)
    // A person in the app brings no key.
    expect(readsLoggedRow(undefined, row(table))).toBe(true)
  })

  it.each([
    ['a bank payment of a salary', 'payment_orders', { salary_run_id: 'run-1', employee_id: 'emp-1', payee_source: 'employee', payee_account: '1234567' }, { salary_run_id: null, employee_id: null, payee_source: 'supplier' }],
    ["a bank payment of an employee's utlägg", 'payment_orders', { salary_run_id: null, employee_id: 'emp-1', payee_source: 'employee', payee_account: '1234567' }, { supplier_invoice_id: 'si-1' }],
    ['an employment agreement', 'agreements', { kind: 'employment', title: 'Anställningsavtal Anna Andersson', amount: 43900 }, { kind: 'rental', title: 'Hyresavtal', amount: 12000 }],
    ['the fees a general meeting decided', 'corporate_decisions', { kind: 'arvoden', payload: { board_fees: [{ name: 'Anna Andersson', amount: 50000 }] } }, { kind: 'val_styrelse', payload: { members: [{ name: 'Anna Andersson' }] } }],
    ['what Skatteverket answered about an arbetsgivardeklaration', 'extension_data', { key: 'agi_submission_202605', value: { meddelande: 'Ruta 011: 43900' } }, { key: 'vat_submission_202605', value: {} }],
  ])('so does %s, and not another row of its table', (_what, table, pay, other) => {
    expect(readsLoggedRow(WITHOUT, row(table, pay))).toBe(false)
    // Removed, or changed into something else: what it held is still pay.
    expect(readsLoggedRow(WITHOUT, { table_name: table, old_state: pay, new_state: null })).toBe(false)
    expect(readsLoggedRow(WITHOUT, { table_name: table, old_state: pay, new_state: other })).toBe(false)
    expect(readsLoggedRow(['payroll:read'], row(table, pay))).toBe(true)
    expect(readsLoggedRow(WITHOUT, { table_name: table, old_state: other, new_state: other })).toBe(true)
  })

  it('leaves every other row to the scope of the log', () => {
    for (const table of ['journal_entries', 'company_settings', 'suppliers', 'parties', ...NOT_PAY, null]) {
      expect(readsLoggedRow(WITHOUT, row(table))).toBe(true)
      expect(readsLoggedRow(WITHOUT, row(table, null))).toBe(true)
    }
  })

  it('holds back every logged table whose rows point at an employee or a salary run', () => {
    const tables = loggedAboutAnEmployee()
    expect(tables).toEqual(expect.arrayContaining(['employee_worked_hours_reports', 'salary_pay_inputs', 'mileage_trips', 'payment_orders', ...NOT_PAY]))
    const told = tables.filter((table) => readsLoggedRow(WITHOUT, row(table, { employee_id: 'emp-1', salary_run_id: 'run-1' })))
    // A new one here is either about pay (logged-pay.ts) or named above with why it is not.
    expect(told.sort()).toEqual(NOT_PAY)
  })
})

describe('loggedRowAsReadBy', () => {
  const logged = (table_name: string, old_state: Record<string, unknown> | null, new_state: Record<string, unknown> | null) =>
    ({ table_name, record_id: 'r-1', description: 'Underlag ändrat', old_state, new_state })

  it('tells a row about pay by the columns that changed, and keeps its record', () => {
    const change = logged('employees', { first_name: 'Anna', monthly_salary: 41250 }, { first_name: 'Anna', monthly_salary: 43900 })
    expect(loggedRowAsReadBy(WITHOUT, change)).toEqual({ ...change, old_state: null, new_state: null, description: PAY_CHANGE_WITHHELD, changed_fields: ['monthly_salary'] })
    for (const scopes of [['payroll:read'], undefined, null]) expect(loggedRowAsReadBy(scopes, change)).toBe(change)
  })

  // A payslip somebody uploaded: its row says so once it has been sorted, if it ever is.
  it('tells what was read out of a document only to a key that reads documents, or pay', () => {
    const held = { file_name: 'skan 3.pdf', doc_type: null, model_reading: null, extracted_data: { total: 43900 } }
    const upload = logged('document_attachments', null, held)
    const correction = logged('document_attachments', held, { ...held, model_reading: { total: 43900 }, extracted_data: { total: 34900 } })
    const line = { ...held, extracted_data: READING_WITHHELD }
    expect(loggedRowAsReadBy(['reports:read', 'payroll:write'], upload)).toEqual({ ...upload, new_state: line, changed_fields: Object.keys(held).sort() })
    // The same line before and after: changed_fields says that the reading was corrected.
    expect(loggedRowAsReadBy(['reports:read'], correction)).toEqual({ ...correction, old_state: line, new_state: { ...line, model_reading: READING_WITHHELD }, changed_fields: ['extracted_data', 'model_reading'] })
    // Removed: what it held is still what was read.
    expect(loggedRowAsReadBy(['reports:read'], logged('document_attachments', held, null)).old_state).toEqual(line)
    for (const scopes of [['documents:read'], ['payroll:read'], undefined, null]) expect(loggedRowAsReadBy(scopes, correction)).toBe(correction)
    const unread = logged('document_attachments', null, { ...held, extracted_data: null })
    expect(loggedRowAsReadBy(['reports:read'], unread)).toBe(unread)
  })
})
