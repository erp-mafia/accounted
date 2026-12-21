import { describe, expect, it, beforeEach, vi } from 'vitest'
import {
  assertPaymentStornoTakesBackItsOwn,
  isCustomerPaymentSourceType,
  isPaymentSourceType,
  loadPaymentEntryLinks,
  syncInvoiceStatusFromPaymentEntry,
} from '@/lib/bookkeeping/payment-sync'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { JournalEntry } from '@/types'

/**
 * A Supabase mock that records the table + method + args of every chained call
 * (the shared createQueuedMockSupabase only records `from()` table names). Lets
 * us assert on the actual UPDATE/DELETE payloads, which is what the reversal
 * restore (remaining_amount reset, payment-row delete, tx release) hinges on.
 */
type RecordedCall = {
  table: string
  ops: Array<{ method: string; args: unknown[] }>
}
function createRecordingSupabase(queue: Array<{ data?: unknown; error?: unknown }>) {
  const calls: RecordedCall[] = []
  let i = 0
  const from = vi.fn((table: string) => {
    const result = queue[i++] ?? { data: null, error: null }
    const rec: RecordedCall = { table, ops: [] }
    calls.push(rec)
    const chain: unknown = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result)
          return (...args: unknown[]) => {
            rec.ops.push({ method: String(prop), args })
            return chain
          }
        },
      },
    )
    return chain
  })
  const updatePayload = (table: string): Record<string, unknown> | undefined => {
    const rec = calls.find((c) => c.table === table && c.ops.some((o) => o.method === 'update'))
    return rec?.ops.find((o) => o.method === 'update')?.args[0] as Record<string, unknown> | undefined
  }
  const tablesUpdated = (table: string) => calls.filter((c) => c.table === table && c.ops.some((o) => o.method === 'update'))
  const wasDeleted = (table: string) => calls.some((c) => c.table === table && c.ops.some((o) => o.method === 'delete'))
  return { supabase: { from } as never, calls, updatePayload, tablesUpdated, wasDeleted }
}

describe('isPaymentSourceType', () => {
  it.each([
    'invoice_paid',
    'invoice_cash_payment',
    'supplier_invoice_paid',
    'supplier_invoice_cash_payment',
  ])('recognises %s as payment', (sourceType) => {
    expect(isPaymentSourceType(sourceType)).toBe(true)
  })

  it.each(['manual', 'invoice_created', 'supplier_invoice_registered', '', null, undefined])(
    'rejects %s',
    (sourceType) => {
      expect(isPaymentSourceType(sourceType)).toBe(false)
    }
  )
})

// The DELETE voucher route syncs only these in TS. Supplier payments and
// utlägg are reverted inside delete_last_voucher; syncing them again here
// would revert a part payment twice and wipe the payment that should stand.
describe('isCustomerPaymentSourceType', () => {
  it.each(['invoice_paid', 'invoice_cash_payment'])('recognises %s as a customer payment', (sourceType) => {
    expect(isCustomerPaymentSourceType(sourceType)).toBe(true)
  })

  it.each([
    'supplier_invoice_paid',
    'supplier_invoice_cash_payment',
    'expense_claim',
    'manual',
    'invoice_created',
    '',
    null,
    undefined,
  ])('rejects %s', (sourceType) => {
    expect(isCustomerPaymentSourceType(sourceType)).toBe(false)
  })
})

