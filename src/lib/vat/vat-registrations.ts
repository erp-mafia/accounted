import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import type {
  CreateVatRegistrationSchema,
  ListVatRegistrationsQuerySchema,
  UpdateVatRegistrationSchema,
} from '@/lib/api/schemas'
import { computeSRUCode } from '@/lib/bookkeeping/bas-data/sru-mapping'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { hintedRefusalCode } from '@/lib/errors/get-structured-error'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { resolveRevenueDeclarationBox } from '@/lib/reports/vat-revenue-accounts'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { getCountryName, normalizeCountryCode, vatTerritoryOf } from './country-codes'
import { isOtherEuCountry } from './eu-countries'
import {
  accountSuitsPurpose,
  isRegistrationCountry,
  isRegistrationCurrency,
  isRegistrationRate,
  MAX_REGISTRATION_RATES,
  missingRegistrationSlots,
  planRegistrationAccounts,
  purposeRule,
  registrationDefaultCurrency,
  registrationRates,
  registrationVatNumber,
  VAT_REGISTRATION_PURPOSES,
  type PlannedRegistrationAccount,
  type VatRegistrationAccount,
  type VatRegistrationPurpose,
  type VatRegistrationSlot,
} from './vat-registration-rules'

/**
 * VAT registrations in other countries: the one implementation behind the
 * settings page (/api/vat/registrations), the v1 operations and their MCP
 * tools (lib/operations/vat-registrations.ts).
 *
 * Every write goes through save_vat_registration, which saves the
 * registration, the accounts it adds to the kontoplan and what each account
 * is for together or not at all. The rules are checked here first, so a
 * refusal names what to change; the database holds them whoever writes
 * (20261223161507_vat_registrations). A dry run makes the same checks and
 * answers what would be saved.
 *
 * Any member who may write may write registrations, like the kontoplan they
 * change. A registration is archived, never deleted: its invoices and its
 * past returns keep it.
 */

export interface VatRegistrationAccountDto extends VatRegistrationAccount {
  account_name: string
}

export interface VatRegistrationDto {
  vat_registration_id: string
  country: string
  vat_number: string
  /** The currency the country's return is filed in. */
  currency: string
  /** Local VAT rates in percent, the highest first. */
  rates: number[]
  valid_from: string | null
  valid_to: string | null
  archived: boolean
  accounts: VatRegistrationAccountDto[]
  /** What no account is set for yet. */
  missing_accounts: VatRegistrationSlot[]
}

type Failure = Extract<OperationOutcome<never>, { ok: false }>

const NOT_FOUND: Failure = { ok: false, code: 'VAT_REGISTRATION_NOT_FOUND' }

function invalid(field: string, sv: string, en: string, details: Record<string, unknown> = {}): Failure {
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { field, message: en, issues: [{ field, message_sv: sv, message_en: en }], ...details },
    messageSv: sv,
    messageEn: en,
  }
}

function byPurpose(a: VatRegistrationAccount, b: VatRegistrationAccount): number {
  return (
    VAT_REGISTRATION_PURPOSES.indexOf(a.purpose) - VAT_REGISTRATION_PURPOSES.indexOf(b.purpose)
    || (b.rate ?? 0) - (a.rate ?? 0)
    || Number(b.is_default) - Number(a.is_default)
    || a.account_number.localeCompare(b.account_number)
  )
}

interface RawRegistration {
  id: string
  country: string
  vat_number: string
  currency: string
  rates: Array<number | string>
  valid_from: string | null
  valid_to: string | null
  archived_at: string | null
  accounts: Array<{
    account_number: string
    purpose: VatRegistrationPurpose
    rate: number | string | null
    is_default: boolean
    account: { account_name: string } | null
  }>
}

function toDto(row: RawRegistration): VatRegistrationDto {
  const rates = row.rates.map(Number)
  const accounts = row.accounts
    .map((account) => ({
      account_number: account.account_number,
      account_name: account.account?.account_name ?? '',
      purpose: account.purpose,
      rate: account.rate === null ? null : Number(account.rate),
      is_default: account.is_default,
    }))
    .sort(byPurpose)
  return {
    vat_registration_id: row.id,
    country: row.country,
    vat_number: row.vat_number,
    currency: row.currency,
    rates,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    archived: row.archived_at !== null,
    accounts,
    missing_accounts: missingRegistrationSlots(row.country, rates, accounts),
  }
}

