import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  MAX_UNDERLAG_PER_INVOICE,
  attachInvoiceUnderlag,
  detachInvoiceUnderlag,
  listInvoiceUnderlag,
} from '../invoice-underlag'

const COMPANY = 'company-1'
const INVOICE = '33333333-3333-4333-8333-333333333333'
const DOC_A = '11111111-1111-4111-8111-111111111111'
const DOC_B = '22222222-2222-4222-8222-222222222222'
const MISSING_TABLE = { code: 'PGRST205', message: "Could not find the table 'public.invoice_underlag' in the schema cache" }

function underlagRow(documentId: string, fileName: string, voucher?: { series: string; number: number }) {
  return {
    document_id: documentId,
    created_at: '2026-11-06T10:00:00.000Z',
    document: {
      file_name: fileName,
      mime_type: 'application/pdf',
      file_size_bytes: 2048,
      journal_entry_id: voucher ? 'je-1' : null,
      created_at: '2026-10-02T08:00:00.000Z',
      journal_entry: voucher ? { voucher_series: voucher.series, voucher_number: voucher.number } : null,
    },
  }
}

/** A självfaktura and what sits on the verifikat its registration posted. */
const VOUCHER = 'je-registration'
const SELF_BILLED = { id: INVOICE, invoice_number: null, is_self_billed: true, document_type: 'invoice', journal_entry_id: VOUCHER }
const onVoucher = (id: string, fileName: string, over: Record<string, unknown> = {}) => ({
  id,
  original_id: null,
  is_current_version: true,
  ...underlagRow(id, fileName, { series: 'B', number: 19 }).document,
  journal_entry_id: VOUCHER,
  ...over,
})

