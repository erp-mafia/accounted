import type { SupabaseClient } from '@supabase/supabase-js'
import { postingPort } from '@/lib/posting/port'
import type { BusinessEventDraft } from '@/lib/posting/types'
import { mappingVersion } from '@/lib/posting/mapping-version'
import { linkBasisColumns } from '@/lib/links/stamp'
import { postingEvidence } from '@/lib/core/bookkeeping/year-end-business-events'
import { frameworkForYear } from '@/lib/bokslut/framework-for-year'
import { cancelDraftEntry } from '@/lib/bookkeeping/engine'
import { FinanceLeaseRefusedError } from '@/lib/bookkeeping/errors'
import { accountRutaFor } from '@/lib/bookkeeping/import-vat-base'
import { fetchDynamicVatAccounts } from '@/lib/reports/vat-revenue-accounts'
import { financeLeaseEnabled } from '@/lib/env/finance-lease-switch'
import { roundOre } from '@/lib/money'
import type { AccountingFramework, JournalEntry, TrialBalanceRow } from '@/types'
import {
  accruedInterestAt,
  initialRecognitionLines,
  leaseEndDate,
  leaseSchedule,
  leaseYear,
  type FinanceLease,
  type LeaseAccounts,
  type LeaseLine,
  type LeaseSchedule,
} from './finance-lease'
import { draftFinanceLeasesYearEnd, financeLeaseYearEndLines } from './posting'

/**
 * The lessee's register of finansiella leasingavtal (finance_leases) and the
 * year's booking: the start of each new lease (asset and liability, K3 20.5)
 * and the year-end adjustment for all of them (20.9, 20.11), once per year
 * (finance_lease_postings). Opt-in: company_settings.
 * finance_lease_capitalisation, the company's choice against the 20.29
 * relief.
 *
 * Booked only in a year reported under K3: K2 reports every lease as
 * operational, the leased asset staying with the lessor (BFNAR 2016:10
 * punkt 7.10 and 9.4, kommentarerna). The year's verifikat are drafted here
 * and numbered by commit_finance_lease_year, which records the year first,
 * all in one transaction, so a retry or a double click books nothing twice.
 *
 * A lease the register can never book is refused by name, at registration
 * and at the booking of a later year: one that began in a year not reported
 * under K3, or before the books (it belongs to the change to K3, which this
 * register does not book), and one that began in a year the register booked
 * without it. A lease whose start is not booked is in no verifikat and can be
 * deleted, so it never blocks the others. A booking with nothing to post
 * records no year.
 */

export interface FinanceLeaseRow {
  id: string
  company_id: string
  name: string
  start_date: string
  fair_value: number | string
  payment: number | string
  number_of_payments: number
  periods_per_year: number
  payments_in_advance: boolean
  guaranteed_residual: number | string
  annual_rate_percent: number | string
  direct_costs: number | string
  useful_life_months: number
  ownership_transfers: boolean
  asset_account: string
  accumulated_depreciation_account: string
  liability_account: string
  lease_cost_account: string
  interest_account: string
  accrued_interest_account: string
  depreciation_account: string
  direct_cost_account: string | null
  initial_entry_id: string | null
  created_at?: string
}

export type FinanceLeaseInput = Omit<FinanceLeaseRow, 'id' | 'company_id' | 'initial_entry_id' | 'created_at'>

/** A sentence written for this refusal, naming the lease or the account; the route answers with it. */
export interface FinanceLeaseMessages {
  sv: string
  en: string
}

export class FinanceLeaseError extends Error {
  constructor(
    readonly code:
      | 'FINANCE_LEASE_NOT_ENABLED'
      | 'FINANCE_LEASE_NOT_FOUND'
      | 'FINANCE_LEASE_NO_PERIOD'
      | 'FINANCE_LEASE_YEAR_ALREADY_POSTED'
      | 'FINANCE_LEASE_START_NOT_BOOKED'
      | 'FINANCE_LEASE_STARTED_BEFORE_K3'
      | 'FINANCE_LEASE_START_YEAR_BOOKED'
      | 'FINANCE_LEASE_BOOKED'
      | 'FINANCE_LEASE_NOT_K3'
      | 'FINANCE_LEASE_ACCOUNT_VAT'
      | 'FINANCE_LEASE_STALE',
    readonly details?: Record<string, unknown>,
    readonly messages?: FinanceLeaseMessages,
  ) {
    super(code)
    this.name = 'FinanceLeaseError'
  }
}

export function leaseFromRow(row: FinanceLeaseRow): FinanceLease {
  return {
    id: row.id,
    name: row.name,
    startDate: row.start_date,
    fairValue: Number(row.fair_value),
    payment: Number(row.payment),
    numberOfPayments: row.number_of_payments,
    periodsPerYear: row.periods_per_year as FinanceLease['periodsPerYear'],
    paymentsInAdvance: row.payments_in_advance,
    guaranteedResidual: Number(row.guaranteed_residual),
    annualRatePercent: Number(row.annual_rate_percent),
    directCosts: Number(row.direct_costs),
    usefulLifeMonths: row.useful_life_months,
    ownershipTransfers: row.ownership_transfers,
  }
}

