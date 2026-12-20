import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_HISTORY_LINES_URL,
  accountHistoryLinesUrl,
  accountHistoryNextUrl,
} from '../account-history'

describe('accountHistoryLinesUrl', () => {
  it('reads the general ledger lines route for one account in the fiscal period through the voucher date', () => {
    const url = accountHistoryLinesUrl({
      periodId: 'period-1',
      accountNumber: '1930',
      fromDate: '2026-01-01',
      toDate: '2026-03-20',
    })
    expect(url.startsWith(`${ACCOUNT_HISTORY_LINES_URL}?`)).toBe(true)
    const params = new URL(url, 'http://localhost').searchParams
    expect(params.get('period_id')).toBe('period-1')
    expect(params.get('account')).toBe('1930')
    expect(params.get('from_date')).toBe('2026-01-01')
    expect(params.get('to_date')).toBe('2026-03-20')
  })
})

describe('accountHistoryNextUrl', () => {
  const first = accountHistoryLinesUrl({
    periodId: 'period-1',
    accountNumber: '1930',
    fromDate: '2026-01-01',
    toDate: '2026-03-20',
  })

  it('continues the ledger order after the page its cursor names', () => {
    const next = accountHistoryNextUrl(first, {
      date: '2026-03-14',
      voucher_number: 12,
      line_id: 'line-1',
    })
    expect(next).not.toBeNull()
    const params = new URL(next as string, 'http://localhost').searchParams
    expect(params.get('period_id')).toBe('period-1')
    expect(params.get('account')).toBe('1930')
    expect(params.get('after_date')).toBe('2026-03-14')
    expect(params.get('after_voucher')).toBe('12')
    expect(params.get('after_line')).toBe('line-1')
  })

  it('returns null when the account has no further lines', () => {
    expect(accountHistoryNextUrl(first, null)).toBeNull()
    expect(accountHistoryNextUrl(first, undefined)).toBeNull()
  })
})