describe('syncInvoiceStatusFromPaymentEntry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function entry(overrides: Partial<JournalEntry> = {}): Pick<JournalEntry, 'id' | 'source_type' | 'source_id'> {
    return {
      id: 'entry-1',
      source_type: 'supplier_invoice_paid',
      source_id: 'supplier-invoice-1',
      ...overrides,
    } as Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>
  }

  it('is a no-op when source_type is not a payment', async () => {
    const { supabase } = createQueuedMockSupabase()
    await syncInvoiceStatusFromPaymentEntry(
      supabase as never,
      'co-1',
      entry({ source_type: 'manual' as JournalEntry['source_type'] })
    )
    expect(supabase.from).not.toHaveBeenCalled()
  })

  // A samlingsverifikat (match_batch_allocate) has no source_id: the invoices
  // it paid are named by its payment rows, and each goes back by its own share.
  it('reverts every supplier invoice a samlingsverifikat paid, each by its own rows', async () => {
    const { supabase, calls } = createRecordingSupabase([
      {
        data: [
          { id: 'sip-1', amount: 1250, transaction_id: 'tx-1', invoice_id: 'si-1' },
          { id: 'sip-2', amount: 300, transaction_id: 'tx-1', invoice_id: 'si-2' },
        ],
      },
      { data: [] }, // bank rows pointing at the entry: released by the storno already
      { data: { paid_amount: 1250, total: 1250, due_date: '2099-12-31', approved_at: '2026-03-01T00:00:00Z' } },
      { data: [{ id: 'sip-1', amount: 1250 }] }, // every payment row of si-1
      { data: null }, // update si-1
      { data: null }, // delete sip-1
      { data: [{ id: 'tx-1' }] }, // release tx-1
      { data: { paid_amount: 500, total: 1000, due_date: '2099-12-31', approved_at: '2026-03-01T00:00:00Z' } },
      { data: [{ id: 'sip-2', amount: 300 }] }, // every payment row of si-2
      { data: null }, // update si-2
      { data: null }, // delete sip-2
      { data: [{ id: 'tx-1' }] }, // release tx-1
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_id: null }))

    const updates = calls.filter((c) => c.table === 'supplier_invoices' && c.ops.some((o) => o.method === 'update'))
    expect(updates).toHaveLength(2)
    expect(updates[0].ops).toEqual(expect.arrayContaining([{ method: 'eq', args: ['id', 'si-1'] }]))
    expect(updates[0].ops.find((o) => o.method === 'update')?.args[0]).toMatchObject({
      status: 'approved',
      paid_amount: 0,
      remaining_amount: 1250,
      payment_journal_entry_id: null,
    })
    expect(updates[1].ops).toEqual(expect.arrayContaining([{ method: 'eq', args: ['id', 'si-2'] }]))
    expect(updates[1].ops.find((o) => o.method === 'update')?.args[0]).toMatchObject({
      status: 'partially_paid',
      paid_amount: 200,
      remaining_amount: 800,
    })
    const deletes = calls.filter((c) => c.table === 'supplier_invoice_payments' && c.ops.some((o) => o.method === 'delete'))
    expect(deletes.map((c) => c.ops.find((o) => o.method === 'in')?.args)).toEqual([
      ['id', ['sip-1']],
      ['id', ['sip-2']],
    ])
    const releases = calls.filter((c) => c.table === 'transactions' && c.ops.some((o) => o.method === 'update'))
    expect(releases[0].ops.find((o) => o.method === 'update')?.args[0]).toMatchObject({
      journal_entry_id: null,
      supplier_invoice_id: null,
    })
    expect(releases[0].ops).toEqual(expect.arrayContaining([{ method: 'in', args: ['id', ['tx-1']] }]))
  })

  it('reverts every customer invoice a samlingsverifikat paid, each by its own rows', async () => {
    const { supabase, calls } = createRecordingSupabase([
      {
        data: [
          { id: 'ip-1', amount: 1000, transaction_id: 'tx-1', source: null, invoice_id: 'inv-1' },
          { id: 'ip-2', amount: 300, transaction_id: 'tx-1', source: null, invoice_id: 'inv-2' },
        ],
      },
      { data: [] },
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31', deduction_total: 0, credit_notes: [] } },
      { data: [{ id: 'ip-1', amount: 1000 }] }, // every payment row of inv-1
      { data: null }, // update inv-1
      { data: null }, // delete ip-1
      { data: [{ id: 'tx-1' }] },
      { data: { paid_amount: 300, total: 800, due_date: '2099-12-31', deduction_total: 0, credit_notes: [] } },
      { data: [{ id: 'ip-2', amount: 300 }] }, // every payment row of inv-2
      { data: null }, // update inv-2
      { data: null }, // delete ip-2
      { data: [{ id: 'tx-1' }] },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: null }))

    expect(calls[0].table).toBe('invoice_payments')
    const updates = calls.filter((c) => c.table === 'invoices' && c.ops.some((o) => o.method === 'update'))
    expect(updates.map((c) => c.ops.find((o) => o.method === 'update')?.args[0])).toEqual([
      expect.objectContaining({ status: 'sent', paid_amount: 0, remaining_amount: 1000 }),
      expect.objectContaining({ status: 'sent', paid_amount: 0, remaining_amount: 800 }),
    ])
    expect(calls.some((c) => c.table === 'supplier_invoice_payments' || c.table === 'supplier_invoices')).toBe(false)
  })

  it('changes nothing on a samlingsverifikat whose payment rows cannot be read', async () => {
    const { supabase, calls } = createRecordingSupabase([{ data: null, error: { message: 'boom' } }])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_id: null }))

    expect(calls.some((c) => c.ops.some((o) => o.method === 'update' || o.method === 'delete'))).toBe(false)
  })

  it('reverts a fully-paid supplier invoice back to approved', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ id: 'sip-1', amount: 1000, transaction_id: null }] }, // payment rows
      { data: [{ id: 'tx-1' }] }, // transactions pointing at the entry
      // Fully paid before deletion: paid_amount === total
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } },
      { data: [{ id: 'sip-1', amount: 1000 }] }, // every payment row of the invoice
      { data: null }, // UPDATE result
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase as never, 'co-1', entry())

    const fromCalls = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls).toEqual([
      'supplier_invoice_payments', // load payment rows
      'transactions', // load bank rows on the entry
      'supplier_invoices', // select
      'supplier_invoice_payments', // the other payments
      'supplier_invoices', // update status/paid/remaining
      'supplier_invoice_payments', // delete payment row by id
      'transactions', // release linked bank line by id
    ])
  })

  it('reverts a partially-paid supplier invoice to partially_paid when paid_amount remains', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ id: 'sip-1', amount: 500, transaction_id: null }] }, // payment being reversed
      { data: [] }, // no bank rows
      // Started with 1000 paid (multiple payments), reversing 500
      { data: { paid_amount: 1000, total: 1500, due_date: '2099-12-31' } },
      { data: [{ id: 'sip-1', amount: 500 }, { id: 'sip-0', amount: 500, journal_entry: { status: 'posted' } }] },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase as never, 'co-1', entry())

    // load payment rows, load bank rows, select invoice, read the other
    // payments, update invoice, delete payment row. No bank row, so no release.
    expect((supabase.from as ReturnType<typeof vi.fn>).mock.calls.length).toBe(6)
  })

  // A supplier's credit (an invoice below zero) is settled by rows below zero:
  // what is left of it after one of two set-offs is reversed is below zero too.
  it.each([
    [-1000, -600, { status: 'partially_paid', paid_amount: -400, remaining_amount: -600 }],
    [-1000, -1000, { status: 'registered', paid_amount: 0, remaining_amount: -1000 }],
  ])('puts a credit below zero back by what the reversed verifikat settled (%d of it, %d)', async (paid, reversed, expected) => {
    const { supabase, calls } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: reversed, transaction_id: null }] },
      { data: [] },
      { data: { paid_amount: paid, total: -1000, due_date: '2020-01-01', approved_at: null } },
      { data: null },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry())

    const update = calls.find((c) => c.table === 'supplier_invoices' && c.ops.some((o) => o.method === 'update'))
    expect(update?.ops.find((o) => o.method === 'update')?.args[0]).toMatchObject(expected)
  })

  it('routes customer invoice entries through the invoices table', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ id: 'ip-1', amount: 1000, transaction_id: 'tx-1' }] },
      { data: [] },
      { data: { paid_amount: 1000, due_date: '2099-12-31' } },
      { data: [{ id: 'ip-1', amount: 1000 }] },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase as never,
      'co-1',
      entry({ source_type: 'invoice_paid', source_id: 'invoice-1' })
    )

    const fromCalls = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls).toEqual([
      'invoice_payments', // load payment rows
      'transactions', // load bank rows on the entry
      'invoices', // select
      'invoice_payments', // every payment row: what the invoice counted
      'invoices', // update status/paid/remaining
      'invoice_payments', // delete payment row by id
      'transactions', // release linked bank line by id
    ])
  })

  it('handles invoice_cash_payment the same way as invoice_paid', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ id: 'ip-1', amount: 500, transaction_id: null }] },
      { data: [] },
      { data: { paid_amount: 500, due_date: '2099-12-31' } },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase as never,
      'co-1',
      entry({ source_type: 'invoice_cash_payment', source_id: 'invoice-1' })
    )

    const fromCalls = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls[0]).toBe('invoice_payments')
    expect(fromCalls[2]).toBe('invoices')
  })

  it('handles supplier_invoice_cash_payment the same way as supplier_invoice_paid', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [{ id: 'sip-1', amount: 1000, transaction_id: null }] },
      { data: [] },
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase as never,
      'co-1',
      entry({ source_type: 'supplier_invoice_cash_payment' })
    )

    const fromCalls = (supabase.from as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(fromCalls[0]).toBe('supplier_invoice_payments')
    expect(fromCalls[2]).toBe('supplier_invoices')
  })

  it('does not error when no payment row exists for the supplier entry', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [] }, // no payment row
      { data: [] }, // no bank rows
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } },
    ])

    await expect(
      syncInvoiceStatusFromPaymentEntry(supabase as never, 'co-1', entry())
    ).resolves.toBeUndefined()
  })

  // Regression for the stuck-invoice deadlock (F-2026080): reversing a cash
  // payment left the invoice at status='paid' / remaining_amount=total because
  // the customer branch never reset remaining_amount. The cash path has no
  // invoice_payments row, so the full paid_amount is reverted.
  it('customer cash-payment reversal resets paid_amount, remaining_amount and status', async () => {
    const { supabase, updatePayload, wasDeleted } = createRecordingSupabase([
      { data: [] }, // invoice_payments rows → none (cash entry)
      { data: [] }, // transactions on the entry
      { data: { paid_amount: 5212.5, total: 5212.5, due_date: '2099-12-31' } }, // invoices select
      { data: null }, // invoices update
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      entry({ source_type: 'invoice_cash_payment', source_id: 'invoice-1' }),
    )

    expect(updatePayload('invoices')).toEqual({
      status: 'sent',
      paid_at: null,
      paid_amount: 0,
      remaining_amount: 5212.5,
    })
    // No payment row to delete: a cash entry books none.
    expect(wasDeleted('invoice_payments')).toBe(false)
  })

  // ROT/RUT: remaining_amount is the CUSTOMER share (total - deduction_total),
  // as build-invoice-write stores it. Recomputing it gross on reversal used to
  // inflate remaining to total, after which the net customer settlement could
  // never reach it again and the invoice was permanently un-payable.
  it('customer cash-payment reversal keeps remaining net of the ROT/RUT deduction', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [] }, // invoice_payments rows → none (cash entry)
      { data: [] }, // transactions on the entry
      { data: { paid_amount: 86800, total: 124000, deduction_total: 37200, due_date: '2099-12-31' } }, // invoices select
      { data: null }, // invoices update
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      entry({ source_type: 'invoice_cash_payment', source_id: 'invoice-1' }),
    )

    expect(updatePayload('invoices')).toEqual({
      status: 'sent',
      paid_at: null,
      paid_amount: 0,
      remaining_amount: 86800,
    })
  })

  // Partial reversal (clearing entry with a payment row): only the reversed
  // amount comes off, remaining = total - newPaid, status stays partially_paid.
  it('customer partial reversal keeps remaining_amount = total - newPaid', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 500, transaction_id: null }] }, // invoice_payments rows
      { data: [] }, // transactions on the entry
      { data: { paid_amount: 1500, total: 2000, due_date: '2099-12-31' } }, // invoices select
      { data: null }, // invoices update
      { data: null }, // invoice_payments delete
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      entry({ source_type: 'invoice_paid', source_id: 'invoice-1' }),
    )

    expect(updatePayload('invoices')).toEqual({
      status: 'partially_paid',
      paid_at: null,
      paid_amount: 1000,
      remaining_amount: 1000,
    })
  })

  it('a storno on a partly credited invoice reopens what was paid, not the credited part', async () => {
    // 2 000 invoiced, 500 credited (a partial credit), 1 500 paid; the payment is stornoed.
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 1500, transaction_id: null }] }, // invoice_payments rows
      { data: [] }, // transactions on the entry
      {
        data: {
          paid_amount: 1500,
          total: 2000,
          due_date: '2099-12-31',
          credit_notes: [
            { status: 'sent', creation_complete: true, total: -500, deduction_total: 0 },
            { status: 'cancelled', creation_complete: true, total: -300, deduction_total: 0 },
          ],
        },
      }, // invoices select, with its credit notes
      { data: null }, // invoices update
      { data: null }, // invoice_payments delete
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      entry({ source_type: 'invoice_paid', source_id: 'invoice-1' }),
    )

    expect(updatePayload('invoices')).toEqual({
      status: 'sent',
      paid_at: null,
      paid_amount: 0,
      remaining_amount: 1500,
    })
  })

  it('a storno beside a credit note still in draft reopens the whole invoice: a draft credits nothing', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 12500, transaction_id: null }] },
      { data: [] },
      {
        data: {
          paid_amount: 12500,
          total: 12500,
          due_date: '2099-12-31',
          credit_notes: [{ status: 'draft', creation_complete: true, total: -12500, deduction_total: 0 }],
        },
      },
      { data: null },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'invoice-1' }))

    expect(updatePayload('invoices')).toEqual({ status: 'sent', paid_at: null, paid_amount: 0, remaining_amount: 12500 })
  })

  it('stays paid, paid_at kept, when the payments left and the credit notes still settle it', async () => {
    // 12 500 paid in two payments, then 2 500 credited; the 2 500 payment is stornoed.
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'ip-2', amount: 2500, transaction_id: null }] },
      { data: [] },
      {
        data: {
          paid_amount: 12500,
          total: 12500,
          due_date: '2099-12-31',
          credit_notes: [{ status: 'sent', creation_complete: true, total: -2500, deduction_total: 0 }],
        },
      },
      { data: null },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'invoice-1' }))

    expect(updatePayload('invoices')).toEqual({ status: 'paid', paid_amount: 10000, remaining_amount: 0 })
  })

  // A kreditfaktura refund (lib/invoices/refund-credit-note.ts): its storno
  // moves the credit note's negative paid_amount back by the refund's row and
  // leaves the status alone (credit notes never take the payment states).
  it('restores a credit note refund without touching its status', async () => {
    const { supabase, calls, updatePayload, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: -10500, transaction_id: null }] }, // invoice_payments rows
      { data: [] }, // transactions on the entry
      { data: { paid_amount: -10500, total: -10500, due_date: '2026-10-11', credited_invoice_id: 'inv-7' } }, // invoices select
      { data: null }, // invoices update
      { data: null }, // invoice_payments delete
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'cn-1' }))

    expect(updatePayload('invoices')).toEqual({ paid_amount: 0, paid_at: null })
    const update = calls.find((c) => c.table === 'invoices' && c.ops.some((o) => o.method === 'update'))
    expect(update?.ops.find((o) => o.method === 'in')?.args).toEqual(['status', ['sent', 'overdue']])
    expect(wasDeleted('invoice_payments')).toBe(true)
  })

  it('restores only the reversed part of a credit note refund', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'ip-2', amount: -500, transaction_id: null }] },
      { data: [] },
      { data: { paid_amount: -1500, total: -2000, due_date: '2026-10-11', credited_invoice_id: 'inv-7' } },
      { data: null },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'cn-1' }))

    expect(updatePayload('invoices')).toEqual({ paid_amount: -1000, paid_at: null })
  })

  it.each([
    ['the whole payment', [], 0],
    ['one of two payments', [{ id: 'ip-0', amount: 500, journal_entry: { status: 'posted' } }], 500],
  ])('a customer invoice credited in full since stays so, and only the paid amount goes back: %s', async (_label, others, left) => {
    const { supabase, calls, updatePayload, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 1250 - left, transaction_id: null }] },
      { data: [] },
      { data: { status: 'credited', paid_amount: 1250, total: 1250, due_date: '2099-12-31', credit_notes: [{ status: 'sent', creation_complete: true, total: -1250 }] } },
      { data: [...others, { id: 'ip-1', amount: 1250 - left, journal_entry: { status: 'reversed' } }] },
      { data: [{ id: 'inv-7' }] },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'inv-7' }))

    expect(updatePayload('invoices')).toEqual({ paid_amount: left, paid_at: null })
    const update = calls.find((c) => c.table === 'invoices' && c.ops.some((o) => o.method === 'update'))
    expect(update?.ops).toContainEqual({ method: 'eq', args: ['status', 'credited'] })
    expect(wasDeleted('invoice_payments')).toBe(true)
  })

  it('drops nothing when the credit was undone while the payment was reversed', async () => {
    const { supabase, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 1250, transaction_id: null }] },
      { data: [] },
      { data: { status: 'credited', paid_amount: 1250, total: 1250, due_date: '2099-12-31', credit_notes: [] } },
      { data: [{ id: 'ip-1', amount: 1250, journal_entry: { status: 'reversed' } }] },
      { data: [] },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'inv-7' }))
    expect(wasDeleted('invoice_payments')).toBe(false)
  })

  it('a storno of the payment after the partial credit was paid back reopens all of it', async () => {
    // 12 500 paid, 2 500 credited and paid back to the customer; the payment is stornoed.
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 12500, transaction_id: null }] },
      { data: [] },
      {
        data: {
          paid_amount: 12500,
          total: 12500,
          due_date: '2099-12-31',
          credit_notes: [{ status: 'sent', creation_complete: true, total: -2500, deduction_total: 0, paid_amount: -2500 }],
        },
      },
      { data: null },
      { data: null },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'invoice-1' }))

    expect(updatePayload('invoices')).toEqual({ status: 'sent', paid_at: null, paid_amount: 0, remaining_amount: 12500 })
  })

  it('a storno of the refund gives the credit back: the original\'s open amount is written again', async () => {
    // The original's payment was undone after the refund (12 500 open); now
    // the refund of its 2 500 credit note is stornoed too.
    const { supabase, tablesUpdated } = createRecordingSupabase([
      { data: [{ id: 'ip-9', amount: -2500, transaction_id: null }] }, // invoice_payments rows
      { data: [] }, // transactions on the entry
      { data: { paid_amount: -2500, total: -2500, due_date: '2026-11-20', credited_invoice_id: 'inv-7' } }, // the credit note
      { data: [{ id: 'ip-9', amount: -2500 }] }, // every payment row of the credit note
      { data: [{ id: 'cn-1' }] }, // its paid_amount restored
      { data: null }, // invoice_payments delete
      {
        data: {
          id: 'inv-7',
          status: 'sent',
          total: 12500,
          paid_amount: 0,
          remaining_amount: 12500,
          deduction_total: 0,
          deduction_reclaimed_total: 0,
          credit_notes: [{ status: 'sent', creation_complete: true, total: -2500, deduction_total: 0, paid_amount: 0 }],
        },
      }, // the original, read again
      { data: [{ id: 'inv-7' }] }, // its open amount written
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'cn-1' }))

    const [creditNoteWrite, originalWrite] = tablesUpdated('invoices')
    expect(creditNoteWrite.ops.find((o) => o.method === 'update')?.args[0]).toEqual({ paid_amount: 0, paid_at: null })
    expect(originalWrite.ops).toEqual(
      expect.arrayContaining([
        { method: 'update', args: [{ remaining_amount: 10000 }] },
        { method: 'eq', args: ['id', 'inv-7'] },
        { method: 'eq', args: ['remaining_amount', 12500] },
        { method: 'eq', args: ['paid_amount', 0] },
      ]),
    )
  })

  // The collections rebook removes the payment the provider collected itself,
  // inside the window block_delete_collected_payment opens for it: the sync
  // reopens the invoice and leaves that row (deleting it would only be refused).
  it('reopens the invoice but leaves a collected payment row when the collections rebook asks', async () => {
    const { supabase, updatePayload, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 1000, transaction_id: null, source: 'collections' }] }, // invoice_payments rows
      { data: [] }, // transactions on the entry
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } }, // invoices select
      { data: null }, // invoices update
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      entry({ source_type: 'invoice_paid', source_id: 'invoice-1' }),
      undefined,
      { leaveCollectedPaymentRows: true },
    )

    expect(updatePayload('invoices')).toMatchObject({ status: 'sent', paid_amount: 0, remaining_amount: 1000 })
    expect(wasDeleted('invoice_payments')).toBe(false)
  })

  it('deletes a collected payment row without the rebook option (the guard then refuses it)', async () => {
    const { supabase, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 1000, transaction_id: null, source: 'collections' }] },
      { data: [] },
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } },
      { data: null },
      { data: null },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry({ source_type: 'invoice_paid', source_id: 'invoice-1' }))
    expect(wasDeleted('invoice_payments')).toBe(true)
  })

  // The bank line that paid the (now reversed) voucher must be detached so it
  // returns to the inbox and is re-matchable: both the rows whose pointer names
  // the entry and the transaction id on the payment row, in one update by id.
  it('releases the linked bank transactions (clears journal_entry_id, invoice_id, category)', async () => {
    const { supabase, tablesUpdated } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 5212.5, transaction_id: 'tx-9' }] }, // invoice_payments rows
      { data: [{ id: 'tx-8' }, { id: 'tx-9' }] }, // transactions on the entry
      { data: { paid_amount: 5212.5, total: 5212.5, due_date: '2099-12-31' } }, // invoices select
      { data: null }, // invoices update
      { data: null }, // invoice_payments delete
      { data: null }, // transactions update by id
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      entry({ source_type: 'invoice_paid', source_id: 'invoice-1' }),
    )

    const txUpdates = tablesUpdated('transactions')
    expect(txUpdates.length).toBe(1)
    const resetPayload = txUpdates[0].ops.find((o) => o.method === 'update')?.args[0]
    expect(resetPayload).toEqual({
      journal_entry_id: null,
      invoice_id: null,
      is_business: null,
      category: null,
    })
    // Deduplicated: tx-9 is both on the entry and on the payment row.
    const byId = txUpdates[0].ops.find((o) => o.method === 'in')
    expect(byId?.args).toEqual(['id', ['tx-8', 'tx-9']])
  })

  // Supplier-side parity: remaining_amount was already reset; now the payment
  // row is deleted and the bank line released too.
  it('supplier reversal deletes the payment row and releases the bank line', async () => {
    const { supabase, calls, updatePayload, wasDeleted, tablesUpdated } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 1000, transaction_id: 'tx-7' }] }, // supplier_invoice_payments rows
      { data: [] }, // transactions on the entry
      // An attested invoice: it goes back to 'approved'.
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31', approved_at: '2026-09-01T10:00:00Z' } }, // supplier_invoices select
      { data: null }, // supplier_invoices update
      { data: null }, // supplier_invoice_payments delete
      { data: null }, // transactions update by id
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      entry({ source_type: 'supplier_invoice_paid', source_id: 'supplier-invoice-1' }),
    )

    expect(updatePayload('supplier_invoices')).toMatchObject({
      status: 'approved',
      paid_amount: 0,
      remaining_amount: 1000, // total - 0 paid = full amount owed again
    })
    expect(wasDeleted('supplier_invoice_payments')).toBe(true)
    const deleteCall = calls.find(
      (c) => c.table === 'supplier_invoice_payments' && c.ops.some((o) => o.method === 'delete'),
    )
    expect(deleteCall?.ops.find((o) => o.method === 'in')?.args).toEqual(['id', ['sip-1']])
    const resetPayload = tablesUpdated('transactions')[0].ops.find((o) => o.method === 'update')?.args[0]
    expect(resetPayload).toEqual({
      journal_entry_id: null,
      supplier_invoice_id: null,
      is_business: null,
      category: null,
    })
  })

  // Regression for the Greptile finding on PR #666: the supplier branch
  // required a payment row before restoring status/amounts, so reversing a
  // supplier_invoice_cash_payment (which books NO payment row: cash entries
  // are only ever full payments) deleted nothing visible but left the invoice
  // permanently at status='paid' / remaining_amount=0: the same deadlock the
  // customer branch fix closed.
  it('supplier cash-payment reversal restores status without a payment row', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [] }, // supplier_invoice_payments rows → none (cash entry)
      { data: [] }, // transactions on the entry
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } }, // supplier_invoices select
      { data: null }, // supplier_invoices update
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      entry({ source_type: 'supplier_invoice_cash_payment', source_id: 'supplier-invoice-1' }),
    )

    // Kontantmetoden has no attest step, so the invoice was never attested.
    expect(updatePayload('supplier_invoices')).toMatchObject({
      status: 'registered',
      paid_amount: 0,
      remaining_amount: 1000,
      paid_at: null,
      payment_journal_entry_id: null,
    })
  })

  // crm#2165: approved_at is the attest mark (resolveUnsettledStatus). An
  // undone payment puts an invoice nobody attested back in front of attest; it
  // never comes back 'approved'.
  it('a supplier payment storno returns a never attested invoice to registered', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 1000, transaction_id: null }] }, // supplier_invoice_payments rows
      { data: [] }, // transactions on the entry
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31', approved_at: null } }, // supplier_invoices select
      { data: null }, // supplier_invoices update
      { data: null }, // supplier_invoice_payments delete
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry())

    expect(updatePayload('supplier_invoices')).toMatchObject({
      status: 'registered',
      paid_amount: 0,
      remaining_amount: 1000,
    })
  })

  // Regression: the supplier branch selected `total_amount`, a column
  // supplier_invoices has never had (the real one is `total`). PostgREST
  // rejected the whole select, so the restore was skipped while the payment-row
  // delete and the bank-line release still ran: the invoice stayed 'paid' with
  // a stale paid_amount and nothing behind it. Asserted on the projection
  // string because a queued mock happily returns rows for columns that do not
  // exist, which is how the bug survived the earlier tests.
  it('selects supplier_invoices.total, never the non-existent total_amount', async () => {
    const { supabase, calls } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 1000, transaction_id: null }] }, // supplier_invoice_payments rows
      { data: [] }, // transactions on the entry
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } }, // supplier_invoices select
      { data: null }, // supplier_invoices update
      { data: null }, // supplier_invoice_payments delete
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry())

    const projection = calls
      .find((c) => c.table === 'supplier_invoices')
      ?.ops.find((o) => o.method === 'select')?.args[0] as string
    expect(projection).toBe('paid_amount, total, due_date, approved_at, status')
    expect(projection).not.toContain('total_amount')
  })

  // The state-level half of the same regression: with the wrong column the row
  // carries no `total`, so remaining_amount was computed from undefined (NaN)
  // and the AP ledger lost the amount still owed.
  it('recomputes remaining_amount from total on a partial supplier reversal', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 500, transaction_id: null }] }, // supplier_invoice_payments rows
      { data: [] }, // transactions on the entry
      { data: { paid_amount: 1500, total: 2000, due_date: '2099-12-31' } }, // supplier_invoices select
      { data: null }, // supplier_invoices update
      { data: null }, // supplier_invoice_payments delete
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry())

    expect(updatePayload('supplier_invoices')).toMatchObject({
      status: 'partially_paid',
      paid_amount: 1000,
      remaining_amount: 1000,
    })
  })

  // If the supplier invoice cannot be read we do not know the state we are
  // about to overwrite, so nothing destructive may run: deleting the payment
  // row and releasing the bank line would strand the invoice on 'paid' with no
  // payment behind it. Bail out and leave the reversal safely re-runnable.
  it('aborts the whole sync when the supplier invoice read errors', async () => {
    const { supabase, calls, wasDeleted, tablesUpdated } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 1000, transaction_id: 'tx-1' }] }, // supplier_invoice_payments rows
      { data: [{ id: 'tx-1' }] }, // transactions on the entry
      {
        data: null,
        error: { code: '42703', message: 'column supplier_invoices.total_amount does not exist' },
      },
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry())

    expect(calls.map((c) => c.table)).toEqual(['supplier_invoice_payments', 'transactions', 'supplier_invoices'])
    expect(tablesUpdated('supplier_invoices').length).toBe(0)
    expect(wasDeleted('supplier_invoice_payments')).toBe(false)
    expect(tablesUpdated('transactions').length).toBe(0)
  })

  // "No row" is not a read failure: the invoice is genuinely gone, so there is
  // nothing to restore and the orphan payment row plus the bank line still have
  // to be cleaned up.
  it('still cleans up when the supplier invoice row no longer exists (PGRST116)', async () => {
    const { supabase, wasDeleted, tablesUpdated } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 1000, transaction_id: 'tx-3' }] }, // supplier_invoice_payments rows
      { data: [] }, // transactions on the entry
      { data: null, error: { code: 'PGRST116', message: 'no rows returned' } },
      { data: null }, // supplier_invoice_payments delete
      { data: null }, // transactions update by id
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry())

    expect(tablesUpdated('supplier_invoices').length).toBe(0)
    expect(wasDeleted('supplier_invoice_payments')).toBe(true)
    expect(tablesUpdated('transactions').length).toBe(1)
  })
})