export function accountsFromRow(row: FinanceLeaseRow): LeaseAccounts {
  return {
    asset: row.asset_account,
    accumulatedDepreciation: row.accumulated_depreciation_account,
    liability: row.liability_account,
    accruedInterest: row.accrued_interest_account,
    leaseCost: row.lease_cost_account,
    interest: row.interest_account,
    depreciation: row.depreciation_account,
  }
}

export async function listFinanceLeases(supabase: SupabaseClient, companyId: string): Promise<FinanceLeaseRow[]> {
  const { data, error } = await supabase
    .from('finance_leases')
    .select('id, company_id, name, start_date, fair_value, payment, number_of_payments, periods_per_year, payments_in_advance, guaranteed_residual, annual_rate_percent, direct_costs, useful_life_months, ownership_transfers, asset_account, accumulated_depreciation_account, liability_account, lease_cost_account, interest_account, accrued_interest_account, depreciation_account, direct_cost_account, initial_entry_id, created_at')
    .eq('company_id', companyId)
    .order('start_date', { ascending: true })
  if (error) throw error
  return (data ?? []) as unknown as FinanceLeaseRow[]
}

/** A finansiellt leasingavtal capitalised on a balansdag (capitalisedFinanceLeases). */
export interface CapitalisedFinanceLease {
  row: FinanceLeaseRow
  /** The asset's carrying amount on the balansdag, as the register's bookings leave it (20.11). */
  carrying: number
}

/**
 * The one definition of a capitalised finansiellt leasingavtal on a
 * balansdag: one the register holds whose start is booked (initial_entry_id:
 * the asset and the liability are in the books, K3 20.5) and that runs on
 * the balansdag: it began on or before it and its term ends after it
 * (leaseEndDate). The carrying amount is the asset's after depreciation over
 * the lease term or the useful life (20.11). A lease whose term has ended is
 * no longer leased, even when the asset passed to the company and is still
 * depreciated. The note on finansiella leasingavtal reads it
 * (disclosures/k3-leasing.ts).
 */
export function capitalisedFinanceLeases(
  rows: readonly FinanceLeaseRow[],
  periodStart: string,
  periodEnd: string,
): CapitalisedFinanceLease[] {
  return rows.flatMap((row) => {
    if (!row.initial_entry_id || row.start_date > periodEnd) return []
    const lease = leaseFromRow(row)
    if (leaseEndDate(lease) <= periodEnd) return []
    return [{ row, carrying: leaseYear(lease, leaseSchedule(lease), periodStart, periodEnd).closingAsset }]
  })
}

/**
 * The register capitalised a finansiellt leasingavtal that ran at some time
 * in the year: its start is booked, it began on or before the year's end and
 * its term ends after the year's start. The year's principle on leasing
 * then says the company capitalises its finansiella leasingavtal.
 */
export function capitalisedInYear(rows: readonly FinanceLeaseRow[], periodStart: string, periodEnd: string): boolean {
  return rows.some(
    (row) => Boolean(row.initial_entry_id) && row.start_date <= periodEnd && leaseEndDate(leaseFromRow(row)) > periodStart,
  )
}

/**
 * BAS 2026's accounts for assets leased under finansiella leasingavtal: 1217
 * Finansiellt leasade maskiner and 1227 Finansiellt leasade inventarier
 * (bookkeeping/bas-data/class-1-assets.ts). Their accumulated depreciation
 * shares 1219 and 1229 with the assets the company owns.
 */
export const LEASED_ASSET_ACCOUNTS: readonly string[] = ['1217', '1227']

/** What a BAS leased-asset account holds on a balansdag beyond the register's bookings (leasedAssetsOutsideRegister). */
export interface LeasedAssetOutsideRegister {
  account: string
  /** Kronor, debit positive. */
  amount: number
}

type LeasedAssetBalanceRow = Pick<TrialBalanceRow, 'account_number' | 'closing_debit' | 'closing_credit'>

/**
 * The one definition of a capitalised finansiellt leasingavtal in the books
 * that the register did not book: what a BAS leased-asset account
 * (LEASED_ASSET_ACCOUNTS) holds on the balansdag beyond the initial asset of
 * each lease on it whose start the register booked, since the register
 * debits the account with that amount and never moves it off. Per account,
 * debit positive; accounts with nothing beyond the register are left out.
 */
export function leasedAssetsOutsideRegister(
  rows: readonly LeasedAssetBalanceRow[],
  registerRows: readonly FinanceLeaseRow[],
  periodEnd: string,
): LeasedAssetOutsideRegister[] {
  return LEASED_ASSET_ACCOUNTS.flatMap((account) => {
    const onBooks = rows
      .filter((row) => row.account_number === account)
      .reduce((sum, row) => sum + (row.closing_debit || 0) - (row.closing_credit || 0), 0)
    const booked = registerRows
      .filter((row) => row.asset_account === account && row.initial_entry_id && row.start_date <= periodEnd)
      .reduce((sum, row) => sum + leaseSchedule(leaseFromRow(row)).initialAsset, 0)
    // Less on the account than the register booked: the register no longer
    // explains the account, so none of its balance is netted against it,
    // and a booking moved off cannot hide another asset on it.
    const outside = roundOre(onBooks >= booked ? onBooks - booked : onBooks)
    return outside > 0 ? [{ account, amount: outside }] : []
  })
}

/**
 * Whether the register booked every financial year from the one the
 * earliest lease began in through this one (finance_lease_postings: one row
 * per booked year, gone with its verifikat). Only then is each year's
 * depreciation in the books, and the carrying amounts the books' own.
 */
