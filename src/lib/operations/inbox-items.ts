/**
 * Invoice-inbox (Underlag) operations: list and read inbox items, correct a
 * reading's fields, release a transaction match, discard an item, put a
 * discarded one back, and turn one into a registered supplier invoice. Rules
 * live in lib/documents/inbox-item-actions.ts, lib/operations/inbox-restore.ts
 * and lib/operations/inbox-convert.ts, shared with the dashboard routes.
 *
 * Stamping an item against a verifikat stays the hand-written v1 route
 * (POST /inbox-items/{id}/stamp).
 *
 * MCP: list, get, the reading and the conversion have hand-written tools
 * (gnubok_list_inbox_items, gnubok_get_inbox_item,
 * gnubok_set_inbox_extracted_data, gnubok_create_supplier_invoice_from_inbox),
 * so those operations are v1 only. Delete and unmatch get generated staged
 * tools. The deleted-items list and the restore are v1 only for now.
 */
import { z } from 'zod'
import { CreateSupplierInvoiceItemSchema, CreateSupplierInvoiceSchema, supplierInvoiceNumber } from '@/lib/api/schemas'
import {
  deleteInboxItem,
  getInboxItem,
  listInboxItemsPage,
  unmatchInboxItemTransaction,
  updateInboxItemFields,
  UpdateInboxItemFieldsSchema,
} from '@/lib/documents/inbox-item-actions'
import { accrualSuggestionForReading } from './stated-period-defaults'
import { previewWarningsNote } from './preview-warnings-note'
import {
  convertInboxItemToSupplierInvoice,
  stagedConversionParams,
  type StatedPeriodOutcome,
} from '@/lib/operations/inbox-convert'
import { listRemovedInboxItems, restoreInboxItem, REMOVED_INBOX_ITEMS_LIMIT } from '@/lib/operations/inbox-restore'
import { INTAKE_SOURCE_IDS } from '@/lib/intake/sources'
import { InboxPurchaseCategorySchema } from '@/lib/categories/inbox-purchase-category'
import { DocumentReadingSchema } from '@/lib/documents/reading/schema'
import { loadDocumentReading } from '@/lib/documents/reading/load'
import { peppolReader } from '@/lib/invoices/peppol-reading'
import { BankMatchNoMatchReasonSchema, BankMatchSchema } from '@/lib/documents/inbox-bank-match'
import { proposeBankMatchForInboxItem } from './inbox-bank-match'
import { sortInboxItem } from './inbox-sort'
import { defineOperation } from './types'
import { stagedTitle, titleWithin, type StagedTitle } from '@/lib/pending-operations/staged-title'
import { SUPPLIER_INVOICE_REGISTRATION_ERROR_CODES } from '@/lib/supplier-invoices/registration-purchase-rules'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const INBOX_ITEM_ID = z.string().uuid().describe('The inbox item id (inbox_item_id from the list).')

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)

/**
 * The staged delete's title from its preview: the supplier, and the file name
 * (or the e-mail subject when there is no file). Without them every staged
 * delete read the same in Granskning and the owner approved blind (crm#1411).
 */
export function deleteInboxItemTitle(preview: Record<string, unknown>): StagedTitle {
  const what = [text(preview.supplier_name), text(preview.file_name) ?? text(preview.email_subject)].filter(Boolean)
  return what.length > 0
    ? titleWithin(200, what.join(', '), (named) => stagedTitle('delete_inbox_item')`Ta bort post från Inkorgen: ${named}`)
    : stagedTitle('delete_inbox_item_unnamed')`Ta bort post från Inkorgen`
}

const UNDERLAG_STATUS = z
  .enum(['anchored', 'unlinked', 'unlinked_locked', 'anchored_elsewhere', 'unknown'])
  .nullable()
  .describe(
    'For a matched item whose transaction is booked: whether THIS item\'s document reached that verifikat (anchored) or not. Anchored also when the document is the underlag of the supplier invoice that verifikat pays: it then stays on the invoice\'s own verifikat, usually its registration. Null otherwise.',
  )

const InboxItemSummaryOut = z.object({
  inbox_item_id: z.string().uuid(),
  status: z.string().describe('received or error (extraction failed).'),
  source: z.string().describe('How it arrived: email, upload, api, whatsapp, ...'),
  created_at: z.string(),
  document_id: z.string().uuid().nullable(),
  kind_hint: z.string().nullable().describe("Declared kind: a +lev / +ver address tag, the type Arkiv queued it as, or a person's type in Dokument."),
  vendor_name: z.string().nullable().describe('Supplier name as read from the document.'),
  amount: z.number().nullable().describe('Total as read from the document, in its currency.'),
  currency: z.string().nullable(),
  invoice_date: z.string().nullable(),
  processed: z
    .boolean()
    .describe('True once the item is not open: a transaction match, a supplier invoice or a verifikat, Arkiv took it, or a verifikat holds its document.'),
  matched_supplier_id: z.string().uuid().nullable(),
  matched_transaction_id: z.string().uuid().nullable(),
  matched_transaction_journal_entry_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The verifikat that booked the matched transaction, when it is booked.'),
  created_supplier_invoice_id: z.string().uuid().nullable(),
  created_journal_entry_id: z.string().uuid().nullable(),
  underlag_status: UNDERLAG_STATUS,
  email_from: z.string().nullable(),
  email_subject: z.string().nullable(),
  email_received_at: z.string().nullable(),
  error_message: z.string().nullable(),
})

