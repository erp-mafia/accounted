/**
 * VAT registration operations: the VAT numbers a company holds in other
 * countries, their rates, which accounts belong to each, and what each has to
 * declare for a period. The rules live in lib/vat/vat-registrations.ts and
 * lib/vat/registration-report/, shared with the dashboard's routes
 * /api/vat/registrations and /api/reports/vat-registration; the request
 * schemas are the dashboard's own.
 */
import { z } from 'zod'
import {
  CreateVatRegistrationSchema,
  ListVatRegistrationsQuerySchema,
  UpdateVatRegistrationSchema,
  VatRegistrationReportQuerySchema,
} from '@/lib/api/schemas'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import { REGISTRATION_PURCHASES } from '@/lib/bookkeeping/registration-purchases'
import {
  planRegistrationAccounts,
  registrationSlots,
  VAT_REGISTRATION_PURPOSES,
  type VatRegistrationPurpose,
} from '@/lib/vat/vat-registration-rules'
import {
  createVatRegistration,
  listVatRegistrations,
  updateVatRegistration,
} from '@/lib/vat/vat-registrations'
import { defineOperation } from './types'

const Purpose = z.enum(VAT_REGISTRATION_PURPOSES)
const Rate = z.number().nullable().describe('Percent; null when the purpose has no rate of its own.')

const Registration = z.object({
  vat_registration_id: z.string().uuid(),
  country: z.string().describe('ISO 3166-1 alpha-2.'),
  vat_number: z.string(),
  currency: z.string().describe('The currency the country\'s VAT return is filed in.'),
  rates: z.array(z.number()).describe('Local VAT rates in percent, the highest first.'),
  valid_from: z.string().nullable(),
  valid_to: z.string().nullable(),
  archived: z.boolean(),
  accounts: z.array(
    z.object({
      account_number: z.string(),
      account_name: z.string(),
      purpose: Purpose,
      rate: Rate,
      is_default: z.boolean().describe('The account new documents take for this purpose and rate.'),
    }),
  ),
  missing_accounts: z
    .array(z.object({ purpose: Purpose, rate: Rate }))
    .describe('What no account is set for yet.'),
})

const REGISTRATION_ID = z
  .string()
  .uuid()
  .describe('The registration id (vat_registration_id from the registration list).')

const REGISTRATION_EXAMPLE = {
  vat_registration_id: '6f1d…',
  country: 'NL',
  vat_number: 'NL123456789B01',
  currency: 'EUR',
  rates: [21, 9],
  valid_from: '2026-01-01',
  valid_to: null,
  archived: false,
  accounts: planRegistrationAccounts('NL', registrationSlots('NL', [21, 9]), () => false),
  missing_accounts: [],
}
/** The example registration's account for a purpose and rate. */
const exampleAccount = (purpose: VatRegistrationPurpose, rate: number | null = null): string =>
  REGISTRATION_EXAMPLE.accounts?.find((account) => account.purpose === purpose && account.rate === rate)?.account_number ?? ''
const META = { request_id: 'req_…', api_version: '2026-05-12' }
const REGISTRATIONS_PATH = '/api/v1/companies/:companyId/vat/registrations'
const REGISTRATION_PATH = `${REGISTRATIONS_PATH}/:id`

const ACCOUNT_PITFALLS = [
  'account_number is a STRING. Sales accounts are 3xxx; VAT accounts are 2651-2699 other than 2670; settlement may also be 16xx other than 1630 and 1650. The numbers left out belong to the Swedish return, the tax account and OSS.',
  'An account belongs to one registration and one purpose. One already coded for the Swedish return or OSS answers 409 ACCOUNT_HAS_VAT_CODE.',
]