async function leaseYearsBooked(
  supabase: SupabaseClient,
  companyId: string,
  since: string,
  year: { id: string; end: string },
): Promise<boolean> {
  const { data: periods, error } = await supabase
    .from('fiscal_periods')
    .select('id')
    .eq('company_id', companyId)
    .lte('period_start', year.end)
    .gte('period_end', since)
  if (error) throw error
  const ids = [...new Set([year.id, ...((periods ?? []) as Array<{ id: string }>).map((period) => period.id)])]
  const { data: postings, error: postingsError } = await supabase
    .from('finance_lease_postings')
    .select('fiscal_period_id, journal_entry_id')
    .eq('company_id', companyId)
    .in('fiscal_period_id', ids)
  if (postingsError) throw postingsError
  const rows = (postings ?? []) as Array<{ fiscal_period_id: string; journal_entry_id: string | null }>
  // A year's verifikat reversed by storno keeps its posting row (it goes
  // only with a deleted verifikat): that year's depreciation is no longer in
  // the books.
  const standing = await standingEntryIds(
    supabase,
    companyId,
    rows.map((posting) => posting.journal_entry_id).filter((id): id is string => Boolean(id)),
  )
  const booked = new Set(
    rows
      .filter((posting) => !posting.journal_entry_id || standing.has(posting.journal_entry_id))
      .map((posting) => posting.fiscal_period_id),
  )
  return ids.every((id) => booked.has(id))
}

/** Of these verifikat, the ones posted and not reversed. */
async function standingEntryIds(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id, status')
    .eq('company_id', companyId)
    .in('id', [...new Set(ids)])
  if (error) throw error
  return new Set(
    ((data ?? []) as Array<{ id: string; status: string }>).filter((entry) => entry.status === 'posted').map((entry) => entry.id),
  )
}

/**
 * The leases as the books hold their starts: a start reversed by storno is
 * not booked, so its lease is read as one whose start the register has not
 * booked.
 */
async function withStandingStarts(
  supabase: SupabaseClient,
  companyId: string,
  leases: readonly FinanceLeaseRow[],
): Promise<FinanceLeaseRow[]> {
  const standing = await standingEntryIds(
    supabase,
    companyId,
    leases.map((row) => row.initial_entry_id).filter((id): id is string => Boolean(id)),
  )
  return leases.map((row) =>
    row.initial_entry_id && !standing.has(row.initial_entry_id) ? { ...row, initial_entry_id: null } : row,
  )
}

/**
 * The register in a financial year, as the årsredovisning reads it: its
 * leases capitalised on the balansdag (capitalisedFinanceLeases), whether
 * it booked this year and every year before it since those leases began
 * (leaseYearsBooked: only then are the carrying amounts the books' own),
 * whether it capitalised a lease that ran in the year (capitalisedInYear),
 * the leased assets in the year's books it did not book
 * (leasedAssetsOutsideRegister), and whether the company chose to take up
 * its finansiella leasingavtal as tillgång and skuld, against the relief of
 * K3 20.29 (financeLeaseCapitalisationChosen).
 */
export async function capitalisedFinanceLeasesOfYear(
  supabase: SupabaseClient,
  companyId: string,
  year: { id: string; start: string; end: string },
  books: readonly LeasedAssetBalanceRow[],
): Promise<{
  leases: CapitalisedFinanceLease[]
  yearsBooked: boolean
  inYear: boolean
  outsideRegister: LeasedAssetOutsideRegister[]
  capitalisationChosen: boolean
}> {
  const [listed, capitalisationChosen] = await Promise.all([
    listFinanceLeases(supabase, companyId),
    financeLeaseCapitalisationChosen(supabase, companyId),
  ])
  const rows = await withStandingStarts(supabase, companyId, listed)
  const leases = capitalisedFinanceLeases(rows, year.start, year.end)
  const read = {
    inYear: capitalisedInYear(rows, year.start, year.end),
    outsideRegister: leasedAssetsOutsideRegister(books, rows, year.end),
    capitalisationChosen,
  }
  if (leases.length === 0) return { leases, yearsBooked: false, ...read }
  const since = leases.reduce((earliest, lease) => (lease.row.start_date < earliest ? lease.row.start_date : earliest), year.end)
  return { leases, yearsBooked: await leaseYearsBooked(supabase, companyId, since, year), ...read }
}

/**
 * The one definition of a finansiellt leasingavtal the ingångsbalansräkning
 * of a first K3 year misses, by name: the register holds it, it began before
 * the transition date (the first day of that year, BFNAR 2012:1 punkt 35.7
 * andra stycket) and runs past it, and its start is not booked. In the
 * ingångsbalansräkning a company shall "redovisa alla tillgångar och skulder
 * som ska redovisas enligt detta allmänna råd" (35.9 a), and a lease reported
 * as operational before may be valued there at "det återstående värde de har
 * enligt leasingavtalet vid tidpunkten för övergång" (35.28). The transition
 * books neither, and this register books a lease only at its own start, in a
 * K3 year.
 *
 * None while the company reports every lease as operational: the register is
 * switched off, or the company keeps the relief of 20.29 ("I juridisk person
 * får alla finansiella leasingavtal redovisas som operationella
 * leasingavtal"). Nor a lease that has ended by the transition date, which
 * has no value left under its agreement, or one that begins on it or later.
 *
 * Worded by arsredovisning/eligibility.ts, k3TransitionLeaseIssue, for the
 * årsredovisning, the bokslut and the transition's preview.
 */
