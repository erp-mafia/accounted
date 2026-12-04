/**
 * Files emailed with a customer invoice after its PDF (its Bilagor): list
 * them, attach archived documents to a draft and take one off a draft. The
 * rules live in lib/invoices/invoice-attachments.ts, which the invoice
 * page's session routes and the send endpoints call too.
 *
 * Attaching and removing need only invoices:draft, the scope of a key that
 * creates and edits drafts: putting the files on a draft sends nothing, and
 * every door out of draft (send, mark sent, book, credit) stays on
 * invoices:write. The set changes only while the invoice is a draft that has
 * never been emailed; after that it is part of what the customer received.
 */
import { z } from 'zod'
import { LinkInvoiceAttachmentsSchema } from '@/lib/api/schemas'
import {
  linkInvoiceAttachments,
  listInvoiceAttachments,
  unlinkInvoiceAttachment,
} from '@/lib/invoices/invoice-attachments'
import { MAX_INVOICE_ATTACHMENTS } from '@/lib/invoices/invoice-attachment-limits'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const INVOICE_ID = z.string().uuid().describe('The customer invoice id.')
const DOCUMENT_ID = z.string().uuid().describe('An archived document id (document_id from GET /documents or an upload).')

const AttachmentOut = z.object({
  document_id: z.string().uuid(),
  file_name: z.string(),
  mime_type: z.string().nullable(),
  file_size_bytes: z.number().nullable(),
  created_at: z.string().describe('When the file was attached to the invoice. The email carries the files in this order.'),
})

const EXAMPLE_ATTACHMENT = {
  document_id: '4f1c…',
  file_name: 'tidrapport-oktober.pdf',
  mime_type: 'application/pdf',
  file_size_bytes: 48210,
  created_at: '2026-11-06T13:05:10Z',
}

const FIXED_NOTE =
  'Only a draft that has never been emailed takes changes: on any other invoice the call is 409 INVOICE_ATTACHMENTS_FIXED and nothing changes.'

export const invoicesAttachmentsList = defineOperation({
  id: 'invoices.attachments.list',
  kind: 'read',
  scope: 'invoices:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the files emailed with a customer invoice after its PDF (its attachments), in the order they are sent.',
    description:
      'Every email delivery of the invoice carries these files; an e-faktura over Peppol embeds them too. Works in every state of the invoice, so a draft can be checked before it is sent.',
    useWhen: 'You want to check which files go out with an invoice before sending it, or which went out with it.',
    doNotUseFor: 'The internal documents an invoice rests on, never sent (GET /invoices/{id}/underlag).',
    pitfalls: ['A Kivra or Billo mailbox and the PDF download do not carry the attachments.'],
    example: { response: { data: { invoice_id: '1d2e…', attachments: [EXAMPLE_ATTACHMENT] }, meta: META } },
  },
  input: z.object({ invoice_id: INVOICE_ID }),
  output: z.object({ invoice_id: z.string().uuid(), attachments: z.array(AttachmentOut) }),
  errorCodes: ['INVOICE_NOT_FOUND'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/invoices/:id/attachments',
    pathParams: { id: 'invoice_id' },
  },
  run: async (ctx, { invoice_id }) => {
    const { data: invoice, error } = await ctx.supabase
      .from('invoices')
      .select('id')
      .eq('id', invoice_id)
      .eq('company_id', ctx.companyId)
      .maybeSingle()
    if (error) throw error
    if (!invoice) return { ok: false, code: 'INVOICE_NOT_FOUND' }
    const attachments = await listInvoiceAttachments(ctx.supabase, ctx.companyId, invoice_id)
    return { ok: true, data: { invoice_id, attachments } }
  },
})

