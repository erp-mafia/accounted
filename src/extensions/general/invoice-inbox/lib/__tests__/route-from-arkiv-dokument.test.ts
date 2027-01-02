/**
 * Arkiv's routing to Dokument, pinned for the inflow sorter's move: which open
 * items leave Underlag for Dokument when Arkiv types a document as a record
 * (routeClassifiedDocument) and in the nightly catch-up (routeStaleQueueItems).
 * The rule is the sorter's (lib/intake/sorter.ts leavesForDokument): the
 * Dokument section open, no bill seen by the inbox reader, and a person's own
 * upload or a declared kind moved only by a person's type. The outcomes, the section gate and
 * the voucher branch (the 24 h new-work rule) stay as they were, with the
 * inflow_sorter switch off and on: the routing never reads it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/suppliers/match-supplier', () => ({
  matchSupplierId: vi.fn().mockResolvedValue(null),
  supplierIdentityFrom: () => ({ orgNumber: null, vatNumber: null, name: null }),
}))
vi.mock('@/lib/operations/inbox-bank-match', () => ({ proposeBankMatchForInboxItem: vi.fn() }))

import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { routeClassifiedDocument, routeStaleQueueItems } from '../route-from-arkiv'

const mock = createQueuedMockSupabase()
const { enqueue, reset, findCall, findCalls } = mock
const supabase = mock.supabase as unknown as SupabaseClient

const free = { routed_to_arkiv_at: null, created_supplier_invoice_id: null, created_journal_entry_id: null, matched_transaction_id: null }

/** One item per case the rule tells apart, all on the same document. */
const ITEMS = [
  // Read as nothing to book: leaves.
  { id: 'letter', source: 'email', channel_context: null, extracted_data: { documentKind: 'other' }, ...free },
  // A bill the inbox reader saw: stays.
  { id: 'receipt', source: 'email', channel_context: null, extracted_data: { documentKind: 'receipt', totals: { total: 129 } }, ...free },
  { id: 'authority-bill', source: 'email', channel_context: null, extracted_data: { documentKind: 'government_letter', totals: { total: 86 } }, ...free },
  { id: 'own-sale', source: 'email', channel_context: null, extracted_data: { documentKind: 'other', sellerIsOwnCompany: true, totals: { total: 500 } }, ...free },
  // Not read on the item: the document's reading answers, and with none it leaves.
  { id: 'unread', source: 'email', channel_context: null, extracted_data: null, ...free },
  // The sender declared the kind (+lev, +ver, a mailbox's invoice): only a person's type moves it, read or not.
  { id: 'declared', source: 'email', channel_context: null, kind_hint: 'supplier_invoice', extracted_data: { documentKind: null, totals: { total: null } }, ...free },
  { id: 'declared-unread', source: 'email', channel_context: null, kind_hint: 'receipt', extracted_data: null, ...free },
  // Queued by Arkiv as the type it first gave: no one declared that, so its later type moves the item.
  { id: 'arkiv-queued', source: 'upload', channel_context: { intake_source: 'partner_api' }, kind_hint: 'supplier_invoice', extracted_data: null, ...free },
  // A person's own upload: only a person's type moves it.
  { id: 'person-upload', source: 'upload', channel_context: null, extracted_data: { documentKind: 'other' }, ...free },
  // An upload another door stamped is no person's: it leaves like the rest.
  { id: 'mcp-upload', source: 'upload', channel_context: { intake_source: 'mcp' }, extracted_data: { documentKind: 'other' }, ...free },
  // Not open: booked, matched or routed already.
  { id: 'booked', source: 'email', channel_context: null, extracted_data: { documentKind: 'other' }, ...free, created_journal_entry_id: 'je-1' },
  { id: 'matched', source: 'email', channel_context: null, extracted_data: { documentKind: 'other' }, ...free, matched_transaction_id: 'tx-1' },
  { id: 'routed', source: 'email', channel_context: null, extracted_data: { documentKind: 'other' }, ...free, routed_to_arkiv_at: '2026-12-01T00:00:00Z' },
]

const document = (extracted: Record<string, unknown> | null) => ({
  id: 'doc-1',
  user_id: 'user-1',
  journal_entry_id: null,
  extracted_data: extracted,
  created_at: new Date().toISOString(),
  upload_source: 'file_upload',
  file_name: 'scan.pdf',
})

async function route(input: { docType: string; admission: 'admitted' | 'held'; decidedBy?: 'model' | 'human'; documentReading?: Record<string, unknown> | null }) {
  reset()
  enqueue({ data: document(input.documentReading ?? null) })
  enqueue({ data: ITEMS })
  enqueue({ data: null })
  const outcome = await routeClassifiedDocument(supabase, {
    documentId: 'doc-1',
    companyId: 'co-1',
    userId: 'user-1',
    docType: input.docType,
    admission: input.admission,
    decidedBy: input.decidedBy,
  })
  const update = findCall('invoice_inbox_items', 'update')?.[0] as Record<string, unknown> | undefined
  const ids = (findCalls('invoice_inbox_items', 'in').find(([column]) => column === 'id')?.[1] as string[] | undefined) ?? []
  return {
    outcome,
    routed: [...ids].sort(),
    write: update ? Object.keys(update).sort() : null,
    routedDocType: update?.routed_doc_type ?? null,
    inserted: findCall('invoice_inbox_items', 'insert') !== undefined,
  }
}