export async function financeLeasesMissingAtTransition(
  supabase: SupabaseClient,
  companyId: string,
  transitionDate: string,
): Promise<string[]> {
  if (!financeLeaseEnabled() || !(await financeLeaseCapitalisationChosen(supabase, companyId))) return []
  const leases = await withStandingStarts(supabase, companyId, await listFinanceLeases(supabase, companyId))
  return leases
    .filter(
      (row) => !row.initial_entry_id && row.start_date < transitionDate && leaseEndDate(leaseFromRow(row)) > transitionDate,
    )
    .map((row) => row.name)
}

export async function getFinanceLease(
  supabase: SupabaseClient,
  companyId: string,
  id: string,
): Promise<{ row: FinanceLeaseRow; schedule: LeaseSchedule }> {
  const { data, error } = await supabase
    .from('finance_leases')
    .select('id, company_id, name, start_date, fair_value, payment, number_of_payments, periods_per_year, payments_in_advance, guaranteed_residual, annual_rate_percent, direct_costs, useful_life_months, ownership_transfers, asset_account, accumulated_depreciation_account, liability_account, lease_cost_account, interest_account, accrued_interest_account, depreciation_account, direct_cost_account, initial_entry_id, created_at')
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new FinanceLeaseError('FINANCE_LEASE_NOT_FOUND')
  const row = data as unknown as FinanceLeaseRow
  return { row, schedule: leaseSchedule(leaseFromRow(row)) }
}

const SV_LIST = new Intl.ListFormat('sv', { type: 'conjunction' })
const EN_LIST = new Intl.ListFormat('en', { type: 'conjunction' })

/** "Leasingavtalet X" or "Leasingavtalen X och Y", with the words that refer back to it. */
function namedLeases(names: readonly string[]) {
  const one = names.length === 1
  return {
    sv: one ? `Leasingavtalet ${names[0]}` : `Leasingavtalen ${SV_LIST.format(names)}`,
    en: one ? `The lease ${names[0]}` : `The leases ${EN_LIST.format(names)}`,
    svIt: one ? 'avtalet' : 'avtalen',
    enIt: one ? 'it' : 'them',
    enIs: one ? 'is' : 'are',
  }
}

const deleteToGoOn = (named: ReturnType<typeof namedLeases>): FinanceLeaseMessages => ({
  sv: ` Ta bort ${named.svIt} ur registret, så kan övriga avtal bokföras.`,
  en: ` Delete ${named.enIt} from the register, so the other leases can be booked.`,
})

/**
 * A lease that began before the first K3 year in the books. The first time a
 * company applies K3, a lease running at the transition is taken up in the
 * ingångsbalansräkning (BFNAR 2012:1 punkt 35.9 a), and one reported as
 * operational before may be valued there at its remaining value under the
 * agreement (punkt 35.28).
 */
function firstTransitionMessages(names: readonly string[]): FinanceLeaseMessages {
  const named = namedLeases(names)
  return {
    sv:
      `${named.sv} började före det första räkenskapsåret enligt K3 i bokföringen och bokförs inte av leasingregistret. ` +
      'Första gången ett företag tillämpar K3 tas ett finansiellt leasingavtal som löper vid övergången upp i ingångsbalansräkningen ' +
      '(BFNAR 2012:1 punkt 35.9 a), och ett avtal som tidigare redovisats som operationellt får där värderas till det återstående värde ' +
      'det har enligt avtalet vid övergången (punkt 35.28).',
    en:
      `${named.en} began before the first financial year under K3 in the books and ${named.enIs} not booked by the lease register. ` +
      'The first time a company applies K3, a finance lease running at the transition is taken up in the opening balance sheet ' +
      '(BFNAR 2012:1 paragraph 35.9 a), and one reported as an operating lease before may be valued there at its remaining value ' +
      'under the agreement at the transition (paragraph 35.28).',
  }
}

/**
 * A lease that began in a year not reported under K3, after a K3 year in the
 * books. A company that applies K3 again after a period under another
 * framework does not apply chapter 35 a second time (BFNAR 2012:1 punkt 35.1
 * andra stycket); it applies the rules on byte av redovisningsprincip in
 * chapter 10 (the kommentar to punkt 35.1).
 */
function returnToK3Messages(names: readonly string[]): FinanceLeaseMessages {
  const named = namedLeases(names)
  return {
    sv:
      `${named.sv} började under ett räkenskapsår som inte redovisas enligt K3, efter ett räkenskapsår enligt K3 i bokföringen, ` +
      'och bokförs inte av leasingregistret. Ett företag som åter tillämpar K3 efter en period med annan normgivning tillämpar inte ' +
      'kapitel 35 en gång till (BFNAR 2012:1 punkt 35.1 andra stycket) utan reglerna om byte av redovisningsprincip i kapitel 10 ' +
      '(kommentaren till punkt 35.1).',
    en:
      `${named.en} began in a financial year not reported under K3, after a financial year under K3 in the books, ` +
      `and ${named.enIs} not booked by the lease register. A company that applies K3 again after a period under another framework ` +
      'does not apply chapter 35 a second time (BFNAR 2012:1 paragraph 35.1, second subparagraph) but the rules on changes in ' +
      'accounting policies in chapter 10 (the comment on paragraph 35.1).',
  }
}

