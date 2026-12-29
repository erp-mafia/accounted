/**
 * send_invoice and mark_invoice_sent issue the invoice (status sent + its
 * verifikat, fail closed) BEFORE anything reaches the customer, through the
 * same markInvoiceSentAndBook the dashboard send, mark-sent and the recurring
 * auto-send use. A verifikat the engine refuses leaves the invoice in draft
 * and delivers nothing; the happy path is unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikatRefusal: vi.fn(async () => null) }))
// The draft was not saved again in these tests: invoice-as-read.test.ts covers the check itself.
vi.mock('@/lib/invoices/invoice-as-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-as-read')>()),
  invoiceLinesAsRead: vi.fn(async () => true),
}))

// Every plan emails; the month's free emails have their own tests (lib/usage).
const freeEmailLimitRefusal = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
// The restore of an unbooked draft asks the books on the service role first:
// here they hold no verifikat for the invoice.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => noBooks.supabase,
}))
const noBooks = createRowsMockSupabase({ journal_entries: [] })

vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal }))
import { renderToBuffer } from '@react-pdf/renderer'
import { createRowsMockSupabase, createQueuedMockSupabase, makeInvoice, makeCustomer } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { MandatoryDimensionMissingError } from '@/lib/bookkeeping/dimension-errors'
import type { PendingOperation } from '@/types'

// The sandbox read in front of a paid operation: an ordinary company here.
vi.mock('@/lib/sandbox/guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sandbox/guard')>()),
  isSandboxCompany: vi.fn().mockResolvedValue(false),
}))

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))

vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: vi.fn().mockResolvedValue(Buffer.from('pdf')),
}))

vi.mock('@/lib/invoices/pdf-template', () => ({
  InvoicePDF: vi.fn().mockReturnValue({}),
  brandingFromCompanySettings: vi.fn().mockReturnValue({}),
}))

vi.mock('@/lib/invoices/pdf-render-helpers', () => ({
  prepareInvoicePdfRender: vi.fn().mockResolvedValue({ branding: {}, company: {} }),
}))

vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({ isConfigured: () => true, sendEmail: vi.fn() }),
}))

vi.mock('@/lib/email/invoice-sender', () => ({
  resolveInvoiceSender: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/email/invoice-templates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/invoice-templates')>()),
  generateInvoiceEmailHtml: vi.fn().mockReturnValue('<html />'),
  generateInvoiceEmailText: vi.fn().mockReturnValue('text'),
  generateInvoiceEmailSubject: vi.fn().mockReturnValue('Faktura'),
}))

const mocks = vi.hoisted(() => ({
  sendTrackedInvoiceEmail: vi.fn(),
  recordManualInvoiceDelivery: vi.fn(),
  createInvoiceJournalEntry: vi.fn(),
  uploadDocument: vi.fn(),
  linkToJournalEntry: vi.fn(),
  linkInvoiceAttachments: vi.fn(),
  loadInvoiceEmailAttachments: vi.fn(),
  settleInvoicePayment: vi.fn(),
  fetchExchangeRate: vi.fn(),
}))

// No rate to be had unless a test gives one: a foreign draft keeps the one it holds.
vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate: mocks.fetchExchangeRate,
}))

// The kontantfaktura's payment at issue (crm#1281).
vi.mock('@/lib/invoices/settle-invoice-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/settle-invoice-payment')>()),
  settleInvoicePayment: mocks.settleInvoicePayment,
}))

vi.mock('@/lib/invoices/invoice-attachments', () => ({
  linkInvoiceAttachments: mocks.linkInvoiceAttachments,
  loadInvoiceEmailAttachments: mocks.loadInvoiceEmailAttachments,
}))

vi.mock('@/lib/invoices/invoice-deliveries', () => ({
  releaseInvoiceDelivery: vi.fn(),
  reserveInvoiceDelivery: vi.fn().mockResolvedValue('delivery-1'),
  sendTrackedInvoiceEmail: mocks.sendTrackedInvoiceEmail,
  recordManualInvoiceDelivery: mocks.recordManualInvoiceDelivery,
}))

vi.mock('@/lib/invoices/ensure-invoice-number', () => ({
  ensureInvoiceNumber: vi.fn().mockResolvedValue('F-2026001'),
}))

vi.mock('@/lib/bookkeeping/invoice-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/invoice-entries')>()),
  createInvoiceJournalEntry: mocks.createInvoiceJournalEntry,
}))

vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  uploadDocument: mocks.uploadDocument,
  linkToJournalEntry: mocks.linkToJournalEntry,
}))

// The session's active company, read once a batch item has failed
// (failedForCompanyContext): company-1, the batch's own, unless a test
// switches it.
vi.mock('@/lib/company/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/context')>()),
  getActiveCompanyId: vi.fn(),
}))

import { unlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'
import { commitPendingOperation } from '../commit'
import { commitRefusalAnswer } from '../refusal-answer'
import { ensureInvoiceNumber } from '@/lib/invoices/ensure-invoice-number'
import { releaseInvoiceDelivery } from '@/lib/invoices/invoice-deliveries'
import { getActor, type CommitActor } from '@/lib/bookkeeping/actor-context'
import { getActiveCompanyId } from '@/lib/company/context'

const customer = makeCustomer({ id: 'cust-1', name: 'Kund AB', email: 'kund@example.se' })

function draftInvoice() {
  return makeInvoice({
    id: 'invoice-1',
    status: 'draft',
    invoice_number: 'F-2026001',
    credited_invoice_id: null,
    document_type: 'invoice',
    customer,
    items: [],
  })
}

const SETTINGS = {
  company_name: 'Test AB',
  // A faktura names its seller (ML 17 kap 24 § p.5, crm#2080).
  address_line1: 'Testgatan 1',
  postal_code: '111 22',
  city: 'Stockholm',
  accounting_method: 'accrual',
  entity_type: 'enskild_firma',
  bankgiro: '123-4567',
  invoice_email_cc_addresses: [],
  invoice_email_bcc_addresses: [],
}

function op(operation_type: PendingOperation['operation_type']): PendingOperation {
  const overrides: Partial<PendingOperation> = { operation_type, params: { invoice_id: 'invoice-1' } }
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    status: 'pending',
    title: 'test',
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'high',
    created_at: '2026-06-01T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-06-01T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

const refusal = () =>
  new MandatoryDimensionMissingError([
    { account_number: '3001', sie_dim_no: '6', dimension_name: 'Projekt' },
  ])

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mocks.sendTrackedInvoiceEmail.mockResolvedValue({
    success: true,
    messageId: 'msg-1',
    deliveryId: 'delivery-1',
    documentId: 'document-1',
  })
  mocks.recordManualInvoiceDelivery.mockResolvedValue({ id: 'delivery-1' })
  mocks.createInvoiceJournalEntry.mockResolvedValue({ id: 'je-1' })
  mocks.uploadDocument.mockResolvedValue({ id: 'underlag-1' })
  mocks.linkToJournalEntry.mockResolvedValue(undefined)
  mocks.linkInvoiceAttachments.mockResolvedValue({ ok: true, value: [] })
  mocks.loadInvoiceEmailAttachments.mockResolvedValue({ ok: true, value: [] })
  vi.mocked(getActiveCompanyId).mockResolvedValue('company-1')
})

describe('commitPendingOperation: send_invoice issues before it emails', () => {
  it('books, then emails, and answers as before', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ message: 'Invoice F-2026001 sent to kund@example.se' })
    expect(mocks.createInvoiceJournalEntry.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.sendTrackedInvoiceEmail.mock.invocationCallOrder[0],
    )
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ journal_entry_id: 'je-1' }]])
    expect(mocks.linkToJournalEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'document-1', 'je-1', { link_basis: 'system_derived', link_evidence: null })
  })

  it('a foreign draft saved without a rate is sent and booked at the one read now', async () => {
    const atItsRate = { exchange_rate: 11.2465, exchange_rate_date: '2026-12-21', subtotal_sek: 112465, vat_amount_sek: 28116.25, total_sek: 140581.25 }
    mocks.fetchExchangeRate.mockResolvedValueOnce({ currency: 'EUR', rate: 11.2465, date: '2026-12-21' })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), currency: 'EUR', invoice_date: '2026-12-21' }, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // the rate, on the draft
    enqueue({ data: { ...SETTINGS, invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } }, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.status).toBe('committed')
    expect(findCalls('invoices', 'update')).toEqual([[atItsRate], [{ status: 'sent' }], [{ journal_entry_id: 'je-1' }]])
    expect(mocks.createInvoiceJournalEntry.mock.calls[0]![3]).toMatchObject(atItsRate)
  })

  it('a refused verifikat emails nothing: the invoice is back in draft and the engine reason returned', async () => {
    mocks.createInvoiceJournalEntry.mockRejectedValue(refusal())
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // no verifikat was posted
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // rollback to draft
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toContain('Konto 3001 kräver Projekt')
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
  })

  // The approval was given for the draft as it was: the proposal closes, and nothing is booked or emailed.
  const CHANGED = { status: 'rejected', auto_rejected: true, http_status: 409, code: 'INVOICE_CHANGED_DURING_ISSUE' }

  it('a draft saved again before the issue step closes the proposal', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [], error: null }) // status flip: the row no longer says what was read
    enqueue({ data: { status: 'draft' }, error: null }) // and it is still a draft
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result).toMatchObject(CHANGED)
    expect(result.error).toContain('Fakturan ändrades medan den ställdes ut')
    expect(mocks.createInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  const UNREAD = { data: null, error: { message: 'connection lost' } }
  it.each([
    ['the draft with its VAT registration', 'INVOICE_VAT_REGISTRATION_UNREADABLE', [UNREAD]],
    ['the accounting method it depends on', 'SETTINGS_ACCOUNTING_METHOD_UNREADABLE', [{ data: { customer, items: [] }, error: null }, UNREAD]],
  ])('%s cannot be read: nothing is sent and the proposal keeps waiting', async (_what, code, reads) => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), vat_treatment: 'foreign_registration' }, error: null })
    enqueue({ data: SETTINGS, error: null })
    reads.forEach((read) => enqueue(read))

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result).toMatchObject({ code, operation_status: 'pending' })
    expect(findCalls('pending_operations', 'update').at(-1)).toEqual([{ status: 'pending' }])
    expect(vi.mocked(ensureInvoiceNumber)).not.toHaveBeenCalled()
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('a draft moved to another payment account closes it before a number is taken', async () => {
    const account = { id: 'ca-1', ledger_account: '1930', currency: 'SEK', enabled: true, invoice_payee: true, bankgiro: '5050-1055' }
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), payment_cash_account_id: 'ca-1' }, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: account, error: null })
    enqueue({ data: [], error: null }) // the payee write: no row on that account any more
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result).toMatchObject(CHANGED)
    expect(vi.mocked(ensureInvoiceNumber)).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toHaveLength(1)
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('a draft made into a proforma closes it before a number is taken', async () => {
    const real = await vi.importActual<typeof import('@/lib/invoices/ensure-invoice-number')>('@/lib/invoices/ensure-invoice-number')
    vi.mocked(ensureInvoiceNumber).mockImplementationOnce(real.ensureInvoiceNumber)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), invoice_number: null }, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: null, error: { code: 'PT409', message: 'INVOICE_CHANGED_DURING_ISSUE' } }) // generate_invoice_number
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result).toMatchObject(CHANGED)
    expect(result.error).toContain('Fakturan ändrades medan den ställdes ut')
    expect(mocks.createInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('a number the database could not give sends nothing, and its words are not answered', async () => {
    const real = await vi.importActual<typeof import('@/lib/invoices/ensure-invoice-number')>('@/lib/invoices/ensure-invoice-number')
    vi.mocked(ensureInvoiceNumber).mockImplementationOnce(real.ensureInvoiceNumber)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), invoice_number: null }, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: null, error: { code: 'XX000', message: 'unexpected data beyond EOF in block 4' } }) // generate_invoice_number
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result).toMatchObject({ status: 'failed', http_status: 500, data: { message_en: 'Failed to assign invoice number.' } })
    expect(JSON.stringify(result)).not.toContain('unexpected data')
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('an email that fails after the verifikat posted lands in failed_partial with the verifikat id', async () => {
    mocks.sendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'provider down',
      outcomeUnknown: false,
      deliveryId: 'delivery-1',
      documentId: 'document-1',
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher failed_partial

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.status).toBe('failed')
    expect(result.operation_status).toBe('failed_partial')
    expect(result.data).toEqual({ posted_ids: { journal_entry_id: 'je-1' } })
    // Issued stays issued (a posted verifikat is never undone), underlag archived.
    expect(findCalls('invoices', 'update')).not.toContainEqual([{ status: 'draft' }])
    expect(mocks.uploadDocument).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      'company-1',
      expect.objectContaining({ type: 'application/pdf' }),
      expect.objectContaining({ journal_entry_id: 'je-1' }),
    )
  })
})

describe('commitPendingOperation: send_invoice with no clear answer from the mail provider', () => {
  it('keeps the invoice issued and booked, and asks to check before anything is sent again', async () => {
    mocks.sendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'timeout',
      outcomeUnknown: true,
      deliveryId: 'delivery-1',
      documentId: 'document-1',
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher failed_partial

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.operation_status).toBe('failed_partial')
    expect(result.data).toEqual({ posted_ids: { journal_entry_id: 'je-1' } })
    expect(result.error).toContain('kan ha kommit fram')
    expect(findCalls('invoices', 'update')).not.toContainEqual([{ status: 'draft' }])
    // The PDF the customer may hold is the verifikat's underlag, not a new render.
    expect(mocks.linkToJournalEntry).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'document-1', 'je-1', { link_basis: 'system_derived', link_evidence: null },
    )
  })

  it('says why when the mail service refused it and nothing was booked', async () => {
    mocks.sendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'You have reached your daily email sending quota.',
      outcomeUnknown: false,
      deliveryId: 'delivery-1',
      documentId: 'document-1',
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: { ...SETTINGS, accounting_method: 'cash' }, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // the draft is put back
    enqueue({ data: null, error: null }) // dispatcher

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result).toMatchObject({ http_status: 500, operation_status: 'rejected' })
    expect(result.error).toBe('The email was not sent: You have reached your daily email sending quota.')
  })

  it('puts no draft back where nothing was booked (kontantmetoden)', async () => {
    mocks.sendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'timeout',
      outcomeUnknown: true,
      deliveryId: 'delivery-1',
      documentId: 'document-1',
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: { ...SETTINGS, accounting_method: 'cash' }, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // dispatcher

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.code).toBe('INVOICE_SEND_UNCONFIRMED')
    expect(result.operation_status).not.toBe('pending')
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }]])
  })
})

describe('commitPendingOperation: send_invoice with attachment_document_ids (crm#1269)', () => {
  function sendOp(): PendingOperation {
    return { ...op('send_invoice'), params: { invoice_id: 'invoice-1', attachment_document_ids: ['doc-1'] } }
  }

  it('attaches the staged documents, then emails them after the PDF', async () => {
    const report = { filename: 'tidrapport.pdf', content: Buffer.from('%PDF'), contentType: 'application/pdf' }
    mocks.loadInvoiceEmailAttachments.mockResolvedValue({ ok: true, value: [report] })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', sendOp())

    expect(result.status).toBe('committed')
    expect(mocks.linkInvoiceAttachments).toHaveBeenCalledWith(expect.anything(), 'company-1', 'invoice-1', ['doc-1'])
    expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledWith(
      expect.objectContaining({ extraAttachments: [report] }),
    )
  })

  it('a document that is gone (or another company\'s) stops the send before anything is issued', async () => {
    mocks.linkInvoiceAttachments.mockResolvedValue({ ok: false, code: 'INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND' })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', sendOp())

    // A refusal before any side effect: the operation is rejected, not failed_partial.
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(404)
    expect(result.error).toBe('Underlaget hittades inte i företagets arkiv.')
    expect(ensureInvoiceNumber).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation: mark_invoice_sent issues fail closed', () => {
  it('books and marks sent, recording the manual delivery, as before', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('mark_invoice_sent'))

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ status: 'sent', journal_entry_id: 'je-1' })
    expect(mocks.recordManualInvoiceDelivery).toHaveBeenCalledTimes(1)
  })

  // The dashboard's issue step (issueAndBookInvoice) ends with the tail this
  // executor used to skip: the issued PDF archived as underlag on the
  // verifikat (BFL 7 kap) and invoice.sent for webhook subscribers.
  it('archives the issued PDF on the verifikat and emits invoice.sent', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher finalize
    const sentHandler = vi.fn()
    eventBus.on('invoice.sent', sentHandler)

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('mark_invoice_sent'))

    expect(result.status).toBe('committed')
    expect(mocks.uploadDocument).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      'company-1',
      expect.objectContaining({ type: 'application/pdf' }),
      expect.objectContaining({ journal_entry_id: 'je-1' }),
    )
    expect(sentHandler).toHaveBeenCalledTimes(1)
    expect(sentHandler).toHaveBeenCalledWith(
      expect.objectContaining({ invoice: expect.objectContaining({ id: 'invoice-1', status: 'sent' }) }),
    )
  })

  it('reads the company settings in full: the archived PDF renders from them', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })

    await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('mark_invoice_sent'))

    expect(findCalls('company_settings', 'select')[0]).toEqual(['*'])
  })

  it('keeps the rate a foreign draft holds, since the customer may have the invoice already', async () => {
    const held = { exchange_rate: 11.2235, exchange_rate_date: '2026-12-18', subtotal_sek: 112235, vat_amount_sek: 28058.75, total_sek: 140293.75 }
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), currency: 'EUR', invoice_date: '2026-12-21', ...held }, error: null })
    enqueue({ data: { ...SETTINGS, invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } }, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('mark_invoice_sent'))

    expect(result.status).toBe('committed')
    expect(mocks.fetchExchangeRate).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ journal_entry_id: 'je-1' }]])
    expect(mocks.createInvoiceJournalEntry.mock.calls[0]![3]).toMatchObject(held)
  })

  it('a refused verifikat never marks the invoice sent: draft restored, no delivery recorded', async () => {
    mocks.createInvoiceJournalEntry.mockRejectedValue(refusal())
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draftInvoice(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // no verifikat was posted
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // rollback to draft
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('mark_invoice_sent'))

    expect(result.status).toBe('failed')
    expect(result.error).toContain('Konto 3001 kräver Projekt')
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
    expect(mocks.recordManualInvoiceDelivery).not.toHaveBeenCalled()
  })
})

// Posted for the draft already, its answer lost: the approval names the
// verifikat that stands (failed_partial) and nothing is booked or emailed.
describe.each(['send_invoice', 'mark_invoice_sent'] as const)(
  'commitPendingOperation: %s on a draft whose verifikat is posted but not linked',
  (operationType) => {
    it('lands in failed_partial with the verifikat, the draft untouched', async () => {
      vi.mocked(unlinkedVerifikatRefusal).mockResolvedValueOnce({
        code: 'VOUCHER_POSTED_NOT_LINKED',
        details: { journal_entry_id: 'je-standing', voucher: 'A7', invoice_id: 'invoice-1' },
      })
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: draftInvoice(), error: null })
      enqueue({ data: SETTINGS, error: null })
      enqueue({ data: null, error: null }) // dispatcher failed_partial

      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op(operationType))

      expect(result).toMatchObject({
        operation_status: 'failed_partial',
        http_status: 409,
        data: { posted_ids: { journal_entry_id: 'je-standing' } },
      })
      expect(findCalls('invoices', 'update')).toEqual([])
      expect(mocks.createInvoiceJournalEntry).not.toHaveBeenCalled()
      expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
    })
  },
)

// An invoice dated where the company has no fiscal year: the approval is
// refused with the date and what to do, as the dashboard and v1 answer it.
describe.each(['send_invoice', 'mark_invoice_sent'] as const)(
  'commitPendingOperation: %s on an invoice date no fiscal year covers',
  (operationType) => {
    it('is refused 400 INVOICE_BOOK_NO_FISCAL_PERIOD naming the date: nothing emailed or recorded, the draft restored', async () => {
      mocks.createInvoiceJournalEntry.mockResolvedValue(null)
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: { ...draftInvoice(), invoice_date: '2027-01-07' }, error: null })
      enqueue({ data: SETTINGS, error: null })
      enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
      enqueue({ data: [{ id: 'invoice-1' }], error: null }) // rollback to draft
      enqueue({ data: { bookkeeping_locked_through: null }, error: null }) // company lock date
      enqueue({ data: null, error: null }) // no fiscal period covers the date
      enqueue({ data: null, error: null }) // dispatcher reject

      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op(operationType))

      expect(result.status).toBe('failed')
      expect(result.http_status).toBe(400)
      expect(result.code).toBe('INVOICE_BOOK_NO_FISCAL_PERIOD')
      expect(result.error).toBe(
        'Det finns inget räkenskapsår som täcker fakturadatumet 2027-01-07. Skapa räkenskapsåret under Inställningar → Bokföring och skatt → Räkenskapsår, eller ändra fakturadatumet. Är företagets första räkenskapsår kortare än tolv månader kan du i stället förlänga det där, till högst 18 månader.',
      )
      // The date and the English beside it: the app's Godkänn and v1 approve
      // answer both languages from them (commitRefusalAnswer).
      expect(result.data).toEqual({
        invoiceDate: '2027-01-07',
        message_en:
          'No fiscal year covers the invoice date 2027-01-07. Create the fiscal year under Settings → Bookkeeping and tax → Fiscal years, or change the invoice date. If the company\'s first fiscal year is shorter than twelve months, you can extend it there instead, to at most 18 months.',
      })
      expect(commitRefusalAnswer(result)).toEqual({
        messageSv: result.error,
        messageEn: (result.data as { message_en: string }).message_en,
      })
      expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ status: 'draft' }]])
      expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
      expect(mocks.recordManualInvoiceDelivery).not.toHaveBeenCalled()
    })
  },
)

// crm#1281: a mark_invoice_sent staged with paid_at_issue_account is approved
// through the dashboard's issue step: one cash verifikat, the invoice paid.
describe('commitPendingOperation: mark_invoice_sent with paid_at_issue (crm#1281)', () => {
  function paidOp(paidAtIssue: unknown = { account_number: '1930' }): PendingOperation {
    return { ...op('mark_invoice_sent'), params: { invoice_id: 'invoice-1', paid_at_issue: paidAtIssue } }
  }
  const paidDraft = () => ({ ...draftInvoice(), invoice_date: '2026-10-17', total: 500, remaining_amount: 500, paid_amount: null })

  it('issues the invoice paid with the payment at issue, no registration verifikat', async () => {
    mocks.settleInvoicePayment.mockResolvedValue({
      ok: true,
      newStatus: 'paid',
      newPaidAmount: 500,
      newRemaining: 0,
      journalEntryId: 'je-cash',
      paidAt: '2026-10-17T12:00:00.000Z',
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: paidDraft(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', paidOp())

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ status: 'paid', journal_entry_id: 'je-cash' })
    expect(mocks.createInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(mocks.settleInvoicePayment).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      expect.objectContaining({
        paymentAmountInInvoiceCurrency: 500,
        paymentDate: '2026-10-17',
        settlementAccountNumber: '1930',
        recognizeSaleAtPayment: true,
      }),
    )
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }]])
    expect(mocks.recordManualInvoiceDelivery).toHaveBeenCalledTimes(1)
  })

  const SHOWN = { total: 687.5, journal_entry_preview: { lines: [] } }
  it.each([
    ['rounded to whole kronor', 687.5, { ore_rounding: true }, SHOWN, true],
    ['with its öre', 687.5, { ore_rounding: false }, SHOWN, false],
    ['with its öre, by a proposal that does not say', 687.5, {}, SHOWN, false],
    ['with its öre, by one that says it wrong', 687.5, { ore_rounding: 'yes' }, SHOWN, false],
    ["by the company's setting, when no lines could be shown", 687.5, {}, { ...SHOWN, journal_entry_preview: null }, undefined],
    ["by the company's setting, when the draft has been given öre since", 687.5, {}, { ...SHOWN, total: 600 }, undefined],
    ['one in whole kronor is given no choice of its own', 688, {}, { ...SHOWN, total: 688 }, undefined],
  ])('issues an invoice as the approver was shown it: %s', async (_name, total, staged, preview_data, shown) => {
    mocks.settleInvoicePayment.mockResolvedValue({
      ok: true,
      newStatus: 'paid',
      newPaidAmount: total,
      newRemaining: 0,
      journalEntryId: 'je-cash',
      paidAt: '2026-10-17T12:00:00.000Z',
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...paidDraft(), total, remaining_amount: total, ore_rounding: null }, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-1' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // dispatcher finalize

    const proposal = paidOp()
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', {
      ...proposal,
      params: { ...proposal.params, ...staged },
      preview_data,
    })

    expect(result.status).toBe('committed')
    expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent', ...(shown === undefined ? {} : { ore_rounding: shown }) }]])
    expect(mocks.settleInvoicePayment.mock.calls[0][3].oreRoundingShown).toBe(shown)
  })

  it('refuses a document that cannot be issued paid before anything changes', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...paidDraft(), document_type: 'proforma' }, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', paidOp())

    expect(result.status).not.toBe('committed')
    expect(result.code).toBe('INVOICE_PAID_AT_ISSUE_NOT_ALLOWED')
    expect(ensureInvoiceNumber).not.toHaveBeenCalled()
    expect(mocks.settleInvoicePayment).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  it('refuses a staged account that is no account number without reading the invoice', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', paidOp({ account_number: '19' }))

    expect(result.status).not.toBe('committed')
    expect(result.http_status).toBe(400)
    expect(findCalls('invoices', 'select')).toEqual([])
    expect(mocks.settleInvoicePayment).not.toHaveBeenCalled()
  })

  // crm#2324: 19xx, 1686 or a store's payment-method account. A staged
  // account the stores no longer name is refused at approval, before a
  // number is taken.
  it('refuses a staged account outside 19xx, 1686 and the store accounts before anything changes', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: paidDraft(), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ payment_method_account_map: { klarna: { mode: 'book', account: '1517' } } }], error: null }) // stores
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', paidOp({ account_number: '1510' }))

    expect(result.status).not.toBe('committed')
    expect(result.code).toBe('INVOICE_PAID_AT_ISSUE_ACCOUNT_NOT_ALLOWED')
    expect(result.http_status).toBe(400)
    expect(ensureInvoiceNumber).not.toHaveBeenCalled()
    expect(mocks.settleInvoicePayment).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
  })
})

// invoices.customer_id is ON DELETE SET NULL: a draft whose customer was
// deleted comes back with customer_id and the join null (crm#263). Neither
// executor may number, issue or email it, and neither may crash on it.
describe('commitPendingOperation: an invoice without a customer is refused before anything changes', () => {
  const orphanDraft = () => ({ ...draftInvoice(), invoice_number: null, customer_id: null, customer: null })

  it.each(['send_invoice', 'mark_invoice_sent'] as const)('%s answers INVOICE_CUSTOMER_MISSING', async (type) => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: orphanDraft(), error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op(type))

    // A 409 is the dispatcher's auto-reject: the staged op no longer fits.
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('INVOICE_CUSTOMER_MISSING')
    expect(result.error).toContain('Fakturan saknar kund')
    expect(vi.mocked(ensureInvoiceNumber)).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation: what no door issues as an ordinary invoice', () => {
  it.each(['send_invoice', 'mark_invoice_sent'] as const)('%s refuses a credit note imported without a link', async (type) => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), total: -500 }, error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op(type))

    expect(result.status).toBe('rejected')
    expect(result.code).toBe('INVOICE_CREDIT_NOTE_NOT_ISSUABLE')
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('send_invoice refuses a delivery note: it is marked sent, never emailed', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), document_type: 'delivery_note' }, error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.code).toBe('INVOICE_SEND_DELIVERY_NOTE')
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('send_invoice refuses an invoice that went out, as its staging does: auto-rejected, nothing emailed', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), status: 'sent' }, error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result).toMatchObject({ status: 'rejected', auto_rejected: true, http_status: 409, code: 'INVOICE_ALREADY_SENT' })
    expect(result.error).toBe('Fakturan har redan skickats eller betalats.')
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('send_invoice refuses a cancelled invoice with 400, as before', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draftInvoice(), status: 'cancelled' }, error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result).toMatchObject({ status: 'failed', http_status: 400, code: 'INVOICE_SEND_CANCELLED' })
    expect(findCalls('invoices', 'update')).toEqual([])
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })
})

/**
 * A kreditfaktura made through the agent is issued and booked by the credit
 * itself, and was never emailed: the customer got it only when someone
 * downloaded the PDF and mailed it by hand. send_invoice now emails one that
 * is issued, linked and finished, as it stands, the way the dashboard send
 * delivers a credit note already sent.
 */