describe('invoice underlag', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>
  let ctx: { supabase: SupabaseClient; companyId: string }

  beforeEach(() => {
    vi.clearAllMocks()
    mock = createQueuedMockSupabase()
    ctx = { supabase: mock.supabase as unknown as SupabaseClient, companyId: COMPANY }
  })

  describe('listInvoiceUnderlag', () => {
    it('answers 404 for an invoice outside the company', async () => {
      mock.enqueue({ data: null })

      expect(await listInvoiceUnderlag(ctx, INVOICE)).toEqual({ ok: false, code: 'INVOICE_NOT_FOUND' })
    })

    it('lists each document with its own verifikat, never changed by the link', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [underlagRow(DOC_A, 'dahl-88412.pdf', { series: 'b', number: 14 }), underlagRow(DOC_B, 'tidrapport.pdf')] })

      const outcome = await listInvoiceUnderlag(ctx, INVOICE)

      expect(outcome).toEqual({
        ok: true,
        data: {
          invoice_id: INVOICE,
          underlag: [
            {
              document_id: DOC_A,
              file_name: 'dahl-88412.pdf',
              mime_type: 'application/pdf',
              file_size_bytes: 2048,
              journal_entry_id: 'je-1',
              voucher: 'B14',
              document_created_at: '2026-10-02T08:00:00.000Z',
              attached_at: '2026-11-06T10:00:00.000Z',
              on_registration_voucher: false,
            },
            expect.objectContaining({ document_id: DOC_B, journal_entry_id: null, voucher: null }),
          ],
        },
      })
      const filters = mock.calls.filter((c) => c.table === 'invoice_underlag' && c.method === 'eq').map((c) => c.args)
      expect(filters).toContainEqual(['company_id', COMPANY])
      expect(filters).toContainEqual(['invoice_id', INVOICE])
      // A quote, proforma or delivery note is not an invoice the underlag can rest on.
      const invoiceFilters = mock.calls.filter((c) => c.table === 'invoices' && c.method === 'eq').map((c) => c.args)
      expect(invoiceFilters).toContainEqual(['company_id', COMPANY])
      expect(invoiceFilters).toContainEqual(['document_type', 'invoice'])
    })

    describe('a självfaktura whose file sits on the verifikat its registration posted', () => {
      it('lists it, though no link was ever made', async () => {
        mock.enqueue({ data: SELF_BILLED })
        mock.enqueue({ data: [] }) // no link
        mock.enqueue({ data: [onVoucher(DOC_A, 'sjalvfaktura.pdf')] })

        expect(await listInvoiceUnderlag(ctx, INVOICE)).toEqual({
          ok: true,
          data: {
            invoice_id: INVOICE,
            underlag: [
              {
                document_id: DOC_A,
                file_name: 'sjalvfaktura.pdf',
                mime_type: 'application/pdf',
                file_size_bytes: 2048,
                journal_entry_id: VOUCHER,
                voucher: 'B19',
                document_created_at: '2026-10-02T08:00:00.000Z',
                attached_at: '2026-10-02T08:00:00.000Z', // no link: when it reached the archive
                on_registration_voucher: true,
              },
            ],
          },
        })
        // The company's own, its link not struck.
        const filters = mock.calls.filter((c) => c.table === 'document_attachments').map((c) => [c.method, ...c.args])
        expect(filters).toContainEqual(['eq', 'company_id', COMPANY])
        expect(filters).toContainEqual(['eq', 'journal_entry_id', VOUCHER])
        expect(filters).toContainEqual(['is', 'link_struck_at', null])
      })

      it('lists it once when it is linked too, and first', async () => {
        mock.enqueue({ data: SELF_BILLED })
        mock.enqueue({ data: [underlagRow(DOC_B, 'grossist.pdf'), underlagRow(DOC_A, 'sjalvfaktura.pdf', { series: 'B', number: 19 })] })
        mock.enqueue({ data: [onVoucher(DOC_A, 'sjalvfaktura.pdf')] })

        const outcome = await listInvoiceUnderlag(ctx, INVOICE)

        expect(outcome).toMatchObject({
          ok: true,
          data: {
            underlag: [
              { document_id: DOC_A, attached_at: '2026-11-06T10:00:00.000Z', on_registration_voucher: true },
              { document_id: DOC_B, on_registration_voucher: false },
            ],
          },
        })
        expect((outcome as { data: { underlag: unknown[] } }).data.underlag).toHaveLength(2)
      })

      it('a file replaced on the verifikat is listed as the version that counts, once', async () => {
        mock.enqueue({ data: SELF_BILLED })
        mock.enqueue({ data: [underlagRow(DOC_A, 'v1.pdf', { series: 'B', number: 19 })] })
        mock.enqueue({ data: [onVoucher(DOC_A, 'v1.pdf', { is_current_version: false }), onVoucher(DOC_B, 'v2.pdf', { original_id: DOC_A })] })

        const outcome = await listInvoiceUnderlag(ctx, INVOICE)

        expect((outcome as { data: { underlag: Array<{ document_id: string }> } }).data.underlag.map((u) => u.document_id)).toEqual([DOC_B])
      })

      it('a replaced file keeps its place before one added in between: the first is shown as the invoice', async () => {
        mock.enqueue({ data: SELF_BILLED })
        mock.enqueue({ data: [] })
        mock.enqueue({
          data: [
            onVoucher(DOC_A, 'v1.pdf', { is_current_version: false }),
            onVoucher('attachment', 'bilaga.pdf'),
            onVoucher(DOC_B, 'v2.pdf', { original_id: DOC_A }),
          ],
        })

        const outcome = await listInvoiceUnderlag(ctx, INVOICE)

        expect((outcome as { data: { underlag: Array<{ document_id: string }> } }).data.underlag.map((u) => u.document_id)).toEqual([DOC_B, 'attachment'])
      })

      it('an ordinary invoice reads no verifikat: its file there is the invoice itself', async () => {
        mock.enqueue({ data: { ...SELF_BILLED, invoice_number: '1042', is_self_billed: false } })
        mock.enqueue({ data: [] })

        expect(await listInvoiceUnderlag(ctx, INVOICE)).toEqual({ ok: true, data: { invoice_id: INVOICE, underlag: [] } })
        expect(mock.calls.some((c) => c.table === 'document_attachments')).toBe(false)
      })
    })

    it('answers an empty list while the table is not deployed yet', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: null } })
      mock.enqueue({ data: null, error: MISSING_TABLE })

      expect(await listInvoiceUnderlag(ctx, INVOICE)).toEqual({ ok: true, data: { invoice_id: INVOICE, underlag: [] } })
    })
  })

  describe('attachInvoiceUnderlag', () => {
    it('answers 404 for an invoice outside the company and writes nothing', async () => {
      mock.enqueue({ data: null })

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [DOC_A] }, { dryRun: false })

      expect(outcome).toEqual({ ok: false, code: 'INVOICE_NOT_FOUND' })
      expect(mock.findCall('invoice_underlag', 'insert')).toBeUndefined()
    })

    it('answers a document of another company exactly like a missing one, and links none of the set', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [] }) // no underlag yet
      mock.enqueue({ data: [{ id: DOC_A, file_name: 'a.pdf', is_current_version: true }] }) // DOC_B not in this company

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [DOC_A, DOC_B] }, { dryRun: false })

      expect(outcome).toEqual({
        ok: false,
        code: 'INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND',
        details: { document_ids: [DOC_B] },
      })
      expect(mock.findCall('document_attachments', 'eq')).toEqual(['company_id', COMPANY])
      expect(mock.findCall('invoice_underlag', 'insert')).toBeUndefined()
    })

    it('refuses a superseded version: the version that stands is linked instead', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [] })
      mock.enqueue({ data: [{ id: DOC_A, file_name: 'a.pdf', is_current_version: false }] })

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [DOC_A] }, { dryRun: false })

      expect(outcome).toMatchObject({ ok: false, code: 'INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND' })
    })

    it('holds an invoice to the per-invoice ceiling', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({
        data: Array.from({ length: MAX_UNDERLAG_PER_INVOICE }, (_, i) =>
          underlagRow(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, `${i}.pdf`),
        ),
      })
      mock.enqueue({ data: [{ id: DOC_A, file_name: 'a.pdf', is_current_version: true }] })

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [DOC_A] }, { dryRun: false })

      expect(outcome).toMatchObject({ ok: false, code: 'INVOICE_UNDERLAG_TOO_MANY' })
      expect(mock.findCall('invoice_underlag', 'insert')).toBeUndefined()
    })

    it('a dry run says what would be linked and writes nothing', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [underlagRow(DOC_A, 'a.pdf')] })
      mock.enqueue({ data: [{ id: DOC_B, file_name: 'dahl.pdf', is_current_version: true }] })

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [DOC_A, DOC_B] }, { dryRun: true })

      expect(outcome).toEqual({
        ok: true,
        dryRun: true,
        preview: {
          invoice_id: INVOICE,
          invoice_number: '1042',
          attach: [{ document_id: DOC_B, file_name: 'dahl.pdf' }],
          already_attached_document_ids: [DOC_A],
          underlag_count_after: 2,
        },
      })
      expect(mock.findCall('invoice_underlag', 'insert')).toBeUndefined()
    })

    it.each([
      ['another file', DOC_B, null, 2],
      ['the file that already sits there', DOC_A, null, 1],
      ['a later version of the file there', DOC_B, DOC_A, 1],
    ])('a dry run counts what sits on a självfaktura\'s own verifikat, as the list does: %s', async (_case, id, originalId, count) => {
      mock.enqueue({ data: SELF_BILLED })
      mock.enqueue({ data: [] }) // no link
      mock.enqueue({ data: [{ id, original_id: originalId, file_name: 'ny.pdf', is_current_version: true }] })
      mock.enqueue({ data: [onVoucher(DOC_A, 'sjalvfaktura.pdf')] })

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [id] }, { dryRun: true })

      expect(outcome).toMatchObject({ ok: true, preview: { attach: [{ document_id: id }], underlag_count_after: count } })
    })

    it('links new documents in the order given and leaves linked ones alone', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [underlagRow(DOC_A, 'a.pdf')] })
      mock.enqueue({ data: [{ id: DOC_B, file_name: 'b.pdf', is_current_version: true }] })
      mock.enqueue({ data: null }) // insert DOC_B
      mock.enqueue({ data: [underlagRow(DOC_A, 'a.pdf'), underlagRow(DOC_B, 'b.pdf')] })

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [DOC_A, DOC_B, DOC_B] }, { dryRun: false })

      expect(outcome).toMatchObject({ ok: true, data: { invoice_id: INVOICE, attached_document_ids: [DOC_B] } })
      expect(mock.findCalls('invoice_underlag', 'insert')).toEqual([
        [{ company_id: COMPANY, invoice_id: INVOICE, document_id: DOC_B }],
      ])
      // The document's own row is only read: its verifikat link is never written.
      expect(mock.findCall('document_attachments', 'update')).toBeUndefined()
    })

    it('treats a concurrent link of the same document as done', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: null } })
      mock.enqueue({ data: [] })
      mock.enqueue({ data: [{ id: DOC_A, file_name: 'a.pdf', is_current_version: true }] })
      mock.enqueue({ data: null, error: { code: '23505', message: 'duplicate key' } })
      mock.enqueue({ data: [underlagRow(DOC_A, 'a.pdf')] })

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [DOC_A] }, { dryRun: false })

      expect(outcome).toMatchObject({ ok: true, data: { underlag: [expect.objectContaining({ document_id: DOC_A })] } })
    })

    it('answers a retryable refusal while the table is not deployed yet', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: null, error: MISSING_TABLE })

      const outcome = await attachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_ids: [DOC_A] }, { dryRun: false })

      expect(outcome).toEqual({ ok: false, code: 'INVOICE_UNDERLAG_UNAVAILABLE' })
    })
  })

  describe('detachInvoiceUnderlag', () => {
    it('answers 404 for a document the invoice does not rest on', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [underlagRow(DOC_A, 'a.pdf')] })

      const outcome = await detachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_id: DOC_B }, { dryRun: false })

      expect(outcome).toEqual({ ok: false, code: 'INVOICE_UNDERLAG_NOT_FOUND', details: { document_id: DOC_B } })
      expect(mock.findCall('invoice_underlag', 'delete')).toBeUndefined()
    })

    it('a dry run names the file and writes nothing', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [underlagRow(DOC_A, 'a.pdf')] })

      const outcome = await detachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_id: DOC_A }, { dryRun: true })

      expect(outcome).toEqual({
        ok: true,
        dryRun: true,
        preview: { invoice_id: INVOICE, invoice_number: '1042', document_id: DOC_A, file_name: 'a.pdf' },
      })
      expect(mock.findCall('invoice_underlag', 'delete')).toBeUndefined()
    })

    it('removes only the link, company-scoped', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [underlagRow(DOC_A, 'a.pdf')] })
      mock.enqueue({ data: [{ id: 'link-1' }] })

      const outcome = await detachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_id: DOC_A }, { dryRun: false })

      expect(outcome).toEqual({ ok: true, data: { invoice_id: INVOICE, document_id: DOC_A, detached: true } })
      expect(mock.findCall('invoice_underlag', 'delete')).toBeDefined()
      const filters = mock.calls.filter((c) => c.table === 'invoice_underlag').map((c) => [c.method, ...c.args])
      expect(filters).toContainEqual(['eq', 'company_id', COMPANY])
      expect(filters).toContainEqual(['in', 'document_id', [DOC_A]])
      expect(mock.findCall('document_attachments', 'delete')).toBeUndefined()
    })

    describe('a självfaktura whose linked file was replaced on its own verifikat', () => {
      const DOC_V2 = '55555555-5555-4555-8555-555555555555'
      const OTHER = '44444444-4444-4444-8444-444444444444'
      const v1 = underlagRow(DOC_A, 'v1.pdf', { series: 'B', number: 19 })
      const v2 = underlagRow(DOC_V2, 'v2.pdf', { series: 'B', number: 19 })
      const links = [v1, { ...v2, document: { ...v2.document, original_id: DOC_A } }, underlagRow(OTHER, 'grossist.pdf')]
      const listed = [onVoucher(DOC_B, 'v3.pdf', { original_id: DOC_A })]

      it('the listed version removes every link made with a version of it, and no other', async () => {
        mock.enqueue({ data: SELF_BILLED })
        mock.enqueue({ data: links })
        mock.enqueue({ data: listed })
        mock.enqueue({ data: [{ id: 'link-1' }, { id: 'link-2' }] })

        const outcome = await detachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_id: DOC_B }, { dryRun: false })

        expect(outcome).toEqual({ ok: true, data: { invoice_id: INVOICE, document_id: DOC_B, detached: true } })
        expect(mock.findCall('invoice_underlag', 'in')).toEqual(['document_id', [DOC_A, DOC_V2]])
        expect(mock.findCall('document_attachments', 'delete')).toBeUndefined()
        expect(mock.findCall('document_attachments', 'update')).toBeUndefined()
      })

      it('a file no link names is 404: it is only on the verifikat', async () => {
        mock.enqueue({ data: SELF_BILLED })
        mock.enqueue({ data: [underlagRow(OTHER, 'grossist.pdf')] })
        mock.enqueue({ data: listed })

        const outcome = await detachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_id: DOC_B }, { dryRun: false })

        expect(outcome).toEqual({ ok: false, code: 'INVOICE_UNDERLAG_NOT_FOUND', details: { document_id: DOC_B } })
        expect(mock.findCall('invoice_underlag', 'delete')).toBeUndefined()
      })
    })

    it('answers 404 when a concurrent call removed it first', async () => {
      mock.enqueue({ data: { id: INVOICE, invoice_number: '1042' } })
      mock.enqueue({ data: [underlagRow(DOC_A, 'a.pdf')] })
      mock.enqueue({ data: [] })

      const outcome = await detachInvoiceUnderlag(ctx, { invoice_id: INVOICE, document_id: DOC_A }, { dryRun: false })

      expect(outcome).toMatchObject({ ok: false, code: 'INVOICE_UNDERLAG_NOT_FOUND' })
    })
  })
})
