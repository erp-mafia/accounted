/**
 * The supplier-payment-account guard catches a door deciding by hand which
 * account a supplier payment may credit, and leaves the class tests that are
 * about other accounts.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/supplier-payment-account.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('supplier-payment-account', () => {
  it.each([
    'if (!isBalanceSheetAccount(paymentAccount)) return refuse()',
    'if (isBasResultAccount(input.payment_account)) return refuse()',
    'if (!/^[12]/.test(body.payment_account)) return refuse()',
    'if (!/^[12]\\d{3}$/.test(paymentAccount)) return refuse()',
    'if (/^[3-8]/.test(paymentAccount)) return refuse()',
    "const ok = isBalanceSheetAccount(account) && account !== '2440'",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'return /^[12]/.test(account)',
    'for (const b of openingBalances) if (isBalanceSheetAccount(b.account)) addSource(b.account, -b.amount)',
    'const ok = isSupplierPaymentAccount(paymentAccount)',
    'if (!/^\\d{4}$/.test(paymentAccount)) return refuse()',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