describe('commitPendingOperation: send_invoice on an issued credit note', () => {
  function creditNote(overrides: Record<string, unknown> = {}) {
    return makeInvoice({
      id: 'invoice-1',
      status: 'sent',
      invoice_number: 'KR-2026001',
      credited_invoice_id: 'original-1',
      journal_entry_id: 'je-credit',
      document_type: 'invoice',
      total: -1250,
      customer,
      items: [],
      ...overrides,
    })
  }
  const ORIGINAL = {
    id: 'original-1',
    invoice_number: 'F-2026001',
    external_invoice_number: null,
    status: 'credited',
    journal_entry_id: 'je-original',
    paid_at: null,
    paid_amount: 0,
    total: 1250,
  }

  it('emails it with the original on the PDF: no number, no verifikat, no status change', async () => {
    const { InvoicePDF } = await import('@/lib/invoices/pdf-template')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: creditNote(), error: null })
    enqueue({ data: ORIGINAL, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ message: 'Credit note KR-2026001 sent to kund@example.se' })
    expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledWith(
      expect.objectContaining({ invoiceId: 'invoice-1', to: ['kund@example.se'] }),
    )
    expect(vi.mocked(InvoicePDF)).toHaveBeenCalledWith(expect.objectContaining({ originalInvoiceNumber: 'F-2026001' }))
    expect(ensureInvoiceNumber).not.toHaveBeenCalled()
    expect(mocks.createInvoiceJournalEntry).not.toHaveBeenCalled()
    expect(findCalls('invoices', 'update')).toEqual([])
    // The delivered PDF is underlag on the credit's own verifikat.
    expect(mocks.linkToJournalEntry).toHaveBeenCalledWith(
      expect.anything(), 'company-1', 'document-1', 'je-credit', { link_basis: 'system_derived', link_evidence: null },
    )
  })

  it('says the mail may have arrived when the provider gave no clear answer', async () => {
    mocks.sendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'timeout',
      outcomeUnknown: true,
      deliveryId: 'delivery-1',
      documentId: 'document-1',
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: creditNote(), error: null })
    enqueue({ data: ORIGINAL, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: null, error: null }) // dispatcher

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.code).toBe('INVOICE_SEND_UNCONFIRMED')
    expect(result.operation_status).not.toBe('pending')
  })

  it.each([
    ['the PDF cannot be made', () => vi.mocked(renderToBuffer).mockRejectedValueOnce(new Error('PDF render exploded'))],
    ['the email is refused before it leaves', () => mocks.sendTrackedInvoiceEmail.mockRejectedValueOnce(new Error('storage is down'))],
  ])('holds no reservation when %s, so a colleague can send it', async (_case, refuse) => {
    refuse()
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: creditNote(), error: null })
    enqueue({ data: ORIGINAL, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: null, error: null }) // dispatcher

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.status).not.toBe('committed')
    expect(releaseInvoiceDelivery).toHaveBeenCalledExactlyOnceWith({ companyId: 'company-1', userId: 'user-1', deliveryId: 'delivery-1' })
  })

  it('refuses one whose issue did not finish (original not yet credited) and emails nothing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: creditNote(), error: null })
    enqueue({ data: { ...ORIGINAL, status: 'sent' }, error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.status).toBe('rejected')
    expect(result.code).toBe('INVOICE_SEND_CREDIT_NOTE_INCOMPLETE')
    expect(result.error).toContain('Slutför bokföring')
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('refuses a draft credit note: it is issued and sent from its page', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: creditNote({ status: 'draft', journal_entry_id: null }), error: null })
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op('send_invoice'))

    expect(result.status).toBe('rejected')
    expect(result.code).toBe('INVOICE_SEND_CREDIT_NOTE_DRAFT')
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation: bulk_send_invoices sends each draft through the single send', () => {
  function draft(id: string) {
    return { ...draftInvoice(), id }
  }

  function bulkOp(invoiceIds: unknown): PendingOperation {
    return { ...op('bulk_send_invoices'), params: { invoice_ids: invoiceIds } }
  }

  it('sends every draft in the order staged, each booked before it is emailed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    for (const id of ['invoice-a', 'invoice-b']) {
      enqueue({ data: draft(id), error: null })
      enqueue({ data: SETTINGS, error: null })
      enqueue({ data: [{ id }], error: null }) // status flip draft -> sent
      enqueue({ data: null, error: null }) // journal_entry_id link
      enqueue({ data: [], error: null }) // the sent invoice read again after delivery
    }
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      bulkOp(['invoice-a', 'invoice-b', 'invoice-a']),
    )

    expect(result.status).toBe('committed')
    expect(result.data).toEqual({
      results: [
        { invoice_id: 'invoice-a', status: 'sent', message: 'Invoice F-2026001 sent to kund@example.se' },
        { invoice_id: 'invoice-b', status: 'sent', message: 'Invoice F-2026001 sent to kund@example.se' },
      ],
      summary: { total: 2, sent: 2, failed: 0 },
    })
    // A repeated id is sent once.
    expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledTimes(2)
    expect(mocks.sendTrackedInvoiceEmail.mock.calls.map(([args]) => args.invoiceId)).toEqual(['invoice-a', 'invoice-b'])
    expect(mocks.createInvoiceJournalEntry.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.sendTrackedInvoiceEmail.mock.invocationCallOrder[1],
    )
  })

  it('a draft the engine refuses is reported and the next one is still sent', async () => {
    mocks.createInvoiceJournalEntry.mockRejectedValueOnce(refusal()).mockResolvedValue({ id: 'je-2' })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draft('invoice-a'), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // no verifikat was posted
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // rollback to draft
    enqueue({ data: draft('invoice-b'), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-b' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: [], error: null }) // the sent invoice read again after delivery
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a', 'invoice-b']))

    expect(result.status).toBe('committed')
    const data = result.data as { results: Array<Record<string, unknown>>; summary: unknown }
    expect(data.summary).toEqual({ total: 2, sent: 1, failed: 1 })
    expect(data.results[0]).toMatchObject({ invoice_id: 'invoice-a', status: 'failed' })
    expect(data.results[0].error).toContain('Konto 3001 kräver Projekt')
    expect(data.results[1]).toMatchObject({ invoice_id: 'invoice-b', status: 'sent' })
    expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledTimes(1)
    expect(findCalls('invoices', 'update')).toEqual([
      [{ status: 'sent' }],
      [{ status: 'draft' }],
      [{ status: 'sent' }],
      [{ journal_entry_id: 'je-2' }],
    ])
  })

  it('an invoice that was already sent is reported, never emailed again, and the rest still go out', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { ...draft('invoice-a'), status: 'sent' }, error: null })
    enqueue({ data: draft('invoice-b'), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-b' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: [], error: null }) // the sent invoice read again after delivery
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a', 'invoice-b']))

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      results: [
        { invoice_id: 'invoice-a', status: 'failed' },
        { invoice_id: 'invoice-b', status: 'sent' },
      ],
      summary: { total: 2, sent: 1, failed: 1 },
    })
    expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledTimes(1)
    expect(mocks.sendTrackedInvoiceEmail.mock.calls[0][0].invoiceId).toBe('invoice-b')
  })

  it('a batch every draft of which is refused alike answers with that refusal: a fixable one keeps the app approval pending', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    for (const id of ['invoice-a', 'invoice-b']) {
      enqueue({ data: draft(id), error: null })
      enqueue({ data: { ...SETTINGS, bankgiro: null }, error: null }) // no payment details at all
    }
    enqueue({ data: null, error: null }) // back to pending

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a', 'invoice-b']), {
      commitMethod: 'user_accept',
      keepFixableRefusals: true,
    })

    expect(result).toMatchObject({
      status: 'failed',
      code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
      operation_status: 'pending',
    })
    expect(ensureInvoiceNumber).not.toHaveBeenCalled()
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(findCalls('pending_operations', 'update').map(([row]) => (row as { status?: string }).status)).toEqual([
      'committing',
      'pending',
    ])
  })

  it('a batch every draft of which the engine refuses alike is not approved: the refusal is its answer', async () => {
    mocks.createInvoiceJournalEntry.mockRejectedValue(refusal())
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    for (const id of ['invoice-a', 'invoice-b']) {
      enqueue({ data: draft(id), error: null })
      enqueue({ data: SETTINGS, error: null })
      enqueue({ data: [{ id }], error: null }) // status flip draft -> sent
      enqueue({ data: null, error: null }) // no verifikat was posted
      enqueue({ data: [{ id }], error: null }) // rollback to draft
    }
    enqueue({ data: null, error: null }) // dispatcher reject

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a', 'invoice-b']))

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toContain('Konto 3001 kräver Projekt')
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('books without a review stamp: a batch is no person\'s review of each verifikat', async () => {
    const seen: Array<CommitActor | undefined> = []
    mocks.createInvoiceJournalEntry.mockImplementation(async () => {
      seen.push(getActor())
      return { id: 'je-1' }
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draft('invoice-a'), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: [], error: null }) // the sent invoice read again after delivery
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a']), {
      commitMethod: 'user_accept',
      actor: { type: 'user' },
    })

    expect(result.status).toBe('committed')
    expect(seen).toEqual([expect.objectContaining({ type: 'user', withoutReview: true })])
  })

  it('an email that fails after the verifikat posted names the verifikat on its row', async () => {
    mocks.sendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'provider down',
      outcomeUnknown: false,
      deliveryId: 'delivery-1',
      documentId: 'document-1',
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draft('invoice-a'), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a']))

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      results: [
        {
          invoice_id: 'invoice-a',
          status: 'failed',
          error_code: 'INVOICE_SEND_ISSUED_NOT_DELIVERED',
          journal_entry_id: 'je-1',
        },
      ],
      summary: { total: 1, sent: 0, failed: 1 },
    })
  })

  it('a mail that may have arrived is counted and named, also when nothing was booked and no other went out', async () => {
    mocks.sendTrackedInvoiceEmail.mockResolvedValue({
      success: false,
      error: 'timeout',
      outcomeUnknown: true,
      deliveryId: 'delivery-1',
      documentId: 'document-1',
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draft('invoice-a'), error: null })
    enqueue({ data: { ...SETTINGS, accounting_method: 'cash' }, error: null })
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a']))

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      results: [{ invoice_id: 'invoice-a', status: 'failed', error_code: 'INVOICE_SEND_UNCONFIRMED' }],
      summary: { total: 1, sent: 0, failed: 1, unconfirmed: 1 },
    })
  })

  it('refuses an empty or oversized batch before anything is read', async () => {
    for (const ids of [[], Array.from({ length: 31 }, (_, i) => `invoice-${i}`)]) {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: null, error: null }) // dispatcher reject

      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(ids))

      expect(result.status).toBe('failed')
      expect(result.http_status).toBe(400)
      expect(result.error).toContain('mellan 1 och 30')
      expect(findCalls('invoices', 'select')).toEqual([])
    }
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  describe('a company switch in another tab during an approval in the app', () => {
    // After the switch the session reads and writes as the other company, so
    // the draft it meets is not found there: the single send's own answer.
    function enqueueSentDraft(enqueue: (r: { data: unknown; error: unknown }) => void, id: string) {
      enqueue({ data: draft(id), error: null })
      enqueue({ data: SETTINGS, error: null })
      enqueue({ data: [{ id }], error: null }) // status flip draft -> sent
      enqueue({ data: null, error: null }) // journal_entry_id link
      enqueue({ data: [], error: null }) // the sent invoice read again after delivery
    }

    it('stops at the draft it met: that one and the rest are named not sent, the ones before stay sent', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueueSentDraft(enqueue, 'invoice-a')
      vi.mocked(getActiveCompanyId).mockResolvedValue('company-2') // switched before invoice-b
      enqueue({ data: null, error: null }) // invoice-b: not found in the other company
      enqueue({ data: null, error: null }) // dispatcher finalize

      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        bulkOp(['invoice-a', 'invoice-b', 'invoice-c']),
        { commitMethod: 'user_accept', keepFixableRefusals: true, stopAtCompanySwitch: true },
      )

      expect(result.status).toBe('committed')
      expect(result.data).toEqual({
        results: [
          { invoice_id: 'invoice-a', status: 'sent', message: 'Invoice F-2026001 sent to kund@example.se' },
          { invoice_id: 'invoice-b', status: 'failed', error: 'Du har bytt företag i en annan flik.', error_code: 'ACTIVE_COMPANY_CHANGED' },
          { invoice_id: 'invoice-c', status: 'failed', error: 'Du har bytt företag i en annan flik.', error_code: 'ACTIVE_COMPANY_CHANGED' },
        ],
        summary: { total: 3, sent: 1, failed: 2 },
        stopped: 'ACTIVE_COMPANY_CHANGED',
      })
      // Only invoice-a was numbered and sent; invoice-c was never tried.
      expect(ensureInvoiceNumber).toHaveBeenCalledTimes(1)
      expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledTimes(1)
      expect(findCalls('invoices', 'update')).toEqual([[{ status: 'sent' }], [{ journal_entry_id: 'je-1' }]])
    })

    it('a switch before anything went out is the approval\'s own answer', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      vi.mocked(getActiveCompanyId).mockResolvedValue('company-2')
      enqueue({ data: null, error: null }) // invoice-a: not found in the other company
      enqueue({ data: null, error: null }) // dispatcher finalize

      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        bulkOp(['invoice-a', 'invoice-b']),
        { commitMethod: 'user_accept', keepFixableRefusals: true, stopAtCompanySwitch: true },
      )

      // The same outcome as any refusal of the approval, with the true reason
      // instead of the draft "not found" in the other company.
      expect(result).toMatchObject({ status: 'rejected', code: 'ACTIVE_COMPANY_CHANGED', http_status: 409 })
      expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
    })

    it('a draft issued before the switch keeps its own row, with its verifikat; the batch stops after it', async () => {
      mocks.sendTrackedInvoiceEmail.mockResolvedValue({
        success: false,
        error: 'provider down',
      outcomeUnknown: false,
        deliveryId: 'delivery-1',
        documentId: 'document-1',
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: draft('invoice-a'), error: null })
      enqueue({ data: SETTINGS, error: null })
      enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent
      enqueue({ data: null, error: null }) // journal_entry_id link
      vi.mocked(getActiveCompanyId).mockResolvedValue('company-2') // switched while invoice-a was emailed
      enqueue({ data: null, error: null }) // dispatcher finalize

      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        bulkOp(['invoice-a', 'invoice-b']),
        { commitMethod: 'user_accept', keepFixableRefusals: true, stopAtCompanySwitch: true },
      )

      expect(result.status).toBe('committed')
      expect(result.data).toMatchObject({
        results: [
          { invoice_id: 'invoice-a', status: 'failed', error_code: 'INVOICE_SEND_ISSUED_NOT_DELIVERED', journal_entry_id: 'je-1' },
          { invoice_id: 'invoice-b', status: 'failed', error_code: 'ACTIVE_COMPANY_CHANGED' },
        ],
        summary: { total: 2, sent: 0, failed: 2 },
        stopped: 'ACTIVE_COMPANY_CHANGED',
      })
      expect(ensureInvoiceNumber).toHaveBeenCalledTimes(1)
    })

    it('a draft issued without a verifikat (kontantmetoden) that the switch keeps issued keeps its own row', async () => {
      mocks.sendTrackedInvoiceEmail.mockResolvedValue({
        success: false,
        error: 'provider down',
      outcomeUnknown: false,
        deliveryId: 'delivery-1',
        documentId: 'document-1',
      })
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({ data: draft('invoice-a'), error: null })
      enqueue({ data: { ...SETTINGS, accounting_method: 'cash' }, error: null })
      enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent, no verifikat at issue
      vi.mocked(getActiveCompanyId).mockResolvedValue('company-2') // switched while invoice-a was emailed
      enqueue({ data: [], error: null }) // back to draft: the other company's policy hides the row
      enqueue({ data: null, error: null }) // dispatcher finalize

      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        bulkOp(['invoice-a', 'invoice-b']),
        { commitMethod: 'user_accept', keepFixableRefusals: true, stopAtCompanySwitch: true },
      )

      expect(result.status).toBe('committed')
      expect(result.data).toMatchObject({
        results: [
          { invoice_id: 'invoice-a', status: 'failed', error_code: 'INVOICE_SEND_ISSUED_NOT_DELIVERED' },
          { invoice_id: 'invoice-b', status: 'failed', error_code: 'ACTIVE_COMPANY_CHANGED' },
        ],
        summary: { total: 2, sent: 0, failed: 2 },
        stopped: 'ACTIVE_COMPANY_CHANGED',
      })
      expect(mocks.createInvoiceJournalEntry).not.toHaveBeenCalled()
    })

    it('a draft the engine refuses after the switch stops the batch there, not with the engine\'s reason', async () => {
      mocks.createInvoiceJournalEntry.mockResolvedValueOnce({ id: 'je-1' }).mockRejectedValueOnce(refusal())
      vi.mocked(getActiveCompanyId).mockResolvedValue('company-2') // asked only once a draft has failed
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueueSentDraft(enqueue, 'invoice-a')
      enqueue({ data: draft('invoice-b'), error: null })
      enqueue({ data: SETTINGS, error: null })
      enqueue({ data: [{ id: 'invoice-b' }], error: null }) // status flip draft -> sent
      enqueue({ data: null, error: null }) // no verifikat was posted
      enqueue({ data: [{ id: 'invoice-b' }], error: null }) // rollback to draft
      enqueue({ data: null, error: null }) // dispatcher finalize

      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        bulkOp(['invoice-a', 'invoice-b', 'invoice-c']),
        { commitMethod: 'user_accept', keepFixableRefusals: true, stopAtCompanySwitch: true },
      )

      expect(result.status).toBe('committed')
      expect(result.data).toMatchObject({
        results: [
          { invoice_id: 'invoice-a', status: 'sent' },
          { invoice_id: 'invoice-b', status: 'failed', error_code: 'ACTIVE_COMPANY_CHANGED' },
          { invoice_id: 'invoice-c', status: 'failed', error_code: 'ACTIVE_COMPANY_CHANGED' },
        ],
        summary: { total: 3, sent: 1, failed: 2 },
        stopped: 'ACTIVE_COMPANY_CHANGED',
      })
      expect(getActiveCompanyId).toHaveBeenCalledTimes(1)
      expect(ensureInvoiceNumber).toHaveBeenCalledTimes(2)
      expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledTimes(1)
    })

    it('a key or an agent has no active company to switch: a failed draft never stops the batch', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      vi.mocked(getActiveCompanyId).mockResolvedValue('company-2') // the person's app shows another company
      enqueue({ data: null, error: null }) // invoice-a: not found
      enqueueSentDraft(enqueue, 'invoice-b')
      enqueue({ data: null, error: null }) // dispatcher finalize

      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a', 'invoice-b']), {
        commitMethod: 'api_key',
      })

      expect(result.status).toBe('committed')
      expect(result.data).toMatchObject({
        results: [
          { invoice_id: 'invoice-a', status: 'failed', error: 'Invoice not found' },
          { invoice_id: 'invoice-b', status: 'sent' },
        ],
        summary: { total: 2, sent: 1, failed: 1 },
      })
      expect(result.data).not.toHaveProperty('stopped')
      expect(getActiveCompanyId).not.toHaveBeenCalled()
    })
  })
})