async function readRegistrations(
  supabase: SupabaseClient,
  companyId: string,
  registrationId?: string,
): Promise<VatRegistrationDto[]> {
  const rows = await fetchAllRows<RawRegistration>(({ from, to }) => {
    const query = supabase
      .from('vat_registrations')
      .select(
        'id, country, vat_number, currency, rates, valid_from, valid_to, archived_at, accounts:vat_registration_accounts!vat_registration_accounts_registration_fkey(account_number, purpose, rate, is_default, account:chart_of_accounts!vat_registration_accounts_account_fkey(account_name))',
      )
      .eq('company_id', companyId)
    // The generated types read each embed as an array; the account is to-one
    // (a composite key), so a row carries one object or null.
    return (registrationId ? query.eq('id', registrationId) : query)
      .order('country', { ascending: true })
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{ data: RawRegistration[] | null; error: { message: string } | null }>
  })
  return rows.map(toDto)
}

/** The company's registrations by country, the archived ones last. */
export async function fetchVatRegistrations(
  supabase: SupabaseClient,
  companyId: string,
): Promise<VatRegistrationDto[]> {
  const registrations = await readRegistrations(supabase, companyId)
  return registrations.sort((a, b) => Number(a.archived) - Number(b.archived))
}

/** One of the company's registrations, archived or not; null when the company has none with this id. Throws on a failed read. */
export async function fetchVatRegistration(
  supabase: SupabaseClient,
  companyId: string,
  registrationId: string,
): Promise<VatRegistrationDto | null> {
  const [registration] = await readRegistrations(supabase, companyId, registrationId)
  return registration ?? null
}