/**
 * The register books a lease's start on its start date in a K3 year, so it
 * never books one that began outside the K3 years: that lease belongs to the
 * change to K3, the first transition or a return, whichever the books show.
 */
function startedBeforeK3Messages(
  leases: { first: readonly string[]; again: readonly string[] },
  when: 'register' | 'book',
): FinanceLeaseMessages {
  const parts = [
    ...(leases.first.length > 0 ? [firstTransitionMessages(leases.first)] : []),
    ...(leases.again.length > 0 ? [returnToK3Messages(leases.again)] : []),
  ]
  const next = when === 'book' ? deleteToGoOn(namedLeases([...leases.first, ...leases.again])) : { sv: '', en: '' }
  return {
    sv: parts.map((part) => part.sv).join(' ') + next.sv,
    en: parts.map((part) => part.en).join(' ') + next.en,
  }
}

function startYearBookedMessages(names: readonly string[], when: 'register' | 'book'): FinanceLeaseMessages {
  const named = namedLeases(names)
  if (when === 'register') {
    return {
      sv: `${named.sv} börjar under ett räkenskapsår som redan är bokfört i leasingregistret, och registret bokför inte i efterhand ett avtal i ett bokfört år.`,
      en: `${named.en} begins in a financial year the lease register has already booked, and the register does not add a lease to a booked year afterwards.`,
    }
  }
  const next = deleteToGoOn(named)
  return {
    sv: `${named.sv} började under ett räkenskapsår som redan är bokfört i leasingregistret utan ${named.svIt}, och registret bokför inte i efterhand ett avtal i ett bokfört år.${next.sv}`,
    en: `${named.en} began in a financial year the lease register booked without ${named.enIt}, and the register does not add a lease to a booked year afterwards.${next.en}`,
  }
}

function startNotBookedMessages(names: readonly string[]): FinanceLeaseMessages {
  const named = namedLeases(names)
  return {
    sv: `${named.sv} började ett tidigare räkenskapsår som inte är bokfört i leasingregistret. Bokför det året först, eller ta bort ${named.svIt} ur registret om ${names.length === 1 ? 'det' : 'de'} inte ska bokföras här.`,
    en: `${named.en} began in an earlier financial year the lease register has not booked. Book that year first, or delete ${named.enIt} from the register if ${named.enIt === 'it' ? 'it is' : 'they are'} not to be booked here.`,
  }
}

function accountVatMessages(args: {
  lease: string
  account: string
  ruta: string
  when: 'register' | 'book'
  startBooked: boolean
}): FinanceLeaseMessages {
  const box = args.ruta.replace(/^ruta/, '')
  if (args.when === 'register') {
    return {
      sv: `Konto ${args.account} läses av momsdeklarationen i ruta ${box}. Leasingregistrets verifikat flyttar bara belopp mellan avtalets konton och får inte ändra deklarationen, så välj ett konto som ingen ruta läser.`,
      en: `Account ${args.account} is read by the VAT return in box ${box}. The lease register's vouchers only move amounts between the lease's accounts and must not change the return, so choose an account no box reads.`,
    }
  }
  const lead = {
    sv: `Leasingavtalet ${args.lease} bokför i år på konto ${args.account}, som momsdeklarationen läser i ruta ${box}. Registrets verifikat flyttar bara belopp mellan avtalets konton och får inte ändra deklarationen.`,
    en: `The lease ${args.lease} books this year on account ${args.account}, which the VAT return reads in box ${box}. The register's vouchers only move amounts between the lease's accounts and must not change the return.`,
  }
  return args.startBooked
    ? {
        sv: `${lead.sv} Avtalets konton kan inte bytas när dess start är bokförd, så året kan bokföras först när ingen ruta läser kontot. Vilken ruta som läser ett konto styrs av kontots momskod i kontoplanen.`,
        en: `${lead.en} The lease's accounts cannot be changed once its start is booked, so the year can be booked only when no box reads the account. Which box reads an account is set by its VAT code in the chart of accounts.`,
      }
    : {
        sv: `${lead.sv} Ta bort avtalet ur registret och lägg upp det igen med ett konto som ingen ruta läser.`,
        en: `${lead.en} Delete the lease from the register and add it again with an account no box reads.`,
      }
}

/**
 * The register's verifikat only move amounts between a lease's own accounts,
 * at the start and on balansdagen: none of them is a purchase. The
 * momsdeklaration reports transactions, taxed on their ersättning (ML
 * 2023:200 5 kap. 2 §, 8 kap. 2 §), and the declaration reads every line on
 * an account a ruta reads: the year-end credit of the year's payments on a
 * lease cost account with a reverse-charge or import momskod would cut ruta
 * 21, 22 or 50 of the period that holds balansdagen. Each account a verifikat
 * books on is checked against the rutor as the declaration resolves them
 * today, and the first one a ruta reads is refused, by lease and account.
 */
