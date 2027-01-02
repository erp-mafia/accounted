/**
 * For a door's own test: a company nobody has opened 2027 for. 2026 is its
 * latest räkenskapsår and user-1 keeps the books, so a booking that person
 * dates in January 2027 opens the year (next-fiscal-year.ts). The rules of
 * who opens which year are tested in next-fiscal-year-doors.test.ts; a door's
 * test shows that the door asks them, and when.
 */
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { CommitActor } from '../actor-context'

type Row = Record<string, unknown>

/** The day the door's test runs on: within three months of 2027. */
export const TODAY = new Date('2026-12-16T10:00:00Z')
export const PERSON: CommitActor = { type: 'user', userId: 'user-1' }
export const OPENED = { start: '2027-01-01', end: '2027-12-31' }

/** The tables a year is opened from, for the door's in-memory database. */
export function unopenedYear(companyId: string): Record<string, Row[]> {
  return {
    fiscal_periods: [{ id: 'fy-2026', company_id: companyId, period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }],
    companies: [{ id: companyId, entity_type: 'aktiebolag' }],
    company_members: [{ company_id: companyId, user_id: 'user-1', role: 'owner' }],
  }
}

/**
 * Those tables and `more` behind a database that stores a new year as Postgres
 * does, open and under an id, for a test whose own database does not.
 */
export function unopenedBooks(companyId: string, more: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = { ...unopenedYear(companyId), ...more }
  const writes: { table: string; method: string; row: unknown }[] = []
  const { supabase } = createRowsMockSupabase(tables, writes, {
    answerWrite: ({ table, method, row }) => {
      if (table !== 'fiscal_periods' || method !== 'insert') return undefined
      const year = { id: 'fy-2027', is_closed: false, locked_at: null, ...(row as Row) }
      tables.fiscal_periods.push(year)
      return { data: year, error: null }
    },
  })
  return { supabase: supabase as never, tables, writes, years: () => tables.fiscal_periods }
}

/**
 * findFiscalPeriod and checkPeriodLock over the years in `years()`, for a test
 * that mocks the two: an inserted year is found by its dates.
 */
export function lookupsOver(years: () => Row[]) {
  const holding = (date: string) => years().find((y) => String(y.period_start) <= date && date <= String(y.period_end))
  return {
    findFiscalPeriod: async (_db: unknown, _companyId: string, date: string) => (holding(date)?.id as string | undefined) ?? null,
    checkPeriodLock: async (_db: unknown, _companyId: string, date: string) => {
      const year = holding(date)
      return year ? { locked: false, fiscal_period_id: year.id as string } : { locked: false, reason: 'no_fiscal_period' as const }
    },
  }
}

/** The years a booking opened: every one but 2026. */
export const opened = (years: Row[]) =>
  years.filter((y) => y.id !== 'fy-2026').map((y) => ({ start: y.period_start, end: y.period_end, opened_by: y.user_id }))
export const BY_THE_PERSON = [{ ...OPENED, opened_by: 'user-1' }]

/** company_settings of a company whose lock date has reached into 2027 before anyone has opened that year. */
export const lockedThroughJanuary = (companyId: string): Row[] => [{ company_id: companyId, bookkeeping_locked_through: '2027-01-31' }]
/** The code a thrown refusal is answered with. */
export const codeOf = (error: unknown) => getStructuredError(error).code
