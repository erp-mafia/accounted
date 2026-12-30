import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const reverseOrphanedJournalEntryMock = vi.fn()
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({
  reverseOrphanedJournalEntry: (...args: unknown[]) => reverseOrphanedJournalEntryMock(...args),
}))

const removeCopiesOfBookedMock = vi.fn()
vi.mock('@/lib/operations/inbox-copy', () => ({
  removeCopiesOfBooked: (...args: unknown[]) => removeCopiesOfBookedMock(...args),
}))

import {
  claimInboxItemForEntry,
  claimInboxItemOrReverseEntry,
  readBookedInboxItemIds,
  readInboxItemBookingState,
} from '../inbox-item-claim'

const COMPANY = 'company-1'
const USER = 'user-1'

function client() {
  const mock = createQueuedMockSupabase()
  return { ...mock, sb: mock.supabase as unknown as SupabaseClient }
}

beforeEach(() => {
  vi.clearAllMocks()
  reverseOrphanedJournalEntryMock.mockResolvedValue('reversed')
  removeCopiesOfBookedMock.mockResolvedValue(0)
})

describe('claimInboxItemForEntry', () => {
  it('claims an empty pointer only while no supplier invoice holds the item', async () => {
    const { sb, enqueue, findCalls } = client()
    enqueue({ data: [{ id: 'item-1' }] })

    expect(await claimInboxItemForEntry(sb, COMPANY, 'item-1', 'je-1')).toEqual({ status: 'claimed' })
    expect(findCalls('invoice_inbox_items', 'update')).toEqual([[{ created_journal_entry_id: 'je-1' }]])
    expect(findCalls('invoice_inbox_items', 'is')).toEqual([
      ['created_journal_entry_id', null],
      ['created_supplier_invoice_id', null],
    ])
  })

  it.each([
    ['another verifikat', { created_journal_entry_id: 'je-winner', created_supplier_invoice_id: null }],
    ['a supplier invoice', { created_journal_entry_id: null, created_supplier_invoice_id: 'si-1' }],
  ])('answers taken when the compare-and-set matched no row and %s holds the item', async (_holder, item) => {
    const { sb, enqueue, findCalls } = client()
    enqueue({ data: [] })
    enqueue({ data: item })
    expect(await claimInboxItemForEntry(sb, COMPANY, 'item-1', 'je-1')).toEqual({ status: 'taken' })
    // The item is read in the company too, not by id alone.
    expect(findCalls('invoice_inbox_items', 'eq').filter(([column]) => column === 'company_id')).toEqual([
      ['company_id', COMPANY],
      ['company_id', COMPANY],
    ])
  })

  it('a won claim takes the open copies of the item out of the Inkorg; a lost one leaves them', async () => {
    const won = client()
    won.enqueue({ data: [{ id: 'item-1' }] })
    await claimInboxItemForEntry(won.sb, COMPANY, 'item-1', 'je-1')
    expect(removeCopiesOfBookedMock).toHaveBeenCalledWith(won.sb, COMPANY, 'item-1')

    removeCopiesOfBookedMock.mockClear()
    const lost = client()
    lost.enqueue({ data: [] })
    lost.enqueue({ data: { created_journal_entry_id: 'je-winner', created_supplier_invoice_id: null } })
    expect(await claimInboxItemForEntry(lost.sb, COMPANY, 'item-1', 'je-1')).toEqual({ status: 'taken' })
    expect(removeCopiesOfBookedMock).not.toHaveBeenCalled()
  })

  it('answers claimed when the write matched no row but the item names this verifikat', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: [] })
    enqueue({ data: { created_journal_entry_id: 'je-1', created_supplier_invoice_id: null } })
    expect(await claimInboxItemForEntry(sb, COMPANY, 'item-1', 'je-1')).toEqual({ status: 'claimed' })
  })

  it('answers claimed when the write errored after it landed', async () => {
    const { sb, enqueue } = client()
    enqueue({ error: { message: 'connection reset' } })
    enqueue({ data: { created_journal_entry_id: 'je-1', created_supplier_invoice_id: null } })
    expect(await claimInboxItemForEntry(sb, COMPANY, 'item-1', 'je-1')).toEqual({ status: 'claimed' })
  })

  it('is not won when the item names this verifikat without the bank row settled with it', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: [] })
    enqueue({ data: { created_journal_entry_id: 'je-1', matched_transaction_id: null } })
    const claim = await claimInboxItemForEntry(sb, COMPANY, 'item-1', 'je-1', { also: { matched_transaction_id: 'tx-1' } })
    expect(claim.status).toBe('unsettled')
  })

  it('a stale pointer the door may replace holds nothing', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: [] })
    enqueue({ data: { created_journal_entry_id: 'je-reversed', created_supplier_invoice_id: null } })
    expect((await claimInboxItemForEntry(sb, COMPANY, 'item-1', 'je-2', { expected: 'je-reversed' })).status).toBe('unsettled')
  })

  it.each([
    ['the item is free', { data: { created_journal_entry_id: null, created_supplier_invoice_id: null } }],
    ['the item is not found', { data: null }],
    ['the item cannot be read', { error: { message: 'down' } }],
  ])('never answers taken when nobody is known to hold the item: %s', async (_case, answer) => {
    const { sb, enqueue } = client()
    enqueue({ data: [] })
    enqueue(answer)
    expect((await claimInboxItemForEntry(sb, COMPANY, 'item-1', 'je-1')).status).toBe('unsettled')
  })

  it('compares against a stale pointer it was told to replace', async () => {
    const { sb, enqueue, findCalls } = client()
    enqueue({ data: [{ id: 'item-1' }] })
    await claimInboxItemForEntry(sb, COMPANY, 'item-1', 'je-2', { expected: 'je-reversed' })
    expect(findCalls('invoice_inbox_items', 'eq')).toContainEqual(['created_journal_entry_id', 'je-reversed'])
    expect(findCalls('invoice_inbox_items', 'is')).toEqual([['created_supplier_invoice_id', null]])
  })
})

