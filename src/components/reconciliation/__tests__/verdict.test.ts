import { describe, expect, it } from 'vitest'
import { bankBalanceUnread, defaultSignoffDate, lacksSkatteverketSaldo, latestSignoffDate, sidesAgree, skatteverketNotConnected, takesStatementBalance } from '../verdict'
import type { ReconciliationStatus } from '@/lib/reconciliation/schemas'

function skvBlock(reason: 'not_connected' | 'not_fetched' | null) {
  return {
    saldo_skatteverket: null,
    saldo_missing_reason: reason,
    fetched_at: null,
    history_start: null,
    opening_difference: null,
    upcoming_count: 0,
    upcoming_total: 0,
    ledger_balance_before_start: null,
  }
}

describe('the latest date a sign-off can be given', () => {
  const today = '2026-08-23'
  const skv = { kind: 'skattekonto' as const, as_of: '2026-07-15T06:00:00Z' }

  it('waits for a new fetch on a skattekonto the plan can fetch', () => {
    expect(latestSignoffDate(skv, today, true)).toBe('2026-07-15')
    expect(latestSignoffDate({ ...skv, as_of: '2026-08-23T06:00:00Z' }, today, true)).toBe(today)
  })

  it('is today on a skattekonto whose saldo the plan no longer fetches', () => {
    expect(latestSignoffDate(skv, today, false)).toBe(today)
  })

  it('is today on every other account, whatever the plan', () => {
    expect(latestSignoffDate({ kind: 'bank', as_of: '2026-07-15T06:00:00Z' }, today, true)).toBe(today)
    expect(latestSignoffDate({ kind: 'manual', as_of: '2026-07-15T06:00:00Z' }, today, false)).toBe(today)
  })
})

describe('the date a sign-off is offered for', () => {
  const today = '2026-08-23'
  const skv = { kind: 'skattekonto' as const, as_of: '2026-07-15T06:00:00Z', signoff: null }
  const signedThrough = (through_date: string) => ({ ...skv, signoff: { through_date } as NonNullable<ReconciliationStatus['signoff']> })

  it('is the day of the last fetched saldo until that day is signed, then the latest date', () => {
    expect(defaultSignoffDate(skv, today, today)).toBe('2026-07-15')
    expect(defaultSignoffDate(signedThrough('2026-06-30'), today, today)).toBe('2026-07-15')
    expect(defaultSignoffDate(signedThrough('2026-07-15'), today, today)).toBe(today)
  })

  it('never passes the end of the window or the latest date', () => {
    expect(defaultSignoffDate(skv, '2026-06-30', today)).toBe('2026-06-30')
    expect(defaultSignoffDate(signedThrough('2026-07-15'), '2026-07-31', today)).toBe('2026-07-31')
    expect(defaultSignoffDate(signedThrough('2026-07-15'), today, '2026-07-15')).toBe('2026-07-15')
  })

  it('is the window end on every other account', () => {
    expect(defaultSignoffDate({ ...skv, kind: 'bank' }, today, today)).toBe(today)
  })
})

describe('reconciliation verdict', () => {
  it('agrees when reconciled, or when a known difference is under half an öre', () => {
    expect(sidesAgree({ is_reconciled: true, difference: 12 })).toBe(true)
    expect(sidesAgree({ is_reconciled: false, difference: 0 })).toBe(true)
    expect(sidesAgree({ is_reconciled: false, difference: 0.004 })).toBe(true)
    expect(sidesAgree({ is_reconciled: false, difference: -0.01 })).toBe(false)
  })

  // crm#1701: Math.abs(difference ?? 0) made an unknown difference read as 0.
  it('never agrees on an unknown difference', () => {
    expect(sidesAgree({ is_reconciled: false, difference: null })).toBe(false)
  })

  it('a skattekonto without a saldo from Skatteverket has nothing to compare with', () => {
    expect(lacksSkatteverketSaldo({ kind: 'skattekonto', external_balance: null })).toBe(true)
    expect(lacksSkatteverketSaldo({ kind: 'skattekonto', external_balance: 0 })).toBe(false)
    // Other kinds have their own sentences.
    expect(lacksSkatteverketSaldo({ kind: 'manual', external_balance: null })).toBe(false)
    expect(lacksSkatteverketSaldo({ kind: 'bank', external_balance: null })).toBe(false)
  })

  // crm#1701: a company that disconnected did fetch a saldo once, so the page
  // says it is not connected rather than "never fetched".
  it('names a missing connection as the reason, only on the skattekonto', () => {
    expect(skatteverketNotConnected({ kind: 'skattekonto', skattekonto: skvBlock('not_connected') })).toBe(true)
    expect(skatteverketNotConnected({ kind: 'skattekonto', skattekonto: skvBlock('not_fetched') })).toBe(false)
    expect(skatteverketNotConnected({ kind: 'skattekonto', skattekonto: skvBlock(null) })).toBe(false)
    expect(skatteverketNotConnected({ kind: 'skattekonto', skattekonto: null })).toBe(false)
    expect(skatteverketNotConnected({ kind: 'bank', skattekonto: skvBlock('not_connected') })).toBe(false)
  })

  // The page said "Banken och bokföringen stämmer" in green when the balance
  // comparison had failed: a check that was not made is no agreement.
  it('does not know the bank balance when it could not be read, only then', () => {
    expect(bankBalanceUnread({ kind: 'bank', bank: { balance_check: null, balance_check_refusal: 'READ_FAILED' } })).toBe(true)
    expect(bankBalanceUnread({ kind: 'bank', bank: { balance_check: null, balance_check_refusal: 'NO_BANK_BALANCE' } })).toBe(false)
    expect(bankBalanceUnread({ kind: 'bank', bank: { balance_check: {}, balance_check_refusal: null } })).toBe(false)
    expect(bankBalanceUnread({ kind: 'bank', bank: null })).toBe(false)
    expect(bankBalanceUnread({ kind: 'manual', bank: null })).toBe(false)
  })

  // The dialog asked for the statement's balance of a euro account, and the
  // sign-off then refused it.
  it('asks for a statement balance only where the sign-off takes one', () => {
    const bank = (refusal: string | null) => ({ kind: 'bank' as const, bank: { balance_check: null, balance_check_refusal: refusal } })
    expect(takesStatementBalance(bank('NO_BANK_BALANCE'), 'bank_file')).toBe(true)
    expect(takesStatementBalance(bank('READ_FAILED'), 'bank_file')).toBe(true)
    expect(takesStatementBalance(bank(null), 'bank_file')).toBe(true)
    expect(takesStatementBalance(bank('FOREIGN_CURRENCY_ACCOUNT'), 'bank_file')).toBe(false)
    expect(takesStatementBalance(bank('NO_BANK_BALANCE'), 'psd2')).toBe(false)
    expect(takesStatementBalance({ kind: 'manual', bank: null }, 'manual')).toBe(false)
  })
})