async function assertOutsideVat(
  supabase: SupabaseClient,
  companyId: string,
  booked: ReadonlyArray<{ lease: string; accounts: readonly string[]; startBooked: boolean }>,
  when: 'register' | 'book',
): Promise<void> {
  if (booked.every((entry) => entry.accounts.length === 0)) return
  const rutaOf = accountRutaFor(await fetchDynamicVatAccounts(supabase, companyId))
  for (const entry of booked) {
    for (const account of entry.accounts) {
      const ruta = rutaOf(account)
      if (!ruta) continue
      throw new FinanceLeaseError(
        'FINANCE_LEASE_ACCOUNT_VAT',
        { lease: entry.lease, account, ruta },
        accountVatMessages({ lease: entry.lease, account, ruta, when, startBooked: entry.startBooked }),
      )
    }
  }
}

/** The accounts a lease's verifikat book on over its life: every account it names, the direct cost account when it has direct costs. */
function leaseAccountsOf(lease: FinanceLeaseInput): string[] {
  return [
    lease.asset_account,
    lease.accumulated_depreciation_account,
    lease.liability_account,
    lease.lease_cost_account,
    lease.interest_account,
    lease.accrued_interest_account,
    lease.depreciation_account,
    ...(Number(lease.direct_costs) > 0 && lease.direct_cost_account ? [lease.direct_cost_account] : []),
  ]
}

/** The distinct accounts of a verifikat's lines. */
function accountsOf(lines: readonly LeaseLine[]): string[] {
  return [...new Set(lines.map((line) => line.account_number))]
}

/** Where a lease's start date falls, as the register can book a start there. */
type StartYear = 'before_first_k3' | 'before_k3_again' | 'booked' | 'open' | 'later'

/**
 * The fiscal year of each start date, as the register sees it: a year
 * reported under K3 that it has booked ('booked') or not ('open'); after
 * every year in the books ('later', its year is not set up yet); or outside
 * the K3 years, in a year not reported under K3 or before the books. There
 * the books tell the two changes to K3 apart: no K3 year ended before the
 * date ('before_first_k3', the first transition as far as the books show),
 * or one did ('before_k3_again', a return to K3).
 */
async function startYearsOf(
  supabase: SupabaseClient,
  companyId: string,
  dates: readonly string[],
): Promise<Map<string, StartYear>> {
  const { data: periods, error } = await supabase
    .from('fiscal_periods')
    .select('id, period_start, period_end')
    .eq('company_id', companyId)
    .order('period_start', { ascending: true })
  if (error) throw error
  const { data: postings, error: postingsError } = await supabase
    .from('finance_lease_postings')
    .select('fiscal_period_id')
    .eq('company_id', companyId)
  if (postingsError) throw postingsError

  const years = (periods ?? []) as Array<{ id: string; period_start: string; period_end: string }>
  const booked = new Set(((postings ?? []) as Array<{ fiscal_period_id: string }>).map((p) => p.fiscal_period_id))
  const lastDay = years.length > 0 ? years[years.length - 1].period_end : null
  const frameworks = new Map<string, AccountingFramework>()
  const frameworkOf = async (yearId: string): Promise<AccountingFramework> => {
    let framework = frameworks.get(yearId)
    if (!framework) {
      framework = await frameworkForYear(supabase, companyId, yearId)
      frameworks.set(yearId, framework)
    }
    return framework
  }
  const outsideK3 = async (date: string): Promise<StartYear> => {
    for (const year of years) {
      if (year.period_end < date && (await frameworkOf(year.id)) === 'k3') return 'before_k3_again'
    }
    return 'before_first_k3'
  }
  const result = new Map<string, StartYear>()
  for (const date of new Set(dates)) {
    const year = years.find((p) => p.period_start <= date && date <= p.period_end)
    if (!year) {
      result.set(date, lastDay === null || date > lastDay ? 'later' : await outsideK3(date))
      continue
    }
    if ((await frameworkOf(year.id)) !== 'k3') {
      result.set(date, await outsideK3(date))
      continue
    }
    result.set(date, booked.has(year.id) ? 'booked' : 'open')
  }
  return result
}

export async function createFinanceLease(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: FinanceLeaseInput,
): Promise<FinanceLeaseRow> {
  // A lease the register could never book is not taken in, so it cannot
  // stop a later year.
  const startYear = (await startYearsOf(supabase, companyId, [input.start_date])).get(input.start_date)
  if (startYear === 'before_first_k3' || startYear === 'before_k3_again') {
    const leases = startYear === 'before_first_k3' ? { first: [input.name], again: [] } : { first: [], again: [input.name] }
    throw new FinanceLeaseError(
      'FINANCE_LEASE_STARTED_BEFORE_K3',
      { leases: [input.name] },
      startedBeforeK3Messages(leases, 'register'),
    )
  }
  if (startYear === 'booked') {
    throw new FinanceLeaseError(
      'FINANCE_LEASE_START_YEAR_BOOKED',
      { leases: [input.name] },
      startYearBookedMessages([input.name], 'register'),
    )
  }
  await assertOutsideVat(supabase, companyId, [{ lease: input.name, accounts: leaseAccountsOf(input), startBooked: false }], 'register')

  const { data, error } = await supabase
    .from('finance_leases')
    .insert({
      company_id: companyId,
      user_id: userId,
      name: input.name,
      start_date: input.start_date,
      fair_value: input.fair_value,
      payment: input.payment,
      number_of_payments: input.number_of_payments,
      periods_per_year: input.periods_per_year,
      payments_in_advance: input.payments_in_advance,
      guaranteed_residual: input.guaranteed_residual,
      annual_rate_percent: input.annual_rate_percent,
      direct_costs: input.direct_costs,
      useful_life_months: input.useful_life_months,
      ownership_transfers: input.ownership_transfers,
      asset_account: input.asset_account,
      accumulated_depreciation_account: input.accumulated_depreciation_account,
      liability_account: input.liability_account,
      lease_cost_account: input.lease_cost_account,
      interest_account: input.interest_account,
      accrued_interest_account: input.accrued_interest_account,
      depreciation_account: input.depreciation_account,
      direct_cost_account: input.direct_cost_account,
    })
    .select('id, company_id, name, start_date, fair_value, payment, number_of_payments, periods_per_year, payments_in_advance, guaranteed_residual, annual_rate_percent, direct_costs, useful_life_months, ownership_transfers, asset_account, accumulated_depreciation_account, liability_account, lease_cost_account, interest_account, accrued_interest_account, depreciation_account, direct_cost_account, initial_entry_id, created_at')
    .single()
  if (error) throw error
  return data as unknown as FinanceLeaseRow
}