describe('claimInboxItemOrReverseEntry', () => {
  it('reverses nothing when the claim lands', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: [{ id: 'item-1' }] })
    expect(await claimInboxItemOrReverseEntry(sb, COMPANY, USER, 'item-1', 'je-1')).toEqual({ status: 'claimed' })
    expect(reverseOrphanedJournalEntryMock).not.toHaveBeenCalled()
  })

  it('reverses its own verifikat when another booking holds the item', async () => {
    const { sb, enqueue, findCalls } = client()
    enqueue({ data: [] })
    enqueue({ data: { created_journal_entry_id: 'je-winner', created_supplier_invoice_id: null } })
    expect(await claimInboxItemOrReverseEntry(sb, COMPANY, USER, 'item-1', 'je-1')).toEqual({ status: 'taken', entryStands: false })
    expect(reverseOrphanedJournalEntryMock).toHaveBeenCalledWith(sb, COMPANY, USER, 'je-1', expect.any(String))
    // Nothing to release: the row holds someone else's stamp.
    expect(findCalls('invoice_inbox_items', 'update')).toHaveLength(1)
  })

  it('releases a claim that may have landed before reversing, back to the value it replaced', async () => {
    const { sb, enqueue, findCalls } = client()
    enqueue({ error: { message: 'connection reset' } })
    enqueue({ data: { created_journal_entry_id: 'je-old', created_supplier_invoice_id: null } })
    enqueue({ data: null })
    const claim = await claimInboxItemOrReverseEntry(sb, COMPANY, USER, 'item-1', 'je-1', { expected: 'je-old' })
    expect(claim).toMatchObject({ status: 'failed', entryStands: false })
    expect(findCalls('invoice_inbox_items', 'update')[1]).toEqual([{ created_journal_entry_id: 'je-old' }])
    expect(findCalls('invoice_inbox_items', 'eq')).toContainEqual(['created_journal_entry_id', 'je-1'])
    expect(reverseOrphanedJournalEntryMock).toHaveBeenCalledTimes(1)
  })

  // The company was switched in another tab while the approval ran: the write
  // matched no row, nobody held the item, and the one correct verifikat was
  // about to be reversed as a duplicate.
  it('reverses nothing when the write matched no row and nobody holds the item', async () => {
    const { sb, enqueue, findCalls } = client()
    enqueue({ data: [] })
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: null } })
    expect(await claimInboxItemOrReverseEntry(sb, COMPANY, USER, 'item-1', 'je-1')).toMatchObject({ status: 'unsettled', entryStands: true })
    expect(reverseOrphanedJournalEntryMock).not.toHaveBeenCalled()
    expect(findCalls('invoice_inbox_items', 'update')).toHaveLength(1)
  })

  it('reverses nothing when the write errored and the item cannot be read', async () => {
    const { sb, enqueue } = client()
    enqueue({ error: { message: 'connection reset' } })
    enqueue({ error: { message: 'down' } })
    expect(await claimInboxItemOrReverseEntry(sb, COMPANY, USER, 'item-1', 'je-1')).toMatchObject({ status: 'unsettled', entryStands: true })
    expect(reverseOrphanedJournalEntryMock).not.toHaveBeenCalled()
  })

  it('says the verifikat stands when its storno did not go through', async () => {
    reverseOrphanedJournalEntryMock.mockResolvedValue('stands')
    const { sb, enqueue } = client()
    enqueue({ data: [] })
    enqueue({ data: { created_journal_entry_id: 'je-winner', created_supplier_invoice_id: null } })
    expect(await claimInboxItemOrReverseEntry(sb, COMPANY, USER, 'item-1', 'je-1')).toEqual({ status: 'taken', entryStands: true })
  })
})