const EXAMPLE_ITEM = {
  inbox_item_id: '1b2c…',
  status: 'received',
  source: 'email',
  created_at: '2026-09-02T07:41:10Z',
  document_id: '4f1c…',
  kind_hint: null,
  vendor_name: 'Clas Ohlson AB',
  amount: 499,
  currency: 'SEK',
  invoice_date: '2026-09-01',
  processed: false,
  matched_supplier_id: null,
  matched_transaction_id: null,
  matched_transaction_journal_entry_id: null,
  created_supplier_invoice_id: null,
  created_journal_entry_id: null,
  underlag_status: null,
  email_from: 'kvitto@clasohlson.se',
  email_subject: 'Ditt kvitto',
  email_received_at: '2026-09-02T07:41:02Z',
  error_message: null,
}

export const inboxItemsList = defineOperation({
  id: 'inbox-items.list',
  kind: 'read',
  scope: 'documents:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List invoice-inbox items (Underlag) with a summary of what was read from each.',
    description:
      'Returns inbox items newest first: how each arrived, the document, the vendor, total, currency and date read from it, and its links (transaction match, supplier invoice, verifikat). processed is true once the item is not open: any link, Arkiv took it, or a verifikat holds its document; unprocessed_only=true returns only the open items, so a page can run short with a next_cursor. Cursor pagination: pass next_cursor back as cursor; null on the last page. The full reading and the e-mail text are on GET /inbox-items/{id}.',
    useWhen: 'You work the inbox: receipts and invoices waiting to be matched, converted or booked.',
    doNotUseFor:
      'The document archive as a whole (GET /documents) or supplier invoices already registered (GET /supplier-invoices).',
    pitfalls: [
      'amount is in the document\'s currency: compare with a transaction\'s amount only after converting.',
      'A matched item whose transaction is booked can still have underlag_status unlinked: the document did not reach the verifikat.',
      'The page is in data.inbox_items with data.next_cursor; a cursor that no longer decodes starts from the first page.',
      'A mail whose attachments were all in the inbox already files no new item: GET /inbox-items/inbound-mail lists every mail received and what became of it.',
    ],
    example: { response: { data: { inbox_items: [EXAMPLE_ITEM], next_cursor: null }, meta: META } },
  },
  input: z.object({
    status: z.enum(['received', 'error']).optional().describe('error = extraction failed.'),
    unprocessed_only: z
      .enum(['true', 'false'])
      .optional()
      .describe('true = only open items: no link, not in Arkiv, and no verifikat holds the document.'),
    cursor: z.string().optional().describe('next_cursor from the previous page. Omit for the first page.'),
    limit: z.coerce.number().int().min(1).max(100).optional().describe('Page size, 1-100 (default 50).'),
  }),
  output: z.object({ inbox_items: z.array(InboxItemSummaryOut), next_cursor: z.string().nullable() }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/inbox-items' },
  run: (ctx, input) => listInboxItemsPage(ctx, input),
})