export async function listVatRegistrations(
  ctx: OperationContext,
  filter: z.output<typeof ListVatRegistrationsQuerySchema> = {},
): Promise<OperationOutcome<{ registrations: VatRegistrationDto[] }>> {
  try {
    const registrations = await fetchVatRegistrations(ctx.supabase, ctx.companyId)
    const archivedToo = filter.include_archived === true || filter.include_archived === 'true'
    return {
      ok: true,
      data: { registrations: archivedToo ? registrations : registrations.filter((row) => !row.archived) },
    }
  } catch (error) {
    ctx.log.error('VAT registration list failed', error as Error)
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
}

/** One change to what an account is for; purpose null takes it out. */
type AccountChange = NonNullable<UpdateVatRegistrationInput['accounts']>[number]

interface ChartRow {
  account_number: string
  account_name: string
  account_class: number
  is_active: boolean
  default_vat_rate: number | string | null
  default_vat_treatment: string | null
  vat_box: string | null
  oss_country: string | null
}

/** What a save is checked against: the kontoplan and every registration. */
interface Books {
  chart: Map<string, ChartRow>
  registrations: VatRegistrationDto[]
}

async function readBooks(ctx: OperationContext): Promise<Books> {
  const [chart, registrations] = await Promise.all([
    fetchAllRows<ChartRow>(({ from, to }) =>
      ctx.supabase
        .from('chart_of_accounts')
        .select('account_number, account_name, account_class, is_active, default_vat_rate, default_vat_treatment, vat_box, oss_country')
        .eq('company_id', ctx.companyId)
        .order('account_number', { ascending: true })
        .range(from, to),
    ),
    fetchVatRegistrations(ctx.supabase, ctx.companyId),
  ])
  return { chart: new Map(chart.map((row) => [row.account_number, row])), registrations }
}

/** The account as the save writes it, or why it cannot have the purpose. */
function placeAccount(
  change: AccountChange,
  registration: { id: string | null; country: string; rates: readonly number[]; accounts: readonly VatRegistrationAccount[] },
  books: Books,
): { account: VatRegistrationAccount; name: string } | Failure {
  const number = change.account_number
  const purpose = change.purpose!
  const row = books.chart.get(number)
  if (!row || !row.is_active) {
    return {
      ok: false,
      code: 'ACCOUNT_NOT_FOUND',
      messageSv: `Konto ${number} finns inte som aktivt konto i kontoplanen.`,
      messageEn: `Account ${number} is not an active account in the chart.`,
      details: { account_number: number },
    }
  }

  const rule = purposeRule(purpose)
  if (!accountSuitsPurpose(number, purpose)) {
    return invalid(
      'accounts',
      `Konto ${number} kan inte användas så. Välj ${rule.accountsSv}.`,
      `Account ${number} cannot have the purpose ${purpose}: use ${rule.accountsEn}.`,
      { account_number: number, purpose },
    )
  }
  if (purpose === 'sales_eu' && !isOtherEuCountry(registration.country)) {
    return invalid(
      'accounts',
      `Försäljning från ${getCountryName(registration.country)} till andra länder är export: landet är inte med i EU.`,
      `A sale from ${getCountryName(registration.country, 'en')} to another country is sales_export: the country is not in the EU.`,
      { account_number: number, purpose },
    )
  }

  const rate = change.rate ?? null
  if (rate === null && rule.rate === 'required') {
    return invalid(
      'accounts',
      `Konto ${number} behöver en momssats: ett försäljningskonto med moms gäller en sats.`,
      `Account ${number} needs a rate: an account for sales with VAT holds one rate.`,
      { account_number: number, purpose },
    )
  }
  if (rate !== null && rule.rate === 'none') {
    return invalid(
      'accounts',
      `Konto ${number} har ingen momssats för det ändamålet.`,
      `Account ${number} takes no rate for the purpose ${purpose}.`,
      { account_number: number, purpose },
    )
  }
  if (rate !== null && !registration.rates.includes(rate)) {
    return invalid(
      'accounts',
      `${rate.toLocaleString('sv-SE')} % är inte en av registreringens momssatser. Lägg till satsen först.`,
      `${rate} % is not one of the registration's rates. Add the rate first.`,
      { account_number: number, rate },
    )
  }

  const holder = books.registrations.find((candidate) => candidate.accounts.some((account) => account.account_number === number))
  if (holder && holder.vat_registration_id !== registration.id) {
    return {
      ok: false,
      code: 'ACCOUNT_IN_VAT_REGISTRATION',
      messageSv: `Konto ${number} hör redan till momsregistreringen i ${getCountryName(holder.country)}.`,
      messageEn: `Account ${number} already belongs to another VAT registration (${getCountryName(holder.country, 'en')}).`,
      details: { account_number: number, country: holder.country },
    }
  }
  // An account already in this registration has given up its Swedish VAT code.
  // Any other must have none, by code, by momsruta or by its number (3001):
  // taking it would move sales out of the Swedish declaration, filed ones too.
  const readInSweden =
    row.vat_box !== null
    || row.oss_country !== null
    || (row.default_vat_treatment !== null && row.default_vat_treatment !== 'foreign_registration')
    || (row.account_class === 3 && resolveRevenueDeclarationBox(row) !== null)
  if (!holder && readInSweden) {
    return {
      ok: false,
      code: 'ACCOUNT_HAS_VAT_CODE',
      messageSv: `Konto ${number} ${row.account_name} hör till den svenska momsdeklarationen eller OSS. Välj ett annat konto, eller ta bort momskoden i kontoplanen först.`,
      messageEn: `Account ${number} ${row.account_name} belongs to the Swedish VAT return or OSS. Pick another account, or clear its VAT code first.`,
      details: { account_number: number },
    }
  }

  const sameUse = registration.accounts.some(
    (account) =>
      account.is_default && account.purpose === purpose && account.rate === rate && account.account_number !== number,
  )
  return {
    account: { account_number: number, purpose, rate, is_default: change.is_default ?? !sameUse },
    name: row.account_name,
  }
}

interface AccountPlan {
  /** p_accounts of save_vat_registration. */
  changes: AccountChange[]
  /** Accounts the save adds to the kontoplan. */
  added: PlannedRegistrationAccount[]
  /** Accounts the save takes out of the registration. */
  removed: VatRegistrationAccountDto[]
  /** The registration's accounts once saved. */
  result: VatRegistrationAccountDto[]
}

const asChange = ({ account_number, purpose, rate, is_default }: VatRegistrationAccount): AccountChange => ({
  account_number,
  purpose,
  rate,
  is_default,
})

/**
 * The changes asked for, checked, and new accounts for what is then still
 * missing when `createAccounts` says so.
 */
function planAccounts(
  registration: { id: string | null; country: string; rates: readonly number[]; accounts: readonly VatRegistrationAccountDto[] },
  changes: readonly AccountChange[],
  createAccounts: boolean,
  books: Books,
): AccountPlan | Failure {
  const numbers = changes.map((change) => change.account_number)
  const repeated = numbers.find((number, i) => numbers.indexOf(number) !== i)
  if (repeated) {
    return invalid('accounts', `Konto ${repeated} finns med två gånger.`, `Account ${repeated} is listed twice.`, {
      account_number: repeated,
    })
  }

  let accounts = [...registration.accounts]
  const removed: VatRegistrationAccountDto[] = []
  for (const change of changes) {
    if (change.purpose === null) {
      const leaving = accounts.find((account) => account.account_number === change.account_number)
      if (!leaving) {
        return invalid(
          'accounts',
          `Konto ${change.account_number} hör inte till registreringen.`,
          `Account ${change.account_number} is not in the registration.`,
          { account_number: change.account_number },
        )
      }
      accounts = accounts.filter((account) => account !== leaving)
      removed.push(leaving)
      continue
    }
    const placed = placeAccount(change, { ...registration, accounts }, books)
    if ('ok' in placed) return placed
    const { account, name } = placed
    accounts = [
      ...accounts
        .filter((other) => other.account_number !== account.account_number)
        // One default per purpose and rate: the account that takes it takes it from the other.
        .map((other) =>
          account.is_default && other.purpose === account.purpose && other.rate === account.rate
            ? { ...other, is_default: false }
            : other,
        ),
      { ...account, account_name: name },
    ]
  }
  // Each account as it ends up: one placed as the default can have lost it to a later one.
  const saved = changes.map(({ account_number }): AccountChange => {
    const account = accounts.find((candidate) => candidate.account_number === account_number)
    return account ? asChange(account) : { account_number, purpose: null }
  })

  let added: PlannedRegistrationAccount[] = []
  if (createAccounts) {
    const slots = missingRegistrationSlots(registration.country, registration.rates, accounts)
    const planned = planRegistrationAccounts(
      registration.country,
      slots,
      (number) => books.chart.has(number),
      accounts.map((account) => account.account_number),
    )
    if (!planned) return { ok: false, code: 'VAT_REGISTRATION_NO_FREE_ACCOUNTS', details: { needed: slots.length } }
    added = planned
  }
  return { changes: [...saved, ...added.map(asChange)], added, removed, result: [...accounts, ...added].sort(byPurpose) }
}

/** The rates as they are stored, or why they cannot be. */
function checkedRates(rates: readonly number[]): number[] | Failure {
  const wrong = rates.find((rate) => !isRegistrationRate(rate))
  if (wrong !== undefined) {
    return invalid(
      'rates',
      `${wrong.toLocaleString('sv-SE')} är inte en momssats i procent, till exempel 21 eller 5,5.`,
      `${wrong} is not a VAT rate in percent, e.g. 21 or 5.5.`,
    )
  }
  const stored = registrationRates(rates)
  if (stored.length > MAX_REGISTRATION_RATES) {
    return invalid(
      'rates',
      `En registrering har högst ${MAX_REGISTRATION_RATES} momssatser.`,
      `A registration holds at most ${MAX_REGISTRATION_RATES} rates.`,
    )
  }
  return stored
}

function checkedCurrency(currency: string): Failure | null {
  if (isRegistrationCurrency(currency)) return null
  return invalid(
    'currency',
    `${currency} har ingen publicerad kurs mot kronan. Ange valutan med tre bokstäver, till exempel EUR.`,
    `${currency} has no published rate against the krona. Give the three-letter code, e.g. EUR.`,
  )
}

function checkedDates(from: string | null, to: string | null): Failure | null {
  if (from === null || to === null || from <= to) return null
  return invalid('valid_to', 'Registreringen kan inte upphöra innan den börjar gälla.', 'valid_to is before valid_from.')
}

function existing(books: Books, country: string, except: string | null = null): Failure | null {
  const live = books.registrations.find(
    (row) => !row.archived && row.country === country && row.vat_registration_id !== except,
  )
  if (!live) return null
  return {
    ok: false,
    code: 'VAT_REGISTRATION_EXISTS',
    messageSv: `Bolaget har redan en momsregistrering i ${getCountryName(country)}: ${live.vat_number}.`,
    messageEn: `The company already has a VAT registration there: ${getCountryName(country, 'en')}, ${live.vat_number}.`,
    details: { country, vat_registration_id: live.vat_registration_id },
  }
}

/** Write it all. Answers with the registration's id. */
async function save(
  ctx: OperationContext,
  registrationId: string | null,
  registration: Record<string, unknown>,
  plan: AccountPlan,
): Promise<{ id: string } | Failure> {
  const { data: id, error } = await ctx.supabase.rpc('save_vat_registration', {
    p_company_id: ctx.companyId,
    p_user_id: ctx.userId,
    p_registration_id: registrationId,
    p_registration: registration,
    p_new_accounts: plan.added.map((account) => ({
      account_number: account.account_number,
      account_name: account.account_name,
      account_type: account.purpose.startsWith('sales_') ? 'revenue' : 'liability',
      normal_balance: account.purpose.startsWith('input_') ? 'debit' : 'credit',
      sru_code: computeSRUCode(account.account_number),
    })),
    p_accounts: plan.changes,
  })
  if (error) {
    // A save at the same moment took the country, or a number this one planned to add.
    if (error.code === '23505') {
      return {
        ok: false,
        code: error.message.includes('vat_registrations_one_live_per_country') ? 'VAT_REGISTRATION_EXISTS' : 'CONFLICT',
      }
    }
    // A guard named the refusal: the same code this file answers when it sees it first.
    const hinted = hintedRefusalCode(error)
    if (hinted) return { ok: false, code: hinted }
    ctx.log.error('VAT registration save failed', error)
    // Another rule of the kontoplan, in its own words: an account that takes upparbetade intäkter.
    if (error.code === '23514') {
      return invalid(
        'accounts',
        getErrorMessage(error),
        'One of the accounts has a role in the chart of accounts that takes no VAT code.',
      )
    }
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
  return { id: id as string }
}

type RegistrationFields<Id> = Omit<VatRegistrationDto, 'missing_accounts' | 'accounts' | 'vat_registration_id'> & {
  vat_registration_id: Id
}

/** The registration with its accounts as the plan leaves them. */
function planned<Id>(registration: RegistrationFields<Id>, plan: AccountPlan) {
  return {
    ...registration,
    accounts: plan.result,
    missing_accounts: missingRegistrationSlots(registration.country, registration.rates, plan.result),
  }
}

/**
 * What a dry run answers, and what an approver reads: the registration as it
 * would be, the accounts it adds to the kontoplan and the ones it lets go.
 */
function previewOf(registration: RegistrationFields<string | null>, plan: AccountPlan): Record<string, unknown> {
  return {
    ...planned(registration, plan),
    new_accounts: plan.added.map(({ account_number, account_name }) => ({ account_number, account_name })),
    removed_accounts: plan.removed.map(({ account_number, account_name }) => ({ account_number, account_name })),
  }
}

export type CreateVatRegistrationInput = z.output<typeof CreateVatRegistrationSchema>

export async function createVatRegistration(
  ctx: OperationContext,
  input: CreateVatRegistrationInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ registration: VatRegistrationDto }>> {
  const country = normalizeCountryCode(input.country)
  if (!country || !isRegistrationCountry(country)) {
    const partOf = country ? vatTerritoryOf(country) : null
    if (country && partOf) {
      return invalid(
        'country',
        `${getCountryName(country)} räknas till ${getCountryName(partOf)} i momsen. Välj ${getCountryName(partOf)}.`,
        `${getCountryName(country, 'en')} belongs to the VAT area of ${getCountryName(partOf, 'en')} (${partOf}): register it there.`,
      )
    }
    if (country === 'XI') {
      return invalid(
        'country',
        'Nordirland kan inte läggas upp än: där följer varor EU:s momsregler och tjänster Storbritanniens.',
        "Northern Ireland (XI) cannot be registered yet: goods there follow the EU's VAT rules and services those of the United Kingdom.",
      )
    }
    return invalid(
      'country',
      country === 'SE'
        ? 'Det svenska momsnumret anges för sig, under Inställningar, Moms och skatt.'
        : `${input.country} är inte en landskod med två bokstäver, till exempel NL.`,
      country === 'SE'
        ? 'The Swedish VAT registration is a company setting (vat_number), not a registration in another country.'
        : `${input.country} is not a two-letter country code, e.g. NL.`,
    )
  }
  const number = registrationVatNumber(country, input.vat_number)
  if (!number.ok) return invalid('vat_number', number.messageSv, number.messageEn)
  const rates = checkedRates(input.rates)
  if ('ok' in rates) return rates
  const currency = input.currency ?? registrationDefaultCurrency(country)
  if (!currency) {
    return invalid(
      'currency',
      `Ange valutan momsdeklarationen i ${getCountryName(country)} lämnas i.`,
      `Give the currency the country's VAT return is filed in (${getCountryName(country, 'en')}).`,
    )
  }
  const refused =
    checkedCurrency(currency) ?? checkedDates(input.valid_from ?? null, input.valid_to ?? null)
  if (refused) return refused

  try {
    const books = await readBooks(ctx)
    const taken = existing(books, country)
    if (taken) return taken
    const plan = planAccounts({ id: null, country, rates, accounts: [] }, input.accounts ?? [], input.create_accounts ?? true, books)
    if ('ok' in plan) return plan

    const fields = {
      country,
      vat_number: number.value,
      currency,
      rates,
      valid_from: input.valid_from ?? null,
      valid_to: input.valid_to ?? null,
    }
    if (options.dryRun) {
      return { ok: true, dryRun: true, preview: previewOf({ vat_registration_id: null, ...fields, archived: false }, plan) }
    }
    const saved = await save(ctx, null, fields, plan)
    if ('ok' in saved) return saved
    return {
      ok: true,
      data: { registration: planned({ vat_registration_id: saved.id, ...fields, archived: false }, plan) },
      created: true,
    }
  } catch (error) {
    ctx.log.error('VAT registration create failed', error as Error)
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
}

export type UpdateVatRegistrationInput = z.output<typeof UpdateVatRegistrationSchema>

export async function updateVatRegistration(
  ctx: OperationContext,
  registrationId: string,
  input: UpdateVatRegistrationInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ registration: VatRegistrationDto }>> {
  try {
    const books = await readBooks(ctx)
    const current = books.registrations.find((row) => row.vat_registration_id === registrationId)
    if (!current) return NOT_FOUND

    const changes: Partial<Pick<VatRegistrationDto, 'vat_number' | 'currency' | 'rates' | 'valid_from' | 'valid_to' | 'archived'>> = {}
    if (input.vat_number !== undefined) {
      const number = registrationVatNumber(current.country, input.vat_number)
      if (!number.ok) return invalid('vat_number', number.messageSv, number.messageEn)
      changes.vat_number = number.value
    }
    if (input.currency !== undefined) {
      const refused = checkedCurrency(input.currency)
      if (refused) return refused
      changes.currency = input.currency
    }
    if (input.rates !== undefined) {
      const rates = checkedRates(input.rates)
      if ('ok' in rates) return rates
      changes.rates = rates
    }
    if (input.valid_from !== undefined) changes.valid_from = input.valid_from
    if (input.valid_to !== undefined) changes.valid_to = input.valid_to
    if (input.archived !== undefined) changes.archived = input.archived

    const { accounts, missing_accounts: _missing, ...fields } = { ...current, ...changes }
    const refused = checkedDates(fields.valid_from, fields.valid_to)
    if (refused) return refused
    if (!fields.archived) {
      const taken = existing(books, current.country, registrationId)
      if (taken) return taken
    }

    const plan = planAccounts(
      { id: registrationId, country: current.country, rates: fields.rates, accounts },
      input.accounts ?? [],
      input.create_accounts ?? false,
      books,
    )
    if ('ok' in plan) return plan
    if (options.dryRun) return { ok: true, dryRun: true, preview: { ...previewOf(fields, plan), changes } }
    const saved = await save(ctx, registrationId, changes, plan)
    if ('ok' in saved) return saved
    return { ok: true, data: { registration: planned(fields, plan) } }
  } catch (error) {
    ctx.log.error('VAT registration update failed', error as Error)
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
}

/**
 * The accounts that belong to a registration, each with its country. A bulk
 * writer of the kontoplan (an import) leaves their VAT code alone: the
 * registration decides it, and the database refuses another.
 */
export async function fetchRegisteredVatAccounts(supabase: SupabaseClient, companyId: string): Promise<Map<string, string>> {
  type Row = { account_number: string; registration: { country: string } | null }
  const rows = await fetchAllRows<Row>(
    ({ from, to }) =>
      supabase
        .from('vat_registration_accounts')
        .select('account_number, registration:vat_registrations!vat_registration_accounts_registration_fkey(country)')
        .eq('company_id', companyId)
        .order('account_number', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>,
  )
  return new Map(rows.map((row) => [row.account_number, row.registration?.country ?? '']))
}