// delete_last_voucher removes the entry before the route syncs, and every link
// to it is ON DELETE SET NULL: a lookup by journal_entry_id after the RPC finds
// nothing. The route loads the links first and passes them in; the sync must
// then work from those ids alone.
describe('syncInvoiceStatusFromPaymentEntry with links loaded before the entry was deleted', () => {
  const entry = { id: 'entry-2', source_type: 'supplier_invoice_paid', source_id: 'supplier-invoice-1' } as Pick<
    JournalEntry,
    'id' | 'source_type' | 'source_id'
  >

  it('reverts only this payment, deletes its row by id and never queries by entry id', async () => {
    // Two partial payments (1 500 + 2 250); the second voucher is deleted.
    const { supabase, calls, updatePayload, tablesUpdated } = createRecordingSupabase([
      { data: { paid_amount: 3750, total: 3750, due_date: '2099-12-31' } }, // supplier_invoices select
      { data: null }, // supplier_invoices update
      { data: null }, // supplier_invoice_payments delete
      { data: null }, // transactions update by id
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', entry, {
      paymentRows: [{ id: 'sip-2', amount: 2250, transaction_id: 'tx-2' }],
      transactionIds: [],
    })

    expect(updatePayload('supplier_invoices')).toMatchObject({
      status: 'partially_paid',
      paid_amount: 1500,
      remaining_amount: 2250,
    })
    const deleteCall = calls.find(
      (c) => c.table === 'supplier_invoice_payments' && c.ops.some((o) => o.method === 'delete'),
    )
    expect(deleteCall?.ops.find((o) => o.method === 'in')?.args).toEqual(['id', ['sip-2']])
    expect(tablesUpdated('transactions')[0].ops.find((o) => o.method === 'in')?.args).toEqual(['id', ['tx-2']])
    const byEntryId = calls.some((c) =>
      c.ops.some((o) => o.method === 'eq' && o.args[0] === 'journal_entry_id'),
    )
    expect(byEntryId).toBe(false)
  })
})