export const inboxItemsGet = defineOperation({
  id: 'inbox-items.get',
  kind: 'read',
  scope: 'documents:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Read one inbox item with its full reading and e-mail text.',
    description:
      'Returns the item\'s summary plus the complete extracted_data (supplier, invoice, totals, line items, VAT breakdown), the e-mail body text and the document\'s file name. When the item has no reading of its own, the document\'s reading stands in. include=reading adds the one reading: each field under its EN 16931 name with its source (xml, vision, text, door, person) and evidence (exakt, stark, trolig, ditt_val). bank_match is the bank transaction the item looks already paid by (match on arrival), or null: a proposal, never a booking or a link. bank_match_no_match_reason says why the last check found none. accrual_suggestion is the service period the reading states that converting will periodise.',
    useWhen: 'You are about to correct the reading, convert the item to a supplier invoice or match it, and need every field.',
    doNotUseFor: 'Scanning the queue (GET /inbox-items) or downloading the file (GET /documents/{id}/download).',
    pitfalls: [
      'extracted_data is what was read, not what was booked: check it against the document before converting.',
      'To match an invoice to a purchase: extracted_data.invoice.purchaseOrderNumber is your purchase order number, when the document says that the number is yours, and extracted_data.lineItems has every line as read, with the article number of the supplier in articleNumber (the EAN when the line has only that). Both are missing on a document read before 2026-12-28 and null when the document has none. An e-invoice has more in include=reading, also one you received before.',
      'extracted_data.sellerIsOwnCompany true (with documentKind other and an empty supplier) means the seller on the document is the company itself: its own sales invoice, not a purchase. Never convert it to a supplier invoice or book a cost from it; link it to the payment it brought in, or leave it. If the reading got it wrong and the document is a purchase, say so through PATCH /inbox-items/{id}: the seller it really names and its documentKind. The other way round, a självfaktura the customer issued in the company\'s name that reads with the customer as the seller is no purchase either: PATCH /inbox-items/{id} with sellerIsOwnCompany true. extracted_data.buyerIsOtherCompany true means the buyer the document names (extracted_data.buyer) carries another company\'s organisationsnummer or VAT number: it was most likely received for someone else (a personal mailbox, another of the owner\'s companies). Ask the person before booking or registering it; if it is not the company\'s, remove it from the Inkorg.',
      'email_body_text can carry personal data: do not copy it into notes or descriptions.',
      'An id from another company answers 404 INBOX_ITEM_NOT_FOUND.',
      'reading.fields holds only fields something read; evidence is never the model\'s own confidence, and a value a person cleared is null with source person.',
      'bank_match is only a proposal, re-checked on every read (the bank transaction still unbooked and claimed by nothing else). To accept it for a receipt, pair it (POST /inbox-items/{id}/match-transaction) and book the transaction; for a supplier invoice, convert it (POST /inbox-items/{id}/convert), then POST /transactions/{bank_match.transaction_id}/match-supplier-invoice.',
      'An evidence_level of mojlig rests on the amount alone: nothing on the bank transaction names the seller. Show it to the person and pair it only once they have confirmed it is the payment.',
    ],
    example: {
      response: {
        data: {
          ...EXAMPLE_ITEM,
          extracted_data: { supplier: { name: 'Clas Ohlson AB' }, invoice: { invoiceDate: '2026-09-01', currency: 'SEK' }, totals: { total: 499 } },
          purchase_category: { code: 'expense.office.supplies', source: 'counterparty', level: 'Stark', version: 'pc-2026-10' },
          extraction_skipped: false,
          email_body_text: null,
          file_name: 'kvitto.pdf',
          updated_at: '2026-09-02T07:41:30Z',
          intake_source: 'intake_email',
          bank_match: {
            transaction_id: '7d3a…',
            date: '2026-09-01',
            amount: -499,
            currency: 'SEK',
            counterparty: 'CLAS OHLSON',
            basis: 'rule_amount_date',
            evidence_level: 'trolig',
          },
          bank_match_no_match_reason: null,
        },
        meta: META,
      },
    },
  },
  input: z.object({
    inbox_item_id: INBOX_ITEM_ID,
    include: z
      .enum(['reading'])
      .optional()
      .describe(
        'reading = add the one reading of the document: every field with its source and evidence level, your order number among them when the document has it, and on an e-invoice each line with its article numbers.',
      ),
  }),
  output: InboxItemSummaryOut.extend({
    extracted_data: z.record(z.string(), z.unknown()).nullable(),
    purchase_category: InboxPurchaseCategorySchema.nullable(),
    extraction_skipped: z.boolean(),
    email_body_text: z.string().nullable(),
    file_name: z.string().nullable(),
    updated_at: z.string(),
    intake_source: z
      .enum(INTAKE_SOURCE_IDS)
      .nullable()
      .describe(
        'The door it came through, one id across every channel: intake_email, mailbox, whatsapp, upload, peppol, partner_api, mcp, migration, system, ... `source` keeps the legacy value (upload covers several doors).',
      ),
    reading: DocumentReadingSchema.optional().describe('Only with include=reading.'),
    bank_match: BankMatchSchema.nullable().describe(
      'Match on arrival: the bank transaction the item looks already paid by, or null. evidence_level is exakt (OCR and amount), stark (amount and the payee\'s giro), trolig (amount, date and name) or mojlig (the amount alone, for a pair that is the only one both ways), never a score.',
    ),
    bank_match_no_match_reason: BankMatchNoMatchReasonSchema.nullable(),
    accrual_suggestion: z
      .object({
        period_start: z.string(),
        period_end: z.string(),
        months: z.number().int(),
        limit_sek: z.number().nullable(),
        note: z.string(),
      })
      .nullable()
      .describe(
        'The service period of two or more months the reading states, which converting the item puts on each line above zero when the invoice, its lines together, is at or above limit_sek (the accrual limit of the fiscal year; null under K3), or null: no such period, or kontantmetoden.',
      ),
  }),
  errorCodes: ['INBOX_ITEM_NOT_FOUND'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/inbox-items/:id',
    pathParams: { id: 'inbox_item_id' },
  },
  run: async (ctx, { inbox_item_id, include }) => {
    const outcome = await getInboxItem(
      ctx,
      inbox_item_id,
      include === 'reading'
        ? { reading: (supabase, companyId, target) => loadDocumentReading(supabase, companyId, target, peppolReader, { joinedEInvoice: true }) }
        : {},
    )
    if (!outcome.ok || outcome.dryRun) return outcome
    // What converting the item will spread over the months the invoice states.
    const accrual_suggestion = await accrualSuggestionForReading(
      ctx.supabase,
      ctx.companyId,
      outcome.data.extracted_data as Parameters<typeof accrualSuggestionForReading>[2],
    )
    return { ...outcome, data: { ...outcome.data, accrual_suggestion } }
  },
})

export const inboxItemsDelete = defineOperation({
  id: 'inbox-items.delete',
  kind: 'write',
  scope: 'documents:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Discard an inbox item that was never converted or booked.',
    description:
      'Takes the item out of the inbox. A document it carried stays in the archive with its own deletion rule (DELETE /documents/{id}), and the item as it was (its reading and e-mail fields) is kept with that document, so it can be put back (POST /inbox-items/{id}/restore) when the dry run\'s preview answers can_be_put_back true. Refused once the item became a supplier invoice or was booked. Idempotent. Dry-runnable.',
    useWhen: 'Spam, a duplicate delivery or a non-accounting e-mail landed in the inbox.',
    doNotUseFor: 'Deleting the document itself (DELETE /documents/{id}) or undoing a supplier invoice or verifikat.',
    pitfalls: [
      'A converted item returns 409 INBOX_ITEM_DELETE_CONVERTED; a booked one 409 INBOX_ITEM_DELETE_BOOKED.',
      'Not every removal can be undone: an item that carried no document (a mail without a readable attachment) keeps nothing, and one matched to a bank transaction, or whose document a verifikat holds, is not put back. The dry run\'s preview says which: can_be_put_back.',
      'Deleting the document afterwards (DELETE /documents/{id}) removes the kept item with it: then nothing can be put back.',
    ],
    example: { response: { data: { inbox_item_id: '1b2c…', deleted: true }, meta: META } },
  },
  input: z.object({ inbox_item_id: INBOX_ITEM_ID }),
  output: z.object({ inbox_item_id: z.string().uuid(), deleted: z.literal(true) }),
  errorCodes: ['INBOX_ITEM_NOT_FOUND', 'INBOX_ITEM_DELETE_CONVERTED', 'INBOX_ITEM_DELETE_BOOKED'],
  http: {
    method: 'DELETE',
    path: '/api/v1/companies/:companyId/inbox-items/:id',
    pathParams: { id: 'inbox_item_id' },
  },
  mcp: {
    name: 'gnubok_delete_inbox_item',
    title: 'Delete Inbox Item',
    description:
      'Stage discarding an inbox item (spam, duplicate delivery). Its document stays in the archive. The preview\'s can_be_put_back says whether a person can put the item back from Senast borttagna. Refused once the item became a supplier invoice or was booked.',
    // PH 243: "arkivera" is how people ask for it; the item leaves the Inkorg
    // and its document stays in the archive (Ta bort ur Inkorgen).
    keywords: [
      'ta bort inkorgspost',
      'radera från inkorgen',
      'skräppost inkorg',
      'dubblett inkorg',
      'arkivera inkorgspost',
      'fel företag',
      'archive inbox item',
    ],
    // The title is all Granskning's list shows: it names the item (crm#1411).
    stage: { pendingType: 'delete_inbox_item', title: (_input, preview = {}) => deleteInboxItemTitle(preview) },
  },
  run: async (ctx, { inbox_item_id }, { dryRun }) => {
    const outcome = await deleteInboxItem(ctx, inbox_item_id, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { inbox_item_id: outcome.data.id, deleted: true as const } }
  },
})

