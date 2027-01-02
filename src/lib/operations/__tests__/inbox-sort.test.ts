/**
 * The inflow sorter on an inbox item (lib/operations/inbox-sort.ts): for a
 * company switched on it writes the decision columns and nothing else, per
 * destination, filtered by company and only on an item still waiting; the
 * same reading through every door gets the same destination (a person's own
 * upload aside, which stays where the person put it); a company switched off
 * gets nothing read or written. Ångra and Klar are a person's decisions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { bankMatchCheckKey } from '@/lib/documents/inbox-bank-match'
import type { RegisteredSupplierInvoice } from '@/lib/supplier-invoices/duplicate-lookup'

vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-1') }))
vi.mock('@/lib/supplier-invoices/duplicate-lookup', () => ({ lookupSupplierInvoiceDuplicates: vi.fn() }))
vi.mock('@/lib/supplier-invoices/credit-target', () => ({ resolveInboxCreditTarget: vi.fn() }))
vi.mock('@/lib/operations/inbox-supplier-invoice-proposal', () => ({ proposeSupplierInvoiceForInboxItem: vi.fn() }))
vi.mock('../inbox-question', () => ({ answerInboxDocument: vi.fn() }))

import { appendProcessingHistory } from '@/lib/processing-history/append'
import { lookupSupplierInvoiceDuplicates } from '@/lib/supplier-invoices/duplicate-lookup'
import { resolveInboxCreditTarget } from '@/lib/supplier-invoices/credit-target'
import { proposeSupplierInvoiceForInboxItem } from '@/lib/operations/inbox-supplier-invoice-proposal'
import { answerInboxDocument } from '../inbox-question'
import { LINK_EXACT_REMINDERS_BY_ITSELF, linkOf, returnToInbox, setTaskHandled, sortInboxItem } from '../inbox-sort'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const OTHER_COMPANY = 'c0000000-0000-4000-8000-000000000002'
const ITEM = '10000000-0000-4000-8000-000000000001'
const DOC = '20000000-0000-4000-8000-000000000001'
const SUPPLIER = '30000000-0000-4000-8000-000000000001'
const INVOICE = '40000000-0000-4000-8000-000000000001'
const BANK_ROW = '50000000-0000-4000-8000-000000000001'
const USER = '60000000-0000-4000-8000-000000000001'

const DECISION_COLUMNS = ['concerns_supplier_invoice_id', 'sort_confidence', 'sort_reason', 'sorted_as', 'sorted_at']

type Row = Record<string, unknown>

/** An item read by the sorter: an invented supplier invoice from the intake address, unless a test says otherwise. */
function item(overrides: Row = {}): Row {
  return {
    id: ITEM,
    document_id: DOC,
    source: 'email',
    channel_context: null,
    kind_hint: null,
    extracted_data: {
      documentKind: 'supplier_invoice',
      supplier: { name: 'Påhittad Leverantör AB' },
      invoice: { invoiceNumber: '1234', invoiceDate: '2026-11-02', currency: 'SEK' },
      totals: { total: 1000 },
      lineItems: [{ description: 'Konsulttimmar' }],
    },
    matched_supplier_id: SUPPLIER,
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
    ...overrides,
  }
}

const reminderReading = (overrides: Row = {}) => ({
  documentKind: 'supplier_invoice',
  documentRole: 'reminder',
  supplier: { name: 'Påhittad Leverantör AB' },
  invoice: { invoiceNumber: '1234', invoiceDate: '2026-11-02', currency: 'SEK' },
  totals: { total: 1000 },
  lineItems: [{ description: 'Konsulttimmar' }],
  ...overrides,
})

function registered(overrides: Partial<RegisteredSupplierInvoice> = {}): RegisteredSupplierInvoice {
  return {
    id: INVOICE,
    supplier_invoice_number: '1234',
    arrival_number: 7,
    invoice_date: '2026-11-02',
    total: 1000,
    currency: 'SEK',
    ore_rounding: null,
    status: 'registered',
    voucher: null,
    payment: { state: 'unpaid' },
    ...overrides,
  }
}

