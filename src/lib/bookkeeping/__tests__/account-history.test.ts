import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_HISTORY_LINES_URL,
  accountHistoryLedgerHref,
  accountHistoryLinesUrl,
  accountHistoryNextUrl,
  accountHistoryRevealMore,
  accountHistorySameSnapshot,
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

describe('accountHistoryLedgerHref', () => {
  const window = { accountNumber: '1930', fromDate: '2026-01-01', toDate: '2026-03-20' }

  it('links the account in Huvudbok for the same window when the period has started', () => {
    const href = accountHistoryLedgerHref(window, '2026-12-20')
    expect(href).not.toBeNull()
    const url = new URL(href as string, 'http://localhost')
    expect(url.pathname).toBe('/reports/huvudbok')
    expect(url.searchParams.get('account')).toBe('1930')
    expect(url.searchParams.get('from_date')).toBe('2026-01-01')
    expect(url.searchParams.get('to_date')).toBe('2026-03-20')
  })

  it('returns null for a fiscal period that has not started', () => {
    expect(
      accountHistoryLedgerHref(
        { accountNumber: '1930', fromDate: '2027-01-01', toDate: '2027-03-20' },
        '2026-12-20',
      ),
    ).toBeNull()
  })
})

describe('accountHistorySameSnapshot', () => {
  it('keeps a later page with a different first-row saldo and the same closing saldo', () => {
    const first = {
      line_count: 600,
      closing_balance: -250.5,
      lines: [{ balance: -250.5 }],
    }
    const later = {
      line_count: 600,
      closing_balance: -250.5,
      lines: [{ balance: 1000 }],
    }
    expect(first.lines[0].balance).not.toBe(later.lines[0].balance)
    expect(
      accountHistorySameSnapshot(first, later),
    ).toBe(true)
  })

  it('does not keep a page whose line_count changed while paging', () => {
    expect(
      accountHistorySameSnapshot(
        { line_count: 600, closing_balance: -250.5 },
        { line_count: 601, closing_balance: -250.5 },
      ),
    ).toBe(false)
  })

  it('does not keep a page whose running saldo moved without a change in line_count', () => {
    expect(
      accountHistorySameSnapshot(
        { line_count: 600, closing_balance: -250.5 },
        { line_count: 600, closing_balance: -1250.5 },
      ),
    ).toBe(false)
  })
})

describe('accountHistoryRevealMore', () => {
  it('advances one page past what is shown', () => {
    expect(accountHistoryRevealMore(500, 500)).toBe(600)
    expect(accountHistoryRevealMore(100, 500)).toBe(200)
  })

  it('counts from the reloaded rows after a snapshot restart instead of the stale target', () => {
    expect(accountHistoryRevealMore(600, 500)).toBe(600)
  })
})
