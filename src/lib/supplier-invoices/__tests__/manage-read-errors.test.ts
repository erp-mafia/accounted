/**
 * A read that fails for a moment answers { data: null, error } from
 * supabase-js, and taken as "no row" it decided the delete, the undo of a
 * credit and the "inlagd i banken" mark as if there were nothing. Each now
 * stops on the error as a failure, with nothing written.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createTableMockSupabase, makeSupplierInvoice } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { deleteSupplierInvoice, setSupplierInvoiceBankEntered, uncreditSupplierInvoice } from '@/lib/supplier-invoices/manage'

const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }
const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

function ctx(supabase: unknown) {
  return { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log }
}

function credited() {
  return makeSupplierInvoice({
    id: 'inv-1',
    status: 'credited',
    total: 1000,
    remaining_amount: 0,
    due_date: '2099-12-31',
    registration_journal_entry_id: 'je-registration',
    approved_at: null,
    ...({ payments: [] } as object),
  })
}

beforeEach(() => {
  eventBus.clear()
})

describe('a failed read stops the supplier invoice actions', () => {
  it('delete: the invoice unread is UNKNOWN_ERROR, never "not found", and nothing is deleted', async () => {
    const mock = createTableMockSupabase({ supplier_invoices: { data: null, error: TIMEOUT } })

    const outcome = await deleteSupplierInvoice(ctx(mock.supabase), 'inv-1')

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: { code: '57014' } })
    expect(mock.calls.filter((c) => WRITES.has(c.method))).toEqual([])
  })

  it('uncredit: the original unread is SI_UNCREDIT_FAILED, never "not found", and nothing is written', async () => {
    const mock = createTableMockSupabase({ supplier_invoices: { data: null, error: TIMEOUT } })

    const outcome = await uncreditSupplierInvoice(ctx(mock.supabase), 'inv-1')

    expect(outcome).toMatchObject({ ok: false, code: 'SI_UNCREDIT_FAILED' })
    expect(mock.calls.filter((c) => WRITES.has(c.method))).toEqual([])
  })

  it('uncredit: the credit note unread stops the undo; the invoice is not restored beside a standing credit verifikat', async () => {
    const mock = createTableMockSupabase({
      supplier_invoices: [{ data: credited() }, { data: null, error: TIMEOUT }, { data: null }, { data: credited() }],
    })

    const outcome = await uncreditSupplierInvoice(ctx(mock.supabase), 'inv-1')

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: { code: '57014' } })
    expect(mock.calls.filter((c) => WRITES.has(c.method))).toEqual([])
    expect(mock.calls.filter((c) => c.table === 'journal_entries')).toEqual([])
  })

  // Which verifikat stands for the credit (liveEntryOf): unread, or at the end
  // of a longer chain of rättelser than the walk follows, it is not "none".
  it.each([
    ['unread', { data: null, error: TIMEOUT }],
    ['past the end of the walk', Array.from({ length: 12 }, (_, i) => [{ data: { id: `je-${i}`, status: 'reversed' } }, { data: [{ id: `je-${i + 1}` }] }]).flat()],
  ])('uncredit: what stands for the credit %s stops the undo, a proposal stays pending, and nothing is written', async (_case, entries) => {
    const mock = createTableMockSupabase({
      supplier_invoices: [{ data: credited() }, { data: { id: 'credit-1', registration_journal_entry_id: 'je-0' } }],
      journal_entries: entries,
    })

    const outcome = await uncreditSupplierInvoice(ctx(mock.supabase), 'inv-1')

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', returnToPending: true })
    expect(mock.calls.filter((c) => WRITES.has(c.method))).toEqual([])
  })

  it('uncredit dry run: the credit verifikat unread is UNKNOWN_ERROR, not a preview without its storno', async () => {
    const mock = createTableMockSupabase({
      supplier_invoices: [{ data: credited() }, { data: { id: 'credit-1', registration_journal_entry_id: 'je-credit' } }],
      journal_entries: [{ data: { id: 'je-credit', status: 'posted' } }, { data: [] }, { data: null, error: TIMEOUT }],
    })

    const outcome = await uncreditSupplierInvoice(ctx(mock.supabase), 'inv-1', { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: { code: '57014' } })
  })

  it('bank entered: the invoice unread is UNKNOWN_ERROR, never "not found", and nothing is marked', async () => {
    const mock = createTableMockSupabase({ supplier_invoices: { data: null, error: TIMEOUT } })

    const outcome = await setSupplierInvoiceBankEntered(ctx(mock.supabase), 'inv-1', true)

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: { code: '57014' } })
    expect(mock.calls.filter((c) => WRITES.has(c.method))).toEqual([])
  })
})