export const vatRegistrationsList = defineOperation({
  id: 'vat-registrations.list',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'List the company\'s VAT registrations in other countries.',
    description:
      'Returns each registration outside Sweden with its VAT number, the currency its return is filed in, the local rates in percent, and the accounts that belong to it: what each is for (purpose) and at which rate. missing_accounts names what no account is set for yet. The Swedish VAT number is not listed: it is a company setting.',
    useWhen:
      'A company keeps stock or is otherwise registered for VAT in another country, and you need its number, its rates or which accounts its sales and VAT are booked on.',
    doNotUseFor: 'The Swedish VAT number (GET /settings) or sales declared in OSS (GET /reports/oss-underlag).',
    pitfalls: [
      'A company registered only in Sweden gets an empty list.',
      'Rates are percentages (21, 5.5), not fractions.',
    ],
    example: { response: { data: { registrations: [REGISTRATION_EXAMPLE] }, meta: META } },
  },
  input: ListVatRegistrationsQuerySchema,
  output: z.object({ registrations: z.array(Registration) }),
  http: { method: 'GET', path: REGISTRATIONS_PATH },
  mcp: {
    name: 'gnubok_list_vat_registrations',
    title: 'List VAT Registrations Abroad',
    description:
      'List the VAT registrations the company holds in other countries: VAT number, return currency, local rates, and which account each kind of sale and VAT is booked on.',
    keywords: ['momsregistrering utomlands', 'utländskt momsnummer', 'utländsk moms', 'foreign', 'abroad', 'btw', 'tva'],
  },
  run: (ctx, input) => listVatRegistrations(ctx, input),
})

export const vatRegistrationsCreate = defineOperation({
  id: 'vat-registrations.create',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Add a VAT registration in another country, with its accounts.',
    description:
      'Saves the VAT number the company holds in the country, the currency its return is filed in and the local rates it uses, and says which account each kind of sale and VAT is booked on. accounts names accounts already in the kontoplan; what they leave open gets a new account (3110-3199 for sales, 2671-2699 for VAT) unless create_accounts is false. What is booked on these accounts is taxed in that country and stays out of the Swedish return. Nothing booked changes. Idempotent. Dry-runnable: the preview lists the accounts it would add.',
    useWhen:
      'The company is registered for VAT in another country, for example because it sells from stock there.',
    doNotUseFor:
      'The Swedish registration (PATCH /settings) or sales to consumers in the EU declared through OSS (POST /accounts/oss-countries).',
    pitfalls: [
      'One registration per country: a second answers 409 VAT_REGISTRATION_EXISTS.',
      'rates are percentages the company uses there, [21, 9]. Sales without VAT are a purpose, not a rate: leave 0 out.',
      'An EU number is checked against the country\'s format and stored with its prefix.',
      'currency can be left out for an EU country only.',
      ...ACCOUNT_PITFALLS,
    ],
    example: {
      request: { country: 'NL', vat_number: 'NL123456789B01', rates: [21, 9], valid_from: '2026-01-01' },
      response: { data: { registration: REGISTRATION_EXAMPLE }, meta: META },
    },
  },
  input: CreateVatRegistrationSchema,
  output: z.object({ registration: Registration }),
  errorCodes: [
    'VAT_REGISTRATION_EXISTS',
    'VAT_REGISTRATION_NO_FREE_ACCOUNTS',
    'ACCOUNT_NOT_FOUND',
    'ACCOUNT_HAS_VAT_CODE',
    'ACCOUNT_IN_VAT_REGISTRATION',
  ],
  http: { method: 'POST', path: REGISTRATIONS_PATH },
  mcp: {
    name: 'gnubok_create_vat_registration',
    title: 'Add VAT Registration Abroad',
    description:
      'Stage a VAT registration in another country (e.g. NL): number, local rates in percent, and the accounts its sales and VAT are booked on. New accounts are added for what accounts leaves open. One per country.',
    keywords: ['momsregistrering utomlands', 'utländskt momsnummer', 'lager utomlands', 'foreign', 'abroad', 'btw', 'tva'],
    stage: {
      pendingType: 'create_vat_registration',
      title: (input) =>
        stagedTitle('create_vat_registration')`Momsregistrering i ${String(input.country)}: ${String(input.vat_number)}`,
    },
  },
  run: (ctx, input, { dryRun }) => createVatRegistration(ctx, input, { dryRun }),
})

