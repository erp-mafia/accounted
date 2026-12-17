/**
 * Self-billing drafts (#4105): a självfaktura prepared without a number, so
 * a person reviews it before it is issued. The rules live in
 * lib/supplier-invoices/self-billing/drafts.ts, shared with the dashboard
 * routes under /api/supplier-invoices/self-billing-drafts.
 *
 * v1 only: a billing system saves drafts with a register-only key and a
 * person issues them in the app or with a suppliers:write key. No MCP
 * binding: an agent registers a självfaktura through the staged create.
 * The preview document is the hand-written GET .../self-billing-drafts/{id}/pdf.
 */
import { z } from 'zod'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { BUDGET_EXAMPLE_ACCOUNTS } from '@/lib/bookkeeping/bas-data/result-accounts'
import {
  createSelfBillingDraft,
  deleteSelfBillingDraft,
  getSelfBillingDraft,
  issueSelfBillingDraft,
  listSelfBillingDrafts,
} from '@/lib/supplier-invoices/self-billing/drafts'
import { defineOperation } from './types'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

/** The docs examples' cost account, from the BAS data (the SE pack). */
const EXAMPLE_ACCOUNT = BUDGET_EXAMPLE_ACCOUNTS.rent

const PATH = '/api/v1/companies/:companyId/supplier-invoices/self-billing-drafts'

const DRAFT_ID = z.string().uuid().describe('The self-billing draft id, from GET /supplier-invoices/self-billing-drafts.')

const SelfBillingDraft = z.object({
  id: z.string().uuid(),
  supplier_id: z.string().uuid(),
  supplier_name: z.string().nullable(),
  invoice_date: z.string(),
  due_date: z.string(),
  currency: z.string(),
  subtotal: z.number(),
  vat_amount: z.number(),
  total: z.number(),
  self_billing_agreement_ref: z.string(),
  issuing: z.boolean().describe('An issue of this draft is running right now.'),
  created_by: z.string().uuid().nullable(),
  created_at: z.string(),
})

const DRAFT_EXAMPLE = {
  id: '5d1e…',
  supplier_id: 'a8f1…',
  supplier_name: 'Exempel Energi AB',
  invoice_date: '2026-12-04',
  due_date: '2027-01-03',
  currency: 'SEK',
  subtotal: 1000,
  vat_amount: 250,
  total: 1250,
  self_billing_agreement_ref: 'Flexavtal 2026',
  issuing: false,
  created_by: '9c0d…',
  created_at: '2026-12-04T09:12:00Z',
}

// ---------------------------------------------------------------------------
// supplier-invoices.self-billing-drafts.list
// ---------------------------------------------------------------------------

export const selfBillingDraftsList = defineOperation({
  id: 'supplier-invoices.self-billing-drafts.list',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the self-billing drafts waiting to be issued.',
    description:
      'Returns every self-billing draft (självfaktura prepared without a number) of the company, oldest first: the supplier, the dates, the amounts the registration came to when the draft was saved, and whether an issue is running. A draft holds no number, no verifikat and no document until it is issued.',
    useWhen: 'You prepared self-billing drafts and want to see which still wait to be reviewed and issued.',
    doNotUseFor:
      'Issued self-billing invoices: they are supplier invoices with is_self_billed=true (GET /supplier-invoices).',
    pitfalls: [
      'The amounts are as computed when the draft was saved. The preview document (GET /supplier-invoices/self-billing-drafts/{id}/pdf) and the issue compute them again from the stored registration.',
    ],
    example: { response: { data: { drafts: [DRAFT_EXAMPLE] }, meta: META } },
  },
  input: z.object({}),
  output: z.object({ drafts: z.array(SelfBillingDraft) }),
  http: { method: 'GET', path: PATH },
  run: (ctx) => listSelfBillingDrafts(ctx),
})

// ---------------------------------------------------------------------------
// supplier-invoices.self-billing-drafts.get
// ---------------------------------------------------------------------------

