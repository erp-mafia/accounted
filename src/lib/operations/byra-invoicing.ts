/**
 * What the byrå's clients pay for the firm's hours, for agents: what is to be
 * invoiced, invoice drafts of it, and each client's agreement. On the company
 * the firm invoices from: the drafts are its invoices and the customers its
 * customers, while the hours are the team's (GET /api/v1/byra/time-entries).
 *
 * Thin wrappers over lib/byra/time/invoicing/, the service the dashboard's
 * Fakturera tid uses. An agreement is the firm's own price list and reaches
 * no books, so it is written directly under time:write; invoice drafts are
 * staged over MCP like every invoice.
 *
 * Authorization: the door has established that the key's user may write in
 * the company. invoicingScope() asks the rest: the user is an owner or admin of
 * the byrå team, and the company is the one it invoices from. A key limited
 * to some companies is refused: what it would read is about all the clients.
 */
import { z } from 'zod'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { scopeSatisfied } from '@/lib/auth/scope-catalog'
import { formatAmount } from '@/lib/utils'
import { sumOre } from '@/lib/money'
import { managesByra } from '@/lib/byra/access-model'
import { saveAgreement } from '@/lib/byra/time/invoicing/agreements'
import { AGREEMENT_MODELS, BILLING_INTERVALS } from '@/lib/byra/time/invoicing/compute'
import { lastDayOf, monthsProblem, endedPeriod, MAX_MONTHS } from '@/lib/byra/time/invoicing/earned'
import { loadByraEarnings } from '@/lib/byra/time/invoicing/load-earned'
import { invoicingScope, loadAgreements, loadTimeInvoicing, type AgreementRow, type InvoicingClient, type InvoicingScope } from '@/lib/byra/time/invoicing/load'
import { AgreementSchema, TimeInvoicesSchema } from '@/lib/byra/time/invoicing/schemas'
import { isTimeRegisterMissing } from '@/lib/byra/time/load'
import { timeRefusal, type TimeRefusal } from '@/lib/byra/time/write'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import type { InvoicedClient } from '@/lib/byra/time/invoicing/create'
import { defineOperation, type OperationContext, type OperationOutcome } from './types'

// Loaded on first use: the draft pulls in the invoice builder, which the registry's importers do not otherwise need.
const drafts = () => import('@/lib/byra/time/invoicing/create')

const META = { request_id: 'req_…', api_version: '2026-05-12' }
const TEAM_PITFALL =
  "The company in the path is the one the firm invoices from (chosen once in the app: Tid, Fakturera tid), and the key's user an owner or admin of the byrå team who may write in it. FORBIDDEN otherwise, and for a key limited to certain companies: the answer is about every client."
const AMOUNTS_PITFALL = 'Amounts are SEK excluding VAT.'

type Failure = Extract<OperationOutcome<never>, { ok: false }>
const failure = (refusal: TimeRefusal): Failure => ({
  ok: false,
  code: refusal.code,
  messageSv: refusal.messageSv,
  messageEn: refusal.messageEn,
  ...(refusal.details ? { details: refusal.details } : {}),
})

/** Runs `work` for the firm, or answers why the caller is not let in. */
async function forFirm<T>(ctx: OperationContext, work: (scope: InvoicingScope) => Promise<OperationOutcome<T>>): Promise<OperationOutcome<T>> {
  if (ctx.keyCompanies) {
    return failure(
      timeRefusal(
        'FORBIDDEN',
        'Nyckeln gäller bara vissa företag. Avtal och fakturering av byråns tid gäller alla klienter.',
        "This key is limited to certain companies. Agreements and invoicing of the firm's hours are about all its clients.",
      ),
    )
  }
  try {
    const membership = await getByraMembership(ctx.supabase, ctx.userId)
    if (!membership) {
      return failure(timeRefusal('FORBIDDEN', 'Nyckelns användare är inte med i någon byrås team.', "The key's user is not in an accounting firm's team."))
    }
    const scope = await invoicingScope(ctx.supabase, { teamId: membership.teamId, userId: ctx.userId, manages: managesByra(membership.role) })
    if (!scope.ok) return failure(scope)
    if (scope.data.companyId !== ctx.companyId.toLowerCase()) {
      return failure(
        timeRefusal('FORBIDDEN', 'Byrån fakturerar från ett annat företag.', 'The firm invoices from another company.', {
          reason: 'not_the_invoicing_company',
          invoicing_company_id: scope.data.companyId,
        }),
      )
    }
    return await work(scope.data)
  } catch (error) {
    if (!isTimeRegisterMissing(error)) throw error
    return failure(timeRefusal('TRANSIENT_ERROR', 'Fakturering av tid är inte på plats ännu. Försök igen om en stund.', 'Invoicing of hours is not available yet. Try again in a moment.'))
  }
}