// A verifikat whose answer was lost was never counted on the invoice: the
// payments its rows record stand, and its storno takes nothing from them.
describe('syncInvoiceStatusFromPaymentEntry for a verifikat no payment row names', () => {
  const customer = { id: 'entry-1', source_type: 'invoice_paid' as const, source_id: 'invoice-1' }
  const supplier = { id: 'entry-1', source_type: 'supplier_invoice_paid' as const, source_id: 'supplier-invoice-1' }

  it.each([
    ['customer', customer, 'invoices'],
    ['supplier', supplier, 'supplier_invoices'],
  ])('leaves a %s invoice whose rows account for what is paid, and frees the bank row', async (_side, verifikat, table) => {
    const { supabase, tablesUpdated, wasDeleted } = createRecordingSupabase([
      { data: [] }, // no payment row names the entry
      { data: [{ id: 'tx-1' }] }, // the bank row that names it
      { data: { paid_amount: 500, total: 1250, due_date: '2099-12-31' } },
      { data: [{ amount: 200 }, { amount: 300 }] }, // the invoice's payment rows
      { data: [] }, // bank row release
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', verifikat)
    expect(tablesUpdated(table)).toEqual([])
    expect(wasDeleted('invoice_payments')).toBe(false)
    expect(wasDeleted('supplier_invoice_payments')).toBe(false)
    // The row that named the entry, then any a stopped match left on the invoice.
    expect(tablesUpdated('transactions')).toHaveLength(2)
    expect(tablesUpdated('transactions')[0].ops).toContainEqual({ method: 'in', args: ['id', ['tx-1']] })
  })

  // A match that stopped after it claimed the bank row: the storno has taken
  // the verifikat off the row, and only the invoice on it is left.
  it.each([
    ['customer', customer, 'invoice_id'],
    ['supplier', supplier, 'supplier_invoice_id'],
  ])('frees the bank row a stopped %s match left naming the invoice, only while it is unbooked', async (_side, verifikat, column) => {
    const { supabase, tablesUpdated } = createRecordingSupabase([
      { data: [] },
      { data: [] }, // no bank row names the entry any more
      { data: { paid_amount: 0, total: 1250, due_date: '2099-12-31', status: 'registered' } },
      { data: [{ amount: 0 }] },
      { data: null },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', verifikat)
    const [released] = tablesUpdated('transactions')
    expect(released.ops.find((o) => o.method === 'update')?.args[0]).toEqual({ [column]: null })
    expect(released.ops).toEqual(expect.arrayContaining([
      { method: 'eq', args: [column, verifikat.source_id] },
      { method: 'is', args: ['journal_entry_id', null] },
      { method: 'is', args: ['is_business', null] },
    ]))
  })

  it('takes only what the supplier invoice had counted of a payment that stopped after its row', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'sip-2', amount: 300, transaction_id: null }] },
      { data: [] },
      { data: { paid_amount: 500, total: 1250, due_date: '2099-12-31', status: 'partially_paid' } },
      { data: [{ id: 'sip-1', amount: 500, journal_entry: { status: 'posted' } }, { id: 'sip-2', amount: 300, journal_entry: { status: 'reversed' } }] },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', supplier)
    expect(updatePayload('supplier_invoices')).toMatchObject({ status: 'partially_paid', paid_amount: 500, remaining_amount: 750 })
  })

  it('does not reopen a supplier invoice credited since: nothing was ever paid on it', async () => {
    const { supabase, tablesUpdated } = createRecordingSupabase([
      { data: [] },
      { data: [] },
      { data: { paid_amount: 0, total: 1250, due_date: '2099-12-31', status: 'credited' } },
      { data: [] },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', supplier)
    expect(tablesUpdated('supplier_invoices')).toEqual([])
  })

  it.each(['credited', 'reversed'])('a supplier invoice %s after it was paid stays so: only the paid amount goes back', async (status) => {
    const { supabase, updatePayload, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 1250, transaction_id: null }] },
      { data: [] },
      { data: { paid_amount: 1250, total: 1250, due_date: '2099-12-31', status } },
      { data: null },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', supplier)
    expect(updatePayload('supplier_invoices')).toEqual({ paid_amount: 0, paid_at: null, payment_journal_entry_id: null })
    expect(wasDeleted('supplier_invoice_payments')).toBe(true)
  })

  it('drops nothing when the credit was undone while the payment was reversed', async () => {
    const { supabase, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 1250, transaction_id: null }] },
      { data: [] },
      { data: { paid_amount: 1250, total: 1250, due_date: '2099-12-31', status: 'credited' } },
      { data: [{ id: 'sip-1', amount: 1250 }] },
      { data: [] },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', supplier)
    expect(wasDeleted('supplier_invoice_payments')).toBe(false)
  })

  it('reverts only what no payment row accounts for', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [] },
      { data: [] },
      { data: { paid_amount: 900, total: 1250, due_date: '2099-12-31' } },
      { data: [{ amount: 500 }] },
      { data: null },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', customer)
    expect(updatePayload('invoices')).toMatchObject({ status: 'partially_paid', paid_amount: 500, remaining_amount: 750 })
  })

  it("keeps a supplier's credit on its own side of zero", async () => {
    const { supabase, tablesUpdated } = createRecordingSupabase([
      { data: [] },
      { data: [] },
      { data: { paid_amount: -500, total: -1250, due_date: '2099-12-31' } },
      { data: [{ amount: -500 }] },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', supplier)
    expect(tablesUpdated('supplier_invoices')).toEqual([])
  })

  // The payment stopped between its row and paid_amount: its storno is the
  // way out VOUCHER_POSTED_NOT_LINKED names, and the other payments stand.
  it.each([
    ['an invoice', { paid_amount: 500, total: 1250, due_date: '2099-12-31' }, 500, 300, { status: 'partially_paid', paid_amount: 500, remaining_amount: 750 }],
    ['a credit note', { paid_amount: -500, total: -1250, due_date: '2099-12-31', credited_invoice_id: 'inv-0' }, -500, -300, { paid_amount: -500 }],
  ])('takes nothing from the other payments of %s that never counted the row', async (_what, invoice, other, own, expected) => {
    const { supabase, updatePayload, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'ip-2', amount: own, transaction_id: null }] },
      { data: [] },
      { data: invoice },
      { data: [{ id: 'ip-1', amount: other, journal_entry: { status: 'posted' } }, { id: 'ip-2', amount: own, journal_entry: { status: 'reversed' } }] },
      { data: null },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', customer)
    expect(updatePayload('invoices')).toMatchObject(expected)
    expect(wasDeleted('invoice_payments')).toBe(true)
  })

  it('gives the whole payment back beside a row left on a verifikat that no longer stands', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'ip-2', amount: 500, transaction_id: null }] },
      { data: [] },
      { data: { paid_amount: 500, total: 1250, due_date: '2099-12-31' } },
      { data: [{ id: 'ip-1', amount: 300, journal_entry: null }, { id: 'ip-2', amount: 500, journal_entry: { status: 'reversed' } }] },
      { data: null },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', customer)
    expect(updatePayload('invoices')).toMatchObject({ status: 'sent', paid_amount: 0, remaining_amount: 1250 })
  })

  it('changes nothing when the rows that tell what was counted cannot be read', async () => {
    const { supabase, tablesUpdated, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'ip-2', amount: 300, transaction_id: 'tx-1' }] },
      { data: [] },
      { data: { paid_amount: 800, total: 1250, due_date: '2099-12-31' } },
      { data: null, error: { message: 'timeout' } },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', customer)
    expect(tablesUpdated('invoices')).toEqual([])
    expect(wasDeleted('invoice_payments')).toBe(false)
    expect(tablesUpdated('transactions')).toEqual([])
  })

  it.each([
    ['customer', customer, 'invoices'],
    ['supplier', supplier, 'supplier_invoices'],
  ])('changes nothing on a %s invoice whose other payments cannot be read', async (_side, verifikat, table) => {
    const { supabase, tablesUpdated } = createRecordingSupabase([
      { data: [] },
      { data: [{ id: 'tx-1' }] },
      { data: { paid_amount: 500, total: 1250, due_date: '2099-12-31' } },
      { data: null, error: { message: 'timeout' } },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', verifikat)
    expect(tablesUpdated(table)).toEqual([])
    expect(tablesUpdated('transactions')).toEqual([])
  })
})

