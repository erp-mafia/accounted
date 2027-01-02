/**
 * The Peppol door as the inbound cron runs it: the route's deliverer files the
 * e-invoice (deliverPeppolDocumentToInbox), checks it against the bank, and
 * hands the item to the inflow sorter (sortInboxItem), as uploadAndExtract
 * does for the mail doors. What the door files is pinned: the archived XML,
 * the inbox row, the arrival, the bank check, and no supplier-invoice
 * proposal (the Peppol door has never staged one). With the inflow_sorter
 * switch off nothing more happens; with it on the door files exactly the
 * same, and the one write more is the sorter's decision columns on the item,
 * filtered by company. A credit note's one billing reference is read as the
 * invoice it credits, and the sorter links it exactly. The archive, the
 * supplier match, the bank check and the credit-target lookup are mocked; the
 * deliverer and the sorter run as in production.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { registerPeppolTransport, type PeppolTransport } from '@/lib/invoices/peppol-transport'
import { parseUblJsonDocument, type PeppolInboundDocument } from '@/lib/invoices/peppol-inbound-ubl'
import type { PeppolInboundDelivery, PeppolInboundRow } from '@/lib/invoices/peppol-inbound'

const db = vi.hoisted(() => ({ current: null as unknown }))
const syncMock = vi.hoisted(() => vi.fn())
const logMock = vi.hoisted(() => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() }
  log.child.mockReturnValue(log)
  return log
})

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => db.current }))
vi.mock('@/lib/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/logger')>()),
  createLogger: () => logMock,
}))
vi.mock('@/lib/invoices/peppol-inbound', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/peppol-inbound')>()),
  syncInboundPeppolDocuments: (...args: unknown[]) => syncMock(...args),
  reprocessInboundPeppolDocuments: vi.fn().mockResolvedValue({
    candidates: 0, xmlFetched: 0, xmlMissed: 0, retried: 0, held: 0, routed: 0, delivered: 0, terminal: 0, terminalDocuments: [], errors: [],
  }),
}))
vi.mock('@/lib/invoices/peppol-registration', () => ({
  withdrawRevokedPeppolRegistrations: vi.fn().mockResolvedValue({ withdrawn: [], failed: [] }),
  registerGrantedPeppolReceivers: vi.fn().mockResolvedValue({ registered: [], failed: [], skipped: [] }),
}))
vi.mock('@/lib/invoices/peppol-plan-rule', () => ({ applyPeppolPlanRule: vi.fn().mockResolvedValue({ enabled: [], paused: [], failed: [] }) }))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: vi.fn() }))
vi.mock('@/lib/suppliers/match-supplier', () => ({ matchSupplierId: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-id') }))
vi.mock('@/lib/intake/arrivals', () => ({
  recordArrival: vi.fn().mockResolvedValue({ arrival: { id: 'arrival-1', company_id: 'c' }, created: true }),
  linkArrivalOutputs: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/operations/inbox-bank-match', () => ({ proposeBankMatchForInboxItem: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/supplier-invoices/credit-target', () => ({ resolveInboxCreditTarget: vi.fn() }))
vi.mock('@/lib/supplier-invoices/duplicate-lookup', () => ({ lookupSupplierInvoiceDuplicates: vi.fn() }))
vi.mock('@/lib/operations/inbox-supplier-invoice-proposal', () => ({ proposeSupplierInvoiceForInboxItem: vi.fn() }))

import { GET } from '../route'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { matchSupplierId } from '@/lib/suppliers/match-supplier'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { linkArrivalOutputs, recordArrival } from '@/lib/intake/arrivals'
import { proposeBankMatchForInboxItem } from '@/lib/operations/inbox-bank-match'
import { resolveInboxCreditTarget } from '@/lib/supplier-invoices/credit-target'
import { proposeSupplierInvoiceForInboxItem } from '@/lib/operations/inbox-supplier-invoice-proposal'
import { peppolDocumentToExtraction } from '@/lib/invoices/peppol-inbox-delivery'

const COMPANY = 'c0000000-0000-4000-8000-0000000000a1'
const OWNER = '60000000-0000-4000-8000-0000000000a1'
const ITEM = '10000000-0000-4000-8000-0000000000a1'
const SUPPLIER = '30000000-0000-4000-8000-0000000000a1'
const INVOICE = '40000000-0000-4000-8000-0000000000a1'

const QVALIA_MESSAGE = JSON.parse(
  readFileSync(join(__dirname, '../../../../../../lib/invoices/__tests__/fixtures/qvalia-inbound-invoice.json'), 'utf8'),
) as Record<string, unknown>
const INVOICE_DOCUMENT = parseUblJsonDocument(QVALIA_MESSAGE)!
/** The same e-invoice's credit note: one billing reference, the invoice it credits. */
const CREDIT_DOCUMENT: PeppolInboundDocument = { ...INVOICE_DOCUMENT, documentType: 'CreditNote', documentId: 'K-77', billingReferences: ['20267497'] }
const XML = '<Invoice><cbc:ID>20267497</cbc:ID></Invoice>'