const AgreementWire = z.object({
  agreement_id: z.string().uuid().nullable().describe('Null in a dry run of a new agreement.'),
  company_id: z.string().uuid().nullable().describe('The client company; null for a customer outside Accounted.'),
  client_name: z.string(),
  customer_id: z.string().uuid().nullable().describe('The customer card chosen; null when it is found by organisation number or name.'),
  model: z.enum(AGREEMENT_MODELS),
  hourly_rate: z.number().nullable(),
  fixed_price: z.number().nullable(),
  billing_interval: z.enum(BILLING_INTERVALS).nullable(),
  included_hours: z.number().nullable(),
  activity_prices: z.array(z.object({ activity: z.string(), hourly_rate: z.number().nullable() })),
  starts_on: z.string(),
})

const agreementWire = (row: AgreementRow): z.output<typeof AgreementWire> => ({
  agreement_id: row.id || null,
  company_id: row.company_id,
  client_name: row.client_name,
  customer_id: row.customer_id,
  model: row.model,
  hourly_rate: row.hourly_rate,
  fixed_price: row.fixed_price,
  billing_interval: row.billing_interval,
  included_hours: row.included_hours,
  activity_prices: row.activity_prices.map(({ activity, hourly_rate }) => ({ activity, hourly_rate })),
  starts_on: row.starts_on,
})

const EXAMPLE_AGREEMENT: z.output<typeof AgreementWire> = {
  agreement_id: '5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f',
  company_id: '8fd5b1f4-0000-4000-8000-000000000001',
  client_name: 'Exempel Måleri AB',
  customer_id: null,
  model: 'capped',
  hourly_rate: 950,
  fixed_price: 3600,
  billing_interval: 'month',
  included_hours: 4,
  activity_prices: [{ activity: 'Rådgivning', hourly_rate: 1350 }],
  starts_on: '2026-12-01',
}

const LineWire = z.object({
  kind: z.enum(['fixed', 'hours']),
  activity: z.string().nullable(),
  from: z.string(),
  to: z.string(),
  above_included: z.boolean().describe('Hours above what a capped price covers.'),
  hours: z.number(),
  unit_price: z.number(),
  amount: z.number(),
})

const ToInvoiceWire = z.object({
  company_id: z.string().uuid().nullable(),
  client_name: z.string(),
  agreement: AgreementWire.nullable().describe("Null: hourly at the firm's own prices."),
  customer_id: z.string().uuid().nullable().describe('The customer card in the company; null when the client has none yet.'),
  customer_can_be_created: z.boolean().describe("The card can be made from the client company's own details when the draft is."),
  hours: z.number().describe('The hours the invoice takes.'),
  included_hours: z.number().describe('Of them, the hours a fixed price covers.'),
  value: z.number().nullable().describe('What the hours are worth at their hourly prices; null when one has no price.'),
  amount: z.number().describe('What the client is invoiced.'),
  lines: z.array(LineWire),
  time_entry_ids: z.array(z.string().uuid()),
  waiting: z.object({ hours: z.number(), until: z.string() }).nullable().describe('Hours held until the interval of their fixed price ends.'),
  activities_without_price: z.array(z.string().nullable()),
})

