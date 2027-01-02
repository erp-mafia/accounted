/**
 * Expense claim (utlägg) operations: an owner or employee paid a business
 * cost privately and the company owes them. List and read the register,
 * register a claim (which posts its verifikat), delete one (storno, never a
 * deleted verifikat), pay a person back, book a bank outflow as that
 * repayment, and mark claims paid by a verifikat already booked. Rules live
 * in lib/expenses/expense-claim-actions.ts,
 * lib/expenses/expense-claims-service.ts and
 * lib/expenses/expense-payout-link.ts.
 */
import { z } from 'zod'
import {
  CreateExpenseClaimSchema,
  CreateExpensePayoutSchema,
  LinkExpensePayoutSchema,
  MatchExpensePayoutSchema,
} from '@/lib/api/schemas'
import {
  createExpenseClaim,
  getExpenseClaim,
  listExpenseClaimsPage,
  matchExpensePayout,
  recordExpensePayout,
  removeExpenseClaim,
  toPublicClaim,
} from '@/lib/expenses/expense-claim-actions'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { codedRefusal } from '@/lib/errors/refusal'
import { linkExpensePayout, type ExpensePayoutLinkResult } from '@/lib/expenses/expense-payout-link'
import { previewWarningsNote } from './preview-warnings-note'
import { defineOperation, type OperationMcpBinding } from './types'
import { skippedBookingDuplicateNote } from '@/lib/pending-operations/skipped-duplicate-note'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'

const META = { request_id: 'req_…', api_version: '2026-05-12' }

const ExpenseClaimOut = z.object({
  expense_claim_id: z.string().uuid(),
  employee_id: z.string().uuid().nullable().describe('The employee owed, or null for the owner (or a förening member).'),
  claimant_name: z.string(),
  description: z.string(),
  expense_date: z.string(),
  amount_sek: z.number().describe('Gross amount incl. VAT in SEK: what the company owes the person.'),
  vat_sek: z.number().describe('Deductible ingående moms booked on 2641, in SEK.'),
  currency: z.string().describe('The receipt currency; amounts are booked in SEK.'),
  amount_in_currency: z.number().nullable(),
  exchange_rate: z.number().nullable(),
  expense_account: z.string().describe('BAS cost account (class 4-8), as a string.'),
  liability_account: z
    .string()
    .describe('Who is owed: 2893 AB owner, 2018 EF owner (egen insättning), 2890 förening member, 2820 employee. Another 28xx account when the person has one of their own. Follows the verifikat: when a correction moves the whole debt to another 28xx account, the claim names that account and the payout debits it.'),
  document_id: z.string().uuid().nullable(),
  status: z.enum(['registered', 'paid']),
  awaits_payout: z
    .boolean()
    .describe(
      'Whether the claim waits for a payout of its own: registered, booked, on no payslip and in no bank payment. false on a registered claim with neither salary_run_id nor payment_order_id: nothing is owed on it and a payout is refused. Either its verifikat is reversed or gone, and what is left is to remove the claim; or its verifikat credits the bank and no debt account, and what is left is to link the claim to that verifikat.',
    ),
  journal_entry_id: z.string().uuid().nullable().describe('The verifikat that booked the claim.'),
  payout_batch_id: z.string().uuid().nullable().describe('The payout that repaid it, once paid.'),
  salary_run_id: z
    .string()
    .uuid()
    .nullable()
    .describe(
      'The salary run whose payslip repays the claim, while its status is registered: it is paid with that salary, and a separate payout is refused. null: on no payslip.',
    ),
  payment_order_id: z
    .string()
    .uuid()
    .nullable()
    .describe(
      'The bank payment (Betalningar) that pays the claim, while its status is registered: the claim is booked paid against that payment\'s debit, and a separate payout is refused. null: in no bank payment.',
    ),
  created_at: z.string(),
})

const EXPENSE_CLAIM_ID = z.string().uuid().describe('The expense claim id (expense_claim_id from the list).')

const EXAMPLE_CLAIM = {
  expense_claim_id: '5a0a…',
  employee_id: null,
  claimant_name: 'Anna Svensson',
  description: 'USB-hubb',
  expense_date: '2026-09-01',
  amount_sek: 500,
  vat_sek: 100,
  currency: 'SEK',
  amount_in_currency: null,
  exchange_rate: null,
  expense_account: '5410',
  liability_account: '2893',
  document_id: null,
  status: 'registered',
  awaits_payout: true,
  journal_entry_id: '9c1e…',
  payout_batch_id: null,
  salary_run_id: null,
  payment_order_id: null,
  created_at: '2026-09-01T09:12:00Z',
}