export const invoicesAttachmentsAttach = defineOperation({
  id: 'invoices.attachments.attach',
  kind: 'write',
  scope: 'invoices:draft',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Attach archived documents to a draft customer invoice, to be emailed with it after its PDF.',
    description: `Attaches each document in the order given; a document already attached stays once, so a repeat is harmless. Sends nothing: the invoice stays a draft to be checked and sent later. Answers the invoice's whole attachment list. ${FIXED_NOTE} Dry-runnable.`,
    useWhen:
      'A draft invoice should go out with a time report, a specification or a copy of a receipt invoiced onward. Upload a new file first (POST /documents) and attach its id.',
    doNotUseFor:
      'Documents the invoice rests on that the customer should not get (POST /invoices/{id}/underlag). Sending the invoice (POST /invoices/{id}/send, which also takes attachment_document_ids).',
    pitfalls: [
      FIXED_NOTE,
      'Every document must be a current version in the same company: anything else is 404 INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND and nothing is attached.',
      `At most ${MAX_INVOICE_ATTACHMENTS} files per invoice (400 INVOICE_ATTACHMENTS_TOO_MANY) and 25 MB together (400 INVOICE_ATTACHMENTS_TOO_LARGE).`,
    ],
    example: {
      request: { document_ids: ['4f1c…'] },
      response: { data: { invoice_id: '1d2e…', attachments: [EXAMPLE_ATTACHMENT] }, meta: META },
    },
  },
  input: LinkInvoiceAttachmentsSchema.extend({
    invoice_id: INVOICE_ID,
    document_ids: LinkInvoiceAttachmentsSchema.shape.document_ids.describe('The documents to attach, in the order the email carries them.'),
  }),
  output: z.object({ invoice_id: z.string().uuid(), attachments: z.array(AttachmentOut) }),
  errorCodes: [
    'INVOICE_NOT_FOUND',
    'INVOICE_ATTACHMENTS_FIXED',
    'INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND',
    'INVOICE_ATTACHMENTS_TOO_MANY',
    'INVOICE_ATTACHMENTS_TOO_LARGE',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/invoices/:id/attachments',
    pathParams: { id: 'invoice_id' },
  },
  run: async (ctx, { invoice_id, document_ids }, { dryRun }) => {
    const result = await linkInvoiceAttachments(ctx.supabase, ctx.companyId, invoice_id, document_ids, { dryRun })
    if (!result.ok) return { ok: false, code: result.code }
    if (dryRun) {
      return { ok: true, dryRun: true, preview: { invoice_id, attachments: result.value, attachment_count_after: result.value.length } }
    }
    return { ok: true, data: { invoice_id, attachments: result.value } }
  },
})

export const invoicesAttachmentsDetach = defineOperation({
  id: 'invoices.attachments.detach',
  kind: 'write',
  scope: 'invoices:draft',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Take one attached file off a draft customer invoice before it is sent.',
    description: `Removes only the attachment: the document stays in the archive like any other upload. ${FIXED_NOTE} Dry-runnable.`,
    useWhen: 'A wrong file was attached to a draft.',
    doNotUseFor: 'Deleting the document (DELETE /documents/{id}) or removing underlag (DELETE /invoices/{id}/underlag/{documentId}).',
    pitfalls: [FIXED_NOTE, 'A document that is not attached to the invoice is 404 INVOICE_ATTACHMENT_NOT_FOUND.'],
    example: { response: { data: { invoice_id: '1d2e…', document_id: '4f1c…', removed: true }, meta: META } },
  },
  input: z.object({ invoice_id: INVOICE_ID, document_id: DOCUMENT_ID }),
  output: z.object({ invoice_id: z.string().uuid(), document_id: z.string().uuid(), removed: z.literal(true) }),
  errorCodes: ['INVOICE_NOT_FOUND', 'INVOICE_ATTACHMENTS_FIXED', 'INVOICE_ATTACHMENT_NOT_FOUND'],
  http: {
    method: 'DELETE',
    path: '/api/v1/companies/:companyId/invoices/:id/attachments/:documentId',
    pathParams: { id: 'invoice_id', documentId: 'document_id' },
  },
  run: async (ctx, { invoice_id, document_id }, { dryRun }) => {
    const result = await unlinkInvoiceAttachment(ctx.supabase, ctx.companyId, invoice_id, document_id, { dryRun })
    if (!result.ok) return { ok: false, code: result.code }
    if (dryRun) return { ok: true, dryRun: true, preview: { invoice_id, document_id, remove: true } }
    return { ok: true, data: { invoice_id, document_id, removed: true as const } }
  },
})