const toInvoiceWire = (client: InvoicingClient): z.output<typeof ToInvoiceWire> => ({
  company_id: client.company_id,
  client_name: client.client_name,
  agreement: client.agreement ? agreementWire(client.agreement) : null,
  customer_id: client.customer?.id ?? null,
  customer_can_be_created: client.customer_can_be_created,
  hours: client.bill.hours,
  included_hours: client.bill.included_hours,
  value: client.bill.value,
  amount: client.bill.amount,
  lines: client.bill.lines.map(({ kind, activity, from, to, above_included, hours, unit_price, amount }) => ({ kind, activity, from, to, above_included, hours, unit_price, amount })),
  time_entry_ids: client.bill.entry_ids,
  waiting: client.bill.waiting,
  activities_without_price: client.bill.unpriced,
})

export const byraInvoicingToInvoice = defineOperation({
  id: 'byra-invoicing.to-invoice',
  kind: 'read',
  scope: 'time:read',
  risk: 'low',
  reversible: true,
  docs: {
    summary: "What each of the accounting firm's clients is to be invoiced for the hours worked through a day.",
    description:
      "Per client: the hours on no invoice yet, the agreement, the lines the next invoice would have, and what the hours are worth beside what the client pays. A fixed price is billed when its interval has ended, once; hours in an interval that has not ended wait for it. Price of an hour: the agreement's for the activity, else the agreement's, else the company's active SEK article priced by the hour with the activity's name, else the firm's own. Nothing is written.",
    useWhen: 'The firm is about to invoice its clients for a month, or wants to know how fixed prices compare with the hours behind them.',
    doNotUseFor: "The hours themselves (GET /api/v1/byra/time-entries) or a client's own invoices.",
    pitfalls: [TEAM_PITFALL, AMOUNTS_PITFALL, 'A client with activities_without_price cannot be invoiced until they have one.'],
    example: {
      request: { through: '2026-12-31' },
      response: {
        data: {
          through: '2026-12-31',
          clients: [
            {
              company_id: EXAMPLE_AGREEMENT.company_id,
              client_name: EXAMPLE_AGREEMENT.client_name,
              agreement: EXAMPLE_AGREEMENT,
              customer_id: '7c1d2e3f-0000-4000-8000-000000000002',
              customer_can_be_created: true,
              hours: 6,
              included_hours: 4,
              value: 5700,
              amount: 5500,
              lines: [
                { kind: 'fixed', activity: null, from: '2026-12-01', to: '2026-12-31', above_included: false, hours: 0, unit_price: 3600, amount: 3600 },
                { kind: 'hours', activity: 'Löpande bokföring', from: '2026-12-18', to: '2026-12-18', above_included: true, hours: 2, unit_price: 950, amount: 1900 },
              ],
              time_entry_ids: ['3f2a1b0c-0000-4000-8000-000000000003'],
              waiting: null,
              activities_without_price: [],
            },
          ],
        },
        meta: META,
      },
    },
  },
  input: z.object({ through: saneIsoDateSchema.optional().describe('YYYY-MM-DD, the last day counted. Left out: today.') }).strict(),
  output: z.object({ through: z.string(), clients: z.array(ToInvoiceWire) }),
  errorCodes: ['FORBIDDEN', 'NOT_FOUND', 'VALIDATION_ERROR', 'TRANSIENT_ERROR'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/byra-invoicing/to-invoice' },
  mcp: {
    name: 'gnubok_list_byra_time_to_invoice',
    title: 'Firm Hours To Invoice',
    description:
      "What each of the accounting firm's clients is to be invoiced for its hours: agreement, hours, their value, lines and amount. company_id is the firm's own company.",
    keywords: ['fakturera tid', 'tid', 'timmar', 'byrå', 'avtal', 'fast pris', 'timpris', 'upparbetat', 'ofakturerat'],
  },
  run: (ctx, input) =>
    forFirm(ctx, async (scope) => {
      const through = input.through ?? todayIsoStockholm()
      const { clients } = await loadTimeInvoicing(scope, through)
      return { ok: true, data: { through, clients: clients.map(toInvoiceWire) } }
    }),
})

const EarnedWire = {
  hours: z.number().describe('Hours worked, also those that are not billed.'),
  amount: z.number().describe('Earned by them: invoiced, and still to be invoiced.'),
  per_hour: z.number().nullable().describe('amount / hours. Null while some of the hours have no price.'),
}
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM')

export const byraInvoicingEarnings = defineOperation({
  id: 'byra-invoicing.earnings',
  kind: 'read',
  scope: 'time:read',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'What each client of the accounting firm, and each kind of work, gives per hour worked.',
    description:
      "For whole months that have ended: per client and per activity the hours worked, what they earned and the amount per hour, the lowest first; the billable share of the worked time; and what is on no invoice yet through the last month that has ended. Earned is what the client's invoices give for the work of the period, as they stand, and what is still to be invoiced for it. A fixed price counts by the month, and is shared between the hours it covers. An invoice whose work spans several periods is split by its hours. Nothing is written.",
    useWhen: 'The firm asks which clients or fixed prices pay too little for the work, or how much of its time it bills.',
    doNotUseFor: "Hours per person and week (GET /api/v1/byra/time-weeks), or a client company's own result.",
    pitfalls: [
      TEAM_PITFALL,
      AMOUNTS_PITFALL,
      'Only clients with hours in the period are listed, and the period starts with the first month the firm registered client hours in: read period in the answer.',
      'A client with activities_without_price has no per_hour and is not in total.',
    ],
    example: {
      request: { from: '2026-10', to: '2026-12' },
      response: {
        data: {
          period: { from: '2026-10-01', to: '2026-12-31' },
          total: { hours: 48, amount: 44250, per_hour: 921.88 },
          clients: [
            {
              company_id: EXAMPLE_AGREEMENT.company_id,
              client_name: EXAMPLE_AGREEMENT.client_name,
              agreement: EXAMPLE_AGREEMENT,
              hours: 20,
              amount: 14850,
              per_hour: 742.5,
              activities_without_price: [],
            },
          ],
          activities: [{ activity: 'Löpande bokföring', hours: 31, amount: 24800, per_hour: 800 }],
          time: { worked_hours: 60, billable_hours: 45, billable_share: 75 },
          to_invoice: { through: '2026-12-31', clients: 6, hours: 38, amount: 37225 },
        },
        meta: META,
      },
    },
  },
  input: z
    .object({
      from: Month.optional().describe('YYYY-MM, the first month. Left out with to: the last quarter that has ended.'),
      to: Month.optional().describe(`YYYY-MM, the last month: one that has ended, at most ${MAX_MONTHS} months in all.`),
    })
    .strict()
    .superRefine((input, ctx) => {
      if (!input.from !== !input.to) ctx.addIssue({ code: 'custom', path: [input.from ? 'to' : 'from'], message: 'send from and to together, or neither' })
    }),
  output: z.object({
    period: z.object({ from: z.string(), to: z.string() }),
    total: z.object(EarnedWire),
    clients: z.array(
      z.object({
        company_id: z.string().uuid().nullable(),
        client_name: z.string(),
        agreement: AgreementWire.nullable().describe("Null: hourly at the firm's own prices."),
        ...EarnedWire,
        activities_without_price: z.array(z.string().nullable()),
      }),
    ),
    activities: z.array(z.object({ activity: z.string().nullable(), ...EarnedWire })),
    time: z.object({
      worked_hours: z.number().describe("Client hours and the firm's own; absence is not work."),
      billable_hours: z.number(),
      billable_share: z.number().nullable().describe('Whole percent.'),
    }),
    to_invoice: z.object({ through: z.string(), clients: z.number(), hours: z.number(), amount: z.number() }),
  }),
  errorCodes: ['FORBIDDEN', 'NOT_FOUND', 'VALIDATION_ERROR', 'TRANSIENT_ERROR'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/byra-invoicing/earnings' },
  mcp: {
    name: 'gnubok_get_byra_earnings',
    title: 'Firm Earnings Per Hour',
    description:
      "What each of the accounting firm's clients and kinds of work gives per hour worked, the billable share, and what is left to invoice. Whole months that have ended. company_id is the firm's own company.",
    keywords: ['nyckeltal', 'lönsamhet', 'kr per timme', 'intjänat', 'debiteringsgrad', 'debiterbar tid', 'byrå', 'olönsam klient'],
  },
  run: (ctx, input) =>
    forFirm(ctx, async (scope) => {
      const today = todayIsoStockholm()
      const period = input.from && input.to ? { from: `${input.from}-01`, to: lastDayOf(input.to) } : endedPeriod('quarter', today)
      const problem = monthsProblem(period, today)
      if (problem) return failure(timeRefusal('VALIDATION_ERROR', problem.sv, problem.en, { field: problem.field }))
      const { clients, ...figures } = await loadByraEarnings(scope, period)
      return {
        ok: true,
        data: {
          ...figures,
          clients: clients.map(({ company_id, client_name, agreement, hours, amount, per_hour, unpriced }) => ({
            company_id,
            client_name,
            agreement: agreement ? agreementWire(agreement) : null,
            hours,
            amount,
            per_hour,
            activities_without_price: unpriced,
          })),
        },
      }
    }),
})

const DraftWire = z.object({
  company_id: z.string().uuid().nullable(),
  client_name: z.string(),
  status: z.enum(['created', 'would_create', 'refused']),
  invoice_id: z.string().uuid().nullable(),
  customer_id: z.string().uuid().nullable(),
  customer_name: z.string().nullable(),
  customer_created: z.boolean(),
  hours: z.number(),
  amount: z.number(),
  lines: z.array(z.object({ description: z.string(), quantity: z.number(), unit: z.string(), unit_price: z.number(), amount: z.number() })),
  refusal: z
    .object({ code: z.string(), message_sv: z.string(), message_en: z.string(), details: z.record(z.string(), z.unknown()).optional() })
    .nullable()
    .describe('Why the client got no draft. The others got theirs.'),
})

/** One client on the approval card: who, how many hours, how much. */
const inOneLine = (client: InvoicedClient) => `${client.client_name}: ${formatAmount(client.amount)} kr`

export const byraInvoicingCreateInvoices = defineOperation({
  id: 'byra-invoicing.create-invoices',
  kind: 'write',
  scope: 'invoices:write',
  risk: 'medium',
  // Deleting a draft (DELETE /invoices/{id}) frees its hours again.
  reversible: true,
  docs: {
    summary: "Make invoice drafts of the accounting firm's hours, one per client.",
    description:
      "For each client named: a draft kundfaktura in the company with the lines GET /byra-invoicing/to-invoice showed, made out to the client's customer card (made from the client company's details when there is none), and the hours put on it. While they are on an invoice the hours take no change and are never billed again; deleting the draft, or cancelling or crediting the invoice, frees them. Each client stands by itself: one that cannot be invoiced is answered with status refused and why, and the others get their drafts. Nothing is numbered, booked or sent. Dry-runnable.",
    useWhen: 'The firm invoices its clients for the hours of a month.',
    doNotUseFor: 'Sending the invoices (POST /invoices/{id}/send) or an invoice that is not for hours (POST /invoices).',
    pitfalls: [
      TEAM_PITFALL,
      AMOUNTS_PITFALL,
      'Pass expected_amount from what you showed the user: when the hours changed since, that client is refused (reason hours_changed) and nothing is made for it.',
      'time_entry_ids leaves the other hours for the next invoice. Hours that are never to be billed: set billable_hours to 0 on the entry.',
      'Making a customer card needs customers:write as well; without it a client with no card is refused unless customer_id is given.',
      'A note on a time entry is the firm\'s own and never reaches the invoice.',
    ],
    example: {
      request: { through: '2026-12-31', clients: [{ company_id: EXAMPLE_AGREEMENT.company_id, expected_amount: 5500 }] },
      response: {
        data: {
          clients: [
            {
              company_id: EXAMPLE_AGREEMENT.company_id,
              client_name: EXAMPLE_AGREEMENT.client_name,
              status: 'created',
              invoice_id: '0e9c1d2f-0000-4000-8000-000000000004',
              customer_id: '7c1d2e3f-0000-4000-8000-000000000002',
              customer_name: EXAMPLE_AGREEMENT.client_name,
              customer_created: false,
              hours: 6,
              amount: 5500,
              lines: [
                { description: 'Fast pris, december 2026', quantity: 1, unit: 'st', unit_price: 3600, amount: 3600 },
                { description: 'Löpande bokföring, utöver avtalet, december 2026', quantity: 2, unit: 'tim', unit_price: 950, amount: 1900 },
              ],
              refusal: null,
            },
          ],
        },
        meta: META,
      },
    },
  },
  input: TimeInvoicesSchema,
  output: z.object({ clients: z.array(DraftWire) }),
  errorCodes: ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'VALIDATION_ERROR', 'TRANSIENT_ERROR'],
  http: { method: 'POST', path: '/api/v1/companies/:companyId/byra-invoicing/invoices' },
  mcp: {
    name: 'gnubok_invoice_byra_time',
    title: 'Invoice Firm Hours',
    description:
      "Stage invoice drafts of the accounting firm's hours, one per client, in the firm's own company. Show gnubok_list_byra_time_to_invoice first and pass expected_amount. Approval makes the drafts; nothing is sent.",
    keywords: ['fakturera tid', 'fakturera timmar', 'fakturautkast', 'byrå', 'klient', 'månadsfakturering'],
    stage: {
      pendingType: 'create_byra_time_invoices',
      title: (input, preview) => {
        const made = ((preview?.clients ?? []) as InvoicedClient[]).filter((client) => client.status !== 'refused')
        return stagedTitle('create_byra_time_invoices')`Fakturera byråns tid t.o.m. ${String(input.through ?? '')}: ${made.length} utkast, ${formatAmount(sumOre(made.map((client) => client.amount)))} kr`
      },
      // The approver saw these clients, customers and amounts: hours changed since are refused, client by client.
      pinParams: (input, preview) => {
        const shown = new Map(((preview.clients ?? []) as InvoicedClient[]).map((client) => [client.company_id ?? client.client_name, client]))
        const clients = (input as z.output<typeof TimeInvoicesSchema>).clients.flatMap((client) => {
          const seen = shown.get(client.company_id ?? client.client_name ?? '')
          return seen && seen.status !== 'refused' ? [{ ...client, expected_amount: seen.amount, ...(seen.customer_id ? { customer_id: seen.customer_id } : {}) }] : []
        })
        return { ...input, clients }
      },
      preview: (input, preview) => {
        const clients = (preview.clients ?? []) as InvoicedClient[]
        const made = clients.filter((client) => client.status !== 'refused')
        const leftOut = clients.filter((client) => client.status === 'refused')
        return {
          through: input.through,
          invoice_drafts: made.map(inOneLine),
          total_excl_vat: sumOre(made.map((client) => client.amount)),
          ...(leftOut.length > 0 ? { clients_left_out: leftOut.map((client) => `${client.client_name}: ${client.refusal?.message_sv ?? ''}`) } : {}),
        }
      },
    },
  },
  run: (ctx, input, { dryRun }) =>
    forFirm<{ clients: InvoicedClient[] }>(ctx, async (scope) => {
      // A new customer card takes customers:write: asked of the key when it previews or stages, so an
      // approval makes only the cards its preview showed (pinParams). A door that says nothing makes none.
      const mayCreateCustomer = ctx.keyScopes ? scopeSatisfied(ctx.keyScopes, 'customers:write') : ctx.pendingOperationId !== undefined
      const result = await (await drafts()).createTimeInvoices(scope, input, { dryRun, mayCreateCustomer, log: ctx.log })
      const refused = result.clients.filter((client) => client.status === 'refused')
      if (refused.length === result.clients.length) {
        const first = refused[0]!.refusal!
        return failure({
          ok: false,
          code: first.code as TimeRefusal['code'],
          messageSv: first.message_sv,
          messageEn: first.message_en,
          details: { ...first.details, clients: refused.map(({ company_id, client_name, refusal }) => ({ company_id, client_name, refusal })) },
        })
      }
      return dryRun ? { ok: true, dryRun: true, preview: { ...result } } : { ok: true, created: true, data: result }
    }),
})

