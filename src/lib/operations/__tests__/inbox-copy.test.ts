/**
 * A copy of a purchase booked already leaves the Inkorg as it is read
 * (lib/operations/inbox-copy.ts): on a number or a mail subject, never on the
 * same supplier, price and day alone, never for a half of the item's own mail,
 * and only for an item still waiting. The removal is the Inkorg's own, done as
 * the system.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/documents/inbox-item-actions', () => ({
  deleteInboxItem: vi.fn(),
  resolveInboxBookedState: vi.fn(),
}))
vi.mock('@/lib/inkorg/pairs-read', () => ({ readArrivalIds: vi.fn() }))
vi.mock('@/lib/bookkeeping/actor-context-node', () => ({
  runWithActor: vi.fn((_actor: unknown, fn: () => Promise<unknown>) => fn()),
}))
vi.mock('@/lib/env/inflow-sorter-switch', () => ({ isInflowSorterEnabled: vi.fn() }))

import { deleteInboxItem, resolveInboxBookedState } from '@/lib/documents/inbox-item-actions'
import { readArrivalIds } from '@/lib/inkorg/pairs-read'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { removeCopiesOfBooked, removeCopyOfBookedPurchase, INBOX_COPY_ACTOR_LABEL } from '../inbox-copy'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const NEW = '10000000-0000-4000-8000-000000000001'
const OLD = '10000000-0000-4000-8000-000000000002'
const USER = '60000000-0000-4000-8000-000000000001'

type Row = Record<string, unknown>

/** An invented café receipt, read off the mail text, as the connected mailbox filed it in December. */
function row(id: string, overrides: Row = {}, reading: Row = {}): Row {
  return {
    id,
    user_id: USER,
    status: 'received',
    created_at: id === OLD ? '2026-10-26T18:15:00.000Z' : '2026-12-21T15:16:00.000Z',
    document_id: `doc-${id}`,
    kind_hint: null,
    email_subject: id === OLD ? 'Fwd: Receipt from Example Cafe #TRE6' : 'Receipt from Example Cafe #TRE6',
    resend_email_id: `mail-${id}`,
    extracted_data: {
      documentKind: 'receipt',
      supplier: { name: 'Example Cafe' },
      invoice: { invoiceNumber: null, invoiceDate: '2026-10-05', currency: 'USD' },
      totals: { total: 60.82 },
      ...reading,
    },
    routed_to_arkiv_at: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    document_hold: null,
    ...overrides,
  }
}

function setup(item: Row, candidates: Row[]) {
  const mock = createTableMockSupabase()
  mock.setTable('invoice_inbox_items', [{ data: item, error: null }, { data: candidates, error: null }])
  return { supabase: mock.supabase as unknown as SupabaseClient, mock }
}

const log = { warn: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(resolveInboxBookedState).mockResolvedValue(new Map())
  vi.mocked(readArrivalIds).mockResolvedValue(new Map([[NEW, ['arrival-new']], [OLD, ['arrival-old']]]))
  vi.mocked(deleteInboxItem).mockResolvedValue({ ok: true, data: { id: NEW, deleted: true } })
  vi.mocked(isInflowSorterEnabled).mockReturnValue(true)
})