describe("commitPendingOperation: bulk_send_invoices under a key's unattended ceiling", () => {
  // A key with a ceiling (unattended-limit.ts). Each test's first read is
  // the dispatch price (bulkSendPriceAtDispatch), before the claim.
  const keyActor = (limit: number) => ({ type: 'api_key' as const, label: 'Agent', unattendedCommitLimit: limit })

  function draft(id: string, overrides: Record<string, unknown> = {}) {
    return { ...draftInvoice(), id, ...overrides }
  }

  function bulkOp(invoiceIds: string[], stagedTotalSek: number | null): PendingOperation {
    return { ...op('bulk_send_invoices'), params: { invoice_ids: invoiceIds }, preview_data: { total_sek: stagedTotalSek } }
  }

  function priced(id: string, total: number, overrides: Record<string, unknown> = {}) {
    return { id, total, total_sek: total, currency: 'SEK', exchange_rate: null, ...overrides }
  }

  it('a batch whose SEK total was unknown at staging (a foreign draft without a rate) waits for a person', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [priced('invoice-a', 1000, { currency: 'EUR', total_sek: null })], error: null }) // dispatch price

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a'], null), {
      commitMethod: 'api_key',
      actor: keyActor(1_000_000),
    })

    expect(result).toMatchObject({
      status: 'failed',
      code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED',
      operation_status: 'pending',
      unattended_limit: { attempted: null, limit: 1_000_000 },
    })
    expect(findCalls('pending_operations', 'update')).toEqual([])
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('a foreign draft whose SEK amount is unknown now (total_sek at its default 0, no rate) waits for a person', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [priced('invoice-a', 100), priced('invoice-b', 1000, { currency: 'EUR', total_sek: 0 })],
      error: null,
    }) // dispatch price

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      bulkOp(['invoice-a', 'invoice-b'], 200),
      { commitMethod: 'api_key', actor: keyActor(1_000_000) },
    )

    expect(result).toMatchObject({ code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED', operation_status: 'pending' })
    expect(result.unattended_limit?.attempted).toBeNull()
    expect(findCalls('pending_operations', 'update')).toEqual([])
  })

  it('a draft raised after staging: the batch is priced on what it would send now', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [priced('invoice-a', 500), priced('invoice-b', 10_000)], error: null }) // dispatch price

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      bulkOp(['invoice-a', 'invoice-b'], 1000),
      { commitMethod: 'api_key', actor: keyActor(2000) },
    )

    expect(result).toMatchObject({
      code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED',
      operation_status: 'pending',
      unattended_limit: { attempted: 10_500, limit: 2000 },
    })
    expect(findCalls('pending_operations', 'update')).toEqual([])
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
  })

  it('a draft lowered after staging: never less strict than the staged price', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [priced('invoice-a', 1000)], error: null }) // dispatch price

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a'], 5000), {
      commitMethod: 'api_key',
      actor: keyActor(2000),
    })

    expect(result).toMatchObject({
      code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED',
      operation_status: 'pending',
      unattended_limit: { attempted: 5000, limit: 2000 },
    })
  })

  it('a read of the drafts that fails prices the batch unknown: it waits for a person', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'timeout' } }) // dispatch price

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a'], 100), {
      commitMethod: 'api_key',
      actor: keyActor(2000),
    })

    expect(result).toMatchObject({ code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED', operation_status: 'pending' })
  })

  it('under the ceiling each draft goes out at no more than its dispatch price: one raised since is not sent', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [priced('invoice-a', 12_500), priced('invoice-b', 12_500)], error: null }) // dispatch price
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draft('invoice-a'), error: null }) // 12 500 kr, as priced
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: [], error: null }) // the sent invoice read again after delivery
    enqueue({ data: draft('invoice-b', { total: 90_000, total_sek: 90_000 }), error: null }) // raised after the price
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      bulkOp(['invoice-a', 'invoice-b'], 25_000),
      { commitMethod: 'api_key', actor: keyActor(30_000) },
    )

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      results: [
        { invoice_id: 'invoice-a', status: 'sent' },
        { invoice_id: 'invoice-b', status: 'failed', error_code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED' },
      ],
      summary: { total: 2, sent: 1, failed: 1 },
    })
    expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledTimes(1)
    expect(mocks.sendTrackedInvoiceEmail.mock.calls[0][0].invoiceId).toBe('invoice-a')
    expect(ensureInvoiceNumber).toHaveBeenCalledTimes(1)
  })

  it('a foreign draft whose rate rose since it was saved is priced, and sent, at the new rate', async () => {
    const euro = {
      currency: 'EUR',
      invoice_date: '2026-12-21',
      subtotal: 1000,
      vat_amount: 250,
      total: 1250,
      exchange_rate: 11.1,
      exchange_rate_date: '2026-12-18',
      subtotal_sek: 11100,
      vat_amount_sek: 2775,
      total_sek: 13875,
    }
    mocks.fetchExchangeRate
      .mockResolvedValueOnce({ currency: 'EUR', rate: 11.2465, date: '2026-12-21' }) // dispatch price
      .mockResolvedValueOnce({ currency: 'EUR', rate: 11.2465, date: '2026-12-21' }) // the send
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [draft('invoice-a', euro)], error: null }) // dispatch price
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draft('invoice-a', euro), error: null })
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // the rate, on the draft
    enqueue({ data: { ...SETTINGS, invoice_payment_accounts: { EUR: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' } } }, error: null })
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: [], error: null }) // the sent invoice read again after delivery
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a'], 13_875), {
      commitMethod: 'api_key',
      actor: keyActor(20_000),
    })

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ results: [{ invoice_id: 'invoice-a', status: 'sent' }] })
    expect(mocks.createInvoiceJournalEntry.mock.calls[0]![3]).toMatchObject({ exchange_rate: 11.2465, total_sek: 14058.13 })
  })

  it('a batch whose every draft was raised after its dispatch price sends nothing and stays pending', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [priced('invoice-a', 12_500)], error: null }) // dispatch price
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draft('invoice-a', { total: 90_000, total_sek: 90_000 }), error: null }) // raised after the price
    enqueue({ data: null, error: null }) // back to pending

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a'], 12_500), {
      commitMethod: 'api_key',
      actor: keyActor(30_000),
    })

    expect(result).toMatchObject({ status: 'failed', code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED', operation_status: 'pending' })
    expect(ensureInvoiceNumber).not.toHaveBeenCalled()
    expect(mocks.sendTrackedInvoiceEmail).not.toHaveBeenCalled()
    expect(findCalls('pending_operations', 'update').map(([row]) => (row as { status?: string }).status)).toEqual([
      'committing',
      'pending',
    ])
  })

  it('a person approving the same batch is not priced: no read before the claim, no bound on the sends', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: draft('invoice-a', { total: 90_000, total_sek: 90_000 }), error: null })
    enqueue({ data: SETTINGS, error: null })
    enqueue({ data: [{ id: 'invoice-a' }], error: null }) // status flip draft -> sent
    enqueue({ data: null, error: null }) // journal_entry_id link
    enqueue({ data: [], error: null }) // the sent invoice read again after delivery
    enqueue({ data: null, error: null }) // dispatcher finalize

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', bulkOp(['invoice-a'], null), {
      commitMethod: 'user_accept',
      actor: { type: 'user' },
    })

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ results: [{ invoice_id: 'invoice-a', status: 'sent' }] })
    // The dispatch price would have read the drafts first.
    expect(calls[0]!.table).toBe('pending_operations')
    expect(mocks.sendTrackedInvoiceEmail).toHaveBeenCalledTimes(1)
  })
})
