/**
 * gnubok_categorize_transaction with document_id: one proposal attaches the
 * underlag and books the bank row. Staging runs the attach's own dry run (the
 * fit check, a document another verifikat holds) beside the booking's, whose
 * preview reads the document as the row's underlag; the approval pins it
 * first (commit-categorize-document.test.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Whether the underlag is booked already (lib/operations/booked-invoice-warning.ts,
// tested there): here only that the door asks and obeys.
const bookedInvoiceWarningsMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []))
vi.mock('@/lib/operations/booked-invoice-warning', () => ({
  bookedInvoiceWarnings: (...args: unknown[]) => bookedInvoiceWarningsMock(...args),
}))
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({
  stagedFiledVatNote: async () => null,
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn().mockResolvedValue({ locked: false }),
}))
const { attach, categorize } = vi.hoisted(() => ({ attach: vi.fn(), categorize: vi.fn() }))
vi.mock('@/lib/transactions/document-attach', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/document-attach')>()),
  attachDocumentToTransaction: (...args: unknown[]) => attach(...args),
}))
vi.mock('@/lib/transactions/categorize-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/categorize-core')>()),
  categorizeTransaction: (...args: unknown[]) => categorize(...args),
}))

import { createQueuedMockSupabase, makeTransaction } from '@/tests/helpers'
import { tools } from '../server'

const tool = tools.find((t) => t.name === 'gnubok_categorize_transaction')!

const TX = '11111111-1111-4111-8111-111111111111'
const DOC = '22222222-2222-4222-8222-222222222222'

function dryRunBooking() {
  const transaction = makeTransaction({ id: TX, amount: -120, currency: 'SEK', merchant_name: 'GitHub', date: '2026-12-01' })
  return {
    ok: true,
    dryRun: true,
    preview: {
      category: 'expense_software',
      transaction,
      mappingResult: { debit_account: '6910', credit_account: '1930', vat_lines: [] },
      lines: [
        { account_number: '6910', debit_amount: 120, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 120 },
      ],
      would_create_journal_entry: true,
      already_had_journal_entry: false,
      underlag: { document_id: DOC, total: 120, vat_amount: 0, currency: 'SEK', matches_row_amount: true },
    },
  }
}

const ATTACH_PREVIEW = {
  transaction_description: 'GitHub',
  transaction_amount: -120,
  transaction_currency: 'SEK',
  transaction_date: '2026-12-01',
  document_file_name: 'github-invoice.pdf',
  document_mime_type: 'application/pdf',
  document_vendor_name: 'GitHub',
  document_amount: 120,
  document_currency: 'SEK',
  document_invoice_date: '2026-12-01',
  moves_from_transaction_ids: [],
}

function stage(args: Record<string, unknown>) {
  const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
  // The staging's own reads (the booking's dry run is mocked).
  enqueue({ data: null, error: null })
  enqueue({ data: null, error: null })
  enqueue({ data: [], error: null }) // open operations on this row: none (crm#1264)
  enqueue({ data: { id: 'op-1' }, error: null })
  return {
    run: () =>
      tool.execute({ transaction_id: TX, category: 'expense_software', account_override: '6910', ...args }, 'company-1', 'user-1', supabase as never),
    inserted: () =>
      findCalls('pending_operations', 'insert')[0]?.[0] as { params?: Record<string, unknown>; preview_data?: Record<string, unknown> } | undefined,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  categorize.mockResolvedValue(dryRunBooking())
  attach.mockResolvedValue({ ok: true, dryRun: true, preview: ATTACH_PREVIEW })
})

describe('gnubok_categorize_transaction: document_id', () => {
  it('lists document_id and mismatch_reason as optional strings', () => {
    const schema = tool.inputSchema as { properties: Record<string, { type: string }>; required: string[] }
    expect(schema.properties.document_id.type).toBe('string')
    expect(schema.properties.mismatch_reason.type).toBe('string')
    expect(schema.properties.copy.type).toBe('boolean')
    expect(schema.required).not.toContain('document_id')
    expect(tool.description).toContain('document_id')
  })

  it('says on the proposal which verifikat the same invoice is booked on already', async () => {
    const message_sv = 'Fakturanummer 1042 från Exempel AB är redan bokfört på verifikat A123. Är det en kopia ska den inte bokföras igen.'
    bookedInvoiceWarningsMock.mockResolvedValueOnce([{ code: 'INVOICE_ALREADY_BOOKED', message_sv, message_en: 'en', details: {} }])
    const s = stage({ document_id: DOC })
    await s.run()

    expect(s.inserted()?.preview_data?.compliance_warning).toContain(message_sv)
    expect(bookedInvoiceWarningsMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      { transactionIds: [TX], documentId: DOC, lines: dryRunBooking().preview.lines.map((line) => expect.objectContaining(line)) },
      expect.anything(),
    )
  })

  it('stages one proposal that pins the document and books the row', async () => {
    const s = stage({ document_id: DOC, mismatch_reason: 'Delbetalning' })
    await s.run()

    // The booking's dry run reads the document as the row's underlag.
    expect(categorize.mock.calls[0][5]).toMatchObject({ dryRun: true, pinDocumentId: DOC })
    // The attach's own dry run, with the fit check the attach tool runs.
    expect(attach).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      TX,
      DOC,
      expect.objectContaining({ dryRun: true, checkFit: true, mismatchReason: 'Delbetalning' }),
    )
    const row = s.inserted()
    expect(row?.params).toMatchObject({ transaction_id: TX, document_id: DOC, mismatch_reason: 'Delbetalning', account_override: '6910' })
    // The review shows the file (proposalDocumentRef reads document_file_name).
    expect(row?.preview_data).toMatchObject({
      document_file_name: 'github-invoice.pdf',
      document_mime_type: 'application/pdf',
      attach_document: expect.objectContaining({ document_vendor_name: 'GitHub', will_overwrite_existing: false }),
      underlag: expect.objectContaining({ document_id: DOC }),
    })
  })

  it('stages nothing when the document does not fit the row', async () => {
    attach.mockResolvedValue({ ok: false, code: 'DOC_ROW_MISMATCH', details: { kind: 'other_purchase' } })
    const s = stage({ document_id: DOC })

    await expect(s.run()).rejects.toMatchObject({ code: 'DOC_ROW_MISMATCH' })
    expect(s.inserted()).toBeUndefined()
  })

  // Only the attach tool's own card shows a replaced pin or a document taken
  // off another transaction: such a pin is staged there, never folded in here.
  it.each([
    ['replaces the document the row holds', { replaces_document: true }, /already holds another document/],
    ['takes the document off another transaction', { moves_from_transaction_ids: ['33333333-3333-4333-8333-333333333333'] }, /sits on another unbooked transaction/],
  ])('stages nothing when the pin %s', async (_case, extra, message) => {
    attach.mockResolvedValue({ ok: true, dryRun: true, preview: { ...ATTACH_PREVIEW, ...extra } })
    const s = stage({ document_id: DOC })

    await expect(s.run()).rejects.toThrow(message)
    expect(s.inserted()).toBeUndefined()
  })

  // One invoice paid in two card charges: each row is staged with copy: true,
  // so whichever is approved second gets a copy instead of a refusal.
  it('stages copy: true and judges the pin with it', async () => {
    attach.mockResolvedValue({ ok: true, dryRun: true, preview: { ...ATTACH_PREVIEW, copy_of_document_id: DOC } })
    const s = stage({ document_id: DOC, copy: true })
    await s.run()

    expect(attach).toHaveBeenCalledWith(expect.anything(), TX, DOC, expect.objectContaining({ dryRun: true, checkFit: true, copy: true }))
    expect(s.inserted()?.params).toMatchObject({ transaction_id: TX, document_id: DOC, copy: true })
    expect(s.inserted()?.preview_data).toMatchObject({ attach_document: expect.objectContaining({ copy_of_document_id: DOC }) })
  })

  it('stages no copy unless it is asked for', async () => {
    const s = stage({ document_id: DOC })
    await s.run()

    expect(attach).toHaveBeenCalledWith(expect.anything(), TX, DOC, expect.objectContaining({ copy: false }))
    expect(s.inserted()?.params).not.toHaveProperty('copy')
  })

  it('never replaces the document the row holds, copy or not', async () => {
    attach.mockResolvedValue({ ok: true, dryRun: true, preview: { ...ATTACH_PREVIEW, replaces_document: true } })
    const s = stage({ document_id: DOC, copy: true })

    await expect(s.run()).rejects.toThrow(/already holds another document/)
    expect(s.inserted()).toBeUndefined()
  })

  it('points a document another verifikat holds to the same call with copy: true', async () => {
    attach.mockResolvedValue({
      ok: false,
      code: 'DOC_ATTACH_OTHER_VERIFIKAT',
      details: { journal_entry_id: 'je-9', next: { tool: 'gnubok_attach_document_to_transaction', args: { transaction_id: TX, document_id: DOC, copy: true } } },
    })
    const s = stage({ document_id: DOC, __keyScopes: ['transactions:write'] })
    const refusal = await s.run().then(() => null, (e: unknown) => e as { code: string; details: Record<string, unknown> })

    expect(refusal).toMatchObject({ code: 'DOC_ATTACH_OTHER_VERIFIKAT', details: { journal_entry_id: 'je-9' } })
    // The whole call, so the account the agent chose is not lost on the retry.
    expect(refusal!.details.next).toMatchObject({
      tool: 'gnubok_categorize_transaction',
      args: { transaction_id: TX, category: 'expense_software', account_override: '6910', document_id: DOC, copy: true, company_id: expect.any(String) },
    })
    expect((refusal!.details.next as { args: object }).args).not.toHaveProperty('__keyScopes')
    expect(s.inserted()).toBeUndefined()
  })

  it('says copy: true when another unbooked transaction holds the document', async () => {
    attach.mockResolvedValue({ ok: true, dryRun: true, preview: { ...ATTACH_PREVIEW, moves_from_transaction_ids: ['33333333-3333-4333-8333-333333333333'] } })

    await expect(stage({ document_id: DOC }).run()).rejects.toThrow(/copy: true/)
  })

  it('never takes this row\'s copy off the row it was moved to, nor answers with the call just sent', async () => {
    attach.mockResolvedValue({
      ok: true,
      dryRun: true,
      preview: { ...ATTACH_PREVIEW, copy_of_document_id: DOC, moves_from_transaction_ids: ['33333333-3333-4333-8333-333333333333'] },
    })
    const s = stage({ document_id: DOC, copy: true })
    const refusal = await s.run().then(() => '', (e: unknown) => (e as Error).message)

    expect(refusal).toContain('copy of the document was moved to another unbooked transaction (33333333-3333-4333-8333-333333333333)')
    // The attach tool's call, with copy kept: without it the original would move.
    expect(refusal).toContain('Stage gnubok_attach_document_to_transaction for it with copy: true')
    expect(refusal).not.toContain('send this call again')
    expect(s.inserted()).toBeUndefined()
  })

  it('refuses copy without document_id', async () => {
    const s = stage({ copy: true })

    await expect(s.run()).rejects.toThrow(/copy goes with document_id/)
    expect(categorize).not.toHaveBeenCalled()
  })

  it('refuses a malformed document_id before any dry run', async () => {
    const s = stage({ document_id: 'github.pdf' })

    await expect(s.run()).rejects.toThrow(/document_id/)
    expect(categorize).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
  })

  it('refuses mismatch_reason without document_id', async () => {
    const s = stage({ mismatch_reason: 'Delbetalning' })

    await expect(s.run()).rejects.toThrow(/mismatch_reason goes with document_id/)
    expect(categorize).not.toHaveBeenCalled()
  })

  it('stages a booking without document_id as before', async () => {
    const s = stage({})
    await s.run()

    expect(attach).not.toHaveBeenCalled()
    expect(categorize.mock.calls[0][5]).not.toHaveProperty('pinDocumentId')
    expect(s.inserted()?.params).not.toHaveProperty('document_id')
    expect(s.inserted()?.preview_data).not.toHaveProperty('attach_document')
  })
})