function row(document: PeppolInboundDocument): PeppolInboundRow {
  return {
    id: 'doc-1',
    provider: 'qvalia',
    provider_document_id: `pd-${document.documentId}`,
    document_type: document.documentType,
    document_id: document.documentId,
    issue_date: '2026-08-21',
    due_date: '2026-09-20',
    currency: 'SEK',
    payable_amount: 112,
    sender_scheme: '0007',
    sender_identifier: '5567321707',
    sender_name: 'Qvalia AB',
    recipient_scheme: '0007',
    recipient_identifier: '5595386219',
    company_id: COMPANY,
    status: 'routed',
    inbox_item_id: null,
    supplier_invoice_id: null,
    xml_document_id: null,
    xml_payload: XML,
    xml_sha256: 'a'.repeat(64),
    ubl_json: QVALIA_MESSAGE,
    summary: {},
    received_at: '2026-08-21T13:55:00.000Z',
    processed_at: null,
    last_error: null,
  }
}

/** The database: the item the door inserts is the item the sorter reads back. */
function database() {
  let inserted: Record<string, unknown> | null = null
  return createTableMockSupabase({
    invoice_inbox_items: (calls) => {
      const insert = calls.find((c) => c.method === 'insert')
      if (insert) {
        inserted = insert.args[0] as Record<string, unknown>
        return { data: { id: ITEM } }
      }
      if (calls.some((c) => c.method === 'update')) return { data: [{ id: ITEM, document_id: inserted?.document_id ?? null }] }
      if (calls.some((c) => c.method === 'select' && String(c.args[0]).includes('sort_reason'))) {
        return {
          data: {
            id: ITEM,
            kind_hint: null,
            matched_transaction_id: null,
            created_supplier_invoice_id: null,
            created_journal_entry_id: null,
            routed_to_arkiv_at: null,
            bank_match_transaction_id: null,
            bank_match_basis: null,
            bank_match_evidence_level: null,
            bank_match_source_key: null,
            sorted_as: null,
            sort_reason: null,
            sort_confidence: null,
            concerns_supplier_invoice_id: null,
            handled_at: null,
            ...inserted,
          },
        }
      }
      // No item for this provider document yet.
      return { data: null }
    },
    peppol_registrations: { data: { user_id: OWNER } },
    document_attachments: { data: { upload_source: 'e_invoice', file_name: 'peppol.xml', doc_type: null, admission_state: null } },
  })
}

function transport(): PeppolTransport {
  return {
    provider: 'qvalia',
    tenantId: 'SE5560000000',
    lookupRecipient: vi.fn(),
    submit: vi.fn(),
    verifyWebhook: vi.fn(),
    retrieveEvidence: vi.fn(),
    listInboundDocuments: vi.fn().mockResolvedValue([]),
    fetchInboundDocumentXml: vi.fn(),
  }
}

