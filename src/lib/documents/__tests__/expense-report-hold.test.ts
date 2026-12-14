/**
 * The one definition of a receipt held by an open employee expense report
 * (lib/documents/expense-report-hold.ts): which statuses hold, what is read,
 * and what a failed read or a table that is not there yet answers.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  documentsHeldByOpenExpenseReports,
  HELD_RECEIPTS_READ_CAP,
  isMissingExpenseReportsTable,
  OPEN_EXPENSE_REPORT_STATUSES,
} from '../expense-report-hold'

const mock = createQueuedMockSupabase()
const supabase = mock.supabase as unknown as SupabaseClient

beforeEach(() => mock.reset())

describe('OPEN_EXPENSE_REPORT_STATUSES', () => {
  it('is waiting and being approved: a decided or withdrawn report holds nothing', () => {
    expect([...OPEN_EXPENSE_REPORT_STATUSES]).toEqual(['pending', 'approving'])
  })
})

describe('documentsHeldByOpenExpenseReports', () => {
  it('answers which of the given documents an open report of the company holds', async () => {
    mock.enqueue({ data: [{ document_id: 'doc-1' }] })
    const held = await documentsHeldByOpenExpenseReports(supabase, 'company-1', ['doc-1', 'doc-2'])
    expect([...held]).toEqual(['doc-1'])
    expect(mock.findCalls('employee_expense_reports', 'eq')).toEqual([['company_id', 'company-1']])
    expect(mock.findCalls('employee_expense_reports', 'in')).toEqual([
      ['status', ['pending', 'approving']],
      ['document_id', ['doc-1', 'doc-2']],
    ])
  })

  it('reads nothing for no documents', async () => {
    expect((await documentsHeldByOpenExpenseReports(supabase, 'company-1', [])).size).toBe(0)
    expect(mock.findCalls('employee_expense_reports', 'select')).toEqual([])
  })

  it("reads the company's held receipts, up to what a query string carries, when no documents are named", async () => {
    mock.enqueue({ data: [{ document_id: 'doc-1' }, { document_id: null }, { document_id: 'doc-2' }] })
    const held = await documentsHeldByOpenExpenseReports(supabase, 'company-1')
    expect([...held]).toEqual(['doc-1', 'doc-2'])
    expect(mock.findCall('employee_expense_reports', 'not')).toEqual(['document_id', 'is', null])
    expect(mock.findCall('employee_expense_reports', 'limit')).toEqual([HELD_RECEIPTS_READ_CAP])
  })

  it('throws with the SQLSTATE when the read fails: an unknown hold never reads as free', async () => {
    mock.enqueue({ error: { code: '57014', message: 'statement timeout' } })
    await expect(documentsHeldByOpenExpenseReports(supabase, 'company-1', ['doc-1'])).rejects.toMatchObject({ code: '57014' })
  })

  it.each(['42P01', 'PGRST205'])('holds nothing while the table is not in the database yet (%s)', async (code) => {
    mock.enqueue({ error: { code, message: 'no such table' } })
    expect((await documentsHeldByOpenExpenseReports(supabase, 'company-1', ['doc-1'])).size).toBe(0)
  })
})

describe('isMissingExpenseReportsTable', () => {
  it('knows the two codes of a table that is not there, and no other failure', () => {
    expect(isMissingExpenseReportsTable({ code: '42P01' })).toBe(true)
    expect(isMissingExpenseReportsTable({ code: 'PGRST205' })).toBe(true)
    expect(isMissingExpenseReportsTable({ code: '42501' })).toBe(false)
    expect(isMissingExpenseReportsTable(null)).toBe(false)
  })
})
