/**
 * The sorter backtest on invented rows only: it sorts each item of the window
 * once, counts it against what people did, asks only the lookups the sorter
 * reads, prints counts and never a text, a name, an amount or an id, and its
 * database reader names the company in every read and never writes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  bookingTouch,
  createSupabaseReader,
  formatTally,
  outcomeOf,
  runSorterBacktest,
  type BacktestDocument,
  type BacktestItem,
  type BacktestReader,
} from '../sorter-backtest'

const NOW = new Date('2026-12-17T12:00:00Z')
const IN_WINDOW = '2026-12-01T09:00:00Z'
const BEFORE_WINDOW = '2026-08-01T09:00:00Z'

function item(id: string, over: Partial<BacktestItem> = {}): BacktestItem {
  return {
    id,
    created_at: IN_WINDOW,
    source: 'email',
    channel_context: null,
    kind_hint: null,
    extracted_data: null,
    document_id: null,
    matched_supplier_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    matched_transaction_id: null,
    bank_match_transaction_id: null,
    bank_match_evidence_level: null,
    routed_to_arkiv_at: null,
    ...over,
  }
}

function document(id: string, over: Partial<BacktestDocument> = {}): BacktestDocument {
  return { id, upload_source: 'email', file_name: 'invented.pdf', journal_entry_id: null, doc_type: null, admission_state: null, ...over }
}

/** Invented text, names, amounts and ids: none of them may reach the report. */
const SECRET_NAME = 'Påhittade Leverantören Zeta AB'
const SECRET_AMOUNT = 48213.5
const SECRET_NUMBER = '90417'

const invoice = (over: Record<string, unknown> = {}) => ({
  documentKind: 'supplier_invoice',
  supplier: { name: SECRET_NAME },
  invoice: { invoiceNumber: SECRET_NUMBER, invoiceDate: '2026-11-02', paymentReference: '55501', currency: 'SEK' },
  totals: { total: SECRET_AMOUNT },
  lineItems: [{ description: 'Uppfunnen rad' }],
  ...over,
})

const LIVE: BacktestItem[] = [
  // A person's upload, booked.
  item('item-upload', { source: 'upload', document_id: 'doc-upload', extracted_data: { documentKind: 'receipt', totals: { total: SECRET_AMOUNT } } }),
  // A mailed supplier invoice, registered.
  item('item-invoice', { extracted_data: invoice(), matched_supplier_id: 'supplier-card-z', created_supplier_invoice_id: 'supplier-invoice-own' }),
  // A Kivra letter with nothing to pay, still open: the door alone makes no task.
  item('item-kivra', { source: 'upload', channel_context: { intake_source: 'kivra' }, extracted_data: { documentKind: 'other' } }),
  // An agreement Arkiv typed, routed to Dokument.
  item('item-agreement', { document_id: 'doc-agreement', extracted_data: { documentKind: 'other' }, routed_to_arkiv_at: IN_WINDOW }),
  // Put back after a removal: counted once, as it stands.
  item('item-restored', { extracted_data: invoice() }),
  // A decision from Skatteverket Arkiv typed, booked on the skattekonto.
  item('item-decision', { document_id: 'doc-decision', extracted_data: { documentKind: 'government_letter', supplier: { name: SECRET_NAME } } }),
  // A reminder with a fee: stays in Inkommande.
  item('item-fee', { extracted_data: invoice({ lineItems: [{ description: 'Påminnelseavgift' }] }), matched_supplier_id: 'supplier-card-z' }),
]

const REMOVED: BacktestItem[] = [
  item('item-reminder', {
    extracted_data: invoice({ lineItems: [{ description: 'Betalningspåminnelse' }] }),
    matched_supplier_id: 'supplier-card-z',
  }),
  item('item-letter', { extracted_data: { documentKind: 'government_letter', documentRole: 'letter', supplier: { name: SECRET_NAME } } }),
  item('item-restored', { extracted_data: invoice() }),
  // Arrived before the window: not counted.
  item('item-old', { created_at: BEFORE_WINDOW, extracted_data: invoice() }),
]