describe('readInboxItemBookingState', () => {
  it('missing item', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: null })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({ state: 'missing' })
  })

  it('open item with an empty pointer reads no verifikat', async () => {
    const { sb, enqueue, findCalls } = client()
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: null } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({ state: 'open', replaces: null })
    expect(findCalls('journal_entries', 'select')).toEqual([])
  })

  it('an open item carries its extracted underlag for the door\'s own checks', async () => {
    const { sb, enqueue } = client()
    const extracted = { invoice: { currency: 'EUR' }, totals: { total: 100 } }
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: null, extracted_data: extracted } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({ state: 'open', replaces: null, extracted_data: extracted })
  })

  it('an open item carries its own document, the underlag a door that books it links (crm#2018)', async () => {
    const { sb, enqueue, findCalls } = client()
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: null, document_id: 'doc-1' } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({ state: 'open', replaces: null, document_id: 'doc-1' })
    expect(String(findCalls('invoice_inbox_items', 'select')[0]?.[0])).toContain('document_id')
  })

  it('a booked item answers no document to link', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: 'si-1', document_id: 'doc-1' } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({
      state: 'booked',
      journal_entry_id: null,
      supplier_invoice_id: 'si-1',
    })
  })

  it('a supplier invoice books the item', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: 'si-1' } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({
      state: 'booked',
      journal_entry_id: null,
      supplier_invoice_id: 'si-1',
    })
  })

  it('a live verifikat on its document books the item, stamp or not', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: null, document_hold: { journal_entry_id: 'je-held', entry: { status: 'posted' } } } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({
      state: 'booked',
      journal_entry_id: 'je-held',
      supplier_invoice_id: null,
    })
  })

  it('a reversed verifikat on its document does not', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: null, document_hold: { journal_entry_id: 'je-gone', entry: { status: 'reversed' } } } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({ state: 'open', replaces: null })
  })

  it('a stale pointer stays replaceable, unless a live verifikat holds the document', async () => {
    const stale = client()
    stale.enqueue({ data: { created_journal_entry_id: 'je-gone', created_supplier_invoice_id: null } })
    stale.enqueue({ data: { status: 'reversed' } })
    expect(await readInboxItemBookingState(stale.sb, COMPANY, 'item-1')).toEqual({ state: 'open', replaces: 'je-gone' })

    const held = client()
    held.enqueue({ data: { created_journal_entry_id: 'je-gone', created_supplier_invoice_id: null, document_hold: { journal_entry_id: 'je-correction', entry: { status: 'posted' } } } })
    held.enqueue({ data: { status: 'reversed' } })
    expect(await readInboxItemBookingState(held.sb, COMPANY, 'item-1')).toEqual({ state: 'booked', journal_entry_id: 'je-correction', supplier_invoice_id: null })
  })

  it('a posted verifikat books the item', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: { created_journal_entry_id: 'je-1', created_supplier_invoice_id: null } })
    enqueue({ data: { status: 'posted' } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({
      state: 'booked',
      journal_entry_id: 'je-1',
      supplier_invoice_id: null,
    })
  })

  it.each(['reversed', 'cancelled'])('a pointer at a %s verifikat is stale and replaceable', async (status) => {
    const { sb, enqueue } = client()
    enqueue({ data: { created_journal_entry_id: 'je-1', created_supplier_invoice_id: null } })
    enqueue({ data: { status } })
    expect(await readInboxItemBookingState(sb, COMPANY, 'item-1')).toEqual({ state: 'open', replaces: 'je-1' })
  })

  it('a read error is an error, never open', async () => {
    const { sb, enqueue } = client()
    enqueue({ data: { created_journal_entry_id: 'je-1', created_supplier_invoice_id: null } })
    enqueue({ error: { message: 'timeout' } })
    expect((await readInboxItemBookingState(sb, COMPANY, 'item-1')).state).toBe('error')
  })
})

describe('readBookedInboxItemIds: the same reading for a list of items', () => {
  it('answers the booked ones: a supplier invoice, a live pointer or a live verifikat on the document', async () => {
    const { sb, enqueue } = client()
    enqueue({
      data: [
        { id: 'invoice', created_journal_entry_id: null, created_supplier_invoice_id: 'si-1' },
        { id: 'booked', created_journal_entry_id: 'je-1', created_supplier_invoice_id: null },
        { id: 'stale', created_journal_entry_id: 'je-gone', created_supplier_invoice_id: null },
        {
          id: 'held',
          created_journal_entry_id: 'je-gone',
          created_supplier_invoice_id: null,
          document_hold: { journal_entry_id: 'je-correction', entry: { status: 'posted' } },
        },
        { id: 'open', created_journal_entry_id: null, created_supplier_invoice_id: null },
      ],
    })
    enqueue({ data: [{ id: 'je-1', status: 'posted' }, { id: 'je-gone', status: 'reversed' }] })
    expect(await readBookedInboxItemIds(sb, COMPANY, ['invoice', 'booked', 'stale', 'held', 'open', 'missing'])).toEqual(
      new Set(['invoice', 'booked', 'held']),
    )
  })

  it('throws on a failed read of either table', async () => {
    const items = client()
    items.enqueue({ error: { message: 'timeout' } })
    await expect(readBookedInboxItemIds(items.sb, COMPANY, ['item-1'])).rejects.toThrow('timeout')

    const entries = client()
    entries.enqueue({ data: [{ id: 'item-1', created_journal_entry_id: 'je-1', created_supplier_invoice_id: null }] })
    entries.enqueue({ error: { message: 'timeout' } })
    await expect(readBookedInboxItemIds(entries.sb, COMPANY, ['item-1'])).rejects.toThrow('timeout')
  })
})