/**
 * Removes a lease whose start is not booked: the way out for a lease the
 * register cannot book, or one registered by mistake. Such a lease is in no
 * verifikat: commit_finance_lease_year books a year only when every lease
 * begun by its balansdag has its start booked, and only that function writes
 * the link (guard_finance_lease_initial_entry). A lease whose start is booked
 * is part of the books and stays; the delete policy reads the same link, so
 * a booking that links the lease first leaves nothing to delete here. When
 * the delete removes nothing, the lease is read again to say why: gone (an
 * earlier delete took it) is not found, linked (a booking took it) is booked.
 */
export async function deleteFinanceLease(supabase: SupabaseClient, companyId: string, id: string): Promise<void> {
  const refuseUnlessDeletable = async () => {
    const { data, error } = await supabase
      .from('finance_leases')
      .select('id, name, initial_entry_id')
      .eq('company_id', companyId)
      .eq('id', id)
      .maybeSingle()
    if (error) throw error
    if (!data) throw new FinanceLeaseError('FINANCE_LEASE_NOT_FOUND')
    if (data.initial_entry_id) throw new FinanceLeaseError('FINANCE_LEASE_BOOKED', { lease: data.name })
  }
  await refuseUnlessDeletable()

  const { data: deleted, error: deleteError } = await supabase
    .from('finance_leases')
    .delete()
    .eq('company_id', companyId)
    .eq('id', id)
    .is('initial_entry_id', null)
    .select('id')
  if (deleteError) throw deleteError
  if ((deleted ?? []).length > 0) return

  await refuseUnlessDeletable()
  // Still there and unbooked, yet not deleted: neither answer above is true.
  throw new Error(`finance lease ${id} was not deleted, and its start is not booked`)
}

/** Whether the company capitalises finansiella leasingavtal (20.5) instead of the 20.29 relief. */
export async function financeLeaseCapitalisationChosen(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('finance_lease_capitalisation')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw error
  return Boolean(data?.finance_lease_capitalisation)
}

function initialRecognitionEvent(args: { startDate: string; amount: number }): BusinessEventDraft {
  return {
    kind: 'ledger.system',
    category: null,
    occurredOn: args.startDate,
    currency: 'SEK',
    amount: args.amount,
    amountSek: args.amount,
    ...postingEvidence(linkBasisColumns('user_created')),
    mappingVersion: mappingVersion('financeLease'),
    jurisdiction: 'SE',
  }
}

export interface BookFinanceLeaseYearResult {
  initialEntries: JournalEntry[]
  yearEndEntry: JournalEntry | null
}

/**
 * A lease that began before the year without its start booked stops the
 * year, by name, with what to do: book that earlier year first, or, when the
 * register can never book the start (outside the K3 years, or in a year it
 * booked without the lease), delete the lease.
 */
async function refuseEarlierStarts(
  supabase: SupabaseClient,
  companyId: string,
  leases: readonly FinanceLeaseRow[],
): Promise<never> {
  const years = await startYearsOf(supabase, companyId, leases.map((row) => row.start_date))
  const named = (kind: StartYear) => leases.filter((row) => years.get(row.start_date) === kind).map((row) => row.name)
  const outsideK3 = { first: named('before_first_k3'), again: named('before_k3_again') }
  if (outsideK3.first.length + outsideK3.again.length > 0) {
    throw new FinanceLeaseError(
      'FINANCE_LEASE_STARTED_BEFORE_K3',
      { leases: [...outsideK3.first, ...outsideK3.again] },
      startedBeforeK3Messages(outsideK3, 'book'),
    )
  }
  const inBookedYear = named('booked')
  if (inBookedYear.length > 0) {
    throw new FinanceLeaseError('FINANCE_LEASE_START_YEAR_BOOKED', { leases: inBookedYear }, startYearBookedMessages(inBookedYear, 'book'))
  }
  const names = leases.map((row) => row.name)
  throw new FinanceLeaseError('FINANCE_LEASE_START_NOT_BOOKED', { leases: names }, startNotBookedMessages(names))
}

/**
 * Books one financial year: the start of every lease that begins in it,
 * then the year-end adjustment for every lease running in it. Refused while
 * the company has not chosen capitalisation, in a year not reported under
 * K3, for a year already booked, for a lease that began before the year
 * without its start booked, and for a verifikat line on an account a
 * momsruta reads. The verifikat are drafted here and committed together by
 * commit_finance_lease_year. A year with nothing to post is not recorded.
 */
