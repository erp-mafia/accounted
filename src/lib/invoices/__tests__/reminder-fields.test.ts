/**
 * reminder_level / reminder_sent_at / reminder_count: the reminders sent for
 * a customer invoice, as fields of the v1 and MCP invoice reads.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { invoiceReminderFields, withInvoiceReminders } from '@/lib/invoices/reminder-fields'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'

const COMPANY = 'co-1'
const NONE = { reminder_level: null, reminder_sent_at: null, reminder_count: 0 }

const reminder = (overrides: Record<string, unknown> = {}) => ({
  company_id: COMPANY,
  invoice_id: 'inv-1',
  reminder_level: 1,
  status: 'sent',
  sent_at: '2026-11-16T06:00:12.5+00:00',
  ...overrides,
})

const withRows = (rows: Record<string, unknown>[]) =>
  createRowsMockSupabase({ invoice_reminders: rows }).supabase as unknown as SupabaseClient

describe('invoiceReminderFields', () => {
  it('is nothing for an invoice without a sent reminder', () => {
    expect(invoiceReminderFields([])).toEqual(NONE)
  })

  it('is the latest reminder by time, whatever order the rows come in', () => {
    const first = { reminder_level: 1 as const, sent_at: '2026-11-16T06:00:12.5+00:00' }
    const second = { reminder_level: 2 as const, sent_at: '2026-12-01T06:00:12+00:00' }
    const latest = { reminder_level: 2, reminder_sent_at: second.sent_at, reminder_count: 2 }
    expect(invoiceReminderFields([first, second])).toEqual(latest)
    expect(invoiceReminderFields([second, first])).toEqual(latest)
  })
})

describe('withInvoiceReminders', () => {
  it('adds the fields to each row and keeps every column it came with', async () => {
    const supabase = withRows([
      reminder(),
      reminder({ reminder_level: 2, sent_at: '2026-12-01T06:00:12+00:00' }),
      reminder({ invoice_id: 'inv-2', sent_at: '2026-12-02T06:00:00+00:00' }),
    ])

    const rows = await withInvoiceReminders(supabase, COMPANY, [
      { id: 'inv-1', status: 'sent', total: 1250 },
      { id: 'inv-2', status: 'paid', total: 500 },
      { id: 'inv-3', status: 'sent', total: 100 },
    ])

    expect(rows).toEqual([
      { id: 'inv-1', status: 'sent', total: 1250, reminder_level: 2, reminder_sent_at: '2026-12-01T06:00:12+00:00', reminder_count: 2 },
      // A paid invoice keeps the reminders that were sent for it.
      { id: 'inv-2', status: 'paid', total: 500, reminder_level: 1, reminder_sent_at: '2026-12-02T06:00:00+00:00', reminder_count: 1 },
      { id: 'inv-3', status: 'sent', total: 100, ...NONE },
    ])
  })

  it('counts only reminders that went out: never one being sent or one that failed', async () => {
    const supabase = withRows([
      reminder(),
      reminder({ reminder_level: 2, status: 'failed', sent_at: null }),
      reminder({ invoice_id: 'inv-2', status: 'reserved', sent_at: null }),
    ])

    const [failedSecond, reserved] = await withInvoiceReminders(supabase, COMPANY, [
      { id: 'inv-1', status: 'overdue' },
      { id: 'inv-2', status: 'overdue' },
    ])

    expect(failedSecond).toMatchObject({ reminder_level: 1, reminder_count: 1 })
    expect(reserved).toMatchObject(NONE)
  })

  it('reads the reminders of the company it was asked for only', async () => {
    const supabase = withRows([reminder({ company_id: 'co-2' })])
    const [row] = await withInvoiceReminders(supabase, COMPANY, [{ id: 'inv-1', status: 'sent' }])
    expect(row).toMatchObject(NONE)
  })

  it('reads nothing for drafts, which are never reminded', async () => {
    const { supabase, calls } = createTableMockSupabase()
    const rows = await withInvoiceReminders(supabase as unknown as SupabaseClient, COMPANY, [{ id: 'inv-1', status: 'draft' }])
    expect(rows).toEqual([{ id: 'inv-1', status: 'draft', ...NONE }])
    expect(calls).toEqual([])
  })

  it('reads a long list in slices and leaves the rest of the reminder row unread', async () => {
    const { supabase, findCalls } = createTableMockSupabase({ invoice_reminders: { data: [] } })
    const rows = Array.from({ length: ID_READ_CHUNK + 1 }, (_, i) => ({ id: `inv-${i}`, status: 'sent' }))

    await withInvoiceReminders(supabase as unknown as SupabaseClient, COMPANY, rows)

    const slices = findCalls('invoice_reminders', 'in').map(([, ids]) => (ids as string[]).length)
    expect(slices).toEqual([ID_READ_CHUNK, 1])
    // Never the customer's answer link, recipient or note.
    for (const [columns] of findCalls('invoice_reminders', 'select')) {
      expect(columns).toBe('invoice_id, reminder_level, sent_at')
    }
  })

  it('throws instead of reporting an invoice as not reminded when the read fails', async () => {
    const { supabase } = createTableMockSupabase({ invoice_reminders: { error: { message: 'boom' } } })
    await expect(
      withInvoiceReminders(supabase as unknown as SupabaseClient, COMPANY, [{ id: 'inv-1', status: 'sent' }]),
    ).rejects.toThrow(/invoice reminders read failed: boom/)
  })
})