const RemovedInboxItemOut = z.object({
  inbox_item_id: z.string().uuid().describe('The item\'s own id, the one to put back.'),
  document_id: z.string().uuid().describe('The document it carried, still in the archive.'),
  file_name: z.string().nullable(),
  vendor_name: z.string().nullable().describe('Supplier name as read from the document.'),
  amount: z.number().nullable().describe('Total as read from the document, in its currency.'),
  currency: z.string().nullable(),
  email_from: z.string().nullable(),
  email_subject: z.string().nullable(),
  removed_at: z.string().describe('When it was deleted.'),
  removed_by: z
    .object({
      actor_type: z.string().describe('The door that deleted it: user, api_key, mcp_oauth, agent_chat, ...'),
      user_id: z.string().uuid().nullable().describe('The person who deleted it, or whom the key or agent acted for.'),
    })
    .describe('Who deleted it.'),
  removed_because: z
    .enum(['copy_of_booked', 'copy_of_open', 'private_purchase', 'not_a_document', 'filed_in_other_company', 'not_the_companys', 'invoice_settled'])
    .nullable()
    .describe(
      'Why the system took it out: a copy of a purchase already booked, the same document as an item still in the inbox (the later one is taken out), a private purchase from a personal mailbox, a mail that reads as no business document (a conversation, a notification), a document addressed to another of the mailbox owner\'s companies, filed in that company\'s inbox instead, a purchase that is not the company\'s (addressed to someone else, or a test or sample), or a mail that asks again for a registered invoice that has been paid or credited since it came. Null for any other removal.',
    ),
})

export const inboxItemsListRemoved = defineOperation({
  id: 'inbox-items.list-removed',
  kind: 'read',
  scope: 'documents:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the inbox items deleted most recently that can still be put back.',
    description: `Returns at most ${REMOVED_INBOX_ITEMS_LIMIT} deleted inbox items, newest deletion first, one per document: the file name, the vendor, total and currency of its reading, its e-mail sender and subject, when it was deleted and by whom. Only items that can be put back are listed: one that is in the inbox again, or whose document has since been booked or become the underlag of a supplier invoice, an expense claim or a bank transaction, is left out.`,
    useWhen: 'An inbox item was deleted by mistake and you need its id to put it back.',
    doNotUseFor: 'The inbox itself (GET /inbox-items) or the document archive (GET /documents).',
    pitfalls: [
      'Not a history of every deletion: an item deleted before deleted items were kept, one that carried no document and one whose document was deleted from the archive are never listed.',
      'The list is read from the newest deletions only, so it can be shorter than the limit after many items were put back.',
    ],
    example: {
      response: {
        data: {
          removed_items: [
            {
              inbox_item_id: '1b2c…',
              document_id: '4f1c…',
              file_name: 'kvitto.pdf',
              vendor_name: 'Clas Ohlson AB',
              amount: 499,
              currency: 'SEK',
              email_from: 'kvitto@clasohlson.se',
              email_subject: 'Ditt kvitto',
              removed_at: '2026-11-16T09:12:44Z',
              removed_by: { actor_type: 'user', user_id: '8a3e…' },
              removed_because: null,
            },
          ],
        },
        meta: META,
      },
    },
  },
  input: z.object({}),
  output: z.object({ removed_items: z.array(RemovedInboxItemOut) }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/inbox-items/removed' },
  run: (ctx) => listRemovedInboxItems(ctx),
})