// An invoice that came from another system brought its paid amount without
// payment rows: a verifikat no row names cannot tell its own share from it.
describe('a verifikat no payment row names, on an invoice that came from another system', () => {
  const customer = { id: 'entry-1', source_type: 'invoice_paid' as const, source_id: 'invoice-1' }
  const supplier = { id: 'entry-1', source_type: 'supplier_invoice_paid' as const, source_id: 'supplier-invoice-1' }
  const migrated = { data: [{ id: 'record-1' }] }

  it.each([
    ['customer', customer, 'invoices'],
    ['supplier', supplier, 'supplier_invoices'],
  ])('leaves the %s invoice as it is and frees the bank row: the migrated paid amount stays', async (_side, verifikat, table) => {
    const { supabase, tablesUpdated, calls } = createRecordingSupabase([
      { data: [] }, // no payment row names the entry
      { data: [{ id: 'tx-1' }] }, // the bank row that names it
      { data: { paid_amount: 400, total: 1250, due_date: '2099-12-31', status: 'partially_paid' } },
      { data: [] }, // the invoice has no payment rows
      migrated,
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', verifikat)
    expect(tablesUpdated(table)).toEqual([])
    expect(tablesUpdated('transactions').length).toBeGreaterThan(0)
    const read = calls.find((c) => c.table === 'migration_source_records')
    expect(read?.ops).toEqual(expect.arrayContaining([
      { method: 'eq', args: ['resource', table === 'invoices' ? 'salesInvoices' : 'supplierInvoices'] },
      { method: 'eq', args: ['target_id', verifikat.source_id] },
    ]))
  })

  it('takes nothing back when the rows explain what is paid, without asking where the invoice came from', async () => {
    const { supabase, tablesUpdated, calls } = createRecordingSupabase([
      { data: [] },
      { data: [] },
      { data: { paid_amount: 500, total: 1250, due_date: '2099-12-31' } },
      { data: [{ amount: 500 }] },
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', customer)
    expect(tablesUpdated('invoices')).toEqual([])
    expect(calls.some((c) => c.table === 'migration_source_records')).toBe(false)
  })

  it.each([
    ['customer', customer, 'faktura F-1001', 'invoice F-1001'],
    ['supplier', supplier, 'leverantörsfaktura F-1001', 'supplier invoice F-1001'],
  ])('refuses the storno before it is posted and names the %s invoice', async (_side, verifikat, sv, en) => {
    const { supabase, tablesUpdated } = createRecordingSupabase([
      { data: [] }, // no payment row names the entry
      { data: [] }, // no bank row names it
      { data: { paid_amount: 400, number: 'F-1001' } },
      { data: [] }, // the invoice has no payment rows
      migrated,
    ])
    await expect(assertPaymentStornoTakesBackItsOwn(supabase, 'co-1', verifikat)).rejects.toMatchObject({
      code: 'PAYMENT_STORNO_UNEXPLAINED_PAID',
      invoiceId: verifikat.source_id,
      message: expect.stringContaining(sv),
      messageEn: expect.stringContaining(en),
    })
    expect(tablesUpdated('invoices')).toEqual([])
    expect(tablesUpdated('supplier_invoices')).toEqual([])
  })

  it('lets the storno through on an invoice made here: its unexplained paid amount is the payment that booked no row', async () => {
    const { supabase } = createRecordingSupabase([
      { data: [] },
      { data: [] },
      { data: { paid_amount: 400, number: 'F-1001' } },
      { data: [] },
      { data: [] }, // not from another system
    ])
    await expect(assertPaymentStornoTakesBackItsOwn(supabase, 'co-1', customer)).resolves.toBeUndefined()
  })

  it('lets the storno through when a payment row names the verifikat: it takes back that row', async () => {
    const { supabase, calls } = createRecordingSupabase([
      { data: [{ id: 'row-1', amount: 300, transaction_id: null }] },
      { data: [] },
    ])
    await expect(assertPaymentStornoTakesBackItsOwn(supabase, 'co-1', customer)).resolves.toBeUndefined()
    expect(calls.some((c) => c.table === 'invoices')).toBe(false)
  })

  it("lets a credit note's refund without a row through: its storno undoes nothing on it", async () => {
    const { supabase, calls } = createRecordingSupabase([
      { data: [] },
      { data: [] },
      { data: { paid_amount: -400, number: 'K-1', credited_invoice_id: 'invoice-0' } },
    ])
    await expect(assertPaymentStornoTakesBackItsOwn(supabase, 'co-1', customer)).resolves.toBeUndefined()
    expect(calls.some((c) => c.table === 'migration_source_records')).toBe(false)
  })

  it('refuses when where the invoice came from cannot be read', async () => {
    const { supabase } = createRecordingSupabase([
      { data: [] },
      { data: [] },
      { data: { paid_amount: 400, number: 'F-1001' } },
      { data: [] },
      { data: null, error: { message: 'timeout' } },
    ])
    await expect(assertPaymentStornoTakesBackItsOwn(supabase, 'co-1', customer)).rejects.toThrow('could not be read')
  })
})

// The storno of a correction of a payment verifikat (lib/composition/
// reversal-hooks.ts) reads the payment rows by the correction's id. Rows that
// stayed on the reversed original mean the payment did not follow, and the
// fallback for a voucher without a row would revert the whole paid amount.
describe('syncInvoiceStatusFromPaymentEntry with requirePaymentRow', () => {
  const correction = { id: 'correction-1', source_type: 'invoice_paid', source_id: 'invoice-1' } as Pick<
    JournalEntry,
    'id' | 'source_type' | 'source_id'
  >

  it('changes nothing when no payment row of the invoice names the entry', async () => {
    const { supabase, calls, tablesUpdated, wasDeleted } = createRecordingSupabase([
      { data: [] }, // invoice_payments by the correction's id
      { data: [] }, // transactions by the correction's id
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', correction, undefined, { requirePaymentRow: true })

    expect(calls.map((c) => c.table)).toEqual(['invoice_payments', 'transactions'])
    expect(tablesUpdated('invoices')).toEqual([])
    expect(wasDeleted('invoice_payments')).toBe(false)
  })

  it('reverts the invoice by the rows that name the entry, as without the option', async () => {
    const { supabase, updatePayload, wasDeleted } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 400, transaction_id: null }] }, // the row that followed the correction
      { data: [] },
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } },
      { data: null }, // invoices update
      { data: null }, // invoice_payments delete
    ])

    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', correction, undefined, { requirePaymentRow: true })

    expect(updatePayload('invoices')).toMatchObject({ status: 'partially_paid', paid_amount: 600, remaining_amount: 400 })
    expect(wasDeleted('invoice_payments')).toBe(true)
  })
})