export const expenseClaimsList = defineOperation({
  id: 'expense-claims.list',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List expense claims (utlägg): what the company owes owners and employees for private purchases.',
    description:
      'Returns the utlägg register newest first: each claim\'s claimant, SEK amount, VAT, cost and liability account, status (registered = still owed, paid = repaid), the salary run that repays it when it is on a payslip (salary_run_id) and the verifikat that booked it. Filter by status or employee_id. Cursor pagination: pass next_cursor back as cursor; next_cursor is null on the last page.',
    useWhen:
      'You need the open claims before paying someone back or matching a bank transfer, or you are reconciling 2893/2820/2890 against who is owed what.',
    doNotUseFor:
      'Supplier invoices (GET /supplier-invoices) or salary (the payroll endpoints).',
    pitfalls: [
      'A registered claim waits for a payout only while awaits_payout is true. One put on a payslip stays registered until the salary run is booked, with salary_run_id naming the run: it is paid with that salary, so never pay it out or match a bank transfer to it (409 EXPENSE_PAYOUT_ON_PAYSLIP). One in a bank payment (payment_order_id) is booked paid against that payment\'s debit with the payment\'s other claims; any other payout is refused (409 EXPENSE_PAYOUT_IN_BANK_PAYMENT). On one in neither nothing is owed: its verifikat is reversed or missing (404 EXPENSE_PAYOUT_CLAIMS_NOT_FOUND), or credits the bank and no debt account because the company paid the purchase itself (409 EXPENSE_PAYOUT_ALREADY_PAID with details.journal_entry_id: link the claim to that verifikat with POST /expense-claims/payouts/link).',
      'amount_sek is gross incl. VAT: the amount owed, not the cost.',
      'A claim on 2018 (enskild firma owner) is an egen insättning, not a debt; it is listed but is not normally paid back.',
      'The page is in data.expense_claims with data.next_cursor; a cursor that no longer decodes starts from the first page.',
    ],
    example: {
      response: { data: { expense_claims: [EXAMPLE_CLAIM], next_cursor: null }, meta: META },
    },
  },
  input: z.object({
    status: z.enum(['registered', 'paid']).optional().describe('registered = still owed, paid = repaid.'),
    employee_id: z.string().uuid().optional().describe('Only this employee\'s claims.'),
    cursor: z.string().optional().describe('next_cursor from the previous page. Omit for the first page.'),
    limit: z.coerce.number().int().min(1).max(100).optional().describe('Page size, 1-100 (default 50).'),
  }),
  output: z.object({
    expense_claims: z.array(ExpenseClaimOut),
    next_cursor: z.string().nullable(),
  }),
  http: { method: 'GET', path: '/api/v1/companies/:companyId/expense-claims' },
  mcp: {
    name: 'gnubok_list_expense_claims',
    title: 'List Expense Claims',
    description:
      'List utlägg (private purchases by an owner or employee), newest first, with status registered or paid, SEK amounts and the liability account. Pay out only where awaits_payout is true; salary_run_id is repaid with that salary. Filter by status or employee_id; paginate with cursor.',
    keywords: ['utlägg', 'utläggsregister', 'privat betalt', 'skuld till ägare', 'skuld till anställd', 'kvitto privat kort'],
  },
  run: (ctx, input) => listExpenseClaimsPage(ctx, input),
})

export const expenseClaimsGet = defineOperation({
  id: 'expense-claims.get',
  kind: 'read',
  scope: 'suppliers:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Read one expense claim (utlägg).',
    description:
      'Returns one claim: who is owed, the SEK amount and VAT, the cost and liability accounts, its status, the salary run that repays it while it is on a payslip (salary_run_id), the verifikat that booked it (journal_entry_id) and, once paid, the payout batch.',
    useWhen: 'You hold an expense_claim_id (from the list or a create) and need its current status.',
    doNotUseFor: 'Finding claims: list them with GET /expense-claims?status=registered.',
    pitfalls: ['An id from another company answers 404 EXPENSE_CLAIM_NOT_FOUND.'],
    example: { response: { data: EXAMPLE_CLAIM, meta: META } },
  },
  input: z.object({ expense_claim_id: EXPENSE_CLAIM_ID }),
  output: ExpenseClaimOut,
  errorCodes: ['EXPENSE_CLAIM_NOT_FOUND'],
  http: {
    method: 'GET',
    path: '/api/v1/companies/:companyId/expense-claims/:id',
    pathParams: { id: 'expense_claim_id' },
  },
  mcp: {
    name: 'gnubok_get_expense_claim',
    title: 'Get Expense Claim',
    description:
      'Read one expense claim (utlägg) by expense_claim_id: who is owed, the SEK amount and VAT, the cost and liability accounts, its status, the verifikat that booked it and, once paid, the payout batch.',
    keywords: ['utlägg', 'ett utlägg', 'visa utlägg', 'utläggsstatus'],
  },
  run: (ctx, { expense_claim_id }) => getExpenseClaim(ctx, expense_claim_id),
})

