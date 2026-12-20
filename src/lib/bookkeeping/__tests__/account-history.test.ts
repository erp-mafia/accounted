import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_HISTORY_LINES_URL,
  accountHistoryLinesUrl,
  accountHistoryNextUrl,
} from '../account-history'

describe('accountHistoryLinesUrl', () => {
  it('reads the general ledger lines route for one account, newest first, through the voucher date', () => {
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
    expect(params.get('sort')).toBe('date_desc')
  })
})

describe('accountHistoryNextUrl', () => {
  const first = accountHistoryLinesUrl({
    periodId: 'period-1',
    accountNumber: '1930',
    fromDate: '2026-01-01',
    toDate: '2026-03-20',
  })

  it('continues the arranged page at the offset the route returned', () => {
    const next = accountHistoryNextUrl(first, 500)
    expect(next).not.toBeNull()
    const params = new URL(next as string, 'http://localhost').searchParams
    expect(params.get('account')).toBe('1930')
    expect(params.get('sort')).toBe('date_desc')
    expect(params.get('offset')).toBe('500')
  })

  it('returns null when the account has no further lines', () => {
    expect(accountHistoryNextUrl(first, null)).toBeNull()
    expect(accountHistoryNextUrl(first, undefined)).toBeNull()
  })
})