describe('loadPaymentEntryLinks', () => {
  // The DELETE voucher route reads the links before delete_last_voucher: a
  // customer samlingsverifikat's rows, grouped by invoice, from the one table
  // its source_type names (delete_last_voucher reverts the supplier side).
  it("groups a samlingsverifikat's payment rows by invoice, from its own side's table", async () => {
    const { supabase, calls } = createRecordingSupabase([
      {
        data: [
          { id: 'ip-1', amount: 100, transaction_id: 'tx-1', source: null, invoice_id: 'inv-1' },
          { id: 'ip-2', amount: 50, transaction_id: 'tx-1', source: null, invoice_id: 'inv-2' },
          { id: 'ip-3', amount: 25, transaction_id: 'tx-1', source: null, invoice_id: 'inv-1' },
        ],
      },
      { data: [{ id: 'tx-1' }] },
    ])
    const links = await loadPaymentEntryLinks(supabase, 'co-1', {
      id: 'entry-1',
      source_type: 'invoice_paid',
      source_id: null,
    } as Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>)

    expect(links).toEqual({
      paymentRows: [],
      transactionIds: ['tx-1'],
      batchInvoices: [
        {
          invoiceId: 'inv-1',
          paymentRows: [
            { id: 'ip-1', amount: 100, transaction_id: 'tx-1', source: null },
            { id: 'ip-3', amount: 25, transaction_id: 'tx-1', source: null },
          ],
        },
        { invoiceId: 'inv-2', paymentRows: [{ id: 'ip-2', amount: 50, transaction_id: 'tx-1', source: null }] },
      ],
    })
    expect(calls.map((c) => c.table)).toEqual(['invoice_payments', 'transactions'])
  })

  it('returns null without querying for a non-payment entry', async () => {
    const { supabase } = createQueuedMockSupabase()
    const links = await loadPaymentEntryLinks(supabase as never, 'co-1', {
      id: 'entry-1',
      source_type: 'manual',
      source_id: null,
    } as Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>)
    expect(links).toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it("reads this invoice's payment rows and the bank rows pointing at the entry", async () => {
    const { supabase, calls } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 100, transaction_id: 'tx-1' }] },
      { data: [{ id: 'tx-1' }, { id: 'tx-2' }] },
    ])
    const links = await loadPaymentEntryLinks(supabase, 'co-1', {
      id: 'entry-1',
      source_type: 'invoice_paid',
      source_id: 'invoice-1',
    } as Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>)

    expect(links).toEqual({
      paymentRows: [{ id: 'ip-1', amount: 100, transaction_id: 'tx-1' }],
      transactionIds: ['tx-1', 'tx-2'],
    })
    expect(calls[0].table).toBe('invoice_payments')
    expect(calls[0].ops).toEqual(
      expect.arrayContaining([
        { method: 'eq', args: ['journal_entry_id', 'entry-1'] },
        { method: 'eq', args: ['invoice_id', 'invoice-1'] },
        { method: 'eq', args: ['company_id', 'co-1'] },
      ]),
    )
    expect(calls[1].table).toBe('transactions')
    expect(calls[0].ops).toContainEqual({ method: 'select', args: ['id, amount, transaction_id, source'] })
  })

  it('reads no source column from supplier_invoice_payments, which has none', async () => {
    const { supabase, calls } = createRecordingSupabase([
      { data: [{ id: 'sip-1', amount: 100, transaction_id: null }] },
      { data: [] },
    ])
    const links = await loadPaymentEntryLinks(supabase, 'co-1', {
      id: 'entry-1',
      source_type: 'supplier_invoice_paid',
      source_id: 'supplier-invoice-1',
    } as Pick<JournalEntry, 'id' | 'source_type' | 'source_id'>)

    expect(links?.paymentRows).toEqual([{ id: 'sip-1', amount: 100, transaction_id: null }])
    expect(calls[0].table).toBe('supplier_invoice_payments')
    expect(calls[0].ops).toContainEqual({ method: 'select', args: ['id, amount, transaction_id'] })
  })
})