export const byraAgreementsList = defineOperation({
  id: 'byra-agreements.list',
  kind: 'read',
  scope: 'time:read',
  risk: 'low',
  reversible: true,
  docs: {
    summary: "What each of the accounting firm's clients pays: hourly, a fixed price, or a fixed price up to a number of hours.",
    description: "Every agreement of the firm, by client name. A client without one is billed by the hour at the firm's own prices.",
    useWhen: "Reading the firm's price list, or a client's agreement before changing it.",
    doNotUseFor: 'What is to be invoiced now (GET /byra-invoicing/to-invoice).',
    pitfalls: [TEAM_PITFALL, AMOUNTS_PITFALL],
    example: { response: { data: { agreements: [EXAMPLE_AGREEMENT] }, meta: META } },
  },
  input: z.object({}).strict(),
  output: z.object({ agreements: z.array(AgreementWire) }),
  errorCodes: ['FORBIDDEN', 'NOT_FOUND', 'TRANSIENT_ERROR'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/byra-agreements' },
  mcp: {
    name: 'gnubok_list_byra_agreements',
    title: 'Firm Client Agreements',
    description: "What each of the accounting firm's clients pays: hourly, fixed or capped price. company_id is the firm's own company.",
    keywords: ['avtal', 'klientavtal', 'timpris', 'fast pris', 'prislista', 'byrå'],
  },
  run: (ctx) => forFirm(ctx, async (scope) => ({ ok: true, data: { agreements: (await loadAgreements(scope)).map(agreementWire) } })),
})

export const byraAgreementsSet = defineOperation({
  id: 'byra-agreements.set',
  kind: 'write',
  scope: 'time:write',
  risk: 'low',
  // The same call with the earlier terms puts them back.
  reversible: true,
  docs: {
    summary: 'Set what a client pays the accounting firm for its hours.',
    description:
      "Sets the whole agreement of one client: a field left out is cleared, not kept. The next invoice follows it, for every hour not yet invoiced. To go back to the firm's own prices, set model hourly with no hourly_rate. Not bookkeeping: written directly under time:write. Dry-runnable.",
    useWhen: 'A client gets a price, or it changes.',
    doNotUseFor: "The firm's own hourly price, which an owner or admin sets in the app.",
    pitfalls: [
      TEAM_PITFALL,
      AMOUNTS_PITFALL,
      'Read the agreement first (GET /byra-agreements) and send all of it back with the change.',
      'Under a fixed or capped price, an activity in activity_prices is billed by the hour on top; every other is covered.',
      'Intervals are counted from starts_on. When some are already invoiced, another interval or start must begin after them (CONFLICT with details.earliest_starts_on).',
      'Invoice what is due before raising a price: hours already worked follow the new one.',
    ],
    example: {
      request: { company_id: EXAMPLE_AGREEMENT.company_id, model: 'capped', fixed_price: 3600, billing_interval: 'month', included_hours: 4, hourly_rate: 950, activity_prices: [{ activity: 'Rådgivning', hourly_rate: 1350 }] },
      response: { data: { agreement: EXAMPLE_AGREEMENT }, meta: META },
    },
  },
  input: AgreementSchema,
  output: z.object({ agreement: AgreementWire }),
  errorCodes: ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'VALIDATION_ERROR', 'TRANSIENT_ERROR'],
  http: { method: 'PUT', path: '/api/v1/companies/:companyId/byra-agreements' },
  mcp: {
    name: 'gnubok_set_byra_agreement',
    title: 'Set Firm Client Agreement',
    description:
      "Set what a client pays the accounting firm: hourly, a fixed price per month, quarter or year, or fixed up to included_hours. Replaces the client's whole agreement. Written directly: the firm's price list, never bookkeeping.",
    keywords: ['avtal', 'timpris', 'fast pris', 'tak', 'byrå', 'klient', 'pris'],
    hints: { idempotent: true },
    direct: true,
  },
  run: (ctx, input, { dryRun }) =>
    forFirm(ctx, async (scope) => {
      const saved = await saveAgreement(scope, input, { dryRun })
      if (!saved.ok) return failure(saved)
      const agreement = agreementWire(saved.data)
      return dryRun ? { ok: true, dryRun: true, preview: { agreement } } : { ok: true, data: { agreement } }
    }),
})
