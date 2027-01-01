/**
 * Spend operations: company card and spend platform expenses (Pleo and the
 * like, through Accounted Connect), received with their receipts and coding,
 * and booking each one as its verifikat. Rules live in lib/spend/; the
 * dashboard's session routes call the same service functions. Connecting is
 * a browser round trip through the provider's consent page, so it has no
 * door here.
 */
import { joinNotes, spendAmountDiffersNote, spendReviewedNote } from '@/lib/pending-operations/skipped-warning-notes'
import { z } from 'zod'
import { SPEND_EXPENSE_KINDS } from '@accounted/connect-contract'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { SE_PURCHASE_CATEGORY_PACK } from '@/lib/bookkeeping/bas-data/purchase-category-accounts'
import { resolveExpenseLiabilityAccount } from '@/lib/expenses/payer'
import { accountNumberSchema, saneIsoDateSchema } from '@/lib/invariants/zod'
import { representationNamesSchema, representationParticipantsSchema } from '@/lib/spend/schemas'
import { DEFAULT_SPEND_SETTINGS, spendSettingsPatchSchema } from '@/lib/spend/settings'
import type { SpendConnectionView } from '@/lib/spend/service'
import type { SpendItemSummaryRow } from '@/lib/spend/types'
import { opensFiscalYearPitfall } from './fiscal-year-pitfall'
import { defineOperation } from './types'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { previewWarningsNote } from './preview-warnings-note'

// Loaded on first use: the services pull in the engine, the document store
// and the Connect transport, which the registry's importers do not need.
const service = () => import('@/lib/spend/service')
const booking = () => import('@/lib/spend/book-item')
const linking = () => import('@/lib/spend/link-entry')

const META = { request_id: 'req_…', api_version: '2026-05-12' }

// The examples' accounts come from the SE pack, as a booking's do: the
// default utlägg liability, an AB owner's utlägg account, an office-supplies
// cost and input VAT.
const EXAMPLE_OUT_OF_POCKET_ACCOUNT = DEFAULT_SPEND_SETTINGS.out_of_pocket_account
const EXAMPLE_OWNER_OUT_OF_POCKET_ACCOUNT = resolveExpenseLiabilityAccount('aktiebolag', 'owner')
const EXAMPLE_COST_ACCOUNT = SE_PURCHASE_CATEGORY_PACK.accountsFor('expense.office.supplies')[0]
const EXAMPLE_INPUT_VAT_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'input_vat')

// A real calendar date: 2026-02-30 is a validation error, not a database one.
const isoDate = saneIsoDateSchema
const accountNumber = accountNumberSchema

const Reason = z.object({
  code: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  message: z.string().optional(),
})

const SettingsShape = z.object({
  wallet_account: accountNumber.nullable(),
  out_of_pocket_account: accountNumber,
})

const Connection = z.object({
  connection_id: z.string().uuid(),
  provider: z.string(),
  provider_name: z.string(),
  mode: z.enum(['oauth', 'api_key']),
  provider_company_name: z.string().nullable(),
  status: z.enum(['connecting', 'active', 'disconnected']),
  health: z.enum(['ok', 'degraded', 'action_required']),
  health_code: z.string().nullable(),
  last_success_at: z.string().nullable(),
  next_run_at: z.string(),
  settings: SettingsShape,
  created_at: z.string(),
  ended_at: z.string().nullable(),
})

const ItemSummary = z.object({
  item_id: z.string().uuid(),
  connection_id: z.string().uuid(),
  provider: z.string(),
  external_id: z.string(),
  kind: z.enum(SPEND_EXPENSE_KINDS),
  expense_date: z.string(),
  currency: z.string(),
  amount: z.number(),
  merchant_name: z.string().nullable(),
  person_name: z.string().nullable(),
  status: z.enum(['ready', 'review', 'rejected', 'no_entry', 'booked']),
  reasons: z.array(Reason),
  receipts: z.number(),
  raw_sha256: z.string(),
  received_at: z.string(),
  changed_after_booking: z.boolean(),
  journal_entry_id: z.string().uuid().nullable(),
  booked_at: z.string().nullable(),
})

const ProposalLine = z.object({
  account_number: z.string(),
  debit_amount: z.number(),
  credit_amount: z.number(),
  line_description: z.string().optional(),
})

const Representation = z.object({
  participants: z.number().nullable(),
  participants_suggested: z.number(),
  meal_confirmed: z.boolean(),
  deduction: z
    .object({
      rule: z.enum(['actual', 'cap_single_rate', 'schablon_mixed', 'proportional_mixed', 'no_participants']),
      vat: z.number(),
      deductible_vat: z.number(),
      non_deductible_vat: z.number(),
      per_person_cap: z.number().nullable(),
    })
    .nullable(),
  participant_names: z.array(z.string()),
  unnamed: z.number(),
  names_fit: z.boolean(),
  same_day: z
    .array(
      z.object({
        item_id: z.string(),
        status: z.string(),
        journal_entry_id: z.string().nullable(),
        voucher_series: z.string().nullable(),
        voucher_number: z.number().nullable(),
      }),
    )
    .nullable(),
  separate_occasion: z.boolean(),
})

function connectionOut(c: SpendConnectionView): z.infer<typeof Connection> {
  return {
    connection_id: c.id,
    provider: c.provider,
    provider_name: c.provider_name,
    mode: c.mode,
    provider_company_name: c.provider_company_name,
    status: c.status,
    health: c.health,
    health_code: c.health_code,
    last_success_at: c.last_success_at,
    next_run_at: c.next_run_at,
    settings: c.resolved_settings,
    created_at: c.created_at,
    ended_at: c.ended_at,
  }
}