describe('syncInvoiceStatusFromPaymentEntry: reclaimed ROT/RUT share (rot_rut_reclaim)', () => {
  // 25 000 invoice, 7 500 deduction, Skatteverket refused 2 500 and the
  // reclaim moved it onto the customer; customer paid 17 500 + 2 500. The
  // storno of the 2 500 payment must leave 2 500 open, not 0 (#2397 R1).
  it('keeps the refused share in the remaining after a payment storno', async () => {
    const { supabase, updatePayload } = createRecordingSupabase([
      { data: [{ id: 'ip-1', amount: 2500, transaction_id: null }] }, // invoice_payments rows
      { data: [] }, // transactions on the entry
      {
        data: {
          paid_amount: 20000,
          total: 25000,
          deduction_total: 7500,
          deduction_reclaimed_total: 2500,
          due_date: '2099-12-31',
        },
      }, // invoices select
      { data: null }, // invoices update
      { data: null }, // invoice_payments delete
    ])

    await syncInvoiceStatusFromPaymentEntry(
      supabase,
      'co-1',
      { id: 'entry-1', source_type: 'invoice_paid', source_id: 'invoice-1' } as JournalEntry,
    )

    expect(updatePayload('invoices')).toEqual({
      status: 'partially_paid',
      paid_at: null,
      paid_amount: 17500,
      remaining_amount: 2500,
    })
  })
})

