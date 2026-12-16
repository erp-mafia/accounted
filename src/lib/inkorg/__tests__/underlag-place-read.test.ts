import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { readDocumentPlaces, uploadAnswerPlace } from '../underlag-place-read'
import type { PlaceLinks } from '../underlag-place'

const LINKS: PlaceLinks = { inkorgV2: true, arkivSection: true }
const COMPANY = 'company-1'

function item(id: string, documentId: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    company_id: COMPANY,
    document_id: documentId,
    resend_email_id: null,
    status: 'received',
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    routed_to_arkiv_at: null,
    created_at: '2026-11-01T10:00:00Z',
    ...overrides,
  }
}

function doc(id: string, journalEntryId: string | null = null) {
  return { id, company_id: COMPANY, file_name: `${id}.pdf`, journal_entry_id: journalEntryId }
}

function entry(id: string, series: string, number: number, status = 'posted') {
  return { id, company_id: COMPANY, voucher_series: series, voucher_number: number, status }
}

function setup() {
  return createRowsMockSupabase({
    invoice_inbox_items: [
      item('item-open', 'doc-open'),
      item('item-booked', 'doc-booked', { created_journal_entry_id: 'je-1' }),
      item('item-routed', 'doc-routed', { routed_to_arkiv_at: '2026-11-02T10:00:00Z' }),
      // Another company's item on the same document id never names this company's document.
      item('item-foreign', 'doc-on-verifikat', { company_id: 'company-2' }),
    ],
    document_attachments: [doc('doc-open'), doc('doc-booked'), doc('doc-routed'), doc('doc-on-verifikat', 'je-2'), doc('doc-draft', 'je-3'), doc('doc-loose')],
    transactions: [],
    journal_entries: [entry('je-1', 'A', 12), entry('je-2', 'B', 3), entry('je-3', 'A', 0, 'draft')],
  })
}

describe('readDocumentPlaces: where each document is now', () => {
  it('reads a document with an inbox item through the item, and one without by its verifikat, else Dokument', async () => {
    const mock = setup()
    const docs = [
      { id: 'doc-open', journal_entry_id: null },
      { id: 'doc-booked', journal_entry_id: null },
      { id: 'doc-routed', journal_entry_id: null },
      { id: 'doc-on-verifikat', journal_entry_id: 'je-2' },
      { id: 'doc-draft', journal_entry_id: 'je-3' },
      { id: 'doc-loose', journal_entry_id: null },
    ]
    const places = await readDocumentPlaces(mock.supabase as never, COMPANY, docs, LINKS)

    expect(Object.fromEntries(places)).toEqual({
      'doc-open': { kind: 'inbox', voucher: null, href: '/inkorg?fokus=item-open' },
      'doc-booked': { kind: 'voucher', voucher: 'A12', href: '/bookkeeping/je-1' },
      'doc-routed': { kind: 'document', voucher: null, href: '/arkiv/dokument/doc-routed' },
      'doc-on-verifikat': { kind: 'voucher', voucher: 'B3', href: '/bookkeeping/je-2' },
      // A draft has no number to name it by: the document is in Dokument.
      'doc-draft': { kind: 'document', voucher: null, href: '/arkiv/dokument/doc-draft' },
      'doc-loose': { kind: 'document', voucher: null, href: '/arkiv/dokument/doc-loose' },
    })
    // Every read filtered on the company.
    for (const table of new Set(mock.tables())) {
      expect(mock.findCalls(table, 'eq').some(([column, value]) => column === 'company_id' && value === COMPANY), table).toBe(true)
    }
  })

  it('links no document in Dokument while the company does not see that section', async () => {
    const places = await readDocumentPlaces(setup().supabase as never, COMPANY, [{ id: 'doc-loose', journal_entry_id: null }], {
      inkorgV2: false,
      arkivSection: false,
    })
    expect(places.get('doc-loose')).toEqual({ kind: 'document', voucher: null, href: null })
  })
})

describe('uploadAnswerPlace: where the upload answer sends the person', () => {
  it('puts a new file in the inbox without reading anything', async () => {
    const mock = setup()
    expect(await uploadAnswerPlace(mock.supabase as never, COMPANY, { inbox_item_id: 'item-new' }, LINKS)).toEqual({
      kind: 'inbox',
      voucher: null,
      href: '/inkorg?fokus=item-new',
    })
    expect(mock.tables()).toEqual([])
  })

  it('sends a file the company had to where the earlier item is now', async () => {
    const answer = { inbox_item_id: 'item-booked', duplicate: true, duplicate_of: { state: 'booked' } }
    expect(await uploadAnswerPlace(setup().supabase as never, COMPANY, answer, LINKS)).toEqual({
      kind: 'voucher',
      voucher: 'A12',
      href: '/bookkeeping/je-1',
    })
  })

  it('answers by the state alone when the earlier item cannot be read, so the upload never fails over it', async () => {
    const mock = setup()
    mock.setTable('invoice_inbox_items', { data: null, error: { message: 'canceling statement due to statement timeout' } })
    const booked = { inbox_item_id: 'item-booked', duplicate: true, duplicate_of: { state: 'booked' } }
    expect(await uploadAnswerPlace(mock.supabase as never, COMPANY, booked, LINKS)).toEqual({ kind: 'booked', voucher: null, href: null })
    const open = { inbox_item_id: 'item-open', duplicate: true, duplicate_of: { state: 'inbox' } }
    expect(await uploadAnswerPlace(mock.supabase as never, COMPANY, open, LINKS)).toEqual({
      kind: 'inbox',
      voucher: null,
      href: '/inkorg?fokus=item-open',
    })
  })
})
