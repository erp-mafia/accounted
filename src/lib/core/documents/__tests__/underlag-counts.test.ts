import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { countUnderlagForJournalEntries, UNDERLAG_COUNTS_CHUNK } from '../underlag-counts'

/**
 * The verifikat list now asks for a whole page's counts at once (up to 1,000
 * rows under "Alla"): the reads go out in chunks small enough for the .or()
 * filter, and the chunks merge into one answer. What counts is covered
 * through the counts route (app/api/documents/counts/__tests__).
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('countUnderlagForJournalEntries', () => {
  it('reads in chunks and merges them into one answer', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => uuid(i))
    const { supabase, findCalls } = createTableMockSupabase({
      // One direct attachment per asked entry.
      document_attachments: (chain) => {
        const asked = (chain.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
        return { data: asked.map((id) => ({ id: `doc-${id}`, journal_entry_id: id })) }
      },
      supplier_invoices: { data: [] },
      supplier_invoice_payments: { data: [] },
      // The first asked entry of each chunk is also on a customer invoice.
      invoices: (chain) => {
        const asked = (chain.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
        const range = chain.find((c) => c.method === 'range')?.args[0] as number | undefined
        return { data: range ? [] : [{ id: `inv-${asked[0]}`, journal_entry_id: asked[0] }] }
      },
      invoice_payments: { data: [] },
      // Every tenth asked entry is marked "Inget underlag krävs"; one row for
      // an entry nobody asked about must not leak into the answer.
      journal_entry_no_doc_required: (chain) => {
        const asked = (chain.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
        return {
          data: [
            ...asked.filter((_, i) => i % 10 === 0).map((id) => ({ journal_entry_id: id, reason: 'Bankavgift' })),
            { journal_entry_id: uuid(999), reason: null },
          ],
        }
      },
    })

    const result = await countUnderlagForJournalEntries(supabase as unknown as SupabaseClient, 'company-1', ids)

    const reads = findCalls('document_attachments', 'in').map((args) => (args[1] as string[]).length)
    expect(reads).toEqual([UNDERLAG_COUNTS_CHUNK, UNDERLAG_COUNTS_CHUNK, 20])
    expect(Object.keys(result.counts)).toHaveLength(120)
    expect(result.counts[uuid(119)]).toBe(1)
    expect(Object.keys(result.invoice_references).sort()).toEqual([uuid(0), uuid(50), uuid(100)])
    // Only the asked rows' exemptions, read per chunk with the counts (never
    // the company's whole exemption list).
    expect(findCalls('journal_entry_no_doc_required', 'in').map((args) => (args[1] as string[]).length)).toEqual([
      UNDERLAG_COUNTS_CHUNK,
      UNDERLAG_COUNTS_CHUNK,
      20,
    ])
    expect(Object.keys(result.no_doc_required)).toHaveLength(12)
    expect(result.no_doc_required[uuid(10)]).toBe('Bankavgift')
    expect(result.no_doc_required[uuid(999)]).toBeUndefined()
  })

  it('leaves an empty file out: a verifikat with nothing else has no underlag', async () => {
    const { supabase } = createTableMockSupabase({
      document_attachments: {
        data: [
          { id: 'empty-1', journal_entry_id: uuid(1), file_size_bytes: 0 },
          { id: 'empty-2', journal_entry_id: uuid(2), file_size_bytes: 0 },
          { id: 'receipt', journal_entry_id: uuid(2), file_size_bytes: 1024 },
          { id: 'size-unknown', journal_entry_id: uuid(3), file_size_bytes: null },
        ],
      },
      supplier_invoices: { data: [] },
      supplier_invoice_payments: { data: [] },
      invoices: { data: [] },
      invoice_payments: { data: [] },
      journal_entry_no_doc_required: { data: [] },
    })

    const result = await countUnderlagForJournalEntries(supabase as unknown as SupabaseClient, 'company-1', [uuid(1), uuid(2), uuid(3)])

    expect(result.counts).toEqual({ [uuid(2)]: 1, [uuid(3)]: 1 })
    expect(result.first_document).toEqual({ [uuid(2)]: 'receipt', [uuid(3)]: 'size-unknown' })
  })

  it('leaves a struck link out of the direct attachments it counts', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      document_attachments: { data: [] },
      supplier_invoices: { data: [] },
      supplier_invoice_payments: { data: [] },
      invoices: { data: [] },
      invoice_payments: { data: [] },
      journal_entry_no_doc_required: { data: [] },
    })

    await countUnderlagForJournalEntries(supabase as unknown as SupabaseClient, 'company-1', [uuid(1)])

    expect(findCalls('document_attachments', 'is')).toEqual([['link_struck_at', null]])
  })

  it('reads nothing for no ids', async () => {
    const { supabase, findCalls } = createTableMockSupabase()
    expect(await countUnderlagForJournalEntries(supabase as unknown as SupabaseClient, 'company-1', [])).toEqual({
      counts: {},
      invoice_references: {},
      mileage_references: {},
      no_doc_required: {},
      first_document: {},
    })
    expect(findCalls('document_attachments', 'in')).toEqual([])
  })

  it("counts a milersättning verifikat's booked körjournal trips, apart from its documents", async () => {
    // uuid(1) was booked from two trips; uuid(2) has only a draft trip
    // pointing at it, uuid(3) only another company's trip, and uuid(9),
    // which nobody asked about, must not leak into the answer.
    const { supabase } = createRowsMockSupabase({
      document_attachments: [],
      supplier_invoices: [],
      supplier_invoice_payments: [],
      invoices: [],
      invoice_payments: [],
      journal_entry_no_doc_required: [],
      mileage_trips: [
        { id: 't1', company_id: 'company-1', status: 'booked', journal_entry_id: uuid(1) },
        { id: 't2', company_id: 'company-1', status: 'booked', journal_entry_id: uuid(1) },
        { id: 't3', company_id: 'company-1', status: 'draft', journal_entry_id: uuid(2) },
        { id: 't4', company_id: 'company-2', status: 'booked', journal_entry_id: uuid(3) },
        { id: 't5', company_id: 'company-1', status: 'booked', journal_entry_id: uuid(9) },
      ],
    })

    const result = await countUnderlagForJournalEntries(
      supabase as unknown as SupabaseClient,
      'company-1',
      [uuid(1), uuid(2), uuid(3)],
    )

    expect(result.mileage_references).toEqual({ [uuid(1)]: 2 })
    // A trip is not a document: no paperclip for it.
    expect(result.counts).toEqual({})
    expect(result.first_document).toEqual({})
  })

  it("names each entry's first document: its newest attached file, else a supplier invoice's", async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      // Answered newest first, as the read asks.
      document_attachments: {
        data: [
          { id: 'doc-new', journal_entry_id: uuid(1) },
          { id: 'doc-old', journal_entry_id: uuid(1) },
        ],
      },
      supplier_invoices: {
        data: [
          {
            document_id: 'si-doc',
            registration_journal_entry_id: uuid(2),
            payment_journal_entry_id: uuid(1),
            document: { journal_entry_id: uuid(2) },
          },
        ],
      },
      supplier_invoice_payments: { data: [] },
      invoices: { data: [] },
      invoice_payments: { data: [] },
      journal_entry_no_doc_required: { data: [] },
    })

    const result = await countUnderlagForJournalEntries(supabase as unknown as SupabaseClient, 'company-1', [uuid(1), uuid(2), uuid(3)])

    expect(findCalls('document_attachments', 'order')).toEqual([['created_at', { ascending: false }]])
    expect(result.counts).toEqual({ [uuid(1)]: 3, [uuid(2)]: 1 })
    expect(result.first_document).toEqual({ [uuid(1)]: 'doc-new', [uuid(2)]: 'si-doc' })
  })

  it("counts the registration verifikat's document for a payment of an invoice that has no file of its own", async () => {
    // An invoice registered without its file (document_id NULL), its contract
    // then linked to the registration verifikat from the invoice page; the
    // payment is booked through payment_journal_entry_id (uuid(2)) and a
    // part payment through a supplier_invoice_payments row (uuid(3)).
    const registration = uuid(1)
    const { supabase } = createRowsMockSupabase({
      document_attachments: [
        { id: 'contract', company_id: 'company-1', journal_entry_id: registration, is_current_version: true, link_struck_at: null, created_at: '2026-12-03T08:27:00Z' },
        { id: 'later-page', company_id: 'company-1', journal_entry_id: registration, is_current_version: true, link_struck_at: null, created_at: '2026-12-04T08:00:00Z' },
        // A bank receipt on the payment is not the invoice: it backs no registration.
        { id: 'bank-receipt', company_id: 'company-1', journal_entry_id: uuid(5), is_current_version: true, link_struck_at: null, created_at: '2026-12-03T09:00:00Z' },
      ],
      supplier_invoices: [
        { id: 'si-1', company_id: 'company-1', document_id: null, document: null, registration_journal_entry_id: registration, payment_journal_entry_id: uuid(2) },
        { id: 'si-2', company_id: 'company-1', document_id: null, document: null, registration_journal_entry_id: uuid(4), payment_journal_entry_id: uuid(5) },
      ],
      supplier_invoice_payments: [
        {
          company_id: 'company-1',
          journal_entry_id: uuid(3),
          supplier_invoice: { id: 'si-1', document_id: null, document: null, registration_journal_entry_id: registration },
        },
      ],
      invoices: [],
      invoice_payments: [],
      journal_entry_no_doc_required: [],
    })

    const result = await countUnderlagForJournalEntries(
      supabase as unknown as SupabaseClient,
      'company-1',
      [registration, uuid(2), uuid(3), uuid(4), uuid(5)],
    )

    // The payments hand over the registration's first document, once each.
    expect(result.counts[uuid(2)]).toBe(1)
    expect(result.counts[uuid(3)]).toBe(1)
    expect(result.first_document[uuid(2)]).toBe('contract')
    expect(result.first_document[uuid(3)]).toBe('contract')
    // The registration holds its own two documents.
    expect(result.counts[registration]).toBe(2)
    // A registration with nothing on it stays without underlag, whatever its payment carries.
    expect(result.counts[uuid(4)]).toBeUndefined()
    expect(result.counts[uuid(5)]).toBe(1)
  })

  it('does not hand over a struck or superseded document from the registration verifikat', async () => {
    const registration = uuid(1)
    const { supabase } = createRowsMockSupabase({
      document_attachments: [
        { id: 'struck', company_id: 'company-1', journal_entry_id: registration, is_current_version: true, link_struck_at: '2026-12-05T10:00:00Z', created_at: '2026-12-03T08:27:00Z' },
        { id: 'old-version', company_id: 'company-1', journal_entry_id: registration, is_current_version: false, link_struck_at: null, created_at: '2026-12-02T08:27:00Z' },
      ],
      supplier_invoices: [
        { id: 'si-1', company_id: 'company-1', document_id: null, document: null, registration_journal_entry_id: registration, payment_journal_entry_id: uuid(2) },
      ],
      supplier_invoice_payments: [],
      invoices: [],
      invoice_payments: [],
      journal_entry_no_doc_required: [],
    })

    const result = await countUnderlagForJournalEntries(supabase as unknown as SupabaseClient, 'company-1', [uuid(2)])

    expect(result.counts).toEqual({})
    expect(result.first_document).toEqual({})
  })

  it('throws the first read error', async () => {
    const { supabase } = createTableMockSupabase({
      document_attachments: { data: null, error: { message: 'boom' } },
      supplier_invoices: { data: [] },
      supplier_invoice_payments: { data: [] },
      journal_entry_no_doc_required: { data: [] },
    })
    await expect(
      countUnderlagForJournalEntries(supabase as unknown as SupabaseClient, 'company-1', [uuid(1)]),
    ).rejects.toMatchObject({ message: 'boom' })
  })
})