export const selfBillingDraftsGet = defineOperation({
  id: 'supplier-invoices.self-billing-drafts.get',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Read one self-billing draft with the registration it holds.',
    description:
      'Returns the draft and, as `registration`, the body it was saved with: the same body POST /supplier-invoices takes for a self-billing invoice, which issuing registers.',
    useWhen: 'You need the lines or fields a draft was saved with.',
    doNotUseFor: 'An issued self-billing invoice (GET /supplier-invoices/{id}).',
    pitfalls: ['An issued or deleted draft answers 404 SI_SELF_BILL_DRAFT_NOT_FOUND: issuing removes the draft.'],
    example: {
      response: {
        data: {
          ...DRAFT_EXAMPLE,
          registration: {
            supplier_id: 'a8f1…',
            is_self_billed: true,
            invoice_date: '2026-12-04',
            items: [{ description: 'Lokalhyra december', amount: 1000, account_number: EXAMPLE_ACCOUNT, vat_rate: 0.25 }],
          },
        },
        meta: META,
      },
    },
  },
  input: z.object({ draft_id: DRAFT_ID }),
  output: SelfBillingDraft.extend({ registration: z.record(z.string(), z.unknown()) }),
  errorCodes: ['SI_SELF_BILL_DRAFT_NOT_FOUND'],
  http: { method: 'GET', path: `${PATH}/:id`, pathParams: { id: 'draft_id' } },
  run: (ctx, { draft_id }) => getSelfBillingDraft(ctx, draft_id),
})

// ---------------------------------------------------------------------------
// supplier-invoices.self-billing-drafts.create
// ---------------------------------------------------------------------------

export const selfBillingDraftsCreate = defineOperation({
  id: 'supplier-invoices.self-billing-drafts.create',
  kind: 'write',
  // Nothing is numbered, posted or archived, so a register-only key may save
  // one; issuing it needs suppliers:write.
  scope: 'suppliers:register',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Save a självfaktura as a draft, without a number, for a person to review and issue.',
    description:
      'Takes the body POST /supplier-invoices takes for a self-billing invoice (is_self_billed: true, no supplier_invoice_number) and saves it as a draft instead of issuing it. Every rule of the registration is checked now, so a saved draft can be issued as it stands; but no number is drawn from the self-billing series, no verifikat is posted and no document is archived until it is issued (POST /supplier-invoices/self-billing-drafts/{id}/issue). Deleting a draft leaves no gap in the series. Dry-runnable.',
    useWhen:
      'A billing system prepares self-billing invoices and a person should review each one (GET .../self-billing-drafts/{id}/pdf, stamped UTKAST) before it is issued.',
    doNotUseFor:
      'Issuing a självfaktura at once (POST /supplier-invoices with is_self_billed: true) or registering a supplier\'s own invoice.',
    pitfalls: [
      'is_self_billed must be true; any other body answers 400 VALIDATION_ERROR.',
      'The registration\'s own refusals answer here too: SI_SELF_BILL_AGREEMENT_MISSING, SI_SELF_BILL_PARTY_INCOMPLETE, SI_SELF_BILL_UNSUPPORTED, PERIOD_LOCKED and the rest of POST /supplier-invoices.',
      'A suppliers:register key may save and delete drafts; issuing one needs suppliers:write.',
      'The invoice date is the draft\'s invoice_date: the issue keeps it, so save the draft with the date it should be issued on.',
    ],
    example: {
      request: {
        supplier_id: 'a8f1…',
        is_self_billed: true,
        invoice_date: '2026-12-04',
        items: [{ description: 'Lokalhyra december', amount: 1000, account_number: EXAMPLE_ACCOUNT, vat_rate: 0.25 }],
      },
      response: { data: DRAFT_EXAMPLE, meta: META },
    },
  },
  input: CreateSupplierInvoiceSchema,
  output: SelfBillingDraft,
  errorCodes: [
    'VALIDATION_ERROR',
    'SUPPLIER_NOT_FOUND',
    'SI_SELF_BILL_AGREEMENT_MISSING',
    'SI_SELF_BILL_PARTY_INCOMPLETE',
    'SI_SELF_BILL_UNSUPPORTED',
    'PERIOD_LOCKED',
  ],
  http: { method: 'POST', path: PATH },
  run: (ctx, input, { dryRun }) => createSelfBillingDraft(ctx, input, { dryRun }),
})

// ---------------------------------------------------------------------------
// supplier-invoices.self-billing-drafts.delete
// ---------------------------------------------------------------------------