const DOCUMENTS: BacktestDocument[] = [
  document('doc-upload', { upload_source: 'file_upload', journal_entry_id: 'entry-1' }),
  document('doc-agreement', { doc_type: 'agreement.rental', admission_state: 'admitted' }),
  document('doc-decision', { doc_type: 'decision.skatteverket', admission_state: 'admitted', journal_entry_id: 'entry-2' }),
]

const REGISTERED = {
  id: 'supplier-invoice-z',
  supplier_invoice_number: SECRET_NUMBER,
  arrival_number: 3,
  invoice_date: '2026-11-02',
  total: SECRET_AMOUNT,
  currency: 'SEK',
  ore_rounding: null,
  status: 'registered',
  voucher: null,
  payment: { state: 'unpaid' as const },
}

function memoryReader() {
  const registeredInvoice = vi.fn<BacktestReader['registeredInvoice']>(async () => ({ number: REGISTERED, reference: null }))
  const creditTarget = vi.fn<BacktestReader['creditTarget']>(async () => null)
  const reader: BacktestReader = {
    companyIds: async () => ['company-a', 'company-empty'],
    items: async (companyId) => (companyId === 'company-a' ? LIVE : []),
    removedItems: async (companyId) => (companyId === 'company-a' ? REMOVED : []),
    documents: async (_companyId, ids) => DOCUMENTS.filter((d) => ids.includes(d.id)),
    dokumentSectionOpen: (companyId) => companyId === 'company-a',
    registeredInvoice,
    creditTarget,
    entryAccounts: async (_companyId, ids) => new Map(ids.filter((id) => id === 'entry-2').map((id) => [id, ['1630', '1930']])),
  }
  return { reader, registeredInvoice, creditTarget }
}

describe('runSorterBacktest', () => {
  it('sorts each item of the window once and counts it against what people did', async () => {
    const { reader } = memoryReader()
    const tally = await runSorterBacktest(reader, { days: 90, now: NOW })

    expect(tally.items).toBe(9)
    expect(tally.removed).toBe(2)
    expect(tally.companies).toBe(1)
    expect(Object.fromEntries(tally.reasons)).toEqual({
      person_upload: 1,
      purchase: 2,
      unknown: 1,
      arkiv_type: 2,
      reminder_with_fee: 1,
      reminder_invoice_number: 1,
      authority_letter: 1,
    })
    const email = tally.byDoor.get('intake_email')!
    expect(email.inkommande.registered).toBe(1)
    expect(email.inkommande.open).toBe(2)
    expect(email.link_invoice.removed).toBe(1)
    expect(email.task.removed).toBe(1)
    expect(email.dokument.dokument).toBe(1)
    expect(email.dokument.booked).toBe(1)
    expect(tally.byDoor.get('kivra')!.inkommande.open).toBe(1)
    expect(tally.byDoor.get('upload')!.inkommande.booked).toBe(1)
  })

  it('breaks every decision out of Inkommande down by kind, Arkiv type and what a booking touched', async () => {
    const tally = await runSorterBacktest(memoryReader().reader, { days: 90, now: NOW })
    expect([...tally.movedOut.keys()].sort()).toEqual(['dokument arkiv_type', 'link_invoice reminder_invoice_number', 'task authority_letter'])
    const dokument = tally.movedOut.get('dokument arkiv_type')!
    expect(dokument.items).toBe(2)
    expect(Object.fromEntries(dokument.kinds)).toEqual({ other: 1, government_letter: 1 })
    expect(Object.fromEntries(dokument.docTypes)).toEqual({ 'agreement.rental': 1, 'decision.skatteverket': 1 })
    expect(dokument.booked).toEqual({ skattekonto: 1, cost: 0, both: 0, neither: 0, not_read: 0 })
    expect(Object.fromEntries(tally.movedOut.get('task authority_letter')!.docTypes)).toEqual({ none: 1 })
  })

  it('tells what a verifikat touched by the accounts its lines book on', () => {
    expect(bookingTouch(['1630', '1930'])).toBe('skattekonto')
    expect(bookingTouch(['5410', '2641', '1930'])).toBe('cost')
    expect(bookingTouch(['1630', '6570'])).toBe('both')
    expect(bookingTouch(['1510', '3001'])).toBe('neither')
    expect(bookingTouch(null)).toBe('not_read')
  })

  it('asks the invoice lookup only for a reminder or a copy, and the credit lookup only for a credit note', async () => {
    const { reader, registeredInvoice, creditTarget } = memoryReader()
    await runSorterBacktest(reader, { days: 90, now: NOW })
    expect(registeredInvoice).toHaveBeenCalledTimes(2)
    expect(registeredInvoice.mock.calls.map((call) => call[1].id).sort()).toEqual(['item-fee', 'item-reminder'])
    expect(creditTarget).not.toHaveBeenCalled()
  })

  it('reports counts only: no text, name, amount or id of a row', async () => {
    const report = formatTally(await runSorterBacktest(memoryReader().reader, { days: 90, now: NOW }), 90).join('\n')
    expect(report).toContain('Door: intake_email')
    expect(report).toContain('link_invoice reminder_invoice_number')
    expect(report).toContain('Moved out of Inkommande')
    expect(report).toContain('booked 1: 1630 1, cost 0, both 0, neither 0, not_read 0')
    for (const secret of [SECRET_NAME, 'Leverantören', String(SECRET_AMOUNT), '48213', SECRET_NUMBER, '55501', 'item-', 'doc-', 'company-', 'supplier-', 'entry-', 'Uppfunnen', 'invented']) {
      expect(report).not.toContain(secret)
    }
  })
})