/** One cron run that delivers `document`, and everything the door wrote. */
async function deliver(document: PeppolInboundDocument) {
  const mock = database()
  db.current = mock.supabase
  syncMock.mockImplementationOnce(async (args: { deliver: (d: PeppolInboundDelivery) => Promise<unknown> }) => {
    await args.deliver({ row: row(document), companyId: COMPANY, document, xml: XML })
    return { listed: 1, archived: 1, duplicates: 0, routed: 1, unrouted: 0, delivered: 1, failed: 0, terminal: 0, terminalDocuments: [], errors: [] }
  })
  const response = await GET(new Request('http://localhost:3000/api/peppol/inbound/cron', { headers: { authorization: 'Bearer cron-secret' } }))
  expect(response.status).toBe(200)
  const events = vi.mocked(appendProcessingHistory).mock.calls.map(([event]) => event)
  return {
    archived: vi.mocked(uploadDocument).mock.calls.map(([, userId, companyId, file, options]) => ({ userId, companyId, name: file.name, type: file.type, options })),
    inserted: mock.payloads('invoice_inbox_items', 'insert'),
    arrivals: vi.mocked(recordArrival).mock.calls.map(([, input]) => input),
    arrivalOutputs: vi.mocked(linkArrivalOutputs).mock.calls.map(([, , outputs]) => outputs),
    doorEvents: events.filter((e) => e.eventType !== 'DocumentSorted'),
    bankChecks: vi.mocked(proposeBankMatchForInboxItem).mock.calls.map(([, companyId, itemId]) => [companyId, itemId]),
    proposals: vi.mocked(proposeSupplierInvoiceForInboxItem).mock.calls,
    updated: mock.payloads('invoice_inbox_items', 'update'),
    updateFilters: mock.findCalls('invoice_inbox_items', 'eq'),
    sorted: events.filter((e) => e.eventType === 'DocumentSorted'),
  }
}

/** What the Peppol door files for the Qvalia e-invoice, as it filed it before the sorter was called. */
function pinned(document: PeppolInboundDocument) {
  const credit = document.documentType === 'CreditNote'
  return {
    archived: [
      {
        userId: OWNER,
        companyId: COMPANY,
        name: credit ? 'peppol-kreditnota-K-77.xml' : 'peppol-faktura-20267497.xml',
        type: 'application/xml',
        options: { upload_source: 'e_invoice', dedupeByContent: true, extractionOwner: 'none' },
      },
    ],
    inserted: [
      {
        company_id: COMPANY,
        user_id: OWNER,
        document_id: 'doc-xml',
        source: 'peppol',
        status: 'received',
        extracted_data: peppolDocumentToExtraction(document),
        extraction_skipped: false,
        matched_supplier_id: SUPPLIER,
        email_from: 'Qvalia AB',
        email_received_at: '2026-08-21T13:55:00.000Z',
        channel_context: {
          channel: 'peppol',
          peppol_provider: 'qvalia',
          peppol_document_id: `pd-${document.documentId}`,
          peppol_document_type: document.documentType,
          peppol_sender_endpoint: '0007:5567321707',
          peppol_xml_document_id: 'doc-xml',
        },
      },
    ],
    arrivalOutputs: [
      [
        { kind: 'document', id: 'doc-xml', role: 'xml' },
        { kind: 'inbox_item', id: ITEM, role: 'xml' },
      ],
    ],
    doorEvents: [],
    bankChecks: [[COMPANY, ITEM]],
    proposals: [],
  }
}

const doorWrites = (run: Awaited<ReturnType<typeof deliver>>) => ({
  archived: run.archived,
  inserted: run.inserted,
  arrivalOutputs: run.arrivalOutputs,
  doorEvents: run.doorEvents,
  bankChecks: run.bankChecks,
  proposals: run.proposals,
})

function switchOn() {
  setCompanyFeatureRows((['inflow_sorter', 'att_gora_list', 'booking_screen'] as const).map((feature_key) => ({ company_id: COMPANY, feature_key })))
}

let unregister: (() => void) | null = null

beforeEach(() => {
  vi.clearAllMocks()
  resetCompanyFeatureSnapshot()
  for (const name of ['INFLOW_SORTER_COMPANY_IDS', 'ATT_GORA_LIST_COMPANY_IDS', 'BOOKING_SCREEN_COMPANY_IDS', 'ARKIV_COMPANY_IDS']) vi.stubEnv(name, '')
  vi.stubEnv('CRON_SECRET', 'cron-secret')
  vi.stubEnv('PEPPOL_TRANSPORT_PROVIDER', 'qvalia')
  unregister = registerPeppolTransport(transport())
  vi.mocked(uploadDocument).mockImplementation(async () => ({ id: 'doc-xml', deduplicated: false }) as never)
  vi.mocked(matchSupplierId).mockResolvedValue(SUPPLIER)
  vi.mocked(resolveInboxCreditTarget).mockResolvedValue({
    status: 'matched',
    matched_on: 'invoice_number',
    invoice: {
      supplier_invoice_id: INVOICE,
      supplier_invoice_number: '20267497',
      arrival_number: 12,
      supplier_id: SUPPLIER,
      supplier_name: 'Qvalia AB',
      invoice_date: '2026-08-21',
      status: 'registered',
      currency: 'SEK',
      total: 112,
    },
    candidates: [],
    credit_total: 112,
    supplier_id: SUPPLIER,
  })
})