export const inboxItemsRestore = defineOperation({
  id: 'inbox-items.restore',
  kind: 'write',
  scope: 'documents:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Put a deleted inbox item back in the inbox, as it was deleted.',
    description:
      'Re-creates the item under its own id with the reading, e-mail fields, source and arrival time it had when it was deleted: nothing is read again and no new usage is counted. It comes back open: a bank transaction it was matched to is not matched again. Works once per deletion. Refused when the item or its document is in the inbox again, when the document is on a verifikat or is the underlag of a supplier invoice, an expense claim or a bank transaction, and when a byte-identical copy is queued or booked. Dry-runnable.',
    useWhen: 'An inbox item was deleted by mistake (DELETE /inbox-items/{id}) and should be worked after all.',
    doNotUseFor:
      'Queueing an archive document that never was an inbox item (upload it: POST /inbox-items) or undoing a supplier invoice or verifikat.',
    pitfalls: [
      'The id is the deleted item\'s own inbox_item_id (GET /inbox-items/removed lists them), not the document id.',
      'A second call answers 409 INBOX_ITEM_RESTORE_IN_INBOX: read the inbox instead of retrying.',
      '404 INBOX_ITEM_RESTORE_NOT_FOUND also covers an id from another company and an item whose document was deleted from the archive.',
    ],
    example: { response: { data: { inbox_item_id: '1b2c…', document_id: '4f1c…', restored: true }, meta: META } },
  },
  input: z.object({ inbox_item_id: INBOX_ITEM_ID }),
  output: z.object({ inbox_item_id: z.string().uuid(), document_id: z.string().uuid(), restored: z.literal(true) }),
  errorCodes: [
    'INBOX_ITEM_RESTORE_NOT_FOUND',
    'INBOX_ITEM_RESTORE_IN_INBOX',
    'INBOX_ITEM_RESTORE_BOOKED',
    'INBOX_ITEM_RESTORE_LINKED',
    'INBOX_ITEM_RESTORE_DUPLICATE',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/inbox-items/:id/restore',
    pathParams: { id: 'inbox_item_id' },
  },
  run: async (ctx, { inbox_item_id }, { dryRun }) => {
    const outcome = await restoreInboxItem(ctx, inbox_item_id, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { inbox_item_id: outcome.data.id, document_id: outcome.data.document_id, restored: true as const } }
  },
})

export const inboxItemsUnmatchTransaction = defineOperation({
  id: 'inbox-items.unmatch-transaction',
  kind: 'write',
  scope: 'documents:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Release an inbox item\'s bank transaction match.',
    description:
      'Clears the item\'s matched transaction, and the transaction\'s document pin when it is still this item\'s document (a document from another source stays). Answers the released transaction. The item returns to the work queue. Idempotent. Dry-runnable.',
    useWhen: 'The item was paired with the wrong bank transaction, or should be paired again.',
    doNotUseFor:
      'Taking a document off a transaction directly (POST /transactions/{id}/detach-document) or undoing a booked verifikat (storno).',
    pitfalls: [
      'Once the transaction is booked with this document as underlag, the transaction pin cannot be cleared (the document is räkenskapsinformation); the item\'s own match is released regardless.',
      'An item with no match answers success with released_transaction_id null.',
    ],
    example: {
      response: { data: { inbox_item_id: '1b2c…', matched_transaction_id: null, released_transaction_id: '1f2e…' }, meta: META },
    },
  },
  input: z.object({ inbox_item_id: INBOX_ITEM_ID }),
  output: z.object({
    inbox_item_id: z.string().uuid(),
    matched_transaction_id: z.null(),
    released_transaction_id: z.string().uuid().nullable(),
  }),
  errorCodes: ['INBOX_ITEM_NOT_FOUND'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/inbox-items/:id/unmatch-transaction',
    pathParams: { id: 'inbox_item_id' },
  },
  mcp: {
    name: 'gnubok_unmatch_inbox_item_transaction',
    title: 'Unmatch Inbox Item Transaction',
    description:
      'Stage releasing an inbox item\'s bank transaction match (a wrong pairing). Also clears the transaction\'s document pin while it is still this item\'s document. The item returns to the work queue.',
    keywords: ['avbryt matchning', 'fel transaktion', 'koppla bort transaktion', 'inkorg matchning'],
    stage: { pendingType: 'unmatch_inbox_item_transaction', title: () => stagedTitle('unmatch_inbox_item_transaction')`Avbryt matchning av inkorgspost` },
  },
  run: async (ctx, { inbox_item_id }, { dryRun }) => {
    const outcome = await unmatchInboxItemTransaction(ctx, inbox_item_id, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    // Open again: match on arrival looks in the bank for its payment.
    await proposeBankMatchForInboxItem(ctx.supabase, ctx.companyId, inbox_item_id, ctx.log)
    return {
      ok: true,
      data: {
        inbox_item_id: outcome.data.id,
        matched_transaction_id: null,
        released_transaction_id: outcome.data.released_transaction_id,
      },
    }
  },
})

