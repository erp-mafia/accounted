/**
 * A received self-billed invoice registered with its document (document_id):
 * one approval registers the sale and gives it its file. Staging, the check
 * asked again before anything is written, and what is said when only the
 * document failed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeCustomer, makeInvoice, makeJournalEntry } from '@/tests/helpers'
import { createInvoiceJournalEntry } from '@/lib/bookkeeping/invoice-entries'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import { tools } from '../server'

vi.mock('@/lib/pending-operations/filed-vat-note', () => ({ stagedFiledVatNote: async () => null }))
vi.mock('@/lib/bookkeeping/invoice-entries', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/bookkeeping/invoice-entries')>(),
  createInvoiceJournalEntry: vi.fn(),
}))

const createInvoice = tools.find((tool) => tool.name === 'gnubok_create_self_billed_invoice')!
const customer = makeCustomer({ id: '4cf22bcf-df63-4650-ae22-004d290f8310' })
const input = {
  customer_id: customer.id,
  external_invoice_number: 'SB-42',
  invoice_date: '2026-10-02',
  received_date: '2026-10-03',
  due_date: '2026-11-02',
  currency: 'SEK',
  items: [{ description: 'Konsulttid', quantity: 2, unit_price: 1000, vat_rate: 25 }],
}

const DOCUMENT_ID = '7d0f0f52-3f7b-4c55-9d43-0a4b1a0d6c11'
const INBOX_ITEM_ID = '1f6a3c0e-9b57-4f0e-8a59-6a2f5b7c9d22'
const VOUCHER_ID = '550e8400-e29b-41d4-a716-446655440000'
const OTHER_VOUCHER_ID = '660e8400-e29b-41d4-a716-446655440000'

const pdf = {
  id: DOCUMENT_ID,
  file_name: 'sjalvfaktura.pdf',
  mime_type: 'application/pdf',
  journal_entry_id: null as string | null,
  is_current_version: true,
}
const heldPdf = { ...pdf, journal_entry_id: OTHER_VOUCHER_ID }
const holder = { status: 'posted', voucher_series: 'A', voucher_number: 7 }

const invoice = makeInvoice({
  id: 'invoice-1', invoice_number: null, external_invoice_number: 'SB-42', is_self_billed: true, status: 'sent', total: 2500,
})
const postedEntry = {
  id: VOUCHER_ID, entry_date: input.invoice_date, description: 'Självfaktura', voucher_series: 'B', voucher_number: 19,
  status: 'posted', fiscal_period_id: null,
}

type Method = 'accrual' | 'cash'
type Read = { data?: unknown; error?: { message: string } }

beforeEach(() => vi.clearAllMocks())

/** Stage with a document; `reads` is what looking the document up answers. */
async function stageWith(method: Method, sentId: string, reads: Read[]) {
  const mock = createQueuedMockSupabase()
  mock.enqueueMany([{ data: customer }, { data: { accounting_method: method } }, ...reads])
  if (method === 'accrual') mock.enqueueMany([{ data: {} }, { data: { id: 'period-1', is_closed: false } }])
  mock.enqueue({ data: { id: 'op-1' } })
  await createInvoice.execute({ ...input, document_id: sentId }, 'company-1', 'user-1', mock.supabase as never)
  const row = mock.findCall('pending_operations', 'insert')?.[0] as PendingOperation
  return { findCalls: mock.findCalls, operation: { ...row, id: 'op-1', status: 'pending' } as PendingOperation }
}

/** Approve with the given answers, in the order the approval asks. */
async function approveWith(operation: PendingOperation, answers: Read[]) {
  const mock = createQueuedMockSupabase()
  mock.enqueueMany(answers)
  const result = await commitPendingOperation(mock.supabase as never, 'user-1', 'company-1', operation)
  return { result, findCall: mock.findCall, findCalls: mock.findCalls }
}

/** The claim, the document asked again, and the registration itself. */
const registration = (method: Method): Read[] => [
  { data: { id: 'op-1' } },
  { data: pdf },
  { data: customer },
  { data: { accounting_method: method, entity_type: 'aktiebolag' } },
  { data: invoice },
  {},
  { data: invoice },
  ...(method === 'accrual' ? [{}] : []),
  { data: { ...invoice, journal_entry_id: method === 'accrual' ? VOUCHER_ID : null } },
]

