import { describe, expect, it } from 'vitest'
import { EMPLOYEE_PAYEE, payeesAsReadBy, paysEmployee } from '../readable-payee'

const KEY = ['suppliers:read', 'reports:read', 'payroll:write']
const PAYROLL = [...KEY, 'payroll:read']

/** The ways a door names a payee: a payment, a line a person approves, the payments to one account, and what a payroll run would pay one employee. */
const payment = {
  payment_order_id: 'order-1',
  amount: 31250,
  requested_execution_date: '2027-01-25',
  payee: { type: 'bank_account', label: '8327-****7890', name: 'Anna Andersson', source: 'employee', check: 'known' },
  reference: { type: 'message', value: 'Lön januari' },
}
const line = { payment_order_id: 'order-2', payee_name: 'Anna Andersson', payee_account: '8327-****7890', reason: 'first_salary', amount: 31250 }
const account = { payee_account: '8327-****7890', payee_name: 'Anna Andersson', payee_source: 'employee', payment_order_ids: ['order-2'] }
const pay = { employee_id: 'employee-1', name: 'Anna Andersson', masked_account: '8327-****7890', amount: 31250 }

const supplier = {
  payment: { ...payment, payee: { type: 'bankgiro', label: 'BG 5050-1055', name: 'Derome Bygg AB', source: 'supplier', check: 'known' } },
  line: { ...line, payee_name: 'Derome Bygg AB', payee_account: 'BG 5050-1055', reason: 'new_account' },
  account: { ...account, payee_name: 'Derome Bygg AB', payee_account: 'BG 5050-1055', payee_source: 'supplier' },
}

describe('payeesAsReadBy', () => {
  it('leaves out which employee is paid, and the account, for a key without payroll:read, and nothing else', () => {
    expect(payeesAsReadBy(KEY, payment)).toStrictEqual({ ...payment, payee: { ...payment.payee, name: EMPLOYEE_PAYEE, label: '****' } })
    expect(payeesAsReadBy(KEY, line)).toStrictEqual({ ...line, payee_name: EMPLOYEE_PAYEE, payee_account: '****' })
    expect(payeesAsReadBy(KEY, account)).toStrictEqual({ ...account, payee_name: EMPLOYEE_PAYEE, payee_account: '****' })
    expect(payeesAsReadBy(KEY, pay)).toStrictEqual({ employee_id: null, name: EMPLOYEE_PAYEE, masked_account: '****', amount: 31250 })
  })

  it('finds them wherever they stand in an answer, and leaves everyone else who is paid as they are', () => {
    const answer = { preview: { payment_orders: [supplier.payment, payment], total_amount: 62500 }, details: { accounts: [account, supplier.account] }, note: null }
    const told = payeesAsReadBy(KEY, answer)
    expect(JSON.stringify(told)).not.toMatch(/Anna|7890/)
    expect(told.preview.payment_orders[0]).toStrictEqual(supplier.payment)
    expect(told.details.accounts[1]).toStrictEqual(supplier.account)
    expect(told).toMatchObject({ preview: { total_amount: 62500 }, note: null })
    // What was asked with is not changed: a proposal is stored whole.
    expect(answer.preview.payment_orders[1]).toBe(payment)
    expect(payment.payee.name).toBe('Anna Andersson')
  })

  it('answers a key with payroll:read, and a person in the app, what it was given', () => {
    for (const reader of [PAYROLL, null, undefined]) {
      for (const answer of [payment, line, account, pay, [payment]]) expect(payeesAsReadBy(reader, answer)).toBe(answer)
    }
    for (const answer of [supplier, [supplier.payment], { ...supplier.line, employee_id: null }, null, 'text', 7]) expect(payeesAsReadBy(KEY, answer)).toBe(answer)
  })

  it('adds no field that was not there', () => {
    expect(payeesAsReadBy(KEY, { payee_source: 'employee', amount: 1 })).toStrictEqual({ payee_source: 'employee', amount: 1 })
  })
})

describe('paysEmployee', () => {
  it('says whether an answer names an employee among those who are paid', () => {
    for (const answer of [payment, line, account, pay, { a: [{ b: payment }] }]) expect(paysEmployee(answer)).toBe(true)
    for (const answer of [supplier, [], {}, null, undefined, 'employee']) expect(paysEmployee(answer)).toBe(false)
  })
})