export const inboxItemsUpdateExtractedData = defineOperation({
  id: 'inbox-items.update-extracted-data',
  kind: 'write',
  scope: 'documents:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Correct fields of an inbox item\'s reading (supplier, invoice, totals).',
    description:
      'Merges the given fields into the item\'s extracted_data: documentKind (what the document is), sellerIsOwnCompany (true: the seller on the document is the company itself, e.g. a självfaktura its customer issued in its name; the reading becomes the company\'s own sales document, documentKind other and an empty supplier), supplier (name, orgNumber, vatNumber, address, bankgiro, plusgiro), invoice (invoiceNumber, invoiceDate, dueDate, paymentReference, currency, creditedInvoiceNumber) and totals (subtotal, vatAmount, total). Fields not named are kept, line items and the VAT breakdown included; null clears a field. A hand-set total becomes a verified total. Answers the merged reading. Idempotent. Dry-runnable.',
    useWhen: 'The reading got a field wrong (total, date, invoice number) before the item is converted or matched.',
    doNotUseFor:
      'Replacing the whole reading from your own extraction pipeline (MCP gnubok_set_inbox_extracted_data), or changing a registered supplier invoice.',
    pitfalls: [
      'An item already converted to a supplier invoice returns 409 INBOX_ITEM_EDIT_LOCKED.',
      'A concurrent edit returns 409 INBOX_ITEM_EDIT_CONFLICT: read the item again and retry.',
      'Dates are YYYY-MM-DD; currency is a 3-letter ISO 4217 code.',
      'A supplier_invoice whose subtotal or vatAmount is negative still counts as a credit note: correct the totals, not only documentKind.',
      'An enskild firma\'s orgNumber is a personnummer: only send it when it is on the document.',
    ],
    example: {
      request: { totals: { total: 499 }, invoice: { invoiceDate: '2026-09-01' } },
      response: {
        data: { inbox_item_id: '1b2c…', extracted_data: { totals: { total: 499 }, invoice: { invoiceDate: '2026-09-01' } } },
        meta: META,
      },
    },
  },
  input: UpdateInboxItemFieldsSchema.extend({ inbox_item_id: INBOX_ITEM_ID }).refine(
    (body) =>
      body.documentKind !== undefined ||
      body.sellerIsOwnCompany !== undefined ||
      body.supplier !== undefined ||
      body.invoice !== undefined ||
      body.totals !== undefined,
    { message: 'Send at least one of documentKind, sellerIsOwnCompany, supplier, invoice or totals.' },
  ),
  output: z.object({
    inbox_item_id: z.string().uuid(),
    extracted_data: z.record(z.string(), z.unknown()),
  }),
  errorCodes: ['INBOX_ITEM_NOT_FOUND', 'INBOX_ITEM_EDIT_LOCKED', 'INBOX_ITEM_EDIT_CONFLICT'],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/inbox-items/:id',
    pathParams: { id: 'inbox_item_id' },
  },
  run: async (ctx, { inbox_item_id, ...fields }, { dryRun }) => {
    const outcome = await updateInboxItemFields(ctx, inbox_item_id, fields, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    // A corrected amount, OCR or giro can pair another bank row, or none.
    await proposeBankMatchForInboxItem(ctx.supabase, ctx.companyId, inbox_item_id, ctx.log)
    // And it can change where the item belongs: the inflow sorter reads it again. Never throws.
    await sortInboxItem(ctx.supabase, ctx.companyId, inbox_item_id, ctx.log)
    return { ok: true, data: { inbox_item_id: outcome.data.id, extracted_data: outcome.data.extracted_data } }
  },
})

// The convert request carries exactly the fields the conversion honours. The
// dashboard form posts the full supplier-invoice schema, but this path does
// not read öresavrundning or the private-payment fields: a strict object
// refuses them with 400 instead of accepting and silently dropping them. The
// dimensions bags are honoured, as on the dashboard door and the MCP one, and
// so are a line's own VAT and the document's VAT per rate (crm#1367).
const invoiceShape = CreateSupplierInvoiceSchema.shape
const itemShape = CreateSupplierInvoiceItemSchema.shape

const ConvertItem = z.strictObject({
  description: itemShape.description,
  amount: itemShape.amount.describe('Line amount excluding VAT. Or quantity x unit_price.'),
  quantity: itemShape.quantity,
  unit: itemShape.unit,
  unit_price: itemShape.unit_price,
  account_number: itemShape.account_number.describe('BAS cost account as a STRING, e.g. "6110".'),
  vat_rate: itemShape.vat_rate.describe(
    '0, 0.06, 0.12 or 0.25; with vat_registration_id one of that registration\'s rates as a fraction, e.g. 0.21. Omitted follows vat_treatment, or the registration\'s highest rate.',
  ),
  vat_amount: itemShape.vat_amount.describe(
    'This line\'s own VAT, booked as given (partial deduction). Omitted: the line\'s share of the VAT per rate.',
  ),
  vat_code: itemShape.vat_code,
  reverse_charge_rate: itemShape.reverse_charge_rate,
  reverse_charge_deduction_share: itemShape.reverse_charge_deduction_share,
  apply_slp: itemShape.apply_slp,
  accrual_period_start: itemShape.accrual_period_start,
  accrual_period_end: itemShape.accrual_period_end,
  accrual_balance_account: itemShape.accrual_balance_account,
  dimensions: itemShape.dimensions.describe(
    'This line\'s tags {"<sie_dim_no>":"<code>"}, e.g. {"6":"P001"}; wins per key over default_dimensions.',
  ),
})

const ConvertInput = z.strictObject({
  inbox_item_id: INBOX_ITEM_ID,
  supplier_id: invoiceShape.supplier_id.describe('The supplier (supplier_id from GET /suppliers).'),
  // Required here: an underlag carries the supplier's own number (only a
  // självfaktura, which is never converted, takes one from our series).
  supplier_invoice_number: supplierInvoiceNumber,
  invoice_date: invoiceShape.invoice_date,
  due_date: invoiceShape.due_date,
  delivery_date: invoiceShape.delivery_date,
  currency: invoiceShape.currency,
  exchange_rate: invoiceShape.exchange_rate,
  vat_treatment: invoiceShape.vat_treatment,
  reverse_charge: invoiceShape.reverse_charge,
  reverse_charge_kind: invoiceShape.reverse_charge_kind,
  vat_registration_id: invoiceShape.vat_registration_id,
  registration_purchase: invoiceShape.registration_purchase,
  payment_reference: invoiceShape.payment_reference,
  notes: invoiceShape.notes,
  default_dimensions: invoiceShape.default_dimensions.describe(
    'Tags for every line {"<sie_dim_no>":"<code>"}, e.g. {"1":"KS01","6":"P001"}: kostnadsställe 1, projekt 6, codes from GET /dimensions.',
  ),
  vat_breakdown: invoiceShape.vat_breakdown.describe(
    'The VAT per rate the document states, e.g. [{"vat_rate":0.25,"vat_amount":3864.11}]. Omitted: the VAT on the summed base per rate.',
  ),
  items: z.array(ConvertItem).min(1, 'At least one item is required'),
})

