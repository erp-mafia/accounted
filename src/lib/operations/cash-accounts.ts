/**
 * Cash account operations: the company's bank and cash accounts
 * (cash_accounts): create one by hand, edit it, make it the primary, choose
 * the default payee account per invoice currency. Listing stays the
 * hand-written GET /cash-accounts route and gnubok_list_cash_accounts.
 * Rules live in lib/cash-accounts/manage.ts.
 *
 * The success payload is a curated account shape, not the raw row: balance
 * and available_balance are left out (the bank-reported figures belong to
 * the list endpoint, and the ledger balance to the reports).
 */
import { z } from 'zod'
import type { CashAccount } from '@/types'
import {
  CreateCashAccountRequestSchema,
  CurrencySchema,
  splitCreateCashAccountRequest,
  SetInvoicePayeeDefaultSchema,
  UpdateCashAccountFieldsSchema,
} from '@/lib/api/schemas'
import {
  createCardAccount,
  createCashAccount,
  setCashAccountPayeeDefault,
  setPrimaryCashAccount,
  updateCashAccount,
} from '@/lib/cash-accounts/manage'
import { changeCashAccountLedgers } from '@/lib/cash-accounts/ledger-change'
import { CURRENCY_LEDGER_DEFAULTS } from '@/lib/cash-accounts/ledger-slots'
import { accountNumberSchema } from '@/lib/invariants/zod'
import type { OperationOutcome } from './types'
import { defineOperation } from './types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'

const Payee = z.object({
  bank_name: z.string().nullable(),
  clearing_number: z.string().nullable(),
  account_number: z.string().nullable(),
  bankgiro: z.string().nullable(),
  plusgiro: z.string().nullable(),
  swish: z.string().nullable(),
  iban: z.string().nullable().describe('The IBAN printed on invoices (may differ from the bank identity iban).'),
  bic: z.string().nullable(),
  bank_code: z.string().nullable(),
  foreign_account_number: z.string().nullable(),
})

const CashAccountOut = z.object({
  cash_account_id: z.string().uuid(),
  kind: z.enum(['bank', 'card']).describe('bank: a bank, till or payment-provider account. card: a company card on a liability account.'),
  ledger_account: z.string().describe('BAS account the account books on, as a string: 19xx for a bank account, 2480-2489/2890/2894/2896/2899 for a company card.'),
  card_issuer: z.string().nullable().describe('Company cards only: the issuer (eurocard, amex, ...).'),
  card_last4: z.array(z.string()).nullable().describe('The last four digits of the cards that pay from the account: a company card\'s cards, or the cards of a bank account. Null when none is registered.'),
  name: z.string().nullable(),
  currency: z.string(),
  iban: z.string().nullable().describe('The bank identity IBAN (written by the bank sync; on an account typed in by hand, the IBAN typed for it). A bank connection with this IBAN lands on this account.'),
  source: z.enum(['enable_banking', 'open_payments', 'manual', 'sie_import']),
  bank_connected: z.boolean().describe('True when the account names a bank connection, a disconnected one included.'),
  enabled: z.boolean(),
  is_primary: z.boolean(),
  voucher_series: z.string().nullable().describe('Verifikationsserie override; null follows the per-source default.'),
  invoice_payee: z.boolean().describe('Whether the account may be printed as payee on customer invoices.'),
  payee: Payee,
})

type CashAccountOutput = z.infer<typeof CashAccountOut>

function toPublic(row: CashAccount): CashAccountOutput {
  return {
    cash_account_id: row.id,
    kind: row.kind ?? 'bank',
    ledger_account: row.ledger_account,
    card_issuer: row.card_issuer ?? null,
    card_last4: row.card_last4 ?? null,
    name: row.name ?? null,
    currency: row.currency,
    iban: row.iban ?? null,
    source: row.source,
    bank_connected: row.bank_connection_id != null,
    enabled: row.enabled !== false,
    is_primary: row.is_primary === true,
    voucher_series: row.voucher_series ?? null,
    invoice_payee: row.invoice_payee === true,
    payee: {
      bank_name: row.bank_name ?? null,
      clearing_number: row.clearing_number ?? null,
      account_number: row.account_number ?? null,
      bankgiro: row.bankgiro ?? null,
      plusgiro: row.plusgiro ?? null,
      swish: row.swish ?? null,
      iban: row.payee_iban ?? null,
      bic: row.bic ?? null,
      bank_code: row.bank_code ?? null,
      foreign_account_number: row.foreign_account_number ?? null,
    },
  }
}