afterEach(() => {
  unregister?.()
  unregister = null
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('the Peppol door, pinned', () => {
  it.each([
    ['an invoice', INVOICE_DOCUMENT],
    ['a credit note', CREDIT_DOCUMENT],
  ])('files %s as it did, and with the switch off sorts nothing', async (_name, document) => {
    const off = await deliver(document)
    expect(doorWrites(off)).toEqual(pinned(document))
    expect(off.arrivals).toEqual([
      expect.objectContaining({
        companyId: COMPANY,
        source: 'peppol',
        sourceRef: `pd-${document.documentId}`,
        fetchedBy: { type: 'system', label: 'peppol-inbound' },
      }),
    ])
    expect(off.updated).toEqual([])
    expect(off.sorted).toEqual([])
    expect(resolveInboxCreditTarget).not.toHaveBeenCalled()
  })

  it('reads the one billing reference of a credit note as the invoice it credits', () => {
    expect(peppolDocumentToExtraction(CREDIT_DOCUMENT)).toMatchObject({ documentKind: 'credit_note', invoice: { creditedInvoiceNumber: '20267497' } })
  })
})

describe('the Peppol door with the inflow sorter on', () => {
  it('files exactly what it files with the switch off, and writes only the decision columns besides', async () => {
    switchOn()
    const on = await deliver(INVOICE_DOCUMENT)
    expect(doorWrites(on)).toEqual(pinned(INVOICE_DOCUMENT))

    expect(on.updated).toHaveLength(1)
    expect(Object.keys(on.updated[0] as Record<string, unknown>).sort()).toEqual([
      'concerns_supplier_invoice_id',
      'sort_confidence',
      'sort_reason',
      'sorted_as',
      'sorted_at',
    ])
    expect(on.updated[0]).toMatchObject({ sorted_as: 'inkommande', sort_reason: 'purchase', concerns_supplier_invoice_id: null })
    expect(on.updateFilters).toContainEqual(['company_id', COMPANY])
    expect(on.sorted).toHaveLength(1)
    expect(on.sorted[0]).toMatchObject({ payload: { door: 'peppol', destination: 'inkommande', reason: 'purchase' } })
  })

  it('links a credit note to the invoice its billing reference names, exactly, and files it as before', async () => {
    switchOn()
    const on = await deliver(CREDIT_DOCUMENT)
    expect(doorWrites(on)).toEqual(pinned(CREDIT_DOCUMENT))

    // The credit target is asked for the item as filed: its reading names the credited invoice.
    expect(resolveInboxCreditTarget).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY,
      expect.objectContaining({ id: ITEM, matched_supplier_id: SUPPLIER, extracted_data: expect.objectContaining({ documentKind: 'credit_note' }) }),
    )
    expect(on.updated).toEqual([
      expect.objectContaining({
        sorted_as: 'link_invoice',
        sort_reason: 'credit_billing_reference',
        sort_confidence: 'exact',
        concerns_supplier_invoice_id: INVOICE,
      }),
    ])
    expect(on.sorted[0]).toMatchObject({ payload: { door: 'peppol', destination: 'link_invoice', linked_supplier_invoice_id: INVOICE } })
  })

  it('sorts after the bank check, so the bank proposal is on the item when the sorter reads it', async () => {
    switchOn()
    const order: string[] = []
    vi.mocked(proposeBankMatchForInboxItem).mockImplementation(async () => {
      order.push('bank')
    })
    vi.mocked(appendProcessingHistory).mockImplementation(async (event) => {
      if (event.eventType === 'DocumentSorted') order.push('sorted')
      return 'event-id'
    })
    await deliver(INVOICE_DOCUMENT)
    expect(order).toEqual(['bank', 'sorted'])
  })
})