/**
 * What the approval card of a conversion staged over v1 shows: the dry run's
 * preview in the keys an MCP-staged one carries (the first lines as
 * items_preview, whether a verifikat is posted, the periodisering as
 * accruals), so both read the same in Att godkänna. The notes stay in the
 * params, as the MCP tool keeps them: a chat's notes name the people at a
 * representation, and the list of pending operations returns the preview.
 * Pure.
 */
function stagedConversionPreview(input: Record<string, unknown>, preview: Record<string, unknown>): Record<string, unknown> {
  const { items, would_create_registration_journal_entry: postsVerifikat, stated_period: statedPeriod, notes: _notes, ...rest } = preview
  const lines = Array.isArray(items) ? items : []
  const period = statedPeriod as StatedPeriodOutcome | undefined
  const paymentReference = typeof input.payment_reference === 'string' ? input.payment_reference.trim() : ''
  return {
    ...rest,
    ...(paymentReference ? { payment_reference: paymentReference } : {}),
    line_count: lines.length,
    items_preview: lines.slice(0, 5),
    will_post_journal_entry: postsVerifikat === true,
    ...(period
      ? { accruals: { lines: period.accruals, ...(period.skipped.length > 0 ? { skipped: period.skipped } : {}) } }
      : {}),
  }
}