export const selfBillingDraftsDelete = defineOperation({
  id: 'supplier-invoices.self-billing-drafts.delete',
  kind: 'write',
  scope: 'suppliers:register',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Delete a self-billing draft. No number was drawn, so the series keeps no gap.',
    description:
      'Removes a draft that has not been issued. Nothing was numbered, posted or archived for it. Idempotent. Dry-runnable.',
    useWhen: 'A draft is wrong: delete it and save a corrected one.',
    doNotUseFor: 'An issued self-billing invoice: correct it with a credit note (POST /supplier-invoices/{id}/credit).',
    pitfalls: [
      'A draft being issued right now answers 409 SI_SELF_BILL_DRAFT_BUSY.',
      'An issued or already deleted draft answers 404 SI_SELF_BILL_DRAFT_NOT_FOUND.',
    ],
    example: { response: { data: { id: '5d1e…', deleted: true }, meta: META } },
  },
  input: z.object({ draft_id: DRAFT_ID }),
  output: z.object({ id: z.string().uuid(), deleted: z.literal(true) }),
  errorCodes: ['SI_SELF_BILL_DRAFT_NOT_FOUND', 'SI_SELF_BILL_DRAFT_BUSY'],
  http: { method: 'DELETE', path: `${PATH}/:id`, pathParams: { id: 'draft_id' } },
  run: (ctx, { draft_id }, { dryRun }) => deleteSelfBillingDraft(ctx, draft_id, { dryRun }),
})

// ---------------------------------------------------------------------------
// supplier-invoices.self-billing-drafts.issue
// ---------------------------------------------------------------------------

export const selfBillingDraftsIssue = defineOperation({
  id: 'supplier-invoices.self-billing-drafts.issue',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Issue a self-billing draft: it takes its number from the series and is registered as a supplier invoice.',
    description:
      'Registers the draft exactly as POST /supplier-invoices registers a self-billing invoice: the number from the company\'s self-billing series (SF-001, SF-002, ...), the parties frozen as they are now, the registration verifikat (faktureringsmetoden) and the document archived as its underlag. The draft is then removed. Two issues of one draft never make two invoices: a second call while one runs answers 409 SI_SELF_BILL_DRAFT_BUSY, and a draft issued already answers that invoice with already_issued: true. Dry-runnable.',
    useWhen: 'A person has reviewed the draft (its preview document) and it should be issued.',
    doNotUseFor: 'Changing a draft: delete it and save a corrected one.',
    pitfalls: [
      'Needs suppliers:write: issuing draws the number and posts the verifikat.',
      'Every refusal of POST /supplier-invoices applies as of now (a locked period, a supplier card missing an address or VAT number): the draft stays and can be issued once it is fixed.',
      'The invoice date is the draft\'s invoice_date.',
      'An issued self-billing invoice is never deleted; correct it with a credit note.',
    ],
    example: {
      response: {
        data: {
          draft_id: '5d1e…',
          supplier_invoice_id: '0e9c…',
          supplier_invoice_number: 'SF-007',
          self_billing_number: 7,
          status: 'registered',
          document_id: '3b4c…',
          registration_journal_entry_id: '7b3a…',
          already_issued: false,
        },
        meta: META,
      },
    },
  },
  input: z.object({ draft_id: DRAFT_ID }),
  output: z.object({
    draft_id: z.string().uuid(),
    supplier_invoice_id: z.string().uuid(),
    supplier_invoice_number: z.string().nullable(),
    self_billing_number: z.number().int().nullable(),
    status: z.string(),
    document_id: z.string().uuid().nullable(),
    registration_journal_entry_id: z.string().uuid().nullable(),
    already_issued: z.boolean(),
  }),
  errorCodes: [
    'SI_SELF_BILL_DRAFT_NOT_FOUND',
    'SI_SELF_BILL_DRAFT_BUSY',
    'SI_SELF_BILL_DRAFT_ALREADY_ISSUED',
    'SI_CREATE_KEPT_UNBOOKED',
    'SI_SELF_BILL_PARTY_INCOMPLETE',
    'SI_SELF_BILL_AGREEMENT_MISSING',
    'PERIOD_LOCKED',
  ],
  http: { method: 'POST', path: `${PATH}/:id/issue`, pathParams: { id: 'draft_id' } },
  run: (ctx, { draft_id }, { dryRun }) => issueSelfBillingDraft(ctx, draft_id, { dryRun }),
})