export const vatRegistrationsUpdate = defineOperation({
  id: 'vat-registrations.update',
  kind: 'write',
  scope: 'bookkeeping:write',
  risk: 'low',
  reversible: true,
  docs: {
    summary: 'Change a VAT registration in another country, or what its accounts are for.',
    description:
      'Sparse update of a registration: its number, currency, rates, dates, accounts, or archived. accounts places accounts already in the kontoplan (purpose, rate, is_default) and takes one out with purpose null; an account not listed stays as it is. create_accounts true adds an account for each purpose and rate still without one. A sales account that joins gets VAT code foreign_registration, so the Swedish return leaves it alone, and loses it when it leaves. The report follows the accounts: everything booked on one that joins comes along, also from when it belonged to another registration, and what is booked on one that leaves goes with it. archived true stops new documents from taking the registration, and its history stays; a registration is never deleted. Nothing booked changes. Idempotent. Dry-runnable.',
    useWhen:
      'A rate is added, the number changed, the books already have accounts for the country (after a move from another system), or the company is no longer registered there.',
    doNotUseFor: 'Another country: add a registration of its own (POST /vat/registrations).',
    pitfalls: [
      'rates is the whole list, not only the new ones.',
      'sales_local needs a rate, one of the registration\'s. output_vat and output_vat_self take one only when the account holds a single rate.',
      ...ACCOUNT_PITFALLS,
      'An ended registration: set valid_to to its last day, so documents dated before it can still use it. Archive it when nothing more will be booked.',
    ],
    example: {
      request: { rates: [21, 9], create_accounts: true },
      response: { data: { registration: REGISTRATION_EXAMPLE }, meta: META },
    },
  },
  input: z
    .object({ vat_registration_id: REGISTRATION_ID, ...UpdateVatRegistrationSchema.shape })
    .refine(({ vat_registration_id: _id, ...changes }) => Object.values(changes).some((value) => value !== undefined), {
      message: 'Send at least one field to change.',
    }),
  output: z.object({ registration: Registration }),
  errorCodes: [
    'VAT_REGISTRATION_NOT_FOUND',
    'VAT_REGISTRATION_EXISTS',
    'VAT_REGISTRATION_NO_FREE_ACCOUNTS',
    'ACCOUNT_NOT_FOUND',
    'ACCOUNT_HAS_VAT_CODE',
    'ACCOUNT_IN_VAT_REGISTRATION',
  ],
  http: { method: 'PATCH', path: REGISTRATION_PATH, pathParams: { id: 'vat_registration_id' } },
  mcp: {
    name: 'gnubok_update_vat_registration',
    title: 'Update VAT Registration Abroad',
    description:
      'Stage a change to a VAT registration in another country: number, currency, rates (the whole list), dates, archived, or what accounts are for (purpose null takes one out). Get the id from gnubok_list_vat_registrations.',
    keywords: ['ändra momsregistrering', 'arkivera momsregistrering', 'ny momssats utomlands', 'momskonto per land', 'försäljningskonto per land'],
    stage: {
      pendingType: 'update_vat_registration',
      title: () => stagedTitle('update_vat_registration')`Ändra momsregistrering i annat land`,
    },
  },
  run: (ctx, { vat_registration_id, ...changes }, { dryRun }) =>
    updateVatRegistration(ctx, vat_registration_id, changes, { dryRun }),
})

const report = () => import('@/lib/vat/registration-report/load')

const Money = z.number().nullable().describe("In the return's currency. Null only while an exchange rate it needs is missing.")
const Voucher = z.object({
  journal_entry_id: z.string().uuid(),
  voucher_series: z.string().nullable(),
  voucher_number: z.number(),
  entry_date: z.string(),
  description: z.string(),
})
const Message = z.object({ code: z.string(), message_sv: z.string(), message_en: z.string() })
const Document = z.object({
  invoice_id: z.string().uuid().nullable(),
  supplier_invoice_id: z.string().uuid().nullable(),
  number: z.string().nullable(),
  date: z.string(),
})