describe('removeCopyOfBookedPurchase', () => {
  it('takes out a copy of a booked receipt by its mail subject, as the system', async () => {
    const { supabase, mock } = setup(row(NEW), [row(OLD, { created_journal_entry_id: 'je-1' })])
    const removed = await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)
    expect(removed).toEqual({ copyOf: OLD, basis: 'subject' })
    expect(runWithActor).toHaveBeenCalledWith({ type: 'system', label: INBOX_COPY_ACTOR_LABEL }, expect.any(Function))
    // The decision row says why, so Senast borttagna can tell a copy from a person's removal.
    expect(deleteInboxItem).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY, userId: USER }), NEW, {
      because: { id: 'copy_of_booked', result: 'pass', detail: 'subject' },
    })
    // The candidates are read by company and by the copy's own total, never across companies.
    const filters = mock.findCalls('invoice_inbox_items', 'eq')
    expect(filters).toContainEqual(['extracted_data->totals->>total', '60.82'])
    expect(filters.filter((args) => args[0] === 'company_id')).toEqual([['company_id', COMPANY], ['company_id', COMPANY]])
  })

  it('counts a receipt matched to a booked bank row as booked', async () => {
    const { supabase } = setup(row(NEW), [row(OLD, { matched_transaction_id: 'tx-1' })])
    vi.mocked(resolveInboxBookedState).mockResolvedValue(new Map([[OLD, { journalEntryId: 'je-1', underlag: 'anchored' }]]) as never)
    expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toEqual({ copyOf: OLD, basis: 'subject' })
  })

  it('leaves a copy of a purchase still open: the list says it, a person decides', async () => {
    const { supabase } = setup(row(NEW), [row(OLD)])
    expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('never acts on the same supplier, price and day alone', async () => {
    const { supabase } = setup(row(NEW, { email_subject: null }), [row(OLD, { email_subject: null, created_journal_entry_id: 'je-1' })])
    expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('never acts on the same OCR alone: a supplier can print one on every invoice', async () => {
    const invoice = { documentKind: 'supplier_invoice', invoice: { invoiceNumber: null, paymentReference: '5551234567', invoiceDate: '2026-10-05', currency: 'SEK' } }
    const { supabase } = setup(row(NEW, { email_subject: null }, invoice), [row(OLD, { email_subject: null, created_journal_entry_id: 'je-1' }, invoice)])
    expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('never takes out a file of the same mail on its subject: every file of a mail has it', async () => {
    const { supabase } = setup(row(NEW), [row(OLD, { created_journal_entry_id: 'je-1' })])
    vi.mocked(readArrivalIds).mockResolvedValue(new Map([[NEW, ['arrival-1']], [OLD, ['arrival-1']]]))
    expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('never takes out an invoice whose receipt from the same mail is booked: it is added to that booking', async () => {
    const invoice = { documentKind: 'supplier_invoice', invoice: { invoiceNumber: 'INV-0005', invoiceDate: '2026-10-05', currency: 'USD' } }
    const receipt = { documentKind: 'receipt', invoice: { invoiceNumber: 'INV-0005', invoiceDate: '2026-10-05', currency: 'USD' } }
    const { supabase } = setup(row(NEW, {}, invoice), [row(OLD, { created_journal_entry_id: 'je-1' }, receipt)])
    vi.mocked(readArrivalIds).mockResolvedValue(new Map([[NEW, ['arrival-1']], [OLD, ['arrival-1']]]))
    expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toBeNull()
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('takes out a file of the same mail with the booked one\'s supplier and number when the two are no invoice and receipt', async () => {
    // The booked file was read before readings said what kind of document it was: it reads as an invoice too.
    const invoice = { documentKind: 'supplier_invoice', invoice: { invoiceNumber: 'INV-0005', invoiceDate: '2026-10-05', dueDate: '2026-10-05', currency: 'USD' } }
    const unkinded = { documentKind: undefined, invoice: { invoiceNumber: 'INV-0005', invoiceDate: '2026-10-05', dueDate: '2026-10-05', currency: 'USD' } }
    const { supabase } = setup(row(NEW, {}, invoice), [row(OLD, { created_journal_entry_id: 'je-1' }, unkinded)])
    vi.mocked(readArrivalIds).mockResolvedValue(new Map([[NEW, ['arrival-1']], [OLD, ['arrival-1']]]))
    expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toEqual({ copyOf: OLD, basis: 'number' })
    expect(deleteInboxItem).toHaveBeenCalledWith(expect.anything(), NEW, { because: { id: 'copy_of_booked', result: 'pass', detail: 'number' } })
  })

  it('leaves an item that is booked, matched or taken by Arkiv already', async () => {
    for (const taken of [{ created_journal_entry_id: 'je-2' }, { matched_transaction_id: 'tx-2' }, { routed_to_arkiv_at: '2026-12-21T16:00:00.000Z' }]) {
      const { supabase } = setup(row(NEW, taken), [row(OLD, { created_journal_entry_id: 'je-1' })])
      expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toBeNull()
    }
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('keeps the item and says why when the removal is refused or the read fails', async () => {
    vi.mocked(deleteInboxItem).mockResolvedValue({ ok: false, code: 'INBOX_ITEM_DELETE_BOOKED' } as never)
    const { supabase } = setup(row(NEW), [row(OLD, { created_journal_entry_id: 'je-1' })])
    expect(await removeCopyOfBookedPurchase(supabase, COMPANY, NEW, log)).toBeNull()
    expect(log.warn).toHaveBeenCalledWith('inbox copy not removed', { inboxItemId: NEW, code: 'INBOX_ITEM_DELETE_BOOKED' })

    const failing = createTableMockSupabase()
    failing.setTable('invoice_inbox_items', { data: null, error: { message: 'boom' } })
    expect(await removeCopyOfBookedPurchase(failing.supabase as unknown as SupabaseClient, COMPANY, NEW, log)).toBeNull()
  })
})

describe('removeCopiesOfBooked', () => {
  /** The booked item, the open items of its total, then each copy's own read and its candidates (removeCopyOfBookedPurchase). */
  function booking(booked: Row, open: Row[], ...perCopy: Array<[Row, Row[]]>) {
    const mock = createTableMockSupabase()
    mock.setTable('invoice_inbox_items', [
      { data: booked, error: null },
      { data: open, error: null },
      ...perCopy.flatMap(([item, candidates]) => [{ data: item, error: null }, { data: candidates, error: null }]),
    ])
    return { supabase: mock.supabase as unknown as SupabaseClient, mock }
  }

  it('takes out the open copy read before its twin was booked, the moment the twin is booked', async () => {
    const booked = row(OLD, { created_journal_entry_id: 'je-1' })
    const { supabase, mock } = booking(booked, [row(NEW)], [row(NEW), [booked]])
    expect(await removeCopiesOfBooked(supabase, COMPANY, OLD, log)).toBe(1)
    expect(deleteInboxItem).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY }), NEW, {
      because: { id: 'copy_of_booked', result: 'pass', detail: 'subject' },
    })
    // Only the company's open items of the booked one's total are read.
    const filters = mock.findCalls('invoice_inbox_items', 'eq')
    expect(filters).toContainEqual(['extracted_data->totals->>total', '60.82'])
    expect(filters.filter((args) => args[0] === 'company_id').every((args) => args[1] === COMPANY)).toBe(true)
    expect(mock.findCalls('invoice_inbox_items', 'is')).toEqual(
      expect.arrayContaining([['routed_to_arkiv_at', null], ['created_supplier_invoice_id', null], ['created_journal_entry_id', null], ['matched_transaction_id', null]]),
    )
  })

  it('leaves an item a person put back or marked Klar', async () => {
    for (const placed of [{ sort_reason: 'person_returned' }, { handled_at: '2026-12-22T09:00:00.000Z' }]) {
      const { supabase } = booking(row(OLD, { created_journal_entry_id: 'je-1' }), [row(NEW, placed)])
      expect(await removeCopiesOfBooked(supabase, COMPANY, OLD, log)).toBe(0)
    }
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('never acts on the same supplier, price and day alone', async () => {
    const { supabase } = booking(row(OLD, { email_subject: null, created_journal_entry_id: 'je-1' }), [row(NEW, { email_subject: null })])
    expect(await removeCopiesOfBooked(supabase, COMPANY, OLD, log)).toBe(0)
    expect(deleteInboxItem).not.toHaveBeenCalled()
  })

  it('reads nothing while the inflow sorter is off for the company', async () => {
    vi.mocked(isInflowSorterEnabled).mockReturnValue(false)
    const { supabase, mock } = booking(row(OLD, { created_journal_entry_id: 'je-1' }), [row(NEW)])
    expect(await removeCopiesOfBooked(supabase, COMPANY, OLD, log)).toBe(0)
    expect(mock.findCalls('invoice_inbox_items', 'select')).toEqual([])
  })

  it('never throws: a failed read leaves every item and says why', async () => {
    const failing = createTableMockSupabase()
    failing.setTable('invoice_inbox_items', { data: null, error: { message: 'boom' } })
    expect(await removeCopiesOfBooked(failing.supabase as unknown as SupabaseClient, COMPANY, OLD, log)).toBe(0)
    expect(log.warn).toHaveBeenCalledWith('inbox copies of a booking not checked', { bookedItemId: OLD, reason: 'boom' })
  })
})