/** Map a successful write outcome's row to the public shape. */
function publicOutcome(outcome: OperationOutcome<CashAccount>): OperationOutcome<CashAccountOutput> {
  if (!outcome.ok || outcome.dryRun) return outcome
  return { ...outcome, data: toPublic(outcome.data) }
}

const CASH_ACCOUNT_ID = z
  .string()
  .uuid()
  .describe('The cash account id (cash_account_id from GET /cash-accounts), not its ledger account.')

const EXAMPLE_ACCOUNT = {
  cash_account_id: '7f3a…',
  kind: 'bank',
  ledger_account: '1931',
  card_issuer: null,
  card_last4: null,
  name: 'Sparkonto',
  currency: 'SEK',
  iban: 'SE4550000000058398257466',
  source: 'manual',
  bank_connected: false,
  enabled: true,
  is_primary: false,
  voucher_series: null,
  invoice_payee: true,
  payee: {
    bank_name: 'SEB',
    clearing_number: null,
    account_number: null,
    bankgiro: '5050-1234',
    plusgiro: null,
    swish: null,
    iban: 'SE4550000000058398257466',
    bic: 'ESSESESS',
    bank_code: null,
    foreign_account_number: null,
  },
}

const META = { request_id: 'req_…', api_version: '2026-05-12' }

