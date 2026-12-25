/**
 * VAT registration operations: the VAT numbers a company holds in other
 * countries, their rates, and which accounts belong to each. The rules live in
 * lib/vat/vat-registrations.ts, shared with the settings page's routes
 * /api/vat/registrations; the request schemas are the dashboard's own.
 */
import { z } from 'zod'
import {
  CreateVatRegistrationSchema,
  ListVatRegistrationsQuerySchema,
  UpdateVatRegistrationSchema,
} from '@/lib/api/schemas'
import { stagedTitle } from '@/lib/pending-operations/staged-title'
import {
  planRegistrationAccounts,
  registrationSlots,
  VAT_REGISTRATION_PURPOSES,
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
      'Sparse update of a registration: its number, currency, rates, dates, accounts, or archived. accounts places accounts already in the kontoplan (purpose, rate, is_default) and takes one out with purpose null; an account not listed stays as it is. create_accounts true adds an account for each purpose and rate still without one. A sales account that joins gets VAT code foreign_registration, so the Swedish return leaves it alone, and loses it when it leaves. archived true stops new documents from taking the registration, and its history stays; a registration is never deleted. Nothing booked changes. Idempotent. Dry-runnable.',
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