describe('outcomeOf', () => {
  it('takes the first of removed, registered, booked, paired, dokument and open', () => {
    expect(outcomeOf(item('a', { created_supplier_invoice_id: 'x' }), null, true)).toBe('removed')
    expect(outcomeOf(item('a', { created_supplier_invoice_id: 'x', created_journal_entry_id: 'y' }), null, false)).toBe('registered')
    expect(outcomeOf(item('a', { matched_transaction_id: 'x' }), document('d', { journal_entry_id: 'y' }), false)).toBe('booked')
    expect(outcomeOf(item('a', { matched_transaction_id: 'x' }), null, false)).toBe('paired')
    expect(outcomeOf(item('a', { routed_to_arkiv_at: IN_WINDOW }), null, false)).toBe('dokument')
    expect(outcomeOf(item('a'), null, false)).toBe('open')
  })
})

describe('createSupabaseReader', () => {
  const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('names the company in every read of its rows and never writes', async () => {
    enqueue({ data: [{ company_id: 'company-a', feature_key: 'arkiv' }] }) // company_features
    enqueue({ data: LIVE }) // invoice_inbox_items
    enqueue({ data: REMOVED.map((removed, i) => ({ id: `decision-${i}`, removed_item: removed })) }) // suggestion_log
    enqueue({ data: DOCUMENTS }) // document_attachments
    enqueue({ data: [{ id: 'entry-2', lines: [{ account_number: '1630' }, { account_number: '1930' }] }] }) // journal_entries
    const reader = await createSupabaseReader(supabase as never)
    const tally = await runSorterBacktest({ ...reader, registeredInvoice: async () => null }, { days: 90, now: NOW, companyIds: ['company-a'] })

    expect(tally.items).toBe(9)
    expect(tally.movedOut.get('dokument arkiv_type')!.booked.skattekonto).toBe(1)
    for (const table of ['invoice_inbox_items', 'suggestion_log', 'document_attachments', 'journal_entries']) {
      const reads = calls.filter((c) => c.table === table && c.method === 'select')
      expect(reads.length, table).toBeGreaterThan(0)
      const filters = calls.filter((c) => c.table === table && c.method === 'eq').map((c) => c.args)
      expect(filters, table).toContainEqual(['company_id', 'company-a'])
    }
    expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})