export const cashAccountsCreate = defineOperation({
  id: 'cash-accounts.create',
  kind: 'write',
  scope: 'companies:write',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Create a bank account by hand (no bank connection), with the payee details invoices print, or a company card.',
    description:
      'Adds a manual bank account (cash_accounts, source manual) in a currency, on the next free BAS 19xx ledger account for that currency unless ledger_account (1920-1999) is given, and adds that account to the chart if missing. payee holds what customer invoices print (bankgiro, IBAN, ...); invoice_payee defaults to true. A later bank connection with the same IBAN takes this row over in place. With kind card it adds a company card (företagskort) instead: its statement rows book against a liability account (2480-2489, 2890, 2894, 2896, 2899; the first one no account holds and no verifikat uses unless ledger_account is given), card_issuer is required and payee fields are refused. Owner/admin only. Idempotent. Dry-runnable.',
    useWhen:
      'The company has a bank account that is not connected through the bank integration (a savings account, a currency account, a bank without PSD2) and it should appear in Konton, the booking flows or on invoices.',
    doNotUseFor:
      'Connecting a bank (the bank connection flow creates its own accounts), changing an existing account (PATCH /cash-accounts/{id}) or choosing which account invoices print by default (PUT /cash-accounts/payee-defaults).',
    pitfalls: [
      'An IBAN another account of the company already carries returns 409 CASH_ACCOUNT_IBAN_DUPLICATE: one physical account must exist once.',
      'A ledger_account another cash account holds returns 409 CASH_ACCOUNT_LEDGER_TAKEN; omit it to get the next free one.',
      'ledger_account is a STRING in 1920-1999 ("1931"), never a number, and never a till (1910-1919) or a PSP clearing account.',
      'A company card (kind card) takes ledger_account in 2480-2489, 2890, 2894, 2896 or 2899 (never 2893), and no payee or invoice_payee: a card is never printed on invoices.',
      'A card purchase is stored with a negative amount (money owed grows), the payment from the bank with a positive one: the company perspective of every cash account.',
      'Owner or admin only: a member key gets 403 FORBIDDEN.',
      'Creating an account does not make it the default payee: set that with PUT /cash-accounts/payee-defaults.',
    ],
    example: {
      request: { name: 'Sparkonto', currency: 'SEK', payee: { bank_name: 'SEB', bankgiro: '5050-1234' } },
      response: { data: EXAMPLE_ACCOUNT, meta: META },
    },
  },
  input: CreateCashAccountRequestSchema,
  output: CashAccountOut,
  errorCodes: [
    'FORBIDDEN',
    'CASH_ACCOUNT_IBAN_DUPLICATE',
    'CASH_ACCOUNT_LEDGER_TAKEN',
    'CASH_ACCOUNT_NO_FREE_LEDGER',
    'CARD_ACCOUNT_LEDGER_INVALID',
    'CARD_ACCOUNT_NO_FREE_LEDGER',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/cash-accounts' },
  mcp: {
    name: 'gnubok_create_cash_account',
    title: 'Create Cash Account',
    description:
      'Stage a manual bank account (next free 19xx unless ledger_account is given; refused for an IBAN the company has) or, with kind card, a company card on a liability account (2890, 2899, ...). Owner/admin only.',
    keywords: ['nytt bankkonto', 'lägg till bankkonto', 'sparkonto', 'valutakonto', 'manuellt bankkonto', 'kassakonto', 'företagskort', 'kreditkort', 'kortkonto'],
    stage: {
      pendingType: 'create_cash_account',
      title: (input) =>
        input.kind === 'card'
          ? stagedTitle('create_company_card')`Nytt företagskort: ${String(input.name)}`
          : stagedTitle('create_cash_account')`Nytt bankkonto: ${String(input.name)}`,
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const split = splitCreateCashAccountRequest(input)
    return publicOutcome(split.kind === 'card'
      ? await createCardAccount(ctx, split.input, { dryRun })
      : await createCashAccount(ctx, split.input, { dryRun }))
  },
})

export const cashAccountsUpdate = defineOperation({
  id: 'cash-accounts.update',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Edit a bank account: verifikationsserie, payee details, name, or turn it on/off.',
    description:
      'Sparse update of one cash account. voucher_series (one letter A-Z, null clears) sets the verifikationsserie for entries booked from the account. The payee fields (bank_name, clearing_number, account_number, bankgiro, plusgiro, swish, iban, bic, bank_code, foreign_account_number), name and invoice_payee decide what customer invoices print; "" or null clears a field. enabled=false hides an account no bank connection holds from Konton and the booking flows. card_last4 lists the last four digits of the cards that pay from the account, and replaces the list; null clears it. A receipt that shows one of them, and that no bank row pays, is offered to be booked against the account. The ledger account (POST /cash-accounts/change-ledgers) and the primary flag are not editable here. Idempotent. Dry-runnable.',
    useWhen:
      'The company changes bank details customers pay to, wants its own voucher series per bank account, stops using a manually added account, or keeps a card on an account of its own and wants its receipts to name that account.',
    doNotUseFor:
      'Making an account the primary (POST /cash-accounts/{id}/set-primary), choosing the default payee per currency (PUT /cash-accounts/payee-defaults) or moving a transaction to another account.',
    pitfalls: [
      'Payee fields, name, invoice_payee, enabled and card_last4 are owner/admin only (403 FORBIDDEN); voucher_series alone is open to any writer.',
      'Payee fields on a PSP clearing account or a till return 400 INVOICE_PAYEE_ACCOUNT_INVALID: only 1920-1999 bank accounts print on invoices.',
      'enabled on an account a bank connection holds returns 409 CASH_ACCOUNT_ENABLED_BANK_MANAGED; disabling the primary returns 400 CASH_ACCOUNT_DISABLE_PRIMARY, and one with unbooked transactions 400 CASH_ACCOUNT_DISABLE_UNRESOLVED.',
      'An iban another account already carries (printed or as its bank identity iban, enabled or not) returns 409 CASH_ACCOUNT_IBAN_DUPLICATE with details.existing_cash_account_id. If that account was added by mistake: on it, send enabled=false and iban "" (one request is fine). On a disabled account typed in by hand, clearing or changing iban also moves its bank identity iban, which frees the IBAN for the right account.',
      'card_last4 on an account outside 1920-1999 and the company card liability accounts returns 400 VALIDATION_ERROR (details.reason no_card_account). A number registered on two accounts names neither.',
      'Changing voucher_series only affects entries booked afterwards; nothing posted is renumbered.',
    ],
    example: {
      request: { bankgiro: '5050-1234', invoice_payee: true },
      response: { data: EXAMPLE_ACCOUNT, meta: META },
    },
  },
  input: UpdateCashAccountFieldsSchema.extend({ cash_account_id: CASH_ACCOUNT_ID }).refine(
    (body) => Object.keys(body).some((key) => key !== 'cash_account_id'),
    { message: 'Send at least one field to update.' },
  ),
  output: CashAccountOut,
  errorCodes: [
    'CASH_ACCOUNT_NOT_FOUND',
    'FORBIDDEN',
    'VALIDATION_ERROR',
    'INVOICE_PAYEE_ACCOUNT_INVALID',
    'CASH_ACCOUNT_IBAN_DUPLICATE',
    'CASH_ACCOUNT_ENABLED_BANK_MANAGED',
    'CASH_ACCOUNT_DISABLE_PRIMARY',
    'CASH_ACCOUNT_DISABLE_UNRESOLVED',
  ],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/cash-accounts/:id',
    pathParams: { id: 'cash_account_id' },
  },
  mcp: {
    name: 'gnubok_update_cash_account',
    title: 'Update Cash Account',
    description:
      'Stage an edit of a bank account: voucher_series, the payee details invoices print (bankgiro, IBAN, ...), name, invoice_payee, enabled, or card_last4 (the cards that pay from it, so a receipt names the account). All but voucher_series are owner/admin only. Ledger account: gnubok_change_bank_ledgers.',
    keywords: ['ändra bankkonto', 'bankgiro', 'betaluppgifter', 'verifikationsserie bankkonto', 'stäng av bankkonto', 'kortnummer på konto'],
    stage: { pendingType: 'update_cash_account', title: () => stagedTitle('update_cash_account')`Ändra bankkonto` },
  },
  run: async (ctx, { cash_account_id, ...changes }, { dryRun }) =>
    publicOutcome(await updateCashAccount(ctx, cash_account_id, changes, { dryRun })),
})