// Review follow-ups on #2688: an unreadable link, an unreadable customer
// invoice or a failed restore must change nothing, so the invoice, payment row
// and bank line stay mutually consistent.
describe('syncInvoiceStatusFromPaymentEntry: failures leave everything untouched', () => {
  const supplierEntry = { id: 'entry-1', source_type: 'supplier_invoice_paid', source_id: 'supplier-invoice-1' } as Pick<
    JournalEntry,
    'id' | 'source_type' | 'source_id'
  >
  const customerEntry = { id: 'entry-1', source_type: 'invoice_paid', source_id: 'invoice-1' } as Pick<
    JournalEntry,
    'id' | 'source_type' | 'source_id'
  >

  it('loadPaymentEntryLinks throws when the payment rows cannot be read', async () => {
    const { supabase } = createRecordingSupabase([{ data: null, error: { code: '57014', message: 'timeout' } }])
    await expect(loadPaymentEntryLinks(supabase, 'co-1', supplierEntry)).rejects.toMatchObject({ code: '57014' })
  })

  it('loadPaymentEntryLinks throws when the bank rows cannot be read', async () => {
    const { supabase } = createRecordingSupabase([
      { data: [] },
      { data: null, error: { code: '57014', message: 'timeout' } },
    ])
    await expect(loadPaymentEntryLinks(supabase, 'co-1', supplierEntry)).rejects.toMatchObject({ code: '57014' })
  })

  it('aborts the sync when its own link load fails', async () => {
    const { supabase, calls, tablesUpdated, wasDeleted } = createRecordingSupabase([
      { data: null, error: { code: '57014', message: 'timeout' } },
    ])
    await expect(syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', supplierEntry)).resolves.toBeUndefined()
    expect(calls.map((c) => c.table)).toEqual(['supplier_invoice_payments'])
    expect(tablesUpdated('supplier_invoices').length).toBe(0)
    expect(wasDeleted('supplier_invoice_payments')).toBe(false)
  })

  it('does not delete or release when the supplier invoice update fails', async () => {
    const { supabase, wasDeleted, tablesUpdated } = createRecordingSupabase([
      { data: { paid_amount: 1000, total: 1000, due_date: '2099-12-31' } }, // supplier_invoices select
      { data: [{ id: 'sip-1', amount: 1000 }] }, // every payment row of the invoice
      { data: null, error: { code: '42501', message: 'permission denied' } }, // supplier_invoices update
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', supplierEntry, {
      paymentRows: [{ id: 'sip-1', amount: 1000, transaction_id: 'tx-1' }],
      transactionIds: [],
    })
    expect(tablesUpdated('supplier_invoices').length).toBe(1)
    expect(wasDeleted('supplier_invoice_payments')).toBe(false)
    expect(tablesUpdated('transactions').length).toBe(0)
  })

  it('does not delete or release when the customer invoice read errors', async () => {
    const { supabase, calls, wasDeleted, tablesUpdated } = createRecordingSupabase([
      { data: null, error: { code: '42703', message: 'column does not exist' } }, // invoices select
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', customerEntry, {
      paymentRows: [{ id: 'ip-1', amount: 500, transaction_id: 'tx-1' }],
      transactionIds: [],
    })
    expect(calls.map((c) => c.table)).toEqual(['invoices'])
    expect(wasDeleted('invoice_payments')).toBe(false)
    expect(tablesUpdated('transactions').length).toBe(0)
  })

  it('does not delete or release when the customer invoice update fails', async () => {
    const { supabase, wasDeleted, tablesUpdated } = createRecordingSupabase([
      { data: { paid_amount: 500, total: 500, due_date: '2099-12-31' } }, // invoices select
      { data: null, error: { code: '42501', message: 'permission denied' } }, // invoices update
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', customerEntry, {
      paymentRows: [{ id: 'ip-1', amount: 500, transaction_id: 'tx-1' }],
      transactionIds: [],
    })
    expect(wasDeleted('invoice_payments')).toBe(false)
    expect(tablesUpdated('transactions').length).toBe(0)
  })

  it('still cleans up when the customer invoice no longer exists (PGRST116)', async () => {
    const { supabase, wasDeleted, tablesUpdated } = createRecordingSupabase([
      { data: null, error: { code: 'PGRST116', message: 'no rows returned' } }, // invoices select
      { data: null }, // invoice_payments delete
      { data: null }, // transactions update by id
    ])
    await syncInvoiceStatusFromPaymentEntry(supabase, 'co-1', customerEntry, {
      paymentRows: [{ id: 'ip-1', amount: 500, transaction_id: 'tx-1' }],
      transactionIds: [],
    })
    expect(tablesUpdated('invoices').length).toBe(0)
    expect(wasDeleted('invoice_payments')).toBe(true)
    expect(tablesUpdated('transactions').length).toBe(1)
  })
})