export const expenseClaimsCreate = defineOperation({
  id: 'expense-claims.create',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Register an expense claim (utlägg) and post its verifikat.',
    description:
      'Books a business cost someone paid privately: Debit the cost account (net), Debit 2641 (vat_amount), Credit the person\'s liability account (gross), in one verifikat posted immediately. The liability account follows the claimant: employee_id books 2820; otherwise the owner\'s account for the legal form (2893 aktiebolag, 2018 enskild firma as egen insättning, 2890 förening member) with claimant_name. A person with a settlement account of their own (avräkningskonto, e.g. 2894) is booked on it with liability_account, and their next claims follow without it: omitted, the account of the person\'s latest claim is used. Foreign currency converts at exchange_rate or Riksbanken\'s rate for expense_date. reverse_charge (eu_services or non_eu_services) books omvänd skattskyldighet for a service under huvudregeln (SaaS, licences, ads, consulting) from a seller abroad that charged no VAT: the fiktiv moms 2645/2614 and the 4535|4531/4598 basis pair join the generated rows. lines replaces the generated rows (templates, hand-built rows) and must credit the liability account with exactly amount, on the only line on that account. dimensions ({sie_dim_no: code}, kostnadsställe/projekt) tags the cost line, or with lines every class 3-8 line, where a line\'s own dimensions win per key. document_id attaches the receipt to the verifikat; inbox_item_id marks the inbox item booked and attaches its own document as the receipt, so document_id is then not needed. Idempotent. Dry-runnable.',
    useWhen:
      'A receipt was paid with a private card or cash: the answer to "Vem betalade?" is the owner or an employee, not the company account.',
    doNotUseFor:
      'A purchase the company paid itself (categorize the bank transaction or register a supplier invoice), an unpaid supplier invoice (POST /supplier-invoices) or mileage (körjournal).',
    pitfalls: [
      'amount is gross incl. VAT and vat_amount must be below it. Foreign VAT is not deductible on 2641: for a receipt from a seller abroad send vat_amount 0. Add reverse_charge only for a service under huvudregeln (SaaS, licences, ads, consulting) bought from a seller abroad that charged no VAT. Hotel, restaurant, taxi, passenger transport and event admission abroad are taxed where performed, and a VAT-exempt service (e.g. a bank fee) carries none: no reverse_charge, the whole amount is cost.',
      'With reverse_charge, an expense_account that reports a momsruta of its own that does not match the kind (4512, 4545-4547, 4531 with eu_services, a kontoplan momskod for another purchase, a reverse-charge momskod without a 25/12/6 % rate) or is 4598 answers 400 EXPENSE_CLAIM_INVALID_LINES: book on an ordinary cost account.',
      'In lines, a second line on the liability account, or one on another account the person is owed on (the usual one of their kind, or the one of their latest claim), answers 400 EXPENSE_CLAIM_LINE_ON_LIABILITY_ACCOUNT (details.account): the credit there is the claim itself, and with another line the person would be owed one amount and paid another. Put the cost on the account for what was bought, and leave a private part out of the claim.',
      'The verifikat is posted at once and is immutable: undo it with DELETE /expense-claims/{id}, which posts a storno.',
      'employee_id wins over claimant_name: the employee\'s own name is stored.',
      'liability_account takes a 28xx account (not 2898, nor one a company card books on) and sticks to the person: their next claim is booked on it unless another is named. In an enskild firma the owner\'s claims are always on 2018. Anything else answers 400 EXPENSE_CLAIM_LIABILITY_ACCOUNT_NOT_ALLOWED (details.account). With lines, credit the same account there; lines that credit the usual account of the claimant\'s kind keep working without it. The latest claim is the latest one booked: when several are staged before the first is approved, name liability_account on each.',
      'A date in a locked period or behind the company lock date returns 400 PERIOD_LOCKED; no open fiscal year returns EXPENSE_CLAIM_NO_FISCAL_PERIOD.',
      'expense_account is a STRING in class 4-8 ("5410"), never a number.',
      'A dry run answers the would-be verifikat in preview.verifikat.lines (account_number, debit_amount, credit_amount) and refuses what the commit refuses: a line account that is deactivated or not in BAS 2026 returns 400 ACCOUNTS_NOT_IN_CHART. A BAS account merely missing from the chart passes; the commit adds it.',
      'Lines that deduct more than half the VAT on leasing or hiring a personbil (5615, 5820; ML 13 kap. 22 §) are still booked, and the answer (and the dry run) carries meta.warnings PERSONBIL_VAT_ABOVE_HALF: show the user its text, which says when the full VAT is right.',
      'On 7699 with employee_id, the preview\'s friskvard_allowance says what the employee\'s claims on 7699 with a receipt date in the year use of the tax-free friskvårdsbidrag (limit_sek, used_before_sek, used_after_sek, over_limit). Over the limit the preview and the answer carry the warning FRISKVARD_LIMIT_EXCEEDED: the claim is booked all the same, but if it is paid out as friskvårdsbidrag the whole amount for the year is taxable, not only the part above. Say the figures to the person. Not counted: purchases on the company\'s own card, and other proposals still waiting for approval, so add those when you stage several. The figures are left out when the year\'s limit is not loaded or they cannot be read, and they are part of what a preview token pins: another claim on 7699 registered in between answers PREVIEW_STALE with the new figures.',
    ],
    example: {
      request: {
        description: 'USB-hubb',
        expense_date: '2026-09-01',
        amount: 500,
        vat_amount: 100,
        expense_account: '5410',
        claimant_name: 'Anna Svensson',
      },
      response: { data: EXAMPLE_CLAIM, meta: META },
    },
  },
  input: CreateExpenseClaimSchema,
  output: ExpenseClaimOut,
  stageOnErrorCodes: ['BOOKING_REVIEW_REQUIRED'],
  errorCodes: [
    'PERIOD_LOCKED',
    'EMPLOYEE_NOT_FOUND',
    'EXPENSE_CLAIM_CLAIMANT_REQUIRED',
    'EXPENSE_CLAIM_VAT_EXCEEDS_AMOUNT',
    'EXPENSE_CLAIM_INVALID_LINES',
    'EXPENSE_CLAIM_LINE_ON_LIABILITY_ACCOUNT',
    'EXPENSE_CLAIM_LIABILITY_ACCOUNT_NOT_ALLOWED',
    'EXPENSE_CLAIM_RATE_UNAVAILABLE',
    'EXPENSE_CLAIM_NO_FISCAL_PERIOD',
    'VOUCHER_POSTED_NOT_LINKED',
    'EXPENSE_CLAIM_KEPT_UNREAD',
    'EXPENSE_CLAIM_DOCUMENT_NOT_FOUND',
    'EXPENSE_CLAIM_INBOX_ITEM_NOT_FOUND',
    'INBOX_ITEM_ALREADY_BOOKED',
    'ACCOUNTS_NOT_IN_CHART',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/expense-claims' },
  mcp: {
    name: 'gnubok_create_expense_claim',
    title: 'Create Expense Claim',
    description:
      'Stage an utlägg: a cost an owner or employee paid privately. Approval posts it (cost + 2641 against 2893/2018/2890 owner, 2820 employee or own liability_account). document_id: receipt. Assets (12xx) go in lines. reverse_charge: SaaS from abroad without VAT, not travel or meals.',
    keywords: ['utlägg', 'registrera utlägg', 'privat utlägg', 'privat betalt', 'betalade privat', 'eget kort', 'kvitto privat', 'vem betalade'],
    stage: {
      pendingType: 'create_expense_claim',
      title: (input) => stagedTitle('create_expense_claim')`Utlägg: ${String(input.description)}`,
      // The account follows the person's latest claim: another claim approved
      // in between must not move this one off the account its preview showed.
      pinParams: (input, preview) => ({ ...input, liability_account: input.liability_account ?? preview.liability_account }),
      // An employee's friskvård (7699): what they have used of the year is a
      // fact on the card (preview.friskvard_allowance); over the limit it is
      // a warning, as is too much moms deducted on a personbil.
      extras: (_input, preview) => previewWarningsNote(preview),
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const outcome = await createExpenseClaim(
      ctx,
      {
        ...input,
        employee_id: input.employee_id ?? undefined,
        document_id: input.document_id ?? undefined,
        inbox_item_id: input.inbox_item_id ?? undefined,
      },
      { dryRun },
    )
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ...outcome, data: toPublicClaim(outcome.data) }
  },
})