export const cashAccountsSetPrimary = defineOperation({
  id: 'cash-accounts.set-primary',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Make a bank account the company\'s primary.',
    description:
      'The primary is where bookings land when nothing else says which bank account they belong to: the skattekonto counter leg and transactions with no cash account. It must be an enabled SEK giro or bank account (BAS 1920-1999). The flag moves in one transaction and the change is logged with the acting user. Only bookings made afterwards follow the new primary; nothing posted changes. Owner/admin only. Idempotent. Dry-runnable.',
    useWhen: 'The company\'s main business account is not the one marked primary (typically the seeded 1930).',
    doNotUseFor: 'Choosing which account invoices print (PUT /cash-accounts/payee-defaults) or moving transactions between accounts.',
    pitfalls: [
      'A disabled, non-SEK or non-bank account (till, PSP clearing) returns 400 CASH_ACCOUNT_PRIMARY_INELIGIBLE with details.reason.',
      'Owner or admin only: a member key gets 403 FORBIDDEN.',
      'Takes no body; the account id is in the path.',
    ],
    example: {
      response: { data: { ...EXAMPLE_ACCOUNT, is_primary: true }, meta: META },
    },
  },
  input: z.object({ cash_account_id: CASH_ACCOUNT_ID }),
  output: CashAccountOut,
  errorCodes: ['CASH_ACCOUNT_NOT_FOUND', 'FORBIDDEN', 'CASH_ACCOUNT_PRIMARY_INELIGIBLE'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/cash-accounts/:id/set-primary',
    pathParams: { id: 'cash_account_id' },
  },
  mcp: {
    name: 'gnubok_set_primary_cash_account',
    title: 'Set Primary Cash Account',
    description:
      'Stage making a bank account the company\'s primary (skattekonto counter leg, owner of transactions with no account). Must be an enabled SEK bank account 1920-1999. Only later bookings follow; owner/admin only.',
    keywords: ['primärt bankkonto', 'huvudkonto', 'gör primärt', 'byt huvudbankkonto'],
    stage: { pendingType: 'set_primary_cash_account', title: () => stagedTitle('set_primary_cash_account')`Byt primärt bankkonto` },
  },
  run: async (ctx, { cash_account_id }, { dryRun }) =>
    publicOutcome(await setPrimaryCashAccount(ctx, cash_account_id, { dryRun })),
})

const PayeeDefault = z.object({
  currency: z.string(),
  cash_account_id: z.string().uuid(),
})