const ROUTED_BY_THE_MODEL = ['arkiv-queued', 'letter', 'mcp-upload', 'unread']
const ROUTED_BY_A_PERSON = ['arkiv-queued', 'declared', 'declared-unread', 'letter', 'mcp-upload', 'person-upload', 'unread']

const savedSection = process.env.ARKIV_COMPANY_IDS

for (const state of ['off', 'on'] as const) {
  describe(`Arkiv's routing to Dokument, the inflow sorter ${state}`, () => {
    beforeEach(() => {
      vi.clearAllMocks()
      resetCompanyFeatureSnapshot()
      process.env.ARKIV_COMPANY_IDS = 'co-1'
      if (state === 'on') {
        setCompanyFeatureRows((['inflow_sorter', 'att_gora_list', 'booking_screen'] as const).map((feature_key) => ({ company_id: 'co-1', feature_key })))
      }
    })

    afterEach(() => {
      resetCompanyFeatureSnapshot()
      if (savedSection === undefined) delete process.env.ARKIV_COMPANY_IDS
      else process.env.ARKIV_COMPANY_IDS = savedSection
    })

    it.each([
      [undefined, ROUTED_BY_THE_MODEL],
      ['model', ROUTED_BY_THE_MODEL],
      ['human', ROUTED_BY_A_PERSON],
    ] as const)('routes the open items with nothing to book of a record typed by %s', async (decidedBy, routed) => {
      expect(await route({ docType: 'agreement.rental', admission: 'admitted', decidedBy })).toEqual({
        outcome: 'routed_to_arkiv',
        routed,
        write: ['routed_doc_type', 'routed_to_arkiv_at'],
        routedDocType: 'agreement.rental',
        inserted: false,
      })
    })

    it("reads the document's own reading for an item not read, and keeps it when that reading is a bill", async () => {
      expect((await route({ docType: 'agreement.rental', admission: 'admitted', documentReading: { documentKind: 'receipt' } })).routed).toEqual(['letter', 'mcp-upload'])
    })

    it('routes a voucher type Arkiv holds as a record, by the same rule', async () => {
      expect(await route({ docType: 'receipt', admission: 'held' })).toEqual({
        outcome: 'routed_to_arkiv',
        routed: ROUTED_BY_THE_MODEL,
        write: ['routed_doc_type', 'routed_to_arkiv_at'],
        routedDocType: 'receipt',
        inserted: false,
      })
    })

    it('leaves everything in Underlag when the company does not see the Dokument section', async () => {
      process.env.ARKIV_COMPANY_IDS = 'co-other'
      for (const decidedBy of [undefined, 'model', 'human'] as const) {
        expect(await route({ docType: 'agreement.rental', admission: 'admitted', decidedBy })).toEqual({
          outcome: 'left',
          routed: [],
          write: null,
          routedDocType: null,
          inserted: false,
        })
      }
    })

    it('keeps a mail sent to the +lev address in the Inkorg when the model can only call its document other', async () => {
      // A mail that only links to its invoice: its text is the document, and nothing in it reads as a bill.
      reset()
      enqueue({ data: document(null) })
      enqueue({ data: ITEMS.filter((i) => i.id === 'declared') })
      expect(await routeClassifiedDocument(supabase, { documentId: 'doc-1', companyId: 'co-1', userId: 'user-1', docType: 'other', admission: 'admitted' })).toBe('left')
      expect(findCall('invoice_inbox_items', 'update')).toBeUndefined()
    })

    it('answers left when no open item may leave', async () => {
      reset()
      enqueue({ data: document(null) })
      enqueue({ data: ITEMS.filter((i) => ['receipt', 'person-upload', 'booked'].includes(i.id)) })
      expect(await routeClassifiedDocument(supabase, { documentId: 'doc-1', companyId: 'co-1', userId: 'user-1', docType: 'agreement.rental', admission: 'admitted' })).toBe('left')
      expect(findCall('invoice_inbox_items', 'update')).toBeUndefined()
    })

    it('leaves the voucher branch as it was: an admitted receipt of a document an item holds is booked, nothing written', async () => {
      expect(await route({ docType: 'receipt', admission: 'admitted' })).toMatchObject({ outcome: 'booked', write: null, inserted: false })
    })

    it('routes in the catch-up what the live route routes for a model, and leaves a person upload to the live route', async () => {
      reset()
      const rows = ITEMS.filter((i) => !i.routed_to_arkiv_at && !i.created_journal_entry_id && !i.matched_transaction_id).map((i) => ({
        ...i,
        document_attachments: { doc_type: 'agreement.rental', admission_state: 'admitted', upload_source: 'file_upload' },
      }))
      enqueue({ data: [...rows, { ...rows[0], id: 'typed-receipt', document_attachments: { doc_type: 'receipt', admission_state: 'admitted', upload_source: 'email' } }] })
      enqueue({ data: null })
      expect(await routeStaleQueueItems(supabase)).toBe(ROUTED_BY_THE_MODEL.length)
      const ids = findCalls('invoice_inbox_items', 'in').find(([column]) => column === 'id')?.[1] as string[]
      expect([...ids].sort()).toEqual(ROUTED_BY_THE_MODEL)
      // The declared kind is read with the row: without it the catch-up would move what the live route keeps.
      expect(findCalls('invoice_inbox_items', 'select').some(([columns]) => String(columns).includes('kind_hint'))).toBe(true)
    })
  })
}