function itemOut(i: SpendItemSummaryRow): z.infer<typeof ItemSummary> {
  return {
    item_id: i.id,
    connection_id: i.connection_id,
    provider: i.provider,
    external_id: i.external_id,
    kind: i.kind,
    expense_date: i.expense_date,
    currency: i.currency,
    amount: i.amount,
    merchant_name: i.merchant_name,
    person_name: i.person_name,
    status: i.status,
    reasons: i.reasons,
    receipts: i.document_ids.length,
    raw_sha256: i.raw_sha256,
    received_at: i.received_at,
    changed_after_booking: i.changed_after_booking,
    journal_entry_id: i.journal_entry_id,
    booked_at: i.booked_at,
  }
}

const EXAMPLE_ITEM = {
  item_id: '7c1e…',
  connection_id: '0b3a…',
  provider: 'pleo',
  external_id: '59540ed2-0d68-4e36-9e31-58223975d9e9',
  kind: 'card_purchase',
  expense_date: '2026-10-14',
  currency: 'SEK',
  amount: 625,
  merchant_name: 'Papper & Penna AB',
  person_name: 'Anna Exempel',
  status: 'ready',
  reasons: [],
  receipts: 1,
  raw_sha256: '3f9a…',
  received_at: '2026-10-14T12:05:00Z',
  changed_after_booking: false,
  journal_entry_id: null,
  booked_at: null,
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export const spendConnectionsList = defineOperation({
  id: 'spend.connections-list',
  kind: 'read',
  scope: 'transactions:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'The company card and spend platforms the company has connected, with their health and accounts.',
    description:
      'Lists the company\'s spend connections (company card and spend platforms such as Pleo, through Accounted Connect): the provider and the provider company, the status (active or disconnected), the health of the delivery (ok, degraded, action_required with the error code), and the accounts expenses book to (settings: wallet_account, the 19xx account of the card balance, null to take the provider\'s own mapping; out_of_pocket_account, what an utlägg is owed on). available is false when this installation has no connector key, so no platform can be connected. Read-only.',
    useWhen: 'Before reading or booking card expenses, to see which platforms deliver and whether the delivery works.',
    doNotUseFor: 'The expenses themselves (GET /spend/items) or connecting a platform (a person does that in Inställningar, through the provider\'s consent page).',
    pitfalls: [
      'health action_required means delivery stopped until a person acts: health_code says why (CONNECTOR_SPEND_RECONNECT_REQUIRED: the grant at the provider is gone, connect again).',
      'Disconnected connections stay listed: their expenses are still the underlag of booked verifikat.',
    ],
    example: {
      response: {
        data: {
          available: true,
          connections: [
            {
              connection_id: '0b3a…',
              provider: 'pleo',
              provider_name: 'Pleo',
              mode: 'oauth',
              provider_company_name: 'Exempel AB',
              status: 'active',
              health: 'ok',
              health_code: null,
              last_success_at: '2026-10-14T12:05:02Z',
              next_run_at: '2026-10-14T12:10:00Z',
              settings: { wallet_account: null, out_of_pocket_account: EXAMPLE_OUT_OF_POCKET_ACCOUNT },
              created_at: '2026-10-01T09:00:00Z',
              ended_at: null,
            },
          ],
        },
        meta: META,
      },
    },
  },
  input: z.object({}),
  output: z.object({ available: z.boolean(), connections: z.array(Connection) }),
  errorCodes: ['SPEND_READ_FAILED'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/spend/connections' },
  mcp: {
    name: 'gnubok_list_spend_connections',
    title: 'List Card And Spend Platforms',
    description:
      'The company\'s connected company card and spend platforms (Pleo and the like, via Accounted Connect): provider, provider company, delivery health with its error code, and the wallet and utlägg accounts expenses book to.',
    keywords: ['pleo', 'företagskort', 'kortplattform', 'utgiftsplattform', 'kortköp', 'koppling', 'spend'],
  },
  run: async (ctx) => {
    const outcome = await (await service()).listSpendConnections(ctx, { include_ended: true })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { available: outcome.data.available, connections: outcome.data.connections.map(connectionOut) } }
  },
})

export const spendDisconnect = defineOperation({
  id: 'spend.disconnect',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Stop receiving a spend platform\'s expenses.',
    description:
      'Ends a spend connection: no more expenses are received and the connection is released at Accounted Connect. Expenses already received stay, booked or not, with their receipts and the provider\'s archived answer; the platform can be connected again later. Idempotent. Dry-runnable.',
    useWhen: 'The company stopped using the platform.',
    doNotUseFor: 'Skipping a single expense (just do not book it) or correcting a booked one (storno).',
    pitfalls: ['Expenses exported at the provider while disconnected never arrive: export them again after connecting.'],
    example: { request: {}, response: { data: { connection_id: '0b3a…', status: 'disconnected' }, meta: META } },
  },
  input: z.object({ connection_id: z.string().uuid().describe('The connection to end.') }),
  output: z.object({ connection_id: z.string().uuid(), status: z.literal('disconnected') }),
  errorCodes: ['SPEND_CONNECTION_NOT_FOUND', 'SPEND_DISCONNECT_FAILED'],
  http: {
    method: 'POST',
    path: '/api/v1/companies/:companyId/spend/connections/:connectionId/disconnect',
    pathParams: { connectionId: 'connection_id' },
  },
  mcp: {
    name: 'gnubok_disconnect_spend_connection',
    title: 'Disconnect Spend Platform',
    description: 'Stage ending a company card or spend platform connection: no more expenses are received; received and booked ones stay. Approval disconnects it.',
    keywords: ['koppla från pleo', 'avsluta kortkoppling', 'företagskort', 'spend'],
    stage: {
      pendingType: 'disconnect_spend_connection',
      title: () => stagedTitle('disconnect_spend_connection')`Koppla från utgiftsplattform`,
    },
  },
  run: async (ctx, input, { dryRun }) => (await service()).disconnectSpendConnection(ctx, input, { dryRun }),
})

