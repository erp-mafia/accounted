import { describe, it, expect } from 'vitest'
import {
  customerReskontraFigures,
  reskontraAccount,
  reskontraHref,
  reskontraTie,
  supplierReskontraFigures,
  type ReskontraFigures,
} from '../reskontra-tie'

const figures = (over: Partial<ReskontraFigures> = {}): ReskontraFigures => ({
  count: 3,
  registerTotal: 45230,
  accountBalance: 45230,
  isReconciled: true,
  ...over,
})

describe('reskontraTie', () => {
  it('ties the register to the account when the reconciliation does', () => {
    expect(reskontraTie(figures(), '2440', 'accrual')).toEqual({ kind: 'ties', count: 3, total: 45230, account: '2440' })
  })

  it('reads a company without a recorded method as faktureringsmetoden', () => {
    expect(reskontraTie(figures(), '2440', null)).toMatchObject({ kind: 'ties' })
  })

  it("says the account's own figure when the two disagree", () => {
    expect(reskontraTie(figures({ accountBalance: 44000, isReconciled: false }), '2440', 'accrual')).toEqual({
      kind: 'differs',
      count: 3,
      total: 45230,
      account: '2440',
      accountBalance: 44000,
    })
  })

  it('says a difference also with nothing open: the account holds what no invoice explains', () => {
    expect(
      reskontraTie(figures({ count: 0, registerTotal: 0, accountBalance: 5000, isReconciled: false }), '1510', 'accrual'),
    ).toEqual({ kind: 'differs', count: 0, total: 0, account: '1510', accountBalance: 5000 })
  })

  it('says nothing about an empty register that ties out', () => {
    expect(reskontraTie(figures({ count: 0, registerTotal: 0, accountBalance: 0 }), '2440', 'accrual')).toBeNull()
  })

  it('tells only the register under kontantmetoden, whatever the account shows', () => {
    expect(reskontraTie(figures({ accountBalance: 0, isReconciled: false }), '2440', 'cash')).toEqual({
      kind: 'register_only',
      count: 3,
      total: 45230,
    })
    expect(reskontraTie(figures({ count: 0, registerTotal: 0, accountBalance: 0, isReconciled: false }), '2440', 'cash')).toBeNull()
  })

  it('says nothing without figures', () => {
    expect(reskontraTie(null, '2440', 'accrual')).toBeNull()
  })
})

describe('supplierReskontraFigures', () => {
  const reconciliation = {
    supplier_ledger_total: 45230,
    as_of_date: null,
    account_2440_balance: 44000,
    is_reconciled: false,
  }

  it("reads the running year's reconciliation with the live register's count", () => {
    expect(supplierReskontraFigures({ ledger: { unpaid_count: 3, total_outstanding: 45230 }, reconciliation })).toEqual({
      count: 3,
      registerTotal: 45230,
      accountBalance: 44000,
      isReconciled: false,
    })
  })

  it('says nothing about a year that has ended: it is reconciled as of its last day, not now', () => {
    expect(
      supplierReskontraFigures({
        ledger: { unpaid_count: 3, total_outstanding: 45230 },
        reconciliation: { ...reconciliation, as_of_date: '2025-12-31' },
      }),
    ).toBeNull()
  })

  it('says nothing when the two reads saw different registers', () => {
    expect(supplierReskontraFigures({ ledger: { unpaid_count: 4, total_outstanding: 46230 }, reconciliation })).toBeNull()
  })

  it('says nothing without a reconciliation or a ledger', () => {
    expect(supplierReskontraFigures({ ledger: { unpaid_count: 3, total_outstanding: 45230 }, reconciliation: null })).toBeNull()
    expect(supplierReskontraFigures({ ledger: null, reconciliation })).toBeNull()
  })
})

describe('customerReskontraFigures', () => {
  it('reads the kundreskontra and the receivables balance', () => {
    expect(
      customerReskontraFigures({
        ledger: { unpaid_count: 2, total_outstanding: 12500.5 },
        reconciliation: { ar_ledger_total: 12500.5, as_of_date: null, account_1510_balance: 12500.5, is_reconciled: true },
      }),
    ).toEqual({ count: 2, registerTotal: 12500.5, accountBalance: 12500.5, isReconciled: true })
  })
})

describe('reskontraAccount and reskontraHref', () => {
  it('name the account and the report of each register', () => {
    expect(reskontraAccount('supplier')).toBe('2440')
    expect(reskontraAccount('customer')).toBe('1510')
    expect(reskontraHref('supplier')).toBe('/reports/supplier-ledger')
    expect(reskontraHref('customer')).toBe('/reports/kundreskontra')
  })
})
