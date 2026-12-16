/**
 * gnubok_categorize_transaction with document_id: one proposal attaches the
 * underlag and books the bank row. Staging runs the attach's own dry run (the
 * fit check, a document another verifikat holds) beside the booking's, whose
 * preview reads the document as the row's underlag; the approval pins it
 * first (commit-categorize-document.test.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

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
  enqueue({ data: [{ account_number: '6910', is_active: true }, { account_number: '1930', is_active: true }], error: null })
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
    expect(schema.required).not.toContain('document_id')
    expect(tool.description).toContain('document_id')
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