export const spendUpdateSettings = defineOperation({
  id: 'spend.update-settings',
  kind: 'write',
  scope: 'companies:write',
  risk: 'medium',
  reversible: true,
  docs: {
    summary: 'Change the accounts a spend platform\'s expenses book to.',
    description:
      'Updates where a connection\'s expenses book their counter side: wallet_account, the 19xx account the card balance sits on (null takes the provider\'s own contra account mapping per expense), and out_of_pocket_account, the liability an utlägg is owed on until the person is paid back (2820 by default; an owner\'s utlägg is 2893 in an AB, 2018 in an EF). Send only what changes. Every unbooked received expense is re-evaluated, so one that waited on an account may become ready. Booked expenses never change. Dry-runnable.',
    useWhen: 'An expense waits with wallet_account_differs, or the company keeps the card balance on another 19xx account.',
    doNotUseFor: 'The accounts expenses are coded on: those come from the provider (the category the person picked there).',
    pitfalls: [
      'wallet_account must be a 19xx account (kassa och bank); anything else is refused by validation.',
      'An account neither in the chart nor standard BAS answers SPEND_SETTINGS_ACCOUNT_UNKNOWN.',
      'SPEND_SETTINGS_REEVALUATION_FAILED: the settings were saved but not every waiting expense was checked again; send the same change again.',
    ],
    example: {
      request: { settings: { out_of_pocket_account: EXAMPLE_OWNER_OUT_OF_POCKET_ACCOUNT } },
      response: { data: { connection_id: '0b3a…', reevaluated_items: 4 }, meta: META },
    },
  },
  input: z.object({
    connection_id: z.string().uuid(),
    settings: spendSettingsPatchSchema.describe('The fields to change (see description).'),
  }),
  output: z.object({ connection_id: z.string().uuid(), settings: SettingsShape, reevaluated_items: z.number() }),
  errorCodes: ['VALIDATION_ERROR', 'SPEND_CONNECTION_NOT_FOUND', 'SPEND_SETTINGS_ACCOUNT_UNKNOWN', 'SPEND_SETTINGS_FAILED', 'SPEND_SETTINGS_REEVALUATION_FAILED'],
  http: {
    method: 'PATCH',
    path: '/api/v1/companies/:companyId/spend/connections/:connectionId/settings',
    pathParams: { connectionId: 'connection_id' },
  },
  mcp: {
    name: 'gnubok_update_spend_settings',
    title: 'Update Spend Platform Accounts',
    description:
      'Stage changing the wallet (19xx card balance) and utlägg accounts a spend platform\'s expenses book their counter side to. Unbooked expenses are re-evaluated; booked ones never change. Approval saves it.',
    keywords: ['pleo konto', 'kortkonto', 'utläggskonto', EXAMPLE_OUT_OF_POCKET_ACCOUNT, 'företagskort', 'spend'],
    stage: {
      pendingType: 'update_spend_settings',
      title: () => stagedTitle('update_spend_settings')`Ändra konton för utgiftsplattformen`,
    },
  },
  run: async (ctx, input, { dryRun }) => (await service()).updateSpendSettings(ctx, input, { dryRun }),
})

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

export const spendItemsList = defineOperation({
  id: 'spend.items-list',
  kind: 'read',
  scope: 'transactions:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'The expenses received from the company\'s card and spend platforms, newest first.',
    description:
      'One row per expense a person approved and exported at the provider: kind (card_purchase, refund, out_of_pocket, ...), date, amount (signed: negative is money back), merchant, the person, how many receipts arrived, and the status: ready to book, review (with the reasons a person must look at first), rejected (sent back to the provider with the reason), no_entry (a transfer the bank row books), booked (with the verifikat). Filter by date range, status or connection. Read-only.',
    useWhen: 'To find the expenses to book, or to check what a platform delivered.',
    doNotUseFor: 'The coding, the receipts and the verifikat an expense books as (GET /spend/items/{itemId}).',
    pitfalls: [
      'rejected rows are back at the provider: the person fixes the coding there and exports again, which updates the row.',
      'status=ready leaves out leasing or hire of a personbil (5615, 5820) that would deduct more than half its VAT: it has the status review with the reason personbil_vat, and with no other reason it books like a ready one, with a warning. One that arrived before this rule can still be listed as ready; booking it answers the warning all the same.',
      'changed_after_booking true: the provider now sends something else than what was booked; compare and correct with storno if needed.',
    ],
    example: { request: { status: 'ready' }, response: { data: { items: [EXAMPLE_ITEM], total: 1 }, meta: META } },
  },
  input: z.object({
    from: isoDate.optional().describe('First expense date, inclusive.'),
    to: isoDate.optional().describe('Last expense date, inclusive.'),
    status: z.enum(['ready', 'review', 'rejected', 'no_entry', 'booked']).optional(),
    connection_id: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  }),
  output: z.object({ items: z.array(ItemSummary), total: z.number() }),
  errorCodes: ['SPEND_READ_FAILED'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/spend/items' },
  mcp: {
    name: 'gnubok_list_spend_items',
    title: 'List Card Expenses (Kortköp)',
    description:
      'Company card and spend platform expenses received with receipts and coding (Pleo and the like): kind, date, amount, merchant, person, receipts, and whether each is ready to book, needs review (with reasons), was rejected back to the provider, or is booked.',
    keywords: ['kortköp', 'pleo', 'företagskort', 'utlägg', 'kvitto', 'utgifter', 'spend'],
  },
  run: async (ctx, input) => {
    const outcome = await (await service()).listSpendItems(ctx, input)
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { items: outcome.data.items.map(itemOut), total: outcome.data.total } }
  },
})

