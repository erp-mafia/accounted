import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { changeInvoiceDueDate, loadInvoiceDueDateChanges } from '../due-date-change'
import { isInvoiceOverdue } from '../overdue'
import { calculateLatePaymentInterest } from '../late-payment-interest'
import { decideReminder, reminderSchedule } from '@/lib/reminders/policy'

const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }
const COMPANY_ID = 'company-1'
const INVOICE_ID = 'invoice-1'

const { supabase, enqueue, enqueueMany, reset, findCall, findCalls } = createQueuedMockSupabase()
const ctx = { supabase: supabase as never, companyId: COMPANY_ID, userId: 'user-1', log }

function invoiceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: INVOICE_ID,
    status: 'sent',
    document_type: 'invoice',
    credited_invoice_id: null,
    total: 12500,
    remaining_amount: 12500,
    invoice_date: '2026-11-02',
    due_date: '2026-12-02',
    delivery_date: null,
    customer: { customer_type: 'swedish_business' },
    ...overrides,
  }
}

/** The invoice read, then no open collection case and no live Autogiro debit. */
function enqueueOwed(overrides: Record<string, unknown> = {}) {
  enqueueMany([{ data: invoiceRow(overrides) }, { data: [] }, { data: [] }])
}

describe('changeInvoiceDueDate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('moves the due date of a sent invoice with a compare-and-swap on what it read, and books nothing', async () => {
    enqueueOwed()
    enqueue({ data: { id: INVOICE_ID, due_date: '2027-01-15' } })

    const outcome = await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')

    expect(outcome).toEqual({
      ok: true,
      data: { invoice_id: INVOICE_ID, due_date: '2027-01-15', previous_due_date: '2026-12-02', changed: true },
    })
    expect(findCall('invoices', 'update')).toEqual([{ due_date: '2027-01-15' }])
    const filters = findCalls('invoices', 'eq')
    expect(filters).toEqual(
      expect.arrayContaining([
        ['id', INVOICE_ID],
        ['company_id', COMPANY_ID],
        ['status', 'sent'],
        ['due_date', '2026-12-02'],
      ]),
    )
    // No verifikat, no RPC: the due date is not part of the bookkeeping.
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(supabase.from).not.toHaveBeenCalledWith('journal_entries')
  })

  it('takes a partly paid invoice with money left, and an earlier date as well as a later one', async () => {
    enqueueOwed({ status: 'partially_paid', remaining_amount: 2500 })
    enqueue({ data: { id: INVOICE_ID, due_date: '2026-11-20' } })

    const outcome = await changeInvoiceDueDate(ctx, INVOICE_ID, '2026-11-20')

    expect(outcome).toMatchObject({ ok: true, data: { due_date: '2026-11-20', changed: true } })
    expect(findCalls('invoices', 'eq')).toContainEqual(['status', 'partially_paid'])
  })

  it('takes the legacy stored overdue status', async () => {
    enqueueOwed({ status: 'overdue' })
    enqueue({ data: { id: INVOICE_ID, due_date: '2027-01-15' } })

    expect(await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')).toMatchObject({ ok: true })
  })

  it('answers INVOICE_NOT_FOUND for an invoice the company does not have', async () => {
    enqueue({ data: null })
    expect(await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')).toEqual({ ok: false, code: 'INVOICE_NOT_FOUND' })
  })

  it('answers UNKNOWN_ERROR when the invoice cannot be read', async () => {
    enqueue({ error: { message: 'boom', code: 'XX000' } })
    expect(await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
  })

  it.each([
    ['a draft', { status: 'draft' }],
    ['a paid invoice', { status: 'paid', remaining_amount: 0 }],
    ['a credited invoice', { status: 'credited' }],
    ['a written-off invoice', { status: 'written_off' }],
    ['a cancelled invoice', { status: 'cancelled' }],
    ['a sent invoice with nothing left to pay', { remaining_amount: 0 }],
    ['a credit note', { credited_invoice_id: 'original-1', total: -12500, remaining_amount: 0 }],
    ['a quote', { document_type: 'quote' }],
    ['a proforma', { document_type: 'proforma' }],
  ])('refuses %s with INVOICE_DUE_DATE_NOT_OWED and writes nothing', async (_label, overrides) => {
    enqueue({ data: invoiceRow(overrides) })

    const outcome = await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')

    expect(outcome).toMatchObject({ ok: false, code: 'INVOICE_DUE_DATE_NOT_OWED' })
    expect(findCall('invoices', 'update')).toBeUndefined()
  })

  it('refuses an invoice with an open collection case', async () => {
    enqueueMany([{ data: invoiceRow() }, { data: [{ id: 'case-1' }] }, { data: [] }])

    const outcome = await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')

    expect(outcome).toEqual({ ok: false, code: 'INVOICE_DUE_DATE_WITH_COLLECTIONS' })
    expect(findCalls('collection_cases', 'eq')).toEqual(
      expect.arrayContaining([['company_id', COMPANY_ID], ['invoice_id', INVOICE_ID], ['is_open', true]]),
    )
    expect(findCall('invoices', 'update')).toBeUndefined()
  })

  it('refuses an invoice whose Autogiro debit has gone out', async () => {
    enqueueMany([{ data: invoiceRow() }, { data: [] }, { data: [{ id: 'debit-1' }] }])

    const outcome = await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')

    expect(outcome).toEqual({ ok: false, code: 'INVOICE_DUE_DATE_AUTOGIRO_SENT' })
    expect(findCall('autogiro_debits', 'in')).toEqual(['status', ['sent', 'debited']])
    expect(findCall('invoices', 'update')).toBeUndefined()
  })

  it('writes nothing when the date is the one the invoice already has', async () => {
    enqueueOwed()

    const outcome = await changeInvoiceDueDate(ctx, INVOICE_ID, '2026-12-02')

    expect(outcome).toEqual({
      ok: true,
      data: { invoice_id: INVOICE_ID, due_date: '2026-12-02', previous_due_date: '2026-12-02', changed: false },
    })
    expect(findCall('invoices', 'update')).toBeUndefined()
  })

  it('holds an invoice to a private person to 50 days from delivery, as every door that sets a due date does', async () => {
    const consumer = { invoice_date: '2026-11-25', due_date: '2026-12-25', customer: { customer_type: 'individual' } }
    enqueueOwed(consumer)

    const refused = await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')

    expect(refused).toMatchObject({
      ok: false,
      code: 'INVOICE_CONSUMER_CREDIT_TERMS_TOO_LONG',
      details: { latestDueDate: '2027-01-14', countedFrom: '2026-11-25' },
    })
    expect(findCall('invoices', 'update')).toBeUndefined()

    reset()
    enqueueOwed(consumer)
    enqueue({ data: { id: INVOICE_ID, due_date: '2027-01-14' } })
    expect(await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-14')).toMatchObject({ ok: true, data: { changed: true } })
  })

  it('answers INVOICE_DUE_DATE_CONFLICT when a payment or another change landed between the read and the write', async () => {
    enqueueOwed()
    enqueue({ data: null })

    expect(await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')).toMatchObject({
      ok: false,
      code: 'INVOICE_DUE_DATE_CONFLICT',
      details: { expectedStatus: 'sent', expectedDueDate: '2026-12-02' },
    })
  })

  it('answers UNKNOWN_ERROR when the write fails', async () => {
    enqueueOwed()
    enqueue({ error: { message: 'boom', code: 'XX000' } })

    expect(await changeInvoiceDueDate(ctx, INVOICE_ID, '2027-01-15')).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(log.error).toHaveBeenCalled()
  })
})

describe('loadInvoiceDueDateChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('lists the moves newest first with who made them, from the rows the trigger wrote', async () => {
    const names = createQueuedMockSupabase()
    enqueue({
      data: [
        {
          user_id: 'user-2',
          actor_label: null,
          old_state: { due_date: '2026-12-20', status: 'sent' },
          new_state: { due_date: '2027-01-15', status: 'sent' },
          created_at: '2026-12-10T09:00:00Z',
        },
        {
          user_id: 'user-gone',
          actor_label: 'Agent key',
          old_state: { due_date: '2026-12-02' },
          new_state: { due_date: '2026-12-20' },
          created_at: '2026-11-30T09:00:00Z',
        },
        // Not a due date row: left out.
        { user_id: 'user-2', actor_label: null, old_state: null, new_state: { guard: 'x' }, created_at: '2026-11-29T09:00:00Z' },
      ],
    })
    names.enqueue({ data: [{ id: 'user-2', email: 'anna@example.test', full_name: 'Anna Andersson' }] })

    const changes = await loadInvoiceDueDateChanges(supabase as never, names.supabase as never, COMPANY_ID, INVOICE_ID)

    expect(changes).toEqual([
      { from: '2026-12-20', to: '2027-01-15', at: '2026-12-10T09:00:00Z', by: 'Anna Andersson' },
      { from: '2026-12-02', to: '2026-12-20', at: '2026-11-30T09:00:00Z', by: 'Agent key' },
    ])
    expect(findCalls('audit_log', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', COMPANY_ID],
        ['table_name', 'invoices'],
        ['record_id', INVOICE_ID],
        ['action', 'UPDATE'],
      ]),
    )
    expect(findCall('audit_log', 'order')).toEqual(['created_at', { ascending: false }])
  })

  it('throws when the log cannot be read', async () => {
    enqueue({ error: { message: 'denied' } })
    await expect(
      loadInvoiceDueDateChanges(supabase as never, createQueuedMockSupabase().supabase as never, COMPANY_ID, INVOICE_ID),
    ).rejects.toThrow(/due date history/)
  })
})