export const cashAccountsSetPayeeDefault = defineOperation({
  id: 'cash-accounts.set-payee-default',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Choose which bank account invoices in a currency tell the customer to pay to.',
    description:
      'Sets (or clears with cash_account_id null) the default payee account for one currency: every new invoice in that currency prints this account\'s payment details unless the invoice picks another. The account must be a bank account (1920-1999), enabled, flagged invoice_payee, and carry what the currency needs (an IBAN for anything but SEK). Answers every per-currency default after the change. Owner/admin only. Idempotent. Dry-runnable.',
    useWhen: 'The company wants EUR invoices paid to its EUR account, or changes which SEK account customers pay to.',
    doNotUseFor: 'Editing the bank details themselves (PATCH /cash-accounts/{id}) or the primary account (set-primary).',
    pitfalls: [
      'An account that cannot print for the currency returns 400 INVOICE_PAYEE_ACCOUNT_INVALID with details.reason (not_bank_account, disabled, not_payee, unusable_for_currency).',
      'Invoices already sent keep the payment details they were sent with.',
      'Owner or admin only: a member key gets 403 FORBIDDEN.',
    ],
    example: {
      request: { currency: 'EUR', cash_account_id: '7f3a…' },
      response: { data: { defaults: [{ currency: 'EUR', cash_account_id: '7f3a…' }] }, meta: META },
    },
  },
  input: SetInvoicePayeeDefaultSchema.extend({
    currency: CurrencySchema.describe('Invoice currency, e.g. "SEK" or "EUR".'),
    cash_account_id: CASH_ACCOUNT_ID.nullable().describe('The account to print, or null to clear the default.'),
  }),
  output: z.object({ defaults: z.array(PayeeDefault) }),
  errorCodes: ['CASH_ACCOUNT_NOT_FOUND', 'FORBIDDEN', 'INVOICE_PAYEE_ACCOUNT_INVALID'],
  http: { method: 'PUT', path: '/api/v1/companies/:companyId/cash-accounts/payee-defaults' },
  mcp: {
    name: 'gnubok_set_invoice_payee_default',
    title: 'Set Invoice Payee Default',
    description:
      'Stage choosing which bank account invoices in a currency print as payee (null clears). The account must be an enabled 1920-1999 bank account flagged invoice_payee with details for the currency. Owner/admin only.',
    keywords: ['betalningsmottagare', 'fakturans bankkonto', 'standardkonto faktura', 'betala till'],
    stage: {
      pendingType: 'set_invoice_payee_default',
      title: (input) => stagedTitle('set_invoice_payee_default')`Betalkonto på fakturor i ${String(input.currency)}`,
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const outcome = await setCashAccountPayeeDefault(ctx, input, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: {
        defaults: outcome.data.defaults.map((d) => ({ currency: d.currency, cash_account_id: d.cash_account_id })),
      },
    }
  },
})

const LedgerMove = z.object({
  cash_account_id: z.string().uuid().nullable(),
  name: z.string().nullable(),
  iban_last4: z.string().nullable(),
  currency: z.string(),
  from_ledger: z.string().nullable().describe('The ledger account the account books on now.'),
  to_ledger: z.string(),
  booked_rows: z.number().int().describe('Bank rows already booked: their verifikat stay on from_ledger.'),
  unbooked_rows: z.number().int().describe('Bank rows not booked yet: they book on to_ledger.'),
  swapped: z.boolean().describe('Moved because another account asked for its ledger account.'),
})