export const spendItemGet = defineOperation({
  id: 'spend.item-get',
  kind: 'read',
  scope: 'transactions:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'One spend expense: its coding, receipts and the verifikat it books as.',
    description:
      'Everything GET /spend/items returns plus the expense model (lines with account, VAT code and dimensions, the merchant and its country, the person, attendees, the provider\'s reference and link) and the verifikat it books as with the current settings (proposal.lines). reasons lists what a person must look at before booking (a receipt missing for the VAT, representation, a payroll-related kind, a private purchase that needs a debit account). representation is set for representation with Swedish VAT on its receipt whose deduction Kortköp computes (ML 13 kap 24-25 §§): participants_suggested is the attendees the provider sent, deduction the VAT on the receipt and the part deductible for that many participants (rule actual, cap_single_rate, schablon_mixed, proportional_mixed or no_participants; per_person_cap the amount per person the deduction is held to: 18, 36 or 75 kr at one rate, the 46 or 33 kr schablon, else null), unnamed the people in the head count the verifikat names nobody for (the attendees, the names added and the card holder cover the rest), names_fit false when the names and the purpose do not fit on the verifikat notes (it is then booked by hand), and same_day the card holder\'s other representation expenses from the day before to the day after, waiting or booked, voucher_series and voucher_number naming a booked one\'s verifikat while it stands, the rättelse a storno put in its place included (null when unread); a booked one counts by what its verifikat books now, a rättelse of its accounts or date included: the cap is per occasion, so one meal on several receipts is booked by hand. Read-only.',
    useWhen: 'Before booking an expense, to review it and its verifikat.',
    doNotUseFor: 'Downloading the receipts (they are documents, attached to the verifikat at booking).',
    pitfalls: [
      'proposal.lines is empty for a private purchase or a cash withdrawal until a debit account is chosen, and for rejected and no_entry expenses.',
      'proposal.lines is empty for representation until it is confirmed as a meal at a representation, everyone in the head count is named and, with other representation that day, it is confirmed an occasion of its own: preview it with a dry run of POST /spend/items/{itemId}/book with those inputs.',
    ],
    example: {
      response: {
        data: {
          ...EXAMPLE_ITEM,
          kind: 'out_of_pocket',
          description: 'Utlägg Papper & Penna AB (Anna Exempel): Pärmar, Pleo',
          provider_name: 'Pleo',
          proposal: {
            lines: [
              { account_number: EXAMPLE_COST_ACCOUNT, debit_amount: 500, credit_amount: 0, line_description: 'Kontorsmaterial' },
              { account_number: EXAMPLE_INPUT_VAT_ACCOUNT, debit_amount: 125, credit_amount: 0, line_description: 'Ingående moms 25 %' },
              { account_number: EXAMPLE_OUT_OF_POCKET_ACCOUNT, debit_amount: 0, credit_amount: 625, line_description: 'Att betala till den som la ut' },
            ],
          },
          representation: null,
          expense: {},
        },
        meta: META,
      },
    },
  },
  input: z.object({ item_id: z.string().uuid() }),
  output: ItemSummary.extend({
    description: z.string(),
    provider_name: z.string(),
    proposal: z.object({ lines: z.array(ProposalLine) }),
    representation: Representation.nullable(),
    expense: z.record(z.string(), z.unknown()),
  }),
  errorCodes: ['SPEND_ITEM_NOT_FOUND', 'SPEND_READ_FAILED'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/spend/items/:itemId', pathParams: { itemId: 'item_id' } },
  mcp: {
    name: 'gnubok_get_spend_item',
    title: 'Get Card Expense',
    description:
      'One company card or spend platform expense: lines with account, VAT code and dimensions, merchant, person, attendees, receipts, review reasons, and the verifikat it books as with the current accounts.',
    keywords: ['kortköp', 'pleo', 'kvitto', 'kontering', 'utlägg', 'spend'],
  },
  run: async (ctx, input) => {
    const outcome = await (await service()).getSpendItem(ctx, input)
    if (!outcome.ok || outcome.dryRun) return outcome
    const d = outcome.data
    return {
      ok: true,
      data: {
        ...itemOut(d.item),
        reasons: d.reasons,
        description: d.description,
        provider_name: d.connection.provider_name,
        proposal: d.proposal,
        representation: d.representation,
        expense: d.item.expense as unknown as Record<string, unknown>,
      },
    }
  },
})