/** The database: the item as read, its document, and the update the guard lets through (or not). */
function db(row: Row, document: Row | null = { upload_source: 'email', file_name: 'faktura.pdf', doc_type: null, admission_state: null }, written = true) {
  return createTableMockSupabase({
    invoice_inbox_items: (calls) =>
      calls.some((c) => c.method === 'update') ? { data: written ? [{ id: ITEM, document_id: DOC }] : [] } : { data: row },
    document_attachments: { data: document },
  })
}

const run = (mock: ReturnType<typeof db>) => sortInboxItem(mock.supabase as unknown as SupabaseClient, COMPANY, ITEM, { warn: vi.fn() })

function written(mock: ReturnType<typeof db>): Row {
  const payloads = mock.payloads('invoice_inbox_items', 'update')
  expect(payloads).toHaveLength(1)
  return payloads[0] as Row
}

const sortedEvents = () => vi.mocked(appendProcessingHistory).mock.calls.map(([event]) => event).filter((e) => e.eventType === 'DocumentSorted')

beforeEach(() => {
  vi.clearAllMocks()
  resetCompanyFeatureSnapshot()
  for (const name of ['INFLOW_SORTER_COMPANY_IDS', 'ATT_GORA_LIST_COMPANY_IDS', 'BOOKING_SCREEN_COMPANY_IDS']) vi.stubEnv(name, '')
  vi.stubEnv('ARKIV_COMPANY_IDS', '')
  setCompanyFeatureRows((['inflow_sorter', 'att_gora_list', 'booking_screen'] as const).map((feature_key) => ({ company_id: COMPANY, feature_key })))
  vi.mocked(lookupSupplierInvoiceDuplicates).mockResolvedValue({ number: registered(), reference: null })
  vi.mocked(resolveInboxCreditTarget).mockResolvedValue({ status: 'none', matched_on: null, invoice: null, candidates: [], credit_total: null, supplier_id: null })
  vi.mocked(proposeSupplierInvoiceForInboxItem).mockResolvedValue({ proposed: false, reason: 'incomplete' })
  vi.mocked(answerInboxDocument).mockResolvedValue(null)
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('sortInboxItem with the switch off', () => {
  it('reads nothing, writes nothing and records nothing', async () => {
    resetCompanyFeatureSnapshot()
    const mock = db(item())
    expect(await run(mock)).toBeNull()
    expect(mock.supabase.from).not.toHaveBeenCalled()
    expect(appendProcessingHistory).not.toHaveBeenCalled()
  })

  it('is off where Att göra and its booking screen are: nothing is read or hidden', async () => {
    resetCompanyFeatureSnapshot()
    setCompanyFeatureRows([{ company_id: COMPANY, feature_key: 'inflow_sorter' }])
    const mock = db(item())
    expect(await run(mock)).toBeNull()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('is per company: another company switched on changes nothing here', async () => {
    setCompanyFeatureRows((['inflow_sorter', 'att_gora_list', 'booking_screen'] as const).map((feature_key) => ({ company_id: OTHER_COMPANY, feature_key })))
    const mock = db(item())
    expect(await run(mock)).toBeNull()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })
})

describe('sortInboxItem: per destination, the decision columns and nothing else', () => {
  it('inkommande: a supplier invoice stays, with its reason, and no lookup is made', async () => {
    const mock = db(item())
    const outcome = await run(mock)
    expect(outcome).toMatchObject({ decision: { destination: 'inkommande', reason: 'purchase' }, linkedTo: null })
    const row = written(mock)
    expect(Object.keys(row).sort()).toEqual(DECISION_COLUMNS)
    expect(row).toMatchObject({ sorted_as: 'inkommande', sort_reason: 'purchase', sort_confidence: 'strong', concerns_supplier_invoice_id: null })
    expect(lookupSupplierInvoiceDuplicates).not.toHaveBeenCalled()
    expect(resolveInboxCreditTarget).not.toHaveBeenCalled()
  })

  it('link_invoice: an exact reminder is linked to its invoice, by itself', async () => {
    expect(LINK_EXACT_REMINDERS_BY_ITSELF).toBe(true)
    const mock = db(item({ extracted_data: reminderReading() }))
    expect(await run(mock)).toMatchObject({ decision: { destination: 'link_invoice', reason: 'reminder_invoice_number', confidence: 'exact' }, linkedTo: INVOICE })
    expect(written(mock)).toMatchObject({ sorted_as: 'link_invoice', concerns_supplier_invoice_id: INVOICE })
    expect(lookupSupplierInvoiceDuplicates).toHaveBeenCalledWith(
      mock.supabase,
      COMPANY,
      expect.objectContaining({ supplierId: SUPPLIER, number: '1234', invoiceDate: '2026-11-02', total: 1000, currency: 'SEK' }),
    )
  })

  it('inkommande: a reminder that charges a fee is never linked', async () => {
    const mock = db(item({ extracted_data: reminderReading({ lineItems: [{ description: 'Påminnelseavgift' }] }) }))
    expect(await run(mock)).toMatchObject({ decision: { destination: 'inkommande', reason: 'reminder_with_fee' }, linkedTo: null })
    expect(written(mock)).toMatchObject({ concerns_supplier_invoice_id: null })
  })

  it('link_invoice: a credit note with an exact billing reference is linked to the invoice it credits; a partial one only sorted', async () => {
    const reading = { documentKind: 'credit_note', invoice: { invoiceNumber: 'K-1', creditedInvoiceNumber: '1234' }, totals: { total: -1000 } }
    const candidate = {
      supplier_invoice_id: INVOICE,
      supplier_invoice_number: '1234',
      arrival_number: 7,
      supplier_id: SUPPLIER,
      supplier_name: 'Påhittad Leverantör AB',
      invoice_date: '2026-11-02',
      status: 'registered',
      currency: 'SEK',
      total: 1000,
    }
    vi.mocked(resolveInboxCreditTarget).mockResolvedValue({ status: 'matched', matched_on: 'invoice_number', invoice: candidate, candidates: [candidate], credit_total: 1000, supplier_id: candidate.supplier_id })
    const exact = db(item({ extracted_data: reading }))
    expect(await run(exact)).toMatchObject({ decision: { reason: 'credit_billing_reference', confidence: 'exact' }, linkedTo: INVOICE })
    expect(written(exact)).toMatchObject({ sorted_as: 'link_invoice', concerns_supplier_invoice_id: INVOICE })

    vi.mocked(resolveInboxCreditTarget).mockResolvedValue({ status: 'partial', matched_on: 'invoice_number', invoice: candidate, candidates: [candidate], credit_total: 400, supplier_id: candidate.supplier_id })
    const partial = db(item({ extracted_data: reading }))
    expect(await run(partial)).toMatchObject({ decision: { destination: 'link_invoice', confidence: 'strong' }, linkedTo: null })
    expect(written(partial)).toMatchObject({ concerns_supplier_invoice_id: null })
  })

  it('task: a letter Arkiv typed a decision from Skatteverket, with nothing to book, where Dokument is closed', async () => {
    const mock = db(item({ extracted_data: { documentKind: 'government_letter', supplier: { name: 'Skatteverket' } }, matched_supplier_id: null }), {
      upload_source: 'kivra',
      file_name: 'brev.pdf',
      doc_type: 'decision.skatteverket',
      admission_state: 'admitted',
    })
    expect(await run(mock)).toMatchObject({ decision: { destination: 'task', reason: 'authority_letter' } })
    expect(written(mock)).toMatchObject({ sorted_as: 'task', concerns_supplier_invoice_id: null })
  })

  it('bank_pair: an order confirmation with the bank row stored as its proposal', async () => {
    const base = item({ extracted_data: { documentKind: 'receipt', documentRole: 'order_confirmation', totals: { total: 1299 } }, matched_supplier_id: null })
    const row: Row = { ...base, bank_match_transaction_id: BANK_ROW, bank_match_basis: 'rule_amount_date', bank_match_evidence_level: 'stark' }
    row.bank_match_source_key = bankMatchCheckKey(row as never)
    const mock = db(row)
    expect(await run(mock)).toMatchObject({ decision: { destination: 'bank_pair', reason: 'order_confirmation', target: { transactionId: BANK_ROW } }, linkedTo: null })
    expect(written(mock)).toMatchObject({ sorted_as: 'bank_pair', concerns_supplier_invoice_id: null })
  })

  it('dokument: a record Arkiv typed, where the company sees Dokument (Arkiv routing still moves it)', async () => {
    vi.stubEnv('ARKIV_COMPANY_IDS', COMPANY)
    const mock = db(item({ extracted_data: { documentKind: 'other' }, matched_supplier_id: null }), {
      upload_source: 'email',
      file_name: 'avtal.pdf',
      doc_type: 'agreement.rental',
      admission_state: 'admitted',
    })
    expect(await run(mock)).toMatchObject({ decision: { destination: 'dokument', reason: 'arkiv_type' } })
    expect(written(mock)).toMatchObject({ sorted_as: 'dokument' })
  })

  it('keeps a mail to the +lev address in Inkommande whatever Arkiv typed it, and not what Arkiv itself queued', async () => {
    vi.stubEnv('ARKIV_COMPANY_IDS', COMPANY)
    const declared = { kind_hint: 'supplier_invoice', extracted_data: { documentKind: 'other' }, matched_supplier_id: null }
    const typedOther = { upload_source: 'email', file_name: 'mail.html', doc_type: 'other', admission_state: 'admitted' }
    expect(await run(db(item(declared), typedOther))).toMatchObject({ decision: { destination: 'inkommande' } })
    const queued = item({ ...declared, source: 'upload', channel_context: { intake_source: 'partner_api' } })
    expect(await run(db(queued, typedOther))).toMatchObject({ decision: { destination: 'dokument', reason: 'arkiv_type' } })
  })

  it("keeps a person's own upload in Inkommande, an exact reminder too", async () => {
    const mock = db(item({ source: 'upload', extracted_data: reminderReading() }), { upload_source: 'file_upload', file_name: 'foto.jpg', doc_type: null, admission_state: null })
    expect(await run(mock)).toMatchObject({ decision: { destination: 'inkommande', reason: 'person_upload' }, linkedTo: null })
  })
})

describe('sortInboxItem: where and when it writes', () => {
  it('reads and writes the item in its company only, and only while nothing holds it and no person decided', async () => {
    const mock = db(item())
    await run(mock)
    const updates = mock.calls.filter((c) => c.table === 'invoice_inbox_items')
    expect(updates).toContainEqual({ table: 'invoice_inbox_items', method: 'eq', args: ['company_id', COMPANY] })
    for (const column of ['created_supplier_invoice_id', 'created_journal_entry_id', 'matched_transaction_id', 'routed_to_arkiv_at', 'handled_at']) {
      expect(updates).toContainEqual({ table: 'invoice_inbox_items', method: 'is', args: [column, null] })
    }
    expect(updates).toContainEqual({ table: 'invoice_inbox_items', method: 'or', args: ['sort_reason.is.null,sort_reason.neq.person_returned'] })
    expect(mock.findCalls('document_attachments', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('records the decision as DocumentSorted: codes, ids and the rules version, never text', async () => {
    const mock = db(item({ extracted_data: reminderReading() }))
    await run(mock)
    const [event] = sortedEvents()
    expect(event).toMatchObject({
      companyId: COMPANY,
      aggregateType: 'Document',
      aggregateId: DOC,
      actor: { type: 'system', id: 'inflow-sorter' },
      payload: {
        inbox_item_id: ITEM,
        document_id: DOC,
        door: 'intake_email',
        destination: 'link_invoice',
        reason: 'reminder_invoice_number',
        confidence: 'exact',
        target_supplier_invoice_id: INVOICE,
        linked_supplier_invoice_id: INVOICE,
        rules_version: 5,
      },
    })
    expect(JSON.stringify(event.payload)).not.toContain('Påhittad')
    expect(JSON.stringify(event.payload)).not.toContain('1234')
  })

  it('writes nothing over a task marked Klar or a link a person undid, and records nothing when the guard refuses', async () => {
    for (const row of [item({ handled_at: '2026-12-16T10:00:00Z' }), item({ sort_reason: 'person_returned' })]) {
      const mock = db(row)
      expect(await run(mock)).toBeNull()
      expect(mock.payloads('invoice_inbox_items', 'update')).toEqual([])
    }
    const taken = db(item(), undefined, false)
    expect(await run(taken)).toBeNull()
    expect(sortedEvents()).toEqual([])
  })

  it('writes and records a decision once: the same reading again (a late or repeated read) writes nothing', async () => {
    const mock = db(
      item({
        extracted_data: reminderReading(),
        sorted_as: 'link_invoice',
        sort_reason: 'reminder_invoice_number',
        sort_confidence: 'exact',
        concerns_supplier_invoice_id: INVOICE,
      }),
    )
    expect(await run(mock)).toMatchObject({ decision: { reason: 'reminder_invoice_number' }, linkedTo: INVOICE, unchanged: true })
    expect(mock.payloads('invoice_inbox_items', 'update')).toEqual([])
    expect(sortedEvents()).toEqual([])
  })

  it('sorts a corrected reading again: a reminder read with a fee is unlinked', async () => {
    const mock = db(
      item({
        extracted_data: reminderReading({ lineItems: [{ description: 'Påminnelseavgift' }] }),
        sorted_as: 'link_invoice',
        sort_reason: 'reminder_invoice_number',
        sort_confidence: 'exact',
        concerns_supplier_invoice_id: INVOICE,
      }),
    )
    expect(await run(mock)).toMatchObject({ decision: { destination: 'inkommande', reason: 'reminder_with_fee' }, linkedTo: null, unchanged: false })
    expect(written(mock)).toMatchObject({ sorted_as: 'inkommande', concerns_supplier_invoice_id: null })
    expect(sortedEvents()).toHaveLength(1)
  })

  it('never throws: a read that fails is no decision', async () => {
    const mock = createTableMockSupabase({ invoice_inbox_items: { error: { message: 'boom' } } })
    const warn = vi.fn()
    expect(await sortInboxItem(mock.supabase as unknown as SupabaseClient, COMPANY, ITEM, { warn })).toBeNull()
    expect(warn).toHaveBeenCalledWith('inbox sort failed', expect.objectContaining({ inboxItemId: ITEM }))
  })
})

describe('the same reading through every door gets the same destination', () => {
  // How each door files its item (lib/intake/sources.ts): the source, the channel stamp and the document's upload
  // source. A digital mailbox stamps its own kind of the document too (mailbox_kind): 'other' says nothing more.
  const DOORS: Array<{ door: string; item: Row; document: Row }> = [
    { door: 'intake_email', item: { source: 'email', channel_context: null }, document: { upload_source: 'email' } },
    { door: 'mailbox (Gmail reader)', item: { source: 'mail_hunt', channel_context: { intake_source: 'mailbox' } }, document: { upload_source: 'mail_hunt' } },
    {
      door: 'mailbox (receipt hunt)',
      item: { source: 'mail_hunt', channel_context: { channel: 'mail_hunt', mail_file_key: 'msg-1::att-1', receipt_identity: 'butik|1000' } },
      document: { upload_source: 'mail_hunt' },
    },
    { door: 'upload (.eml)', item: { source: 'upload', channel_context: { intake_source: 'upload' } }, document: { upload_source: 'file_upload' } },
    { door: 'whatsapp', item: { source: 'whatsapp', channel_context: { channel: 'whatsapp', caption: null } }, document: { upload_source: 'whatsapp' } },
    { door: 'partner_api', item: { source: 'upload', channel_context: { intake_source: 'partner_api' } }, document: { upload_source: 'api' } },
    { door: 'kivra', item: { source: 'upload', channel_context: { intake_source: 'kivra', external_ref: 'k1', mailbox_kind: 'other' } }, document: { upload_source: 'api' } },
    { door: 'billo', item: { source: 'upload', channel_context: { intake_source: 'billo', external_ref: 'b1', mailbox_kind: 'other' } }, document: { upload_source: 'api' } },
    {
      door: 'peppol',
      item: { source: 'peppol', channel_context: { channel: 'peppol', peppol_document_type: 'Invoice', peppol_xml_document_id: 'doc-xml' } },
      document: { upload_source: 'e_invoice' },
    },
  ]
  const READINGS: Array<{ name: string; reading: Row; document?: Row; credited?: boolean; expected: string }> = [
    { name: 'a supplier invoice', reading: item().extracted_data as Row, expected: 'inkommande purchase' },
    { name: 'an exact reminder', reading: reminderReading(), expected: 'link_invoice reminder_invoice_number' },
    { name: 'a reminder with a fee', reading: reminderReading({ lineItems: [{ description: 'Dröjsmålsränta' }] }), expected: 'inkommande reminder_with_fee' },
    {
      name: 'a credit note naming the invoice it credits',
      reading: { documentKind: 'credit_note', invoice: { invoiceNumber: 'K-1', creditedInvoiceNumber: '1234' }, totals: { total: -1000 } },
      credited: true,
      expected: 'link_invoice credit_billing_reference',
    },
    {
      name: 'a decision letter',
      reading: { documentKind: 'government_letter', supplier: { name: 'Skatteverket' } },
      document: { doc_type: 'decision.skatteverket', admission_state: 'admitted' },
      expected: 'task authority_letter',
    },
    { name: 'an unshown letter', reading: { documentKind: 'government_letter', supplier: { name: 'Bolagsverket' } }, expected: 'inkommande unknown' },
  ]

  const credited = {
    supplier_invoice_id: INVOICE,
    supplier_invoice_number: '1234',
    arrival_number: 7,
    supplier_id: SUPPLIER,
    supplier_name: 'Påhittad Leverantör AB',
    invoice_date: '2026-11-02',
    status: 'registered',
    currency: 'SEK',
    total: 1000,
  }

  /** The destination and reason each door's item gets for the reading, the door's own stamp beside `extra`. */
  async function throughEveryDoor(reading: Row, document: Row | undefined, extra: Row = {}): Promise<Record<string, string>> {
    const seen: Record<string, string> = {}
    for (const door of DOORS) {
      vi.mocked(lookupSupplierInvoiceDuplicates).mockResolvedValue({ number: registered(), reference: null })
      const context = { ...((door.item.channel_context as Row | null) ?? {}), ...extra }
      const mock = db(item({ ...door.item, channel_context: Object.keys(context).length > 0 ? context : null, extracted_data: reading }), {
        file_name: 'underlag.pdf',
        doc_type: null,
        admission_state: null,
        ...door.document,
        ...document,
      })
      const outcome = await run(mock)
      seen[door.door] = outcome ? `${outcome.decision.destination} ${outcome.decision.reason}` : 'none'
    }
    return seen
  }

  it.each(READINGS.map((r) => [r.name, r] as const))('%s', async (_name, { reading, document, credited: credits, expected }) => {
    if (credits) {
      vi.mocked(resolveInboxCreditTarget).mockResolvedValue({ status: 'matched', matched_on: 'invoice_number', invoice: credited, candidates: [credited], credit_total: 1000, supplier_id: credited.supplier_id })
    }
    expect(await throughEveryDoor(reading, document)).toEqual(Object.fromEntries(DOORS.map((d) => [d.door, expected])))
  })

  it("is the same for a letter a door said was one: a digital mailbox's word counts below the reading, whatever door carried it", async () => {
    const letter = { documentKind: 'government_letter', supplier: { name: 'Bolagsverket' } }
    expect(await throughEveryDoor(letter, undefined, { mailbox_kind: 'letter' })).toEqual(Object.fromEntries(DOORS.map((d) => [d.door, 'task authority_letter'])))
    // Anything to book keeps it in Inkommande, the mailbox's word or not.
    expect(await throughEveryDoor({ ...letter, totals: { total: 300 } }, undefined, { mailbox_kind: 'letter' })).toEqual(
      Object.fromEntries(DOORS.map((d) => [d.door, 'inkommande bill_seen'])),
    )
  })

  it("is the same for a person's own upload only where the person's place says so: it stays in Inkommande", async () => {
    const mock = db(item({ source: 'upload', channel_context: null, extracted_data: reminderReading() }), { upload_source: 'file_upload', file_name: 'foto.jpg' })
    expect((await run(mock))?.decision).toMatchObject({ destination: 'inkommande', reason: 'person_upload' })
  })
})

describe('linkOf: the one choice of what links by itself', () => {
  it('links only an exact link_invoice decision, to its supplier invoice', () => {
    expect(linkOf({ destination: 'link_invoice', reason: 'reminder_same_document', confidence: 'exact', target: { supplierInvoiceId: INVOICE } })).toBe(
      LINK_EXACT_REMINDERS_BY_ITSELF ? INVOICE : null,
    )
    expect(linkOf({ destination: 'link_invoice', reason: 'credit_billing_reference', confidence: 'exact', target: { supplierInvoiceId: INVOICE } })).toBe(INVOICE)
    expect(linkOf({ destination: 'link_invoice', reason: 'credit_billing_reference', confidence: 'strong', target: { supplierInvoiceId: INVOICE } })).toBeNull()
    expect(linkOf({ destination: 'bank_pair', reason: 'order_confirmation', confidence: 'exact', target: { transactionId: BANK_ROW } })).toBeNull()
  })
})

describe('returnToInbox (Ångra in Gjort, Lägg i Inkommande in Hantera)', () => {
  const ctx = (mock: ReturnType<typeof createTableMockSupabase>) => ({ supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: USER, log: { warn: vi.fn() } })

  it('puts back a reminder still linked to that invoice, as the person, records it and stages the proposal it held back', async () => {
    vi.mocked(proposeSupplierInvoiceForInboxItem).mockResolvedValue({ proposed: true, operationId: 'op-1' })
    const mock = createTableMockSupabase({ invoice_inbox_items: { data: [{ id: ITEM, document_id: DOC }] } })
    expect(await returnToInbox(ctx(mock), ITEM, { from: 'link', supplierInvoiceId: INVOICE })).toEqual({
      ok: true,
      data: { id: ITEM, returned: true, proposal: { staged: true, reason: null } },
    })
    expect(mock.payloads('invoice_inbox_items', 'update')[0]).toEqual({
      sorted_as: 'inkommande',
      sort_reason: 'person_returned',
      sort_confidence: 'exact',
      sorted_at: expect.any(String),
      concerns_supplier_invoice_id: null,
      handled_at: null,
      handled_by: null,
    })
    const eqs = mock.findCalls('invoice_inbox_items', 'eq')
    expect(eqs).toContainEqual(['company_id', COMPANY])
    expect(eqs).toContainEqual(['sorted_as', 'link_invoice'])
    expect(eqs).toContainEqual(['concerns_supplier_invoice_id', INVOICE])
    expect(sortedEvents()[0]).toMatchObject({ actor: { type: 'user', id: USER }, payload: { destination: 'inkommande', reason: 'person_returned', linked_supplier_invoice_id: null } })
    expect(proposeSupplierInvoiceForInboxItem).toHaveBeenCalledWith(COMPANY, ITEM)
  })

  it('says why no proposal is staged when none can be', async () => {
    const mock = createTableMockSupabase({ invoice_inbox_items: { data: [{ id: ITEM, document_id: DOC }] } })
    expect(await returnToInbox(ctx(mock), ITEM, { from: 'link', supplierInvoiceId: INVOICE })).toMatchObject({
      ok: true,
      data: { proposal: { staged: false, reason: 'incomplete' } },
    })
  })

  it('puts a task back in Inkommande, open or marked Klar, never to be sorted a task again', async () => {
    const mock = createTableMockSupabase({ invoice_inbox_items: { data: [{ id: ITEM, document_id: DOC }] } })
    expect(await returnToInbox(ctx(mock), ITEM, { from: 'task' })).toMatchObject({ ok: true, data: { id: ITEM, returned: true } })
    expect(mock.payloads('invoice_inbox_items', 'update')[0]).toMatchObject({ sorted_as: 'inkommande', sort_reason: 'person_returned', handled_at: null, handled_by: null })
    expect(mock.findCalls('invoice_inbox_items', 'eq')).toContainEqual(['sorted_as', 'task'])
    expect(sortedEvents()[0]).toMatchObject({ payload: { reason: 'person_returned', target_supplier_invoice_id: null } })

    // The sorter then leaves it where the person put it, whatever the reading says.
    vi.mocked(appendProcessingHistory).mockClear()
    const later = db(item({ extracted_data: { documentKind: 'government_letter' }, sorted_as: 'inkommande', sort_reason: 'person_returned', sort_confidence: 'exact' }))
    expect(await run(later)).toBeNull()
    expect(later.payloads('invoice_inbox_items', 'update')).toEqual([])
  })

  it('answers not found for an item that no longer stands so, or of another company', async () => {
    const mock = createTableMockSupabase({ invoice_inbox_items: { data: [] } })
    expect(await returnToInbox(ctx(mock), ITEM, { from: 'link', supplierInvoiceId: INVOICE })).toEqual({ ok: false, code: 'INBOX_ITEM_NOT_FOUND' })
    expect(await returnToInbox(ctx(mock), ITEM, { from: 'task' })).toEqual({ ok: false, code: 'INBOX_ITEM_NOT_FOUND' })
    expect(sortedEvents()).toEqual([])
    expect(proposeSupplierInvoiceForInboxItem).not.toHaveBeenCalled()
  })
})

describe('setTaskHandled (Klar in Att göra)', () => {
  const ctx = (mock: ReturnType<typeof createTableMockSupabase>) => ({ supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY, userId: USER })

  it('marks a task handled by the person, in the company', async () => {
    const mock = createTableMockSupabase({
      invoice_inbox_items: (calls) =>
        calls.some((c) => c.method === 'update')
          ? { data: [{ id: ITEM, handled_at: '2026-12-17T10:00:00Z' }] }
          : { data: { id: ITEM, sorted_as: 'task', handled_at: null } },
    })
    expect(await setTaskHandled(ctx(mock), ITEM, true)).toEqual({ ok: true, data: { id: ITEM, handled: true, handled_at: '2026-12-17T10:00:00Z' } })
    expect(mock.payloads('invoice_inbox_items', 'update')[0]).toMatchObject({ handled_by: USER })
    expect(mock.findCalls('invoice_inbox_items', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('undoes it, and answers without writing when the task already stands so', async () => {
    const handled = createTableMockSupabase({
      invoice_inbox_items: (calls) =>
        calls.some((c) => c.method === 'update') ? { data: [{ id: ITEM, handled_at: null }] } : { data: { id: ITEM, sorted_as: 'task', handled_at: '2026-12-17T10:00:00Z' } },
    })
    expect(await setTaskHandled(ctx(handled), ITEM, false)).toEqual({ ok: true, data: { id: ITEM, handled: false, handled_at: null } })
    expect(handled.payloads('invoice_inbox_items', 'update')[0]).toEqual({ handled_at: null, handled_by: null })

    const already = createTableMockSupabase({ invoice_inbox_items: { data: { id: ITEM, sorted_as: 'task', handled_at: '2026-12-17T10:00:00Z' } } })
    expect(await setTaskHandled(ctx(already), ITEM, true)).toMatchObject({ ok: true, data: { handled: true } })
    expect(already.payloads('invoice_inbox_items', 'update')).toEqual([])
  })

  it('answers not found for anything that is not a task of the company', async () => {
    for (const data of [null, { id: ITEM, sorted_as: 'inkommande', handled_at: null }]) {
      const mock = createTableMockSupabase({ invoice_inbox_items: { data } })
      expect(await setTaskHandled(ctx(mock), ITEM, true)).toEqual({ ok: false, code: 'INBOX_ITEM_NOT_FOUND' })
      expect(mock.payloads('invoice_inbox_items', 'update')).toEqual([])
    }
  })
})

describe('sortInboxItem with the one question on (lib/operations/inbox-question.ts)', () => {
  beforeEach(() => {
    setCompanyFeatureRows((['inflow_sorter', 'att_gora_list', 'booking_screen', 'inbox_one_question'] as const).map((feature_key) => ({ company_id: COMPANY, feature_key })))
  })

  it('asks the question in place of the three checks, and sorts nothing the answer took out', async () => {
    vi.mocked(answerInboxDocument).mockResolvedValue({ left: true, action: 'copy', why: 'Samma kvitto finns redan.' })
    const mock = db(item())
    expect(await run(mock)).toBeNull()
    expect(answerInboxDocument).toHaveBeenCalledWith(mock.supabase, COMPANY, ITEM)
    expect(mock.payloads('invoice_inbox_items', 'update')).toEqual([])
  })

  it('never asks twice: asked where the reading landed, it only sorts', async () => {
    const mock = db(item())
    await sortInboxItem(mock.supabase as unknown as SupabaseClient, COMPANY, ITEM, { warn: vi.fn() }, { asked: true })
    expect(answerInboxDocument).not.toHaveBeenCalled()
    expect(written(mock)).toMatchObject({ sorted_as: expect.any(String) })
  })

  it('is never asked where the switch is off', async () => {
    setCompanyFeatureRows((['inflow_sorter', 'att_gora_list', 'booking_screen'] as const).map((feature_key) => ({ company_id: COMPANY, feature_key })))
    await run(db(item()))
    expect(answerInboxDocument).not.toHaveBeenCalled()
  })
})