export const vatRegistrationsReport = defineOperation({
  id: 'reports.vat-registration',
  kind: 'read',
  scope: 'reports:read',
  risk: 'low',
  reversible: false,
  docs: {
    summary: 'What a VAT registration in another country has to declare for a period: sales, purchases, VAT and EU sales per buyer.',
    description:
      "Adds up what is booked on the registration's accounts in a month, quarter or calendar year. sales: base and VAT per kind and rate. purchases: base, the VAT the company itself owes and the VAT it deducts. totals: output VAT, input VAT and what is left to pay (negative: to get back). eu_sales: goods sent to other EU countries per buyer VAT number, for the country's own EU sales list. Each amount is in the return's currency and, as *_sek, as booked. For the Netherlands and France return_form gives the same figures on the lines of their return, in whole euro, as an aid: nothing is filed, and notes says what a person must decide. settlements are verifikat that only clear the VAT; they count in no figure. One with known_by_amount true has nothing on the settlement account: check that it is the payment or the refund of a return, and not VAT that a supplier or Customs gave back or a customer got back. unplaced is VAT the books do not explain, also in no figure. tie_out sets the figures against the ledger's own balances. Read-only. None of this is in the Swedish momsdeklaration or periodisk sammanställning.",
    useWhen: "Before the company files its VAT return in another country, or to check what is booked under that country's VAT number.",
    doNotUseFor:
      'The Swedish momsdeklaration (GET /reports/vat-declaration) or sales to consumers declared through OSS (GET /webshop-orders/oss-underlag).',
    pitfalls: [
      'Nothing is filed: the figures are typed into the country\'s own service by a person.',
      'A verifikat counts in the period of its own date. A credit note, or the storno of an earlier period\'s sale, lowers the period it is dated in; credited_base and credited_vat say by how much. A rättelse in a period that is still open is dated in it: if that period is filed already, compare its figures with what was filed.',
      "An amount is translated at the rate on the verifikat. One booked in another currency takes the rate the ECB last published on its document's day, and a credit note or a correction the rate of what it takes back, unless the correction moved it to another day; exchange says how many took a published one. A country outside the EU can want another rate than the ECB's.",
      "return_form is null for every other country, and while an exchange rate is missing. The French lines listed are the ones the figures fill. Not worked out: line 22 (credit carried from the last return), the lines that follow from the total (26 and 27 after 25, 28 and 32 after TD), the Dutch boxes 1c, 1d and 3c, and the company's own goods moved to or from another EU country.",
      'Read warnings before the figures: each names its verifikat or invoices. An invoice not booked yet is in no figure. nil_return is true when the registration held in the period, there is nothing to declare and no invoice of the period is missing; many countries still want a return, and a French one carries the credit of the last to line 22.',
      "Book what is paid to or received from the country's tax authority against the registration's settlement account. VAT moved straight against the bank, a supplier or another account is read as that payment only when it is what a filed period left, or several in a row, within 5 percent or 25 kronor. Off one VAT account alone it is not, while the others hold VAT of that period, unless it is the period's net. That is not asked of several periods in a row, nor of VAT older than the last filing period: check every settlement with known_by_amount true. Otherwise input VAT, and VAT the company itself owes, counts in the period when it is only added, such as a Customs charge, or moved to a cost, an asset or another VAT account. Taken off against the bank, a tax account or a supplier it is unplaced and in no figure, as output VAT without a sale always is. How often the return is filed is assumed: as often as period_type says, and at least every month for France and every quarter for other countries. France lets a company with under EUR 4,000 of VAT a year file every quarter, which the report does not know.",
      'tie_out.ok false means the figures do not match the ledger: do not file from them.',
      'yearly is the calendar year, not the räkenskapsår.',
    ],
    example: {
      request: { vat_registration_id: '6f1d…', period_type: 'quarterly', year: 2026, period: 3 },
      response: {
        data: {
          registration: { vat_registration_id: '6f1d…', country: 'NL', vat_number: 'NL123456789B01', currency: 'EUR', valid_from: null, valid_to: null, archived: false },
          period: { period_type: 'quarterly', year: 2026, period: 3, start: '2026-07-01', end: '2026-09-30' },
          sales: [
            { kind: 'local', rate: 21, base: 10000, vat: 2100, base_sek: 114523, vat_sek: 24049.83, credited_base: 0, credited_vat: 0, accounts: [exampleAccount('sales_local', 21), exampleAccount('output_vat')], voucher_count: 1 },
          ],
          purchases: [
            { kind: 'local_vat', rate: 21, base: 1000, base_sek: 11452.3, vat_owed: 0, vat_owed_sek: 0, vat_deductible: 210, vat_deductible_sek: 2404.98, accounts: [exampleAccount('input_vat')], voucher_count: 1 },
          ],
          totals: { output_vat: 2100, input_vat: 210, vat_to_pay: 1890, output_vat_sek: 24049.83, input_vat_sek: 2404.98, vat_to_pay_sek: 21644.85 },
          eu_sales: [],
          return_form: {
            form: 'NL',
            lines: [{ line: '1a', code: null, label_sv: 'Försäljning med 21 % moms', label_en: 'Supplies and services at the high rate, 21%', base: 10000, vat: 2100 }],
            vat_to_pay: 1890,
            notes: [],
          },
          settlements: [],
          unplaced: [],
          exchange: { translated_vouchers: 0, source: null, missing_vouchers: 0 },
          tie_out: {
            rows: [{ purpose: 'sales_local', rate: 21, accounts: [exampleAccount('sales_local', 21)], ledger_sek: 114523, figures_sek: 114523, settled_sek: 0, unplaced_sek: 0, other_sek: 0, difference_sek: 0 }],
            ok: true,
          },
          warnings: [],
          nil_return: false,
        },
        meta: META,
      },
    },
  },
  input: VatRegistrationReportQuerySchema,
  output: z.object({
    registration: z.object({
      vat_registration_id: z.string().uuid(),
      country: z.string(),
      vat_number: z.string(),
      currency: z.string(),
      valid_from: z.string().nullable(),
      valid_to: z.string().nullable(),
      archived: z.boolean(),
    }),
    period: z.object({
      period_type: z.enum(['monthly', 'quarterly', 'yearly']),
      year: z.number(),
      period: z.number(),
      start: z.string(),
      end: z.string(),
    }),
    sales: z.array(
      z.object({
        kind: z
          .enum(['local', 'reverse_charge', 'eu', 'export'])
          .describe("local: with the country's VAT. reverse_charge: in the country, the buyer accounts for the VAT. eu: goods sent to another EU country. export: goods sent out of the EU, or out of a country that is not in it."),
        rate: z.number().nullable().describe('Percent. Null on local: VAT that is no rate of the sales it is booked with.'),
        base: Money,
        vat: Money,
        base_sek: z.number(),
        vat_sek: z.number(),
        credited_base: Money.describe('What credit notes and reversed earlier sales took off base: zero or negative.'),
        credited_vat: Money,
        accounts: z.array(z.string()),
        voucher_count: z.number(),
      }),
    ),
    purchases: z.array(
      z.object({
        kind: z
          .enum([...REGISTRATION_PURCHASES, 'unknown'])
          .describe('unknown: VAT the company itself owes, booked without a supplier invoice that says which purchase it is.'),
        rate: z.number().nullable(),
        base: Money.describe('Null when neither a supplier invoice nor a rate says it, or while an exchange rate is missing.'),
        base_sek: z.number().nullable(),
        vat_owed: Money.describe('VAT the company itself owes on the purchase.'),
        vat_owed_sek: z.number(),
        vat_deductible: Money,
        vat_deductible_sek: z.number(),
        accounts: z.array(z.string()),
        voucher_count: z.number(),
      }),
    ),
    totals: z.object({
      output_vat: Money,
      input_vat: Money,
      vat_to_pay: Money.describe('Output VAT less input VAT: negative to get back.'),
      output_vat_sek: z.number(),
      input_vat_sek: z.number(),
      vat_to_pay_sek: z.number(),
    }),
    eu_sales: z.array(
      z.object({
        buyer_vat_number: z.string().nullable(),
        buyer_name: z.string().nullable(),
        customer_id: z.string().uuid().nullable(),
        amount: Money,
        amount_sek: z.number(),
        return_amount: z
          .number()
          .nullable()
          .describe("Whole euro on the country's own list: for the Netherlands less what was credited, for France what was sold (code 21). Null for other countries."),
        return_credited: z
          .number()
          .nullable()
          .describe('Whole euro credited, which the French list takes on a line of its own (code 25). Null for other countries.'),
        voucher_count: z.number(),
        problem: z
          .enum(['missing', 'malformed', 'not_other_eu_country'])
          .nullable()
          .describe('Why the country\'s list cannot take the row as it is.'),
      }),
    ),
    return_form: z
      .object({
        form: z.enum(['NL', 'FR']),
        lines: z.array(
          z.object({
            line: z.string(),
            code: z.string().nullable(),
            label_sv: z.string(),
            label_en: z.string(),
            base: z.number().nullable(),
            vat: z.number().nullable(),
          }),
        ),
        vat_to_pay: z.number().describe('Whole euro: positive to pay, negative to get back.'),
        notes: z.array(Message),
      })
      .nullable(),
    settlements: z.array(Voucher.extend({ output_vat_sek: z.number(), input_vat_sek: z.number(), settled_sek: z.number(), known_by_amount: z.boolean() })),
    unplaced: z.array(
      Voucher.extend({ reason: z.enum(['vat_without_sale', 'vat_without_purchase', 'opening_balance']), output_vat_sek: z.number(), input_vat_sek: z.number() }),
    ),
    exchange: z.object({
      translated_vouchers: z.number(),
      source: z.enum(['ecb']).nullable(),
      missing_vouchers: z.number(),
    }),
    tie_out: z.object({
      rows: z.array(
        z.object({
          purpose: Purpose,
          rate: Rate,
          accounts: z.array(z.string()),
          ledger_sek: z.number(),
          figures_sek: z.number(),
          settled_sek: z.number(),
          unplaced_sek: z.number(),
          other_sek: z.number().describe('Opening balances, the year-end closing and what an accrued invoice moves between periods.'),
          difference_sek: z.number(),
        }),
      ),
      ok: z.boolean(),
    }),
    warnings: z.array(Message.extend({ vouchers: z.array(Voucher), documents: z.array(Document) })),
    nil_return: z.boolean(),
  }),
  errorCodes: ['VAT_REGISTRATION_NOT_FOUND', 'VAT_REGISTRATION_REPORT_FAILED'],
  http: { method: 'GET', path: '/api/v1/companies/:companyId/reports/vat-registration' },
  mcp: {
    name: 'gnubok_get_vat_registration_report',
    title: 'VAT Figures of a Registration Abroad',
    description:
      "What the company's VAT registration in another country has to declare for a month, quarter or year: sales, purchases and VAT per kind and rate, EU sales per buyer and, for the Netherlands and France, the lines of their return. Read-only: an aid for whoever files it.",
    // No word may hold "vat": a search for it must find the Swedish return first.
    keywords: ['moms i andra länder', 'utländsk momsdeklaration', 'momsregistrering utomlands', 'btw-aangifte', 'btw', 'icp', 'tva', 'ca3', 'foreign', 'abroad', 'lager utomlands'],
  },
  run: async (ctx, input) => (await report()).vatRegistrationReport(ctx, input),
})