export const spendItemBook = defineOperation({
  id: 'spend.item-book',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Book one spend expense as its verifikat, with its receipts as underlag.',
    description:
      'Posts the expense as one verifikat (source_type spend_item, dated the expense date) through the bookkeeping engine: each line\'s account debited with the net, Swedish input VAT on 2641 from the receipt, reverse charge on 2645 and 2614 with the basis pair for reverse codes, and the counter side the kind names (the wallet account for card spend, the utlägg account for an utlägg). Representation with Swedish VAT on its receipt from a seller in Sweden (a meal, with guests or as a staff party) deducts only the part the cap per person and occasion allows (ML 13 kap 24-25 §§: the VAT on at most 300 kr excl. VAT per person, so at most 18, 36 or 75 kr per person at 6, 12 or 25 %; a bill with several rates above 300 kr per person deducts that VAT shared over the rates, or Skatteverket\'s schablon of 46 or 33 kr per person when that is higher; nothing without participants); the rest of the VAT stays in the cost, and the verifikat notes say how the VAT was split, with the participants and the purpose. The lines are the server\'s, from the stored expense and the connection\'s settings, never the caller\'s. The receipts that arrived with it are linked as underlag. Refused when the expense is booked, rejected, no_entry, changed since expected_raw_sha256 (or its lines since expected_lines_sha256), flagged for review without acknowledge_review, or the date is locked. Dry-runnable.',
    useWhen: 'An expense is ready, or in review and a person has read its reasons.',
    doNotUseFor: 'Wallet top-ups or reimbursements paid outside the platform (no_entry: book them from the bank row) or an expense whose verifikat a storno reversed (book it again as a journal entry and link that: POST /spend/items/{itemId}/link-voucher).',
    pitfalls: [
      'Pass expected_raw_sha256 from the expense you reviewed: a newer export answers 409 SPEND_ITEM_CHANGED instead of booking different figures.',
      'Without a receipt no input VAT is booked: the gross goes to cost (ML 13 kap 31 §).',
      'Representation with Swedish VAT on its receipt needs representation_participants (everyone who ate: guests, your own staff and the host or card holder if they ate; ask the person, the attendees the provider sent are only the suggestion in GET /spend/items/{itemId}) and confirm_representation_meal true once the person confirms it is a meal at a representation, else 400 SPEND_ITEM_REPRESENTATION_PARTICIPANTS_REQUIRED or SPEND_ITEM_REPRESENTATION_MEAL_UNCONFIRMED. lines_sha256 pins the head count, the names, the other receipts of the day and the occasion confirmation too.',
      'The cap is per occasion, not per receipt, and each expense books as its own verifikat: when the card holder has other representation expenses that day or the day before or after (representation.same_day in the preview and in GET /spend/items/{itemId}), it books only with confirm_separate_occasion true once a person confirms it is an occasion of its own, else 400 SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED. Receipts of one meal are booked by hand, the deduction counted on the whole meal, and each verifikat linked to its expense; one already booked (same_day voucher_number set) deducted on its own and is reversed with storno first.',
      'The deduction rests only on people the verifikat names: a head count above the attendees the provider sent and the card holder needs representation_participant_names for the rest, else 400 SPEND_ITEM_REPRESENTATION_NAMES_REQUIRED; a name that is an attendee\'s or the card holder\'s in any form ("Name (Company)", "Name, Company", another company) is not counted again. The names and the purpose go on the verifikat notes, uncut: when they do not fit its 2000 characters (names_fit false) it answers 409 SPEND_ITEM_REPRESENTATION_NAMES_TOO_LONG, and is booked as a journal entry with the list of participants attached, then linked to the expense.',
      'Representation the cap here does not decide answers 409 SPEND_ITEM_REPRESENTATION_VAT: a seller abroad or of no known country (foreign VAT is never deductible, ML 13 kap 4 §), reverse charge on a representation account, a refund, or a line coded with VAT that carries none. Book it as a journal entry and link that to the expense (POST /spend/items/{itemId}/link-voucher); do the same for representation that is not a meal (tickets, room hire, a hotel) or a lunch for staff only.',
      'Reverse charge answers 409 SPEND_ITEM_REVERSE_CHARGE_HELD while the receipt has not arrived, or when one expense mixes purchases and refunds under a reverse code: wait for the receipt, or book it as a journal entry and link that to the expense. For a company that is not VAT registered it answers 409 SPEND_ITEM_REVERSE_CHARGE_NOT_REGISTERED: such a company deducts no input VAT, so a person books it as a journal entry and links that.',
      'Leasing or hire of a personbil (5615, 5820) whose receipt VAT would be deducted by more than half (ML 13 kap. 22 §) waits in Kortköp with the reason personbil_vat, but is no refusal here: with no other reason it books without acknowledge_review, and the answer (and the dry run) carries meta.warnings PERSONBIL_VAT_ABOVE_HALF. Show the user its text, which says when all the VAT may be deducted. For half, book it as a journal entry instead and link that to the expense (POST /spend/items/{itemId}/link-voucher). Reverse charge is not judged.',
      'A private purchase or a cash withdrawal needs debit_account: the receivable (1685 from an owner in an AB), the eget uttag (2013 in an EF), or what the company decides.',
      opensFiscalYearPitfall(
        'An expense date',
        'journal_entry.opens_fiscal_year',
        '409 SPEND_ITEM_NEEDS_REVIEW, and with acknowledge_review 409 SPEND_ITEM_NO_FISCAL_PERIOD',
      ),
      'A posted verifikat is permanent: undo it with storno (POST /journal-entries/{id}/reverse), never by editing.',
    ],
    example: {
      request: { expected_raw_sha256: '3f9a…' },
      response: {
        data: { journal_entry_id: '9a0b…', voucher_series: 'A', voucher_number: 42, entry_date: '2026-10-14', amount: 625, linked_documents: 1 },
        meta: META,
      },
    },
  },
  input: z.object({
    item_id: z.string().uuid(),
    expected_raw_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('raw_sha256 of the expense you reviewed. Refused if it changed since.'),
    expected_lines_sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe('lines_sha256 of the dry run you reviewed. Refused if the verifikat would book other lines now.'),
    acknowledge_review: z.boolean().optional().describe('Book an expense flagged for review; a person read the reasons.'),
    debit_account: accountNumber.optional().describe('For a private purchase or a cash withdrawal: the account the debit side books on.'),
    representation_participants: representationParticipantsSchema
      .optional()
      .describe('Representation with Swedish VAT: everyone who ate (guests, your own staff, the host), as a person confirmed it. The VAT deduction is counted per person.'),
    confirm_representation_meal: z
      .boolean()
      .optional()
      .describe('Representation: true once a person confirmed it is a meal at a representation (with guests, or a staff party), the only representation the 300 kr per person cap is for: not tickets, room hire, a hotel or a lunch for staff only.'),
    representation_participant_names: representationNamesSchema
      .optional()
      .describe('Representation: the names of those who ate beyond the attendees the provider sent and the card holder. Needed for every person in the head count no attendee or the card holder accounts for.'),
    confirm_separate_occasion: z
      .boolean()
      .optional()
      .describe('Representation: true once a person confirmed it is an occasion of its own, not the same meal as the card holder\'s other representation from the day before to the day after (representation.same_day).'),
  }),
  output: z.object({
    journal_entry_id: z.string().uuid(),
    voucher_series: z.string().nullable(),
    voucher_number: z.number().nullable(),
    entry_date: z.string(),
    amount: z.number(),
    linked_documents: z.number(),
  }),
  errorCodes: [
    'SPEND_ITEM_NOT_FOUND',
    'SPEND_ITEM_ALREADY_BOOKED',
    'SPEND_ITEM_NOT_BOOKABLE',
    'SPEND_ITEM_NOT_RECEIVED',
    'SPEND_ITEM_CHANGED',
    'SPEND_ITEM_NEEDS_REVIEW',
    'SPEND_ITEM_REPRESENTATION_PARTICIPANTS_REQUIRED',
    'SPEND_ITEM_REPRESENTATION_NAMES_REQUIRED',
    'SPEND_ITEM_REPRESENTATION_MEAL_UNCONFIRMED',
    'SPEND_ITEM_REPRESENTATION_OCCASION_UNCONFIRMED',
    'SPEND_ITEM_REPRESENTATION_NAMES_TOO_LONG',
    'SPEND_ITEM_REPRESENTATION_VAT',
    'SPEND_ITEM_REVERSE_CHARGE_HELD',
    'SPEND_ITEM_REVERSE_CHARGE_NOT_REGISTERED',
    'SPEND_DEBIT_ACCOUNT_REQUIRED',
    'SPEND_DEBIT_ACCOUNT_UNKNOWN',
    'PERIOD_LOCKED',
    'SPEND_ITEM_NO_FISCAL_PERIOD',
    'SPEND_ITEM_BOOKING_FAILED',
    'SPEND_READ_FAILED',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/spend/items/:itemId/book', pathParams: { itemId: 'item_id' } },
  mcp: {
    name: 'gnubok_book_spend_item',
    title: 'Book Card Expense (Kortköp)',
    description:
      'Stage booking one card or spend platform expense as its verifikat: lines from its coding, input VAT only with a receipt, representation VAT capped per confirmed head count, reverse charge on reverse codes. Refused if booked, rejected, unacknowledged or changed. Approval books it.',
    keywords: ['bokför kortköp', 'bokför pleo', 'bokför utlägg', 'kortköp', 'företagskort', 'kvitto', 'spend'],
    stage: {
      pendingType: 'book_spend_item',
      title: (input) => stagedTitle('book_spend_item')`Bokför utgift (${String(input.item_id ?? '').slice(0, 8)})`,
      // The approver saw this version of the expense and these lines: the commit must book them.
      pinParams: (input, preview) => ({
        ...input,
        ...(typeof preview.raw_sha256 === 'string' ? { expected_raw_sha256: preview.raw_sha256 } : {}),
        ...(typeof preview.lines_sha256 === 'string' ? { expected_lines_sha256: preview.lines_sha256 } : {}),
      }),
      // More than half the VAT on leasing or hiring a personbil: the approver reads what Kortköp asks.
      // And that it was flagged for review, when acknowledge_review goes past that.
      extras: (_input, preview) => joinNotes(spendReviewedNote(preview), previewWarningsNote(preview)),
    },
  },
  run: async (ctx, input, { dryRun }) => (await booking()).bookSpendItem(ctx, input, { dryRun, personbilVatAsWarning: true }),
})

