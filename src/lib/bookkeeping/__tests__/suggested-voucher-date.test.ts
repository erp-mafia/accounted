import { describe, it, expect } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isWhereThePersonIs, readSuggestedVoucherDate } from '../suggested-voucher-date'

const TODAY = '2026-12-19'
const Y2026 = { id: 'p-2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }
const Y2025 = { ...Y2026, id: 'p-2025', period_start: '2025-01-01', period_end: '2025-12-31' }
const LAST = {
  entry_date: '2026-03-12',
  voucher_series: 'A',
  voucher_number: 12,
  committed_at: '2026-12-19T08:00:00Z',
  created_at: '2026-12-19T08:00:00Z',
}

function read(
  tables: { period?: object | null; settings?: object | null; last?: object | null } = {},
  ask: { series: string; periodId?: string } = { series: 'A' },
) {
  const mock = createTableMockSupabase({
    fiscal_periods: { data: tables.period === undefined ? Y2026 : tables.period },
    company_settings: { data: tables.settings ?? { bookkeeping_locked_through: null } },
    journal_entries: { data: tables.last === undefined ? LAST : tables.last },
  })
  return { mock, answer: readSuggestedVoucherDate(mock.supabase as unknown as SupabaseClient, 'c-1', ask, TODAY) }
}

describe('isWhereThePersonIs', () => {
  it('takes a verifikat registered today or yesterday, by the Swedish day', () => {
    expect(isWhereThePersonIs('2026-12-19T08:00:00Z', Y2026, TODAY)).toBe(true)
    // 23:30 UTC on the 17th is 00:30 on the 18th in Sweden.
    expect(isWhereThePersonIs('2026-12-17T23:30:00Z', Y2026, TODAY)).toBe(true)
    expect(isWhereThePersonIs('2026-12-17T22:30:00Z', Y2026, TODAY)).toBe(false)
  })

  it('takes an older one too in a year that does not hold today', () => {
    expect(isWhereThePersonIs('2026-11-01T08:00:00Z', Y2025, TODAY)).toBe(true)
    expect(isWhereThePersonIs('2026-11-01T08:00:00Z', Y2026, TODAY)).toBe(false)
  })
})

describe('readSuggestedVoucherDate', () => {
  it('gives the date of the last verifikat in the series, and its number', async () => {
    const { mock, answer } = read()
    expect(await answer).toEqual({ date: '2026-03-12', voucher: 'A12' })
    const filters = mock.findCalls('journal_entries', 'eq')
    expect(filters).toContainEqual(['company_id', 'c-1'])
    expect(filters).toContainEqual(['voucher_series', 'A'])
    expect(filters).toContainEqual(['fiscal_period_id', 'p-2026'])
    expect(mock.findCall('journal_entries', 'order')).toEqual(['voucher_number', { ascending: false }])
  })

  it('passes over a date after today, and verifikat the program dates itself', async () => {
    const { mock, answer } = read()
    await answer
    expect(mock.findCall('journal_entries', 'lte')).toEqual(['entry_date', TODAY])
    const [column, operator, types] = mock.findCall('journal_entries', 'not') as [string, string, string]
    expect([column, operator]).toEqual(['source_type', 'in'])
    for (const type of ['opening_balance', 'year_end', 'storno', 'correction', 'currency_revaluation', 'accrual']) {
      expect(types).toMatch(new RegExp(`[(,]${type}[,)]`))
    }
    for (const type of ['manual', 'import', 'bank_transaction']) expect(types).not.toContain(type)
  })

  it('reads the year picked in the sidebar, else the one holding today', async () => {
    const picked = read({ period: Y2025, last: { ...LAST, entry_date: '2025-11-30', committed_at: '2026-11-01T08:00:00Z' } }, { series: 'A', periodId: 'p-2025' })
    expect(await picked.answer).toEqual({ date: '2025-11-30', voucher: 'A12' })
    expect(picked.mock.findCalls('fiscal_periods', 'eq')).toContainEqual(['id', 'p-2025'])

    const none = read()
    await none.answer
    expect(none.mock.findCall('fiscal_periods', 'lte')).toEqual(['period_start', TODAY])
    expect(none.mock.findCall('fiscal_periods', 'gte')).toEqual(['period_end', TODAY])
  })

  it('reads the day an older row was created when it has no registration instant', async () => {
    const old = { ...LAST, committed_at: null, created_at: '2026-12-01T08:00:00Z' }
    expect(await read({ last: old }).answer).toBeNull()
  })

  it('leaves today: registered days ago, an empty series, no year', async () => {
    expect(await read({ last: { ...LAST, committed_at: '2026-12-15T08:00:00Z' } }).answer).toBeNull()
    expect(await read({ last: null }).answer).toBeNull()
    expect(await read({ period: null }).answer).toBeNull()
  })

  it('never suggests a date that cannot be posted on', async () => {
    expect(await read({ settings: { bookkeeping_locked_through: '2026-03-31' } }).answer).toBeNull()
    expect(await read({ settings: { bookkeeping_locked_through: '2026-03-11' } }).answer).not.toBeNull()
    expect(await read({ period: { ...Y2026, locked_at: '2026-12-01T00:00:00Z' } }).answer).toBeNull()
    expect(await read({ period: { ...Y2026, is_closed: true } }).answer).toBeNull()
  })

  it('throws on a failed read instead of answering without it', async () => {
    for (const table of ['fiscal_periods', 'company_settings', 'journal_entries']) {
      const mock = createTableMockSupabase({
        fiscal_periods: { data: Y2026 },
        company_settings: { data: { bookkeeping_locked_through: null } },
        journal_entries: { data: LAST },
      })
      mock.setTable(table, { data: null, error: { message: 'timeout', code: '57014' } })
      await expect(
        readSuggestedVoucherDate(mock.supabase as unknown as SupabaseClient, 'c-1', { series: 'A' }, TODAY),
      ).rejects.toMatchObject({ code: '57014' })
    }
  })
})