/**
 * What counts from the due date reads the stored date, so a moved date moves
 * all of it: the overdue status (lists, Att göra, Hem), dröjsmålsränta and
 * the reminder ladder.
 */
describe('a moved due date flows through to what counts from it', () => {
  const today = '2026-12-20'
  const owed = { status: 'sent', document_type: 'invoice', remaining_amount: 12500, total: 12500, credited_invoice_id: null }

  it('the overdue status follows the new date in both directions', () => {
    expect(isInvoiceOverdue({ ...owed, due_date: '2026-12-02' }, today)).toBe(true)
    expect(isInvoiceOverdue({ ...owed, due_date: '2027-01-15' }, today)).toBe(false)
    expect(isInvoiceOverdue({ ...owed, due_date: '2026-12-19' }, today)).toBe(true)
  })

  it('dröjsmålsränta counts from the day after the new date', () => {
    const moved = calculateLatePaymentInterest({ overdueAmount: 10000, dueDate: '2027-01-15', asOfDate: '2027-01-25', overrideRate: 0.1 })
    expect(moved).toMatchObject({ fromDate: '2027-01-15', days: 10 })
    expect(calculateLatePaymentInterest({ overdueAmount: 10000, dueDate: '2027-01-15', asOfDate: '2027-01-10', overrideRate: 0.1 })).toMatchObject({
      amount: 0,
      days: 0,
    })
  })

  it('the reminder ladder counts its days from the new date', () => {
    const schedule = reminderSchedule({ reminder_days_level_1: 15, reminder_days_level_2: 30, reminder_days_level_3: 45 })
    const facts = {
      kind: 'invoice' as const,
      status: 'sent',
      invoiceDate: '2026-11-02',
      remaining: 12500,
      credited: false,
      delivery: 'delivered' as const,
      imported: false,
      autogiro: false,
      recipient: 'kund@example.test',
      customerExcluded: false,
      withCollections: false,
    }
    const decide = (dueDate: string, day: string) =>
      decideReminder({ today: day, schedule, enabledAt: '2026-11-01T09:00:00Z', invoice: { ...facts, dueDate }, history: [] })

    expect(decide('2026-12-02', '2026-12-17')).toEqual({ kind: 'remind', level: 1 })
    expect(decide('2027-01-15', '2026-12-17')).toEqual({ kind: 'skip', reason: 'not_overdue' })
    expect(decide('2027-01-15', '2027-01-20')).toEqual({ kind: 'skip', reason: 'not_due', nextOn: '2027-01-30' })
  })
})