export const spendItemLinkVoucher = defineOperation({
  id: 'spend.item-link-voucher',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'medium',
  reversible: false,
  docs: {
    summary: 'Close a spend expense with a verifikat a person booked by hand, its receipts becoming that verifikat\'s underlag.',
    description:
      'Links the expense to a posted verifikat the company booked itself (by hand, from the inbox, imported, or a rättelse of one of those), for an expense Kortköp does not book: representation whose VAT the cap here does not decide (SPEND_ITEM_REPRESENTATION_VAT: a seller abroad, reverse charge, a refund), whose participants do not fit on the verifikat (SPEND_ITEM_REPRESENTATION_NAMES_TOO_LONG), one meal on several receipts, or representation that is no meal, reverse charge waiting for its receipt (SPEND_ITEM_REVERSE_CHARGE_HELD) or for a company that is not VAT registered (SPEND_ITEM_REVERSE_CHARGE_NOT_REGISTERED), or an expense whose verifikat a plain storno reversed. The expense then reads booked. No verifikat changes: the link is recorded on the expense with who and when, and the receipts that came with the expense become the verifikat\'s underlag (one the reversed verifikat holds is copied byte for byte and stays there too). Nothing here computes VAT: the verifikat books what the person decided. Refused when the verifikat is not posted, was not booked by hand, is linked to another expense, sits before the storno that released the expense, a receipt is another verifikat\'s underlag, the verifikat\'s period is locked, or no line carries the expense amount (unless confirm_amount_difference). Dry-runnable.',
    useWhen: 'An expense waits with SPEND_ITEM_REPRESENTATION_VAT, SPEND_ITEM_REPRESENTATION_NAMES_TOO_LONG, SPEND_ITEM_REVERSE_CHARGE_HELD or SPEND_ITEM_REVERSE_CHARGE_NOT_REGISTERED and a person booked it as a journal entry, or its Kortköp verifikat was reversed with storno and a person booked it again.',
    doNotUseFor: 'An expense Kortköp books itself (POST /spend/items/{itemId}/book), unless a person booked it by hand to deduct less VAT than Kortköp would (half on leasing or hire of a personbil), or one a rättelse corrected: the rättelse books it already.',
    pitfalls: [
      'Book the verifikat first (POST /journal-entries), then link it: the link never posts anything.',
      'After a storno, book the new verifikat after the storno, in the same series and fiscal year: one before it answers 409 SPEND_LINK_ENTRY_BEFORE_STORNO.',
      'A verifikat with no line of the expense amount answers 409 SPEND_LINK_AMOUNT_DIFFERS: compare them, then send confirm_amount_difference.',
      'Pass expected_raw_sha256 and expected_current_entry_id from the expense you reviewed: a newer export, or a link made since, answers 409 SPEND_ITEM_CHANGED.',
    ],
    example: {
      request: { journal_entry_id: '9a0b…', expected_raw_sha256: '3f9a…' },
      response: {
        data: {
          item_id: '7c1e…',
          journal_entry_id: '9a0b…',
          voucher_series: 'A',
          voucher_number: 43,
          entry_date: '2026-10-14',
          linked_documents: 1,
          copied_documents: 0,
          released_entry_id: null,
        },
        meta: META,
      },
    },
  },
  input: z.object({
    item_id: z.string().uuid(),
    journal_entry_id: z.string().uuid().describe('The posted verifikat a person booked for the expense.'),
    expected_raw_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('raw_sha256 of the expense you reviewed. Refused if it changed since.'),
    expected_current_entry_id: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .describe('The verifikat the expense was linked to when you reviewed it (a reversed one, or null for none). Refused if that changed since.'),
    confirm_amount_difference: z.boolean().optional().describe('Link a verifikat with no line of the expense amount; a person compared them.'),
  }),
  output: z.object({
    item_id: z.string().uuid(),
    journal_entry_id: z.string().uuid(),
    voucher_series: z.string().nullable(),
    voucher_number: z.number().nullable(),
    entry_date: z.string(),
    linked_documents: z.number(),
    copied_documents: z.number(),
    released_entry_id: z.string().uuid().nullable(),
  }),
  errorCodes: [
    'SPEND_ITEM_NOT_FOUND',
    'SPEND_ITEM_ALREADY_BOOKED',
    'SPEND_ITEM_NOT_BOOKABLE',
    'SPEND_ITEM_NOT_RECEIVED',
    'SPEND_ITEM_CHANGED',
    'SPEND_LINK_ENTRY_NOT_FOUND',
    'SPEND_LINK_ENTRY_NOT_POSTED',
    'SPEND_LINK_ENTRY_NOT_HAND_BOOKED',
    'SPEND_LINK_ENTRY_CORRECTED',
    'SPEND_LINK_ENTRY_TAKEN',
    'SPEND_LINK_ENTRY_BEFORE_STORNO',
    'SPEND_LINK_RECEIPT_CONFLICT',
    'SPEND_LINK_AMOUNT_DIFFERS',
    'PERIOD_LOCKED',
    'SPEND_LINK_FAILED',
    'SPEND_READ_FAILED',
  ],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/spend/items/:itemId/link-voucher', pathParams: { itemId: 'item_id' } },
  mcp: {
    name: 'gnubok_link_spend_item_to_voucher',
    title: 'Link Card Expense To Voucher',
    description:
      'Stage closing a card or spend platform expense with a verifikat a person booked by hand (representation Kortköp does not cap, reverse charge without its receipt, or after a storno): the expense reads booked, its receipts become underlag. No verifikat changes. Approval links it.',
    keywords: ['koppla verifikat', 'kortköp', 'pleo', 'representation', 'omvänd moms', 'storno', 'företagskort', 'spend'],
    stage: {
      pendingType: 'link_spend_item_to_voucher',
      title: (input) => stagedTitle('link_spend_item_to_voucher')`Koppla verifikat till utgift (${String(input.item_id ?? '').slice(0, 8)})`,
      extras: (_input, p) => spendAmountDiffersNote(p),
      // The approver saw this version of the expense, linked as it was: the commit links only that.
      pinParams: (input, preview) => {
        // The difference is confirmed only as the preview showed it: a
        // verifikat that matched when staged and no longer does at approval
        // (an inline rättelse in between) is refused, not linked unseen.
        const { confirm_amount_difference: confirmed, ...rest } = input as Record<string, unknown>
        return {
          ...rest,
          ...(confirmed === true && preview.amount_matches === false ? { confirm_amount_difference: true } : {}),
          ...(typeof preview.raw_sha256 === 'string' ? { expected_raw_sha256: preview.raw_sha256 } : {}),
          ...('current_entry_id' in preview
            ? { expected_current_entry_id: typeof preview.current_entry_id === 'string' ? preview.current_entry_id : null }
            : {}),
        }
      },
    },
  },
  run: async (ctx, input, { dryRun }) => (await linking()).linkSpendItemToVoucher(ctx, input, { dryRun }),
})

