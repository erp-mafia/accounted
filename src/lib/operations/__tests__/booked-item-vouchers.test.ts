/** Which verifikat a booked inbox item is on, as a list names it (lib/operations/booked-item-vouchers.ts). */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { placesOfBookedItems, vouchersOfCopies } from '../booked-item-vouchers'
import { database, paymentLines, purchaseLines, verifikat, type Row } from './booked-tables'

const log = { warn: vi.fn() }
beforeEach(() => vi.clearAllMocks())

const REGISTRATION = verifikat('je-reg', 10, purchaseLines(1250, '2440'))
const PAYMENT = verifikat('je-pay', 11, paymentLines(1250))

/** The verifikat each item is on, by id. */
const on = (places: Awaited<ReturnType<typeof placesOfBookedItems>>) => [...places].map(([id, place]) => [id, place.entries.map((entry) => entry.id)])

describe('placesOfBookedItems', () => {
  it('puts the purchase first: the registration before the payment, posted ones only', async () => {
    const { supabase } = database({
      supplier_invoices: [{ id: 'si-1', status: 'paid', registration_journal_entry_id: 'je-reg', payment_journal_entry_id: 'je-pay' }],
      journal_entries: [PAYMENT, REGISTRATION, verifikat('je-reversed', 9, purchaseLines(1250), { status: 'reversed' })],
    })
    const places = await placesOfBookedItems(supabase, 'co-1', [
      { id: 'invoice', created_supplier_invoice_id: 'si-1', matched_transaction_journal_entry_id: 'je-pay' },
      { id: 'undone', created_journal_entry_id: 'je-reversed' },
    ])
    expect(on(places)).toEqual([['invoice', ['je-reg', 'je-pay']], ['undone', []]])
  })

  it('reads the verifikat its payments are linked to, and whether the supplier invoice is paid', async () => {
    const invoice = (id: string, status: string, payments: Row[] | null) => ({ id, status, registration_journal_entry_id: null, payment_journal_entry_id: null, payments })
    const { supabase } = database({
      supplier_invoices: [
        invoice('si-1', 'paid', [{ journal_entry_id: null }, { journal_entry_id: 'je-reg' }, { journal_entry_id: 'je-pay' }]),
        invoice('si-2', 'partially_paid', []),
        invoice('si-3', 'paid', null),
      ],
      journal_entries: [PAYMENT, REGISTRATION],
    })
    const places = await placesOfBookedItems(supabase, 'co-1', ['si-1', 'si-2', 'si-3'].map((id) => ({ id, created_supplier_invoice_id: id })))
    expect(on(places)).toEqual([['si-1', ['je-reg', 'je-pay']], ['si-2', []], ['si-3', []]])
    expect([...places.values()].map((place) => place.invoicePaid)).toEqual([true, false, true])
  })

  it('follows the bank row to the verifikat that books it now, only when none of its own is posted', async () => {
    const { supabase } = database({
      journal_entries: [REGISTRATION, verifikat('je-reversed', 9, purchaseLines(1250), { status: 'reversed' }), verifikat('je-again', 12, purchaseLines(1250))],
      transactions: [{ id: 'tx-1', journal_entry_id: 'je-again' }, { id: 'tx-2', journal_entry_id: null }],
      transaction_voucher_links: [],
    })
    const places = await placesOfBookedItems(supabase, 'co-1', [
      { id: 'again', created_journal_entry_id: 'je-reversed', matched_transaction_id: 'tx-1' },
      { id: 'undone', document_journal_entry_id: 'je-reversed', matched_transaction_id: 'tx-2' },
      { id: 'booked', created_journal_entry_id: 'je-reg', matched_transaction_id: 'tx-1' },
    ])
    expect(on(places)).toEqual([['again', ['je-again']], ['undone', []], ['booked', ['je-reg']]])
  })

  it('reads a long list in slices a gateway takes, and names every item', async () => {
    const many = Array.from({ length: ID_READ_CHUNK * 2 + 1 }, (_, i) => i)
    const db = database({
      supplier_invoices: many.map((i) => ({ id: `si-${i}`, status: 'registered', registration_journal_entry_id: `je-${i}`, payment_journal_entry_id: null })),
      journal_entries: many.map((i) => verifikat(`je-${i}`, i + 1, purchaseLines(1250, '2440'))),
    })
    const places = await placesOfBookedItems(db.supabase, 'co-1', many.map((i) => ({ id: `item-${i}`, created_supplier_invoice_id: `si-${i}` })))
    expect(on(places)).toEqual(many.map((i) => [`item-${i}`, [`je-${i}`]]))
    for (const table of ['supplier_invoices', 'journal_entries']) {
      expect(db.findCalls(table, 'in').map(([, ids]) => (ids as string[]).length)).toEqual([ID_READ_CHUNK, ID_READ_CHUNK, 1])
    }
  })

  it('leaves out an item whose supplier invoice is credited', async () => {
    const { supabase } = database({
      supplier_invoices: [{ id: 'si-1', status: 'credited', registration_journal_entry_id: 'je-reg', payment_journal_entry_id: null }],
      journal_entries: [REGISTRATION],
    })
    expect((await placesOfBookedItems(supabase, 'co-1', [{ id: 'invoice', created_supplier_invoice_id: 'si-1' }])).has('invoice')).toBe(false)
  })
})

describe('vouchersOfCopies', () => {
  const items = [{ id: 'old', created_journal_entry_id: 'je-reg' }, { id: 'new' }]
  const none = { invoices: new Map(), purchases: new Map() }

  it('gives the number of the verifikat each copy is booked on, by the booked item', async () => {
    const { supabase } = database({ journal_entries: [REGISTRATION] })
    const byPurchase = { ...none, purchases: new Map([['new', { item_id: 'old', booked: true, basis: 'number' as const }]]) }
    expect([...(await vouchersOfCopies(supabase, 'co-1', items, byPurchase, log))]).toEqual([['old', 'A10']])
    const byInvoice = { ...none, invoices: new Map([['new', { item_ids: ['old'], handled_item_id: 'old' }]]) }
    expect([...(await vouchersOfCopies(supabase, 'co-1', items, byInvoice, log))]).toEqual([['old', 'A10']])
  })

  it('reads nothing for a list with no copy of a booked purchase', async () => {
    const db = database({ journal_entries: [REGISTRATION] })
    const open = { invoices: new Map([['new', { item_ids: ['old'], handled_item_id: null }]]), purchases: new Map([['new', { item_id: 'old', booked: false, basis: 'number' as const }]]) }
    expect((await vouchersOfCopies(db.supabase, 'co-1', items, open, log)).size).toBe(0)
    expect(db.tables()).toEqual([])
  })

  it('leaves the list without numbers when they cannot be read', async () => {
    const db = database({})
    db.setTable('journal_entries', { data: null, error: { message: 'boom' } })
    const copies = { ...none, purchases: new Map([['new', { item_id: 'old', booked: true, basis: 'number' as const }]]) }
    expect((await vouchersOfCopies(db.supabase, 'co-1', items, copies, log)).size).toBe(0)
    expect(log.warn).toHaveBeenCalled()
  })
})