export const cashAccountsChangeLedgers = defineOperation({
  id: 'cash-accounts.change-ledgers',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Change which ledger account bank accounts book on from now on (19xx, or a company card liability account).',
    description:
      'Moves one or more accounts that one bank connection syncs (Enable Banking or Open Payments) to other 19xx ledger accounts, as the dashboard does under Inställningar > Källor, or one account no connection holds (a payment service, a currency account, statement files) to another 1920-1999 account, as the dashboard does under Konton. The Stripe balance (the cash account the Stripe feed binds its rows to) may also move between 1686 and 1920-1999, as under Import och flytt > Stripe, and the feed follows it. A synced credit card may move to a company card liability account (2480-2489, 2890, 2894, 2896, 2899): it then books as a company card (purchases credit the card ledger), and moving it back to 19xx makes it a bank account again. Unbooked bank rows follow the account; posted verifikat stay on the old ledger account (move a balance with a voucher if needed). Another account of the connection on a requested ledger account swaps to the mover\'s old one. Owner/admin only. Dry-run first: the preview lists each move with booked and unbooked row counts.',
    useWhen: 'A company books a bank account, a PayPal balance, a currency account or its Stripe balance on another account than the one it got.',
    doNotUseFor: 'Clearing accounts other than the Stripe balance, tills, company cards added by hand (statement files), or rebooking posted verifikat (gnubok_correct_entry).',
    pitfalls: [
      'Accounts named together must be synced by one active bank connection: 400 VALIDATION_ERROR with details.reason several_connections or not_bank_connected; a connection not active answers BANK_LEDGER_CHANGE_NOT_ACTIVE.',
      'An account no bank connection holds is named alone (details.reason unconnected_account_alone) and answers connection_id null; a ledger account another row holds returns CASH_ACCOUNT_LEDGER_TAKEN.',
      'The Stripe balance outside 1686 and 1920-1999 returns VALIDATION_ERROR with details.reason not_a_provider_balance_account; an unconnected account outside 1920-1999, or a synced one outside 19xx and the card liability accounts, details.reason not_a_bank_account.',
      'A synced account may not become a card when it is the primary account (details.reason card_primary) or where customers pay invoices (card_invoice_payee), nor when a sibling would trade places across bank and card (swap_changes_kind).',
      'A ledger account another bank account holds is refused with a sentence naming it; two moves to the same ledger account return BANK_SELECTION_LEDGER_CONFLICT.',
      'Owner or admin only: a member key gets 403 FORBIDDEN.',
    ],
    // A USD account the connection put on the SEK default, moved to the USD one.
    example: {
      request: { accounts: [{ cash_account_id: '7f3a…', ledger_account: CURRENCY_LEDGER_DEFAULTS.USD }] },
      response: {
        data: {
          connection_id: '0c1d…',
          moves: [
            {
              cash_account_id: '7f3a…',
              name: 'Valutakonto',
              iban_last4: null,
              currency: 'USD',
              from_ledger: CURRENCY_LEDGER_DEFAULTS.SEK,
              to_ledger: CURRENCY_LEDGER_DEFAULTS.USD,
              booked_rows: 4,
              unbooked_rows: 20,
              swapped: false,
            },
          ],
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      accounts: z
        .array(
          z
            .object({
              cash_account_id: CASH_ACCOUNT_ID,
              // That it is a bank account (19xx) or, for a synced account, a card liability account is the service's rule.
              ledger_account: accountNumberSchema.describe('The 19xx account to book on, or for a synced credit card a liability account (2480-2489, 2890, 2894, 2896, 2899), as a string.'),
            })
            .strict(),
        )
        .min(1)
        .max(50),
    })
    .strict(),
  output: z.object({
    connection_id: z.string().uuid().nullable().describe('Null for an account no bank connection holds.'),
    moves: z.array(LedgerMove),
  }),
  errorCodes: [
    'CASH_ACCOUNT_NOT_FOUND',
    'FORBIDDEN',
    'VALIDATION_ERROR',
    'BANK_LEDGER_CHANGE_NOT_ACTIVE',
    'BANK_SELECTION_LEDGER_CONFLICT',
    'CASH_ACCOUNT_LEDGER_TAKEN',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/cash-accounts/change-ledgers' },
  mcp: {
    name: 'gnubok_change_bank_ledgers',
    title: 'Change Bank Ledger Accounts',
    description:
      'Stage moving bank accounts to other 19xx ledger accounts (one bank connection\'s, or one unconnected account), or a synced credit card to a card liability account (2890, 2899, 248x) to book it as a company card. Unbooked rows follow; posted verifikat stay. Owner/admin only.',
    keywords: ['byt bokföringskonto bank', 'ändra 19xx', 'bankkonto fel konto', 'bokföringskonto bankkoppling', 'kreditkort skuldkonto', 'företagskort 2890'],
    stage: {
      pendingType: 'change_bank_ledgers',
      title: (input) => {
        const n = Array.isArray(input.accounts) ? input.accounts.length : 0
        return n === 1 ? stagedTitle('change_bank_ledgers_one')`Byt bokföringskonto på bankkonto` : stagedTitle('change_bank_ledgers')`Byt bokföringskonto på ${n} bankkonton`
      },
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const outcome = await changeCashAccountLedgers(ctx, input, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      data: {
        connection_id: outcome.data.connection_id,
        moves: outcome.data.moves.map(({ uid: _uid, ...move }) => move),
      },
    }
  },
})