export const spendItemsBook = defineOperation({
  id: 'spend.items-book',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'high',
  reversible: false,
  docs: {
    summary: 'Book several ready spend expenses, each as its own verifikat.',
    description:
      'Books up to 50 expenses whose status is ready, or review for the reason personbil_vat alone, each as its own verifikat exactly as POST /spend/items/{itemId}/book would (never one verifikat for several expenses: each card purchase is its own affärshändelse with its own receipt). Expenses in review for any other reason, rejected, no_entry or already booked are reported in failed with their code and never booked here. One with personbil_vat books with the warning PERSONBIL_VAT_ABOVE_HALF in meta.warnings (once for all of them) and on its own row. Each booking stands on its own: one that fails leaves the others booked. Dry-runnable: the preview carries every verifikat\'s total.',
    useWhen: 'Booking a month of clean card expenses in one approval.',
    doNotUseFor: 'Expenses that need a person\'s look (book those one by one with acknowledge_review).',
    pitfalls: [
      'An approval books exactly the expenses, versions and lines its preview showed: one that changed since (or whose lines would differ, after an account or VAT setting changed) is reported in failed as SPEND_ITEM_CHANGED, and one that became ready later is not booked. Pass expected_raw_sha256 and expected_lines_sha256 to pin a direct call the same way.',
      'An expense dated in the räkenskapsår right after the latest one creates that year, as POST /spend/items/{itemId}/book does, and the dry run names it in opens_fiscal_year. One the nightly fetch stored before the year existed is in review (no_fiscal_period) and is not booked here: book it on its own.',
    ],
    example: {
      request: { item_ids: ['7c1e…', '8d2f…'] },
      response: { data: { booked: [{ item_id: '7c1e…', journal_entry_id: '9a0b…', voucher_series: 'A', voucher_number: 42, entry_date: '2026-10-14', amount: 625, linked_documents: 1 }], failed: [{ item_id: '8d2f…', code: 'SPEND_ITEM_NOT_READY' }] }, meta: META },
    },
  },
  input: z.object({
    item_ids: z.array(z.string().uuid()).min(1).max(50).describe('The ready expenses to book.'),
    expected_raw_sha256: z
      .record(z.string().uuid(), z.string().regex(/^[0-9a-f]{64}$/))
      .optional()
      .describe('Per expense, the raw_sha256 that was reviewed. With it, only these expenses book, each only as that version.'),
    expected_lines_sha256: z
      .record(z.string().uuid(), z.string().regex(/^[0-9a-f]{64}$/))
      .optional()
      .describe('Per expense, the lines_sha256 of the dry run that was reviewed. An expense whose verifikat would book other lines now is reported as SPEND_ITEM_CHANGED.'),
  }),
  output: z.object({
    booked: z.array(z.record(z.string(), z.unknown())),
    failed: z.array(z.object({ item_id: z.string(), code: z.string() })),
  }),
  errorCodes: ['VALIDATION_ERROR', 'SPEND_READ_FAILED'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/spend/items/book' },
  mcp: {
    name: 'gnubok_book_spend_items',
    title: 'Book Card Expenses In Bulk',
    description:
      'Stage booking up to 50 ready company card or spend platform expenses, each as its own verifikat with its receipts linked. Expenses that need review are skipped and reported, except when personbil_vat is the only reason: it books with a warning. Approval books them.',
    keywords: ['bokför alla kortköp', 'bokför pleo', 'massbokföring', 'kortköp', 'företagskort', 'spend'],
    stage: {
      pendingType: 'book_spend_items',
      title: (input) => stagedTitle('book_spend_items')`Bokför ${Array.isArray(input.item_ids) ? input.item_ids.length : 0} utgifter`,
      // The approver saw these expenses in these versions: the commit books exactly them.
      pinParams: (input, preview) =>
        Array.isArray(preview.entries)
          ? {
              ...input,
              expected_raw_sha256: Object.fromEntries(
                (preview.entries as Array<{ item_id: string; raw_sha256: string }>).map((entry) => [entry.item_id, entry.raw_sha256]),
              ),
              expected_lines_sha256: Object.fromEntries(
                (preview.entries as Array<{ item_id: string; lines_sha256?: unknown }>)
                  .filter((entry) => typeof entry.lines_sha256 === 'string')
                  .map((entry) => [entry.item_id, entry.lines_sha256 as string]),
              ),
            }
          : input,
      extras: (_input, preview) => previewWarningsNote(preview),
    },
  },
  run: async (ctx, input, { dryRun }) => {
    const outcome = await (await booking()).bookSpendItems(ctx, input, { dryRun, personbilVatAsWarning: true })
    if (!outcome.ok || outcome.dryRun) return outcome
    return {
      ok: true,
      created: outcome.created,
      data: { booked: outcome.data.booked as unknown as Record<string, unknown>[], failed: outcome.data.failed },
      ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
    }
  },
})

export const spendFetch = defineOperation({
  id: 'spend.fetch',
  kind: 'write',
  scope: 'transactions:write',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'Receive waiting spend expenses now instead of waiting for the next run.',
    description:
      'Runs the delivery for the company\'s active spend connections (or one): the coding vocabulary goes to the provider when it changed, waiting expenses are received with their receipts, checked, and answered to the provider (received, or rejected with the reason). The regular run is every five minutes. A booked expense is never rewritten: a different answer only marks it changed_after_booking. Nothing is booked. Dry-runnable.',
    useWhen: 'A person just exported expenses at the provider and wants them now.',
    doNotUseFor: 'Booking (POST /spend/items/{itemId}/book).',
    pitfalls: ['A connection in action_required answers with the per-connection result status failed and its errorCode; fix the connection first.'],
    example: {
      request: {},
      response: { data: { results: [{ connectionId: '0b3a…', status: 'synced', received: 12, rejected: 1, deferred: 0, changedAfterBooking: 0, masterData: 'unchanged' }] }, meta: META },
    },
  },
  input: z.object({ connection_id: z.string().uuid().optional() }),
  output: z.object({ results: z.array(z.record(z.string(), z.unknown())) }),
  errorCodes: ['SPEND_SANDBOX_BLOCKED', 'SPEND_CONNECTION_NOT_FOUND', 'SPEND_READ_FAILED'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/spend/fetch' },
  run: async (ctx, input, { dryRun }) => {
    const outcome = await (await service()).fetchSpendNow(ctx, input, { dryRun })
    if (!outcome.ok || outcome.dryRun) return outcome
    return { ok: true, data: { results: outcome.data.results as unknown as Record<string, unknown>[] } }
  },
})

/** Every spend operation, in registry order. */
export const SPEND_OPERATIONS_LIST = [
  spendConnectionsList,
  spendDisconnect,
  spendUpdateSettings,
  spendItemsList,
  spendItemGet,
  spendItemBook,
  spendItemLinkVoucher,
  spendItemsBook,
  spendFetch,
] as const