export const inboxItemsConvertToSupplierInvoice = defineOperation({
  id: 'inbox-items.convert-to-supplier-invoice',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Register a supplier invoice from an inbox item, with its document as underlag.',
    description:
      'Registers a supplier invoice (status registered, next ankomstnummer) from the given lines, attaches the item\'s document as underlag and marks the item converted. A company that books on registration gets the registration verifikat at once (cost and 2641 against 2440, with periodisering and särskild löneskatt where the lines ask); a company that defers booking gets none until the invoice is booked. A non-SEK invoice without exchange_rate gets Riksbanken\'s rate for invoice_date. Idempotent. Dry-runnable: the preview computes the invoice without an ankomstnummer. Stageable: `?stage=true` answers 202 with a pending operation (create_supplier_invoice_from_inbox, as the MCP tool stages it) and registers nothing until it is approved; the approval registers the lines as the staging dry run priced them, and the pending operation then answers `supplier_invoice_id`, `inbox_item_id`, `registration_journal_entry_id` and `arrival_number` in `result`.',
    useWhen: 'An inbox item is a supplier invoice the company will pay later (leverantörsskuld).',
    doNotUseFor:
      'A receipt the company already paid (book it against the bank transaction), a purchase paid privately (POST /expense-claims), a supplier credit note (credit the invoice it references: POST /supplier-invoices/{id}/credit with inbox_item_id), or registering an invoice without an inbox item (POST /supplier-invoices).',
    pitfalls: [
      'An item already converted returns 409 INBOX_ITEM_ALREADY_CONVERTED; a supplier invoice number the supplier already has returns 409 SI_CREATE_DUPLICATE_INVOICE_NUMBER with details.existing: that invoice\'s id, status, paid_at (null until it is paid in full), remaining_amount and voucher (the verifikat it is booked on), so you can tell whether it is paid already.',
      'Where registering posts a verifikat, an item a live verifikat books already, by its stamp or because that verifikat holds its document, returns 409 INBOX_ITEM_ALREADY_BOOKED with details.journal_entry_id: a second verifikat would book the purchase twice.',

      'A credit note (read as one, or with a negative net or VAT) returns 409 INBOX_ITEM_IS_CREDIT_NOTE with details.credit_target: the invoice it credits, or the candidates to choose from.',
      'amount is per line EXCLUDING VAT. VAT is booked per rate as the document states it: on the summed base of each rate, or the figure in vat_breakdown when it is within half an öre per line of that (else 400 VAT_BREAKDOWN_MISMATCH), spread over the lines. items[].vat_amount books a line\'s own VAT as given. Private-payment fields are not accepted here.',
      'Reverse charge follows POST /supplier-invoices: an EU or non-EU supplier without reverse_charge defaults to it, vat_treatment follows the flag, the payable is the net, and a line with a vat_rate other than 0 returns 400 VALIDATION_ERROR. Send reverse_charge: false for a foreign supplier that charged its own or no VAT. Goods from an EU supplier take reverse_charge_kind: "eu_goods" (basis 4515, ruta 20); omitted books services (4535, ruta 21).',
      'A purchase reported under the company\'s VAT registration in another country (GET /vat/registrations) takes vat_registration_id and registration_purchase, exactly as POST /supplier-invoices does: that country\'s rates, its VAT on the registration\'s accounts, nothing in the Swedish return. Do not send vat_treatment or reverse_charge with it.',
      'With dimensions enabled, an unknown or archived code in default_dimensions or items[].dimensions returns DIMENSION_VALIDATION_FAILED and registers nothing when the company books on registration; a company that defers booking meets it when the invoice is booked.',
      'No fiscal year for invoice_date returns SI_CREATE_NO_FISCAL_PERIOD and registers nothing.',
      'Periodisering from the underlag: a line that sends none of accrual_period_start, accrual_period_end and accrual_balance_account gets the service period the item\'s reading states (GET returns it as accrual_suggestion) when that spans two or more calendar months, the invoice, its lines together, is at or above the accrual limit of the fiscal year (K2 5 000 kr, 7 000 kr under BFNAR 2025:2; none under K3), the line is above zero and is not the öresavrundning (3740), there is no reverse charge and the company uses faktureringsmetoden. data.stated_period, and the dry-run preview, name the lines and the kronor of each month; a line whose months are closed is left in the invoice month and listed in stated_period.skipped. Send accrual_period_start: null to book a line in full.',
      'account_number is a STRING ("6110"), never a number.',
    ],
    example: {
      request: {
        supplier_id: '7c1d…',
        supplier_invoice_number: 'F-2026-118',
        invoice_date: '2026-09-01',
        due_date: '2026-09-30',
        items: [{ description: 'Kontorsmaterial', amount: 399.2, account_number: '6110', vat_rate: 0.25 }],
      },
      response: {
        data: {
          supplier_invoice_id: 'a9e0…',
          arrival_number: 118,
          status: 'registered',
          currency: 'SEK',
          total: 499,
          total_sek: 499,
          registration_journal_entry_id: '9c1e…',
          inbox_item_id: '1b2c…',
        },
        meta: META,
      },
    },
  },
  input: ConvertInput,
  output: z.object({
    supplier_invoice_id: z.string().uuid(),
    arrival_number: z.number().int().nullable().describe('Ankomstnummer.'),
    status: z.string(),
    currency: z.string(),
    total: z.number(),
    total_sek: z.number().nullable(),
    registration_journal_entry_id: z
      .string()
      .uuid()
      .nullable()
      .describe('The registration verifikat, or null when the company defers booking.'),
    inbox_item_id: z.string().uuid(),
    stated_period: z
      .object({
        accruals: z.array(
          z.object({
            line_number: z.number().int(),
            account_number: z.string(),
            balance_account: z.string(),
            period_start: z.string(),
            period_end: z.string(),
            months: z.array(z.object({ month: z.string(), amount_sek: z.number() })).nullable(),
          }),
        ),
        skipped: z.array(z.object({ line_number: z.number().int(), reason: z.enum(['months_closed', 'period_refused']) })),
      })
      .optional()
      .describe('The periodisering the reading\'s service period gave lines that sent none, with each month in kronor; absent when it gave none.'),
  }),
  errorCodes: [
    'INBOX_ITEM_NOT_FOUND',
    'INBOX_ITEM_ALREADY_CONVERTED',
    'INBOX_ITEM_ALREADY_BOOKED',
    'INBOX_ITEM_IS_CREDIT_NOTE',
    'SUPPLIER_NOT_FOUND',
    'SI_ITEM_ACCOUNT_PAYABLE',
    'SI_CREATE_SLP_INVALID_ACCOUNT',
    'SI_CREATE_SLP_ACCRUAL',
    'SI_CREATE_ACCRUAL_REVERSE_CHARGE',
    'SI_REVERSE_CHARGE_ACCOUNT',
    ...SUPPLIER_INVOICE_REGISTRATION_ERROR_CODES,
    'VAT_BREAKDOWN_MISMATCH',
    'SI_ACCRUED_COST_PERIOD_INVALID',
    'SI_ACCRUED_COST_PERIOD_LOCKED',
    'SI_PREPAID_COST_PERIOD_PAST',
    'SI_CREATE_INVALID_INPUT',
    'SI_FX_RATE_MISSING',
    'SI_CREATE_DUPLICATE_INVOICE_NUMBER',
    'SI_CREATE_NO_FISCAL_PERIOD',
    'DIMENSION_VALIDATION_FAILED',
    'SI_CREATE_FAILED',
    'SI_CREATE_KEPT_UNBOOKED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/inbox-items/:id/convert',
    pathParams: { id: 'inbox_item_id' },
  },
  // ?stage=true stages the registration as the pending operation
  // gnubok_create_supplier_invoice_from_inbox stages, with the lines the dry
  // run priced; its approval registers them through the same conversion.
  v1Stage: {
    pendingType: 'create_supplier_invoice_from_inbox',
    title: (input, preview) =>
      stagedTitle('create_supplier_invoice_from_inbox')`Leverantörsfaktura: ${String(input.supplier_invoice_number)} (${
        typeof preview?.supplier_name === 'string' && preview.supplier_name ? preview.supplier_name : stagedTitle('unknown')`okänd`
      })`,
    pinParams: stagedConversionParams,
    preview: stagedConversionPreview,
    // The 202 says whether the invoice date's period is open, as the MCP tool's
    // staging does, and the card carries the dry run's warnings (a line on a
    // balance sheet account).
    extras: (_input, preview) => ({
      ...previewWarningsNote(preview),
      ...(typeof preview.invoice_date === 'string' ? { periodDate: preview.invoice_date } : {}),
    }),
  },
  run: async (ctx, { inbox_item_id, ...body }, { dryRun }) => {
    // The cross-field rules (treatment vs VAT rate, periodisering dates) are
    // the supplier-invoice schema's: run them exactly as the dashboard does.
    const full = CreateSupplierInvoiceSchema.safeParse(body)
    if (!full.success) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        details: {
          issues: full.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
        },
      }
    }
    // An agent registers on its own here: the lines it says nothing about
    // get the periodisering the reading states, as the editor opens with it.
    const outcome = await convertInboxItemToSupplierInvoice(ctx, inbox_item_id, full.data, { dryRun, statedPeriodDefault: true })
    if (!outcome.ok || outcome.dryRun) return outcome
    const invoice = outcome.data.invoice
    return {
      ok: true,
      created: true,
      data: {
        supplier_invoice_id: invoice.id,
        arrival_number: invoice.arrival_number ?? null,
        status: invoice.status,
        currency: invoice.currency,
        total: invoice.total,
        total_sek: invoice.total_sek ?? null,
        registration_journal_entry_id: outcome.data.registration_journal_entry_id,
        inbox_item_id: outcome.data.inbox_item_id,
        ...(outcome.data.stated_period ? { stated_period: outcome.data.stated_period } : {}),
      },
      ...(outcome.warnings && outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
    }
  },
})