export async function bookFinanceLeaseYear(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
): Promise<BookFinanceLeaseYearResult> {
  if (!(await financeLeaseCapitalisationChosen(supabase, companyId))) {
    throw new FinanceLeaseError('FINANCE_LEASE_NOT_ENABLED')
  }
  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('id, period_start, period_end')
    .eq('company_id', companyId)
    .eq('id', fiscalPeriodId)
    .maybeSingle()
  if (periodError) throw periodError
  if (!period) throw new FinanceLeaseError('FINANCE_LEASE_NO_PERIOD')

  // K3 20.5 is booked here; K2 reports every lease as operational (BFNAR
  // 2016:10 punkt 7.10 and 9.4, kommentarerna). The year's own framework.
  const framework = await frameworkForYear(supabase, companyId, fiscalPeriodId)
  if (framework !== 'k3') throw new FinanceLeaseError('FINANCE_LEASE_NOT_K3', { framework })

  const { data: posted, error: postedError } = await supabase
    .from('finance_lease_postings')
    .select('id')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .maybeSingle()
  if (postedError) throw postedError
  if (posted) throw new FinanceLeaseError('FINANCE_LEASE_YEAR_ALREADY_POSTED')

  const rows = (await listFinanceLeases(supabase, companyId)).filter((row) => row.start_date <= period.period_end)
  const earlier = rows.filter((row) => !row.initial_entry_id && row.start_date < period.period_start)
  if (earlier.length > 0) await refuseEarlierStarts(supabase, companyId, earlier)

  // What the year books, per lease: the start of each new one, and each
  // one's share of the year-end adjustment (none for a lease that has ended).
  const starts = rows
    .filter((row) => !row.initial_entry_id)
    .map((row) => {
      const lease = leaseFromRow(row)
      const schedule = leaseSchedule(lease)
      const lines = initialRecognitionLines(lease, schedule, accountsFromRow(row), row.direct_cost_account ?? accountsFromRow(row).leaseCost)
      return { row, schedule, lines }
    })
  const yearEndLeases = rows.map((row) => {
    const lease = leaseFromRow(row)
    return {
      row,
      input: {
        lease,
        accounts: accountsFromRow(row),
        openingAccruedInterest: accruedInterestAt(lease, leaseSchedule(lease), period.period_start),
      },
    }
  })
  await assertOutsideVat(
    supabase,
    companyId,
    [
      ...starts.map(({ row, lines }) => ({ lease: row.name, accounts: accountsOf(lines), startBooked: false })),
      ...yearEndLeases.map(({ row, input }) => ({
        lease: row.name,
        accounts: accountsOf(financeLeaseYearEndLines({ periodStart: period.period_start, periodEnd: period.period_end, leases: [input] })),
        startBooked: Boolean(row.initial_entry_id),
      })),
    ],
    'book',
  )

  // The drafts hold no number until commit_finance_lease_year numbers them.
  // A failure on the way leaves none behind: a stray start or year-end draft
  // committed on its own later would post the lease or the year twice.
  const drafts: Array<{ leaseId: string; draft: JournalEntry }> = []
  let yearEnd: JournalEntry | null = null
  try {
    for (const { row, schedule, lines } of starts) {
      const draft = await postingPort.draftJournalEntry({
        supabase,
        companyId,
        userId,
        event: () => initialRecognitionEvent({ startDate: row.start_date, amount: schedule.initialAsset }),
        input: {
          fiscal_period_id: fiscalPeriodId,
          entry_date: row.start_date,
          description: `Finansiellt leasingavtal ${row.name}: tillgång och skuld`,
          source_type: 'system',
          voucher_series: 'A',
          lines,
        },
      })
      drafts.push({ leaseId: row.id, draft })
    }

    yearEnd = await draftFinanceLeasesYearEnd({
      supabase,
      companyId,
      userId,
      fiscalPeriodId,
      periodStart: period.period_start,
      periodEnd: period.period_end,
      leases: yearEndLeases.map(({ input }) => input),
    })

    // Nothing to post records no year: the record stops a second posting,
    // and an empty one would shut the year to a lease added later.
    if (drafts.length === 0 && !yearEnd) return { initialEntries: [], yearEndEntry: null }

    // The year, the starts and their links, and the year-end verifikat in one
    // transaction: a second booking of the year (a retry, a double click) is
    // refused there before any number is drawn.
    const committed = await postingPort.commitSqlPosting({
      supabase,
      companyId,
      userId,
      fn: 'commit_finance_lease_year',
      args: [{ fiscalPeriodId, starts: drafts, yearEnd }],
    })
    return { initialEntries: committed.starts, yearEndEntry: committed.yearEnd }
  } catch (err) {
    for (const draft of [...drafts.map((start) => start.draft), ...(yearEnd ? [yearEnd] : [])]) {
      await cancelDraftEntry(supabase, companyId, userId, draft.id).catch(() => {
        // Safe to ignore: cancelDraftEntry cancels a draft only (a posted
        // verifikat is refused, never touched) and logs its own database
        // failure; the error that stopped the booking is the answer.
      })
    }
    if (err instanceof FinanceLeaseRefusedError) throw new FinanceLeaseError(err.reason)
    throw err
  }
}