export const expenseClaimsDelete = defineOperation({
  id: 'expense-claims.delete',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Delete a registered expense claim; its verifikat is reversed by storno, never deleted.',
    description:
      'Removes an unpaid claim from the register. The verifikat that booked it stays (BFL 5 kap 5 §): a storno verifikat reverses it and the receipt stays on the original. A claim scheduled on a draft payslip has that line removed first. Paid claims and claims on a payslip past draft are refused. Answers reversal_entry_id (null when the original verifikat no longer exists). Idempotent. Dry-runnable.',
    useWhen: 'A claim was registered by mistake (wrong person, duplicate receipt) and has not been paid back.',
    doNotUseFor:
      'Correcting an amount or account on a booked claim (delete and register again, or correct the verifikat), or undoing a payout.',
    pitfalls: [
      'A paid claim returns 409 EXPENSE_CLAIM_ALREADY_PAID; a claim on a payslip past draft returns 409 EXPENSE_CLAIM_ON_PAYSLIP.',
      'The storno is a new verifikat with its own number: the original number is never freed.',
      'A locked period for the storno date surfaces as PERIOD_LOCKED from the engine.',
    ],
    example: {
      response: {
        data: { deleted: true, expense_claim_id: '5a0a…', reversal_entry_id: 'b7d2…' },
        meta: META,
      },
    },
  },
  input: z.object({ expense_claim_id: EXPENSE_CLAIM_ID }),
  output: z.object({
    deleted: z.literal(true),
    expense_claim_id: z.string().uuid(),
    reversal_entry_id: z.string().uuid().nullable().describe('The storno verifikat, or null when no verifikat remained.'),
  }),
  errorCodes: ['EXPENSE_CLAIM_NOT_FOUND', 'EXPENSE_CLAIM_ALREADY_PAID', 'EXPENSE_CLAIM_ON_PAYSLIP', 'EXPENSE_CLAIM_IN_BANK_PAYMENT'],
  http: {
    method: 'DELETE',
    path: '/api/v1/companies/:companyId/expense-claims/:id',
    pathParams: { id: 'expense_claim_id' },
  },
  mcp: {
    name: 'gnubok_delete_expense_claim',
    title: 'Delete Expense Claim',
    description:
      'Stage deleting an unpaid utlägg. Approval reverses its verifikat with a storno (never deletes it) and removes the claim. Refused for a paid claim or one on a payslip past draft.',
    keywords: ['ta bort utlägg', 'radera utlägg', 'fel utlägg', 'makulera utlägg'],
    stage: { pendingType: 'delete_expense_claim', title: () => stagedTitle('delete_expense_claim')`Ta bort utlägg` },
  },
  run: (ctx, { expense_claim_id }, { dryRun }) => removeExpenseClaim(ctx, expense_claim_id, { dryRun }),
})

