import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { ReleasedEntries } from '@/lib/inkorg/same-file'
import { referencePattern } from '@/lib/invariants/reference-number'

import { readPurchaseOnEntry } from '../inbox-purchase-on-entry'

const releasedEntries = vi.fn<ReleasedEntries>()

const item = {
  document_id: 'doc-inbox',
  kind_hint: null,
  extracted_data: {
    documentKind: 'receipt',
    supplier: { name: 'Nordljus (Exempel Teknik AB)' },
    invoice: { invoiceNumber: 'QWE12RTY-0815', invoiceDate: '2026-11-25', currency: 'SEK' },
    totals: { total: 486.25, subtotal: 389, vatAmount: 97.25 },
  },
}
const row = {
  id: 'je-1',
  voucher_series: 'A',
  voucher_number: 205,
  entry_date: '2026-11-27',
  description: 'NORDLJUS (Kort AMQ5M)',
  status: 'posted',
  source_type: 'manual',
}
const lines = [
  { id: 'l1', journal_entry_id: 'je-1', account_number: '6540', debit_amount: 389, credit_amount: 0, line_description: null },
  { id: 'l2', journal_entry_id: 'je-1', account_number: '2641', debit_amount: 97.25, credit_amount: 0, line_description: null },
  { id: 'l3', journal_entry_id: 'je-1', account_number: '1931', debit_amount: 0, credit_amount: 486.25, line_description: null },
]

type Tables = NonNullable<Parameters<typeof createTableMockSupabase>[0]>
/** The books: only the search by total finds the verifikat, and the period lock is read after. */
function books(over: Tables = {}, locked = false) {
  return createTableMockSupabase({
    journal_entries: (calls) => {
      if (calls.some((c) => c.method === 'select' && String(c.args[0]).includes('fiscal_period'))) {
        return { data: [{ id: 'je-1', fiscal_period: { is_closed: locked, locked_at: null } }] }
      }
      return { data: calls.some((c) => c.method === 'eq' && c.args[0] === 'line_match.credit_amount') ? [row] : [] }
    },
    journal_entry_lines: { data: lines },
    document_attachments: { data: [] },
    ...over,
  })
}
const read = ({ supabase }: ReturnType<typeof createTableMockSupabase>, what: typeof item = item) =>
  readPurchaseOnEntry(supabase as unknown as SupabaseClient, 'company-1', what, releasedEntries)

describe('readPurchaseOnEntry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    releasedEntries.mockResolvedValue(new Set())
  })

  it('names the verifikat, searched by number and by total in the company, in the days around the document', async () => {
    const db = books()
    expect(await read(db)).toEqual({
      journal_entry_id: 'je-1',
      voucher: 'A205',
      date: '2026-11-27',
      basis: 'seller_amount',
      text: 'NORDLJUS (Kort AMQ5M)',
      amount_agrees: true,
      has_underlag: false,
      attach: 'ok',
    })

    // The comparison's own pattern, so a number typed in groups is found as well.
    const pattern = referencePattern('QWE12RTY-0815')
    expect(db.findCalls('journal_entries', 'filter')).toEqual([
      ['description', 'imatch', pattern],
      ['line_match.line_description', 'imatch', pattern],
    ])
    const eq = db.findCalls('journal_entries', 'eq')
    expect(eq).toContainEqual(['line_match.credit_amount', 486.25])
    // Three searches and the lock read, each the company's own; the searches only of posted verifikat.
    expect(eq.filter(([column]) => column === 'company_id')).toEqual(Array(4).fill(['company_id', 'company-1']))
    expect(eq.filter(([column]) => column === 'status')).toEqual(Array(3).fill(['status', 'posted']))
    expect(db.findCalls('journal_entries', 'gte')).toContainEqual(['entry_date', '2026-11-18'])
    expect(db.findCalls('journal_entries', 'lte')).toContainEqual(['entry_date', '2026-12-02'])
    expect(db.findCalls('document_attachments', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(db.findCalls('document_attachments', 'is')).toContainEqual(['link_struck_at', null])
  })

  it("judges the verifikat's underlag by its inbox item's reading when the document has none", async () => {
    const document_attachments = { data: [{ id: 'doc-1', journal_entry_id: 'je-1', number: null, date: null }] }
    const nextDay = { data: [{ id: 'i-1', document_id: 'doc-1', number: 'QWE12RTY-0816', date: '2026-11-26' }] }
    expect(await read(books({ document_attachments, invoice_inbox_items: nextDay }))).toBeNull()
    expect(await read(books({ document_attachments, invoice_inbox_items: { data: [] } }))).toMatchObject({ voucher: 'A205', has_underlag: true })
  })

  it('says when the period is locked', async () => {
    expect(await read(books({}, true))).toMatchObject({ attach: 'locked' })
  })

  it('says when a reversed verifikat keeps the document, which a link never moves', async () => {
    const document_attachments = (calls: Array<{ method: string }>) =>
      calls.some((c) => c.method === 'maybeSingle') ? { data: { journal_entry_id: 'je-reversed' } } : { data: [] }
    expect(await read(books({ document_attachments }))).toMatchObject({ voucher: 'A205', attach: 'held' })
  })

  it('passes over a verifikat whose supplier invoice released its underlag with a credit', async () => {
    releasedEntries.mockResolvedValue(new Set(['je-1']))
    expect(await read(books())).toBeNull()
    expect(releasedEntries).toHaveBeenCalledWith(expect.anything(), 'company-1', ['je-1'])
  })

  it('reads nothing for a document that is no purchase', async () => {
    const db = books()
    expect(await read(db, { ...item, extracted_data: { ...item.extracted_data, documentKind: 'other' } })).toBeNull()
    expect(db.findCalls('journal_entries', 'select')).toEqual([])
  })

  it('throws on a failed read, so no answer is never taken for not booked', async () => {
    await expect(read(books({ journal_entries: { data: null, error: { message: 'timeout' } } }))).rejects.toThrow()
    // Nor an unread period for an open one, which would offer to add the document there.
    const periodFails = (calls: Array<{ method: string; args: unknown[] }>) =>
      calls.some((c) => c.method === 'select' && String(c.args[0]).includes('fiscal_period')) ? { data: null, error: { message: 'timeout' } } : { data: [row] }
    await expect(read(books({ journal_entries: periodFails }))).rejects.toThrow('timeout')
  })
})