describe('staging', () => {
  it('stages the document with its name and type, for the approver to see', async () => {
    const { operation, findCalls } = await stageWith('accrual', DOCUMENT_ID, [{ data: pdf }])
    expect(operation.params).toMatchObject({ document_id: DOCUMENT_ID, external_invoice_number: 'SB-42' })
    expect(operation.preview_data).toMatchObject({
      document_id: DOCUMENT_ID, document_file_name: 'sjalvfaktura.pdf', document_mime_type: 'application/pdf',
    })
    expect(operation.preview_data).not.toHaveProperty('resolved_from_inbox_item_id')
    expect(findCalls('document_attachments', 'eq')).toEqual([['id', DOCUMENT_ID], ['company_id', 'company-1']])
  })

  it('takes an inbox item id for the document that item holds', async () => {
    const { operation } = await stageWith('accrual', INBOX_ITEM_ID, [
      { data: null },
      { data: [{ id: INBOX_ITEM_ID, document_id: DOCUMENT_ID }] },
      { data: pdf },
    ])
    expect(operation.params).toMatchObject({ document_id: DOCUMENT_ID })
    expect(operation.preview_data).toMatchObject({ document_id: DOCUMENT_ID, resolved_from_inbox_item_id: INBOX_ITEM_ID })
  })

  it.each<[string, Read[]]>([
    ['is not in the company', [{ data: null }, { data: [] }]],
    ['is a superseded version', [{ data: { ...pdf, is_current_version: false } }, { data: [] }]],
  ])('refuses a document that %s', async (_case, reads) => {
    await expect(stageWith('accrual', DOCUMENT_ID, reads)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('refuses a document another verifikat holds, and names it', async () => {
    const refused = await stageWith('accrual', DOCUMENT_ID, [{ data: heldPdf }, { data: holder }]).catch((error: unknown) => error)
    expect(refused).toMatchObject({ code: 'DOC_LINK_ALREADY_LINKED' })
    expect((refused as Error).message).toMatch(/A7[\s\S]*does not book this sale already/)
  })

  it('takes it under the cash method, where the link is a reference', async () => {
    const { operation } = await stageWith('cash', DOCUMENT_ID, [{ data: heldPdf }])
    expect(operation.params).toMatchObject({ document_id: DOCUMENT_ID })
  })

  it('answers a keyed retry with the first answer, though the verifikat it posted now holds the document', async () => {
    const mock = createQueuedMockSupabase()
    const call = { ...input, document_id: DOCUMENT_ID, idempotency_key: 'key-1' }
    const run = (args: Record<string, unknown> = call) =>
      createInvoice.execute(args, 'company-1', 'user-1', mock.supabase as never)
    /** Everything read before the key is looked up. */
    const reads = (document: Read[]): Read[] => [
      { data: customer }, { data: { accounting_method: 'accrual' } }, ...document,
      { data: {} }, { data: { id: 'period-1', is_closed: false } },
    ]
    mock.enqueueMany([...reads([{ data: pdf }]), { data: null }, { data: { id: 'op-1' } }])
    await run()
    const stored = mock.findCall('idempotency_keys', 'insert')?.[0] as Record<string, unknown>
    mock.reset()

    const held: Read[] = [{ data: heldPdf }, { data: holder }]
    mock.enqueueMany([...reads(held), { data: { ...stored, state: 'completed' } }])
    await expect(run()).resolves.toMatchObject({ operation_id: 'op-1', idempotency_replay: true })

    // Without a first answer to replay the refusal stands, in a dry run too.
    mock.reset()
    mock.enqueueMany([...reads(held), { data: null }])
    await expect(run()).rejects.toMatchObject({ code: 'DOC_LINK_ALREADY_LINKED' })
    mock.enqueueMany(reads(held))
    await expect(run({ ...call, dry_run: true })).rejects.toMatchObject({ code: 'DOC_LINK_ALREADY_LINKED' })
    expect(mock.findCalls('pending_operations', 'insert')).toEqual([])
  })
})

describe('approval', () => {
  it('puts the document on the verifikat the registration posts, and its inbox item with it', async () => {
    const { operation } = await stageWith('accrual', DOCUMENT_ID, [{ data: pdf }])
    vi.mocked(createInvoiceJournalEntry).mockResolvedValue(makeJournalEntry({ id: VOUCHER_ID }))

    const { result, findCall, findCalls } = await approveWith(operation, [
      ...registration('accrual'),
      { data: pdf },
      { data: postedEntry },
      { data: { id: VOUCHER_ID } },
      { data: { ...pdf, journal_entry_id: VOUCHER_ID } },
      { data: [{ id: INBOX_ITEM_ID }] },
      {},
    ])

    expect(result).toMatchObject({
      status: 'committed',
      data: { invoice_id: 'invoice-1', document_id: DOCUMENT_ID, journal_entry_id: VOUCHER_ID },
    })
    expect(findCall('document_attachments', 'update')?.[0]).toMatchObject({
      journal_entry_id: VOUCHER_ID,
      link_evidence: expect.objectContaining({ rule_id: 'self_billed_own_document' }),
    })
    expect(findCall('invoice_inbox_items', 'update')?.[0]).toEqual({ created_journal_entry_id: VOUCHER_ID })
    expect(findCalls('invoice_underlag', 'insert')).toEqual([])
    expect(findCall('invoices', 'insert')?.[0]).not.toHaveProperty('document_id')
  })

  it('links it to the invoice under the cash method, which posts nothing yet', async () => {
    const { operation } = await stageWith('cash', DOCUMENT_ID, [{ data: pdf }])

    const { result, findCall, findCalls } = await approveWith(operation, [
      ...registration('cash'),
      { data: { id: 'invoice-1', invoice_number: null, is_self_billed: true, document_type: 'invoice', journal_entry_id: null } },
      { data: [] },
      { data: [pdf] },
      {},
      { data: [] },
      {},
    ])

    expect(result).toMatchObject({ status: 'committed', data: { document_id: DOCUMENT_ID, journal_entry_id: null } })
    expect(findCall('invoice_underlag', 'insert')?.[0]).toEqual({
      company_id: 'company-1', invoice_id: 'invoice-1', document_id: DOCUMENT_ID,
    })
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it.each<[string, Read[], string]>([
    ['taken by another verifikat', [{ data: heldPdf }, { data: holder }], 'DOC_LINK_ALREADY_LINKED'],
    ['gone', [{ data: null }], 'DOC_NOT_FOUND'],
  ])('registers nothing when the document is %s since the staging', async (_case, reads, code) => {
    const { operation } = await stageWith('accrual', DOCUMENT_ID, [{ data: pdf }])

    const { result, findCalls } = await approveWith(operation, [{ data: { id: 'op-1' } }, ...reads])

    expect(result).toMatchObject({
      code, operation_status: 'rejected', error: expect.stringContaining('Självfakturan registrerades inte.'),
    })
    expect(findCalls('invoices', 'insert')).toEqual([])
    expect(createInvoiceJournalEntry).not.toHaveBeenCalled()
  })

  it('stays pending when the document cannot be read, and writes nothing', async () => {
    const { operation } = await stageWith('accrual', DOCUMENT_ID, [{ data: pdf }])

    const { result, findCalls } = await approveWith(operation, [
      { data: { id: 'op-1' } },
      { data: null, error: { message: 'connection reset' } },
    ])

    expect(result).toMatchObject({ code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(findCalls('invoices', 'insert')).toEqual([])
  })

  it('says the sale is booked when only the document failed, so nobody registers it twice', async () => {
    const { operation } = await stageWith('accrual', DOCUMENT_ID, [{ data: pdf }])
    vi.mocked(createInvoiceJournalEntry).mockResolvedValue(makeJournalEntry({ id: VOUCHER_ID }))

    const { result, findCalls } = await approveWith(operation, [
      ...registration('accrual'),
      { data: pdf },
      { data: postedEntry },
      { data: { id: VOUCHER_ID } },
      { data: null, error: { message: 'connection reset' } },
      { data: { id: 'op-1' } },
    ])

    expect(result).toMatchObject({
      code: 'partial_commit',
      operation_status: 'failed_partial',
      data: { posted_ids: { invoice_id: 'invoice-1', journal_entry_id: VOUCHER_ID } },
      error: expect.stringContaining('Registrera den inte en gång till.'),
    })
    expect(findCalls('invoices', 'delete')).toEqual([])
  })
})