const PayoutOut = z.object({
  batch_id: z.string().uuid(),
  journal_entry_id: z.string().uuid(),
  voucher_number: z.number().int().nullable(),
  total_sek: z.number(),
  claim_count: z.number().int(),
})

const PAYOUT_DUPLICATE_PITFALL =
  'A transfer another verifikat already seems to book returns 409 TRANSACTION_BOOK_POSSIBLE_DUPLICATE naming it (details.candidate), and so does an older verifikat that since the last purchase has repaid exactly what the claims are owed (details.candidate.repaid_debt is then true; for a payout that books a bank transaction, only one that has no bank transaction of its own). When it is the same payment, link the claims to that verifikat (POST /expense-claims/payouts/link). If the payout was to book a bank transaction, then link that to the verifikat too (POST /transactions/{id}/link-journal-entry), or ignore it once the person agrees that it is a copy of one already booked there (POST /transactions/{id}/ignore). Only when the person says it is another payment, resend with force=true and expected_duplicate_journal_entry_id; that is recorded in the behandlingshistorik.'

/**
 * What both payout doors stage about a transfer that looks booked: the
 * refusal names the verifikat and the call that links the claims to it, and
 * the approver of a proposal that goes past it reads which verifikat it is.
 */
const payoutDuplicateStage: Pick<NonNullable<OperationMcpBinding['stage']>, 'preview' | 'extras' | 'refusal'> = {
  preview: (_input, { skipped_duplicate_check: _skipped, ...preview }) => preview,
  extras: (_input, preview) => {
    const skipped = preview.skipped_duplicate_check as Parameters<typeof skippedBookingDuplicateNote>[0] | undefined
    return skipped ? { complianceNote: skippedBookingDuplicateNote(skipped, 'SEK') } : {}
  },
  refusal: (failure, input, keyScopes) => {
    const candidate = (failure.details as { candidate?: BookedDuplicateCandidate } | undefined)?.candidate
    if (failure.code !== 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE' || !candidate) return undefined
    // The match tool takes a key that the link tool refuses.
    const link =
      !keyScopes || keyScopes.includes('suppliers:write')
        ? `link the claims to it with gnubok_link_expense_payout (journal_entry_id ${candidate.journal_entry_id})`
        : 'ask the user to link the claims to it on the Utlägg page in Accounted (this key lacks suppliers:write)'
    return codedRefusal(
      failure.code,
      `Possible double booking: the payout looks already booked by verifikat ${candidate.voucher_label} (${candidate.entry_date}). ` +
        `If it is the same payment, ${link}; nothing is booked` +
        `${input.transaction_id ? ', and then link the bank row to that verifikat (gnubok_link_transaction_to_journal_entry), or ignore the row once the user agrees that it is a copy (gnubok_ignore_transaction)' : ''}. ` +
        `Call again with force=true and expected_duplicate_journal_entry_id ${candidate.journal_entry_id} only after the user confirms it is another payment.`,
    )
  },
}

export const expenseClaimsRecordPayout = defineOperation({
  id: 'expense-claims.record-payout',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Record that the company paid a person back for their expense claims.',
    description:
      'Books one repayment of N registered claims of ONE person: Debit the liability account (2013 eget uttag for an enskild firma owner\'s 2018), Credit cash_account (19xx), for the claims\' total, and marks them paid, all in one transaction that locks the claims. No money moves: this records a transfer made outside Accounted. Idempotent. Dry-runnable.',
    useWhen:
      'The person was paid back from an account without a bank feed, or the transfer cannot be matched to a bank row.',
    doNotUseFor:
      'A repayment that is a bank transaction in Accounted: match it (POST /transactions/{id}/match-expense-payout), or the row gets booked twice. A repayment whose verifikat is already booked: link it (POST /expense-claims/payouts/link). Repayment through salary is the payroll flow.',
    pitfalls: [
      'All claims must belong to one person (400 EXPENSE_PAYOUT_MIXED_CLAIMANTS). Claims on different liability accounts are fine: each account is debited with what is owed there.',
      'A paid claim returns 409 EXPENSE_PAYOUT_ALREADY_PAID; one on a payslip returns 409 EXPENSE_PAYOUT_ON_PAYSLIP.',
      'cash_account is a STRING 19xx ("1930") that must be active in the chart.',
      'Partial payouts are not supported: pay whole claims.',
      PAYOUT_DUPLICATE_PITFALL,
    ],
    example: {
      request: { claim_ids: ['5a0a…'], payout_date: '2026-09-05', cash_account: '1930' },
      response: {
        data: { batch_id: 'e1f0…', journal_entry_id: '4d2a…', voucher_number: 118, total_sek: 500, claim_count: 1 },
        meta: META,
      },
    },
  },
  input: CreateExpensePayoutSchema,
  output: PayoutOut,
  errorCodes: [
    'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND',
    'EXPENSE_PAYOUT_ALREADY_PAID',
    'EXPENSE_PAYOUT_MIXED_CLAIMANTS',
    'EXPENSE_PAYOUT_ON_PAYSLIP',
    'EXPENSE_PAYOUT_IN_BANK_PAYMENT',
    'EXPENSE_PAYOUT_NO_FISCAL_PERIOD',
    'EXPENSE_PAYOUT_ACCOUNT_NOT_IN_CHART',
    'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
    'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
    'BANK_ROW_READ_FAILED',
    'PERIOD_LOCKED',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/expense-claims/payouts' },
  mcp: {
    name: 'gnubok_record_expense_payout',
    title: 'Record Expense Payout',
    description:
      'Stage recording that one person was paid back for their utlägg: approval books liability against a 19xx account and marks the claims paid. For a bank row in Accounted use gnubok_match_expense_payout instead; if the verifikat is already booked, gnubok_link_expense_payout.',
    keywords: ['betala ut utlägg', 'återbetala utlägg', 'utbetalning utlägg', 'ersätt utlägg'],
    stage: {
      pendingType: 'record_expense_payout',
      title: (input) =>
        stagedTitle('record_expense_payout')`Utbetalning av ${Array.isArray(input.claim_ids) ? input.claim_ids.length : 0} utlägg`,
      ...payoutDuplicateStage,
    },
  },
  volatilePreviewKeys: ['skipped_duplicate_check'],
  run: (ctx, input, { dryRun }) => recordExpensePayout(ctx, input, { dryRun }),
})

export const expenseClaimsLinkPayout = defineOperation({
  id: 'expense-claims.link-payout',
  kind: 'write',
  scope: 'suppliers:write',
  risk: 'medium',
  // Koppla bort is in the app only (session-route-parity.ts).
  reversible: false,
  docs: {
    summary: 'Mark expense claims paid by a verifikat that is already booked.',
    description:
      'Links N registered claims of ONE person to the posted verifikat that already repaid them, and marks them paid. Books nothing and changes no verifikat. The verifikat must debit each liability account the claims are owed on (2013 for an enskild firma owner\'s 2018) with at least their sum; claims already linked to it count too, so one debit never pays two claims. Idempotent. Dry-runnable.',
    useWhen:
      'The repayment was booked by hand, for instance as one part of a larger transfer, and the claims still read as unpaid.',
    doNotUseFor:
      'A repayment that is not booked yet: record it (POST /expense-claims/payouts) or match its bank row (POST /transactions/{id}/match-expense-payout).',
    pitfalls: [
      'The verifikat must be booked by hand, from a bank row, from an inbox document or by import, or be a correction of one (409 EXPENSE_PAYOUT_LINK_VOUCHER_NOT_ELIGIBLE). A storno, a salary run, an opening balance and a payout Accounted booked are refused.',
      'A claim whose own verifikat credits the bank and no debt account is paid by that verifikat, or by the correction of it that stands: link it there. Any other answers 409 EXPENSE_PAYOUT_LINK_VOUCHER_NOT_ELIGIBLE.',
      'A verifikat that debits too little answers 409 EXPENSE_PAYOUT_LINK_VOUCHER_TOO_SMALL, with claims_sek and debited_sek per account in details.accounts.',
      'The link follows the verifikat: a correction that still covers the claims takes it over. When the verifikat is reversed or deleted, the claims are registered again; when it is corrected to debit less, the links it no longer covers go, the newest first. A claim whose own verifikat is corrected to another debt account keeps its link only if the verifikat debits that account too. A verifikat in a locked period that is corrected in a later one keeps the link, and the correction counts those claims as its own.',
      'No API or MCP call takes a link back: a person does it in Accounted (Utlägg, Koppla bort).',
      'All claims must belong to one person (400 EXPENSE_PAYOUT_MIXED_CLAIMANTS).',
    ],
    example: {
      request: { claim_ids: ['5a0a…'], journal_entry_id: '4d2a…' },
      response: {
        data: {
          batch_id: 'e1f0…',
          journal_entry_id: '4d2a…',
          voucher_series: 'A',
          voucher_number: 118,
          entry_date: '2026-09-05',
          description: 'Återbetalning lån och utlägg',
          claimant_name: 'Anna Svensson',
          total_sek: 500,
          claim_count: 1,
        },
        meta: META,
      },
    },
  },
  input: LinkExpensePayoutSchema,
  output: PayoutOut.extend({
    voucher_series: z.string().nullable(),
    entry_date: z.string(),
    description: z.string().nullable(),
    claimant_name: z.string(),
  }),
  errorCodes: [
    'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND',
    'EXPENSE_PAYOUT_ALREADY_PAID',
    'EXPENSE_PAYOUT_MIXED_CLAIMANTS',
    'EXPENSE_PAYOUT_ON_PAYSLIP',
    'EXPENSE_PAYOUT_IN_BANK_PAYMENT',
    'EXPENSE_PAYOUT_LINK_VOUCHER_NOT_FOUND',
    'EXPENSE_PAYOUT_LINK_VOUCHER_NOT_ELIGIBLE',
    'EXPENSE_PAYOUT_LINK_VOUCHER_TOO_SMALL',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/expense-claims/payouts/link' },
  mcp: {
    name: 'gnubok_link_expense_payout',
    title: 'Link Expense Payout',
    description:
      'Stage marking one person\'s utlägg paid by a posted verifikat that already repaid them (debits the liability account with at least their sum). Books nothing. If the repayment is not booked yet use gnubok_record_expense_payout or gnubok_match_expense_payout.',
    keywords: ['koppla utlägg till verifikat', 'utlägg redan bokfört', 'markera utlägg som betalt', 'utlägg redan utbetalt'],
    stage: {
      pendingType: 'link_expense_payout',
      title: (input) =>
        stagedTitle('link_expense_payout')`Koppla ${Array.isArray(input.claim_ids) ? input.claim_ids.length : 0} utlägg till bokfört verifikat`,
      // The approval card's rows, under the keys it has labels for: who was
      // repaid, how much, and by which verifikat. total_sek stays: the key's
      // amount limit reads it (unattended-limit.ts).
      preview: (_input, answer) => {
        const { voucher_series, voucher_number, entry_date, description, ...link } = answer as unknown as ExpensePayoutLinkResult
        return {
          ...link,
          name: link.claimant_name,
          total_amount: link.total_sek,
          voucher_label: formatVoucher({ voucher_series, voucher_number }),
          voucher_date: entry_date,
          voucher_description: description,
        }
      },
    },
  },
  run: (ctx, input, { dryRun }) => linkExpensePayout(ctx, input, { dryRun }),
})

export const transactionsMatchExpensePayout = defineOperation({
  id: 'transactions.match-expense-payout',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Book an outgoing bank transaction as the repayment of one person\'s expense claims.',
    description:
      'Books the bank row as the payout of the given registered claims: Debit their liability account (2013 for an enskild firma owner\'s 2018), Credit the transaction\'s own cash account, dated the transaction date, and links the row to the verifikat in the same transaction, so the row can never be booked twice. The claims\' total must equal the outflow to the öre. Idempotent. Dry-runnable.',
    useWhen: 'An unbooked SEK outflow is the transfer that paid an owner or employee back for their utlägg.',
    doNotUseFor:
      'A transfer with no bank row in Accounted (POST /expense-claims/payouts), partial repayments, or salary.',
    pitfalls: [
      'The sum of the picked claims must equal |amount| exactly: 400 EXPENSE_PAYOUT_MATCH_AMOUNT otherwise.',
      'Only unbooked outgoing SEK rows: incoming returns EXPENSE_PAYOUT_MATCH_NOT_EXPENSE, another currency EXPENSE_PAYOUT_MATCH_CURRENCY, an already booked row EXPENSE_PAYOUT_MATCH_TX_ALREADY_LINKED.',
      'All claims must belong to one person.',
      PAYOUT_DUPLICATE_PITFALL,
    ],
    example: {
      request: { claim_ids: ['5a0a…', '7b1c…'] },
      response: {
        data: {
          transaction_id: '1f2e…',
          batch_id: 'e1f0…',
          journal_entry_id: '4d2a…',
          voucher_number: 119,
          total_sek: 1596,
          claim_count: 2,
        },
        meta: META,
      },
    },
  },
  input: MatchExpensePayoutSchema.extend({
    transaction_id: z.string().uuid().describe('The bank transaction (transaction_id), an unbooked SEK outflow.'),
  }),
  output: PayoutOut.extend({ transaction_id: z.string().uuid() }),
  errorCodes: [
    'TX_CATEGORIZE_TX_NOT_FOUND',
    'EXPENSE_PAYOUT_MATCH_NOT_EXPENSE',
    'EXPENSE_PAYOUT_MATCH_CURRENCY',
    'EXPENSE_PAYOUT_MATCH_TX_ALREADY_LINKED',
    'BANK_ROW_IGNORED',
    'BANK_ROW_READ_FAILED',
    'EXPENSE_PAYOUT_MATCH_AMOUNT',
    'EXPENSE_PAYOUT_ALREADY_PAID',
    'EXPENSE_PAYOUT_MIXED_CLAIMANTS',
    'EXPENSE_PAYOUT_ON_PAYSLIP',
    'EXPENSE_PAYOUT_IN_BANK_PAYMENT',
    'TRANSACTION_BOOK_POSSIBLE_DUPLICATE',
    'TRANSACTION_BOOK_FORCE_CANDIDATE_MISMATCH',
    'PERIOD_LOCKED',
  ],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/transactions/:id/match-expense-payout',
    pathParams: { id: 'transaction_id' },
  },
  mcp: {
    name: 'gnubok_match_expense_payout',
    title: 'Match Expense Payout',
    description:
      'Stage booking an outgoing bank transaction as the repayment of one person\'s utlägg (claim_ids from gnubok_list_expense_claims). The claims must sum to the outflow exactly; approval books and links the row.',
    keywords: ['matcha utlägg', 'utbetalning utlägg', 'återbetalning utlägg', 'överföring till ägare', 'överföring till anställd'],
    stage: {
      pendingType: 'match_expense_payout',
      title: () => stagedTitle('match_expense_payout')`Matcha transaktion mot utlägg`,
      ...payoutDuplicateStage,
    },
  },
  volatilePreviewKeys: ['skipped_duplicate_check'],
  run: (ctx, input, { dryRun }) => matchExpensePayout(ctx, input, { dryRun }),
})
