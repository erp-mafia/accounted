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
import type { JournalEntry } from '@/types'
import {
  accruedInterestAt,
  initialRecognitionLines,
  leaseSchedule,
  type FinanceLease,
  type LeaseAccounts,
  type LeaseSchedule,
} from './finance-lease'
import { draftFinanceLeasesYearEnd } from './posting'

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

export class FinanceLeaseError extends Error {
  constructor(
    readonly code:
      | 'FINANCE_LEASE_NOT_ENABLED'
      | 'FINANCE_LEASE_NOT_FOUND'
      | 'FINANCE_LEASE_NO_PERIOD'
      | 'FINANCE_LEASE_YEAR_ALREADY_POSTED'
      | 'FINANCE_LEASE_START_NOT_BOOKED'
      | 'FINANCE_LEASE_NOT_K3'
      | 'FINANCE_LEASE_ACCOUNT_VAT'
      | 'FINANCE_LEASE_STALE',
    readonly details?: Record<string, unknown>,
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

type LeaseAccountColumns = Pick<
  FinanceLeaseRow,
  | 'name'
  | 'asset_account'
  | 'accumulated_depreciation_account'
  | 'liability_account'
  | 'lease_cost_account'
  | 'interest_account'
  | 'accrued_interest_account'
  | 'depreciation_account'
  | 'direct_cost_account'
>

/**
 * The lease's verifikat only move amounts between its own accounts, at the
 * start and on balansdagen: none of them is a purchase. The momsdeklaration
 * reports transactions, taxed on their ersättning (ML 2023:200 5 kap. 2 §,
 * 8 kap. 2 §), rutor 20-24 and 50 the value of the purchases and imports the
 * buyer reports VAT on. An account a ruta reads would carry the register's
 * lines into the declaration: the year-end credit of the year's payments on
 * a lease cost account with a reverse-charge or import momskod would cut
 * ruta 21, 22 or 50 of the period that holds balansdagen. Such an account is
 * refused, as the declaration resolves the company's rutor today.
 */
async function assertLeaseAccountsOutsideVat(
  supabase: SupabaseClient,
  companyId: string,
  leases: readonly LeaseAccountColumns[],
): Promise<void> {
  const rutaOf = accountRutaFor(await fetchDynamicVatAccounts(supabase, companyId))
  for (const lease of leases) {
    const accounts = [
      lease.asset_account,
      lease.accumulated_depreciation_account,
      lease.liability_account,
      lease.lease_cost_account,
      lease.interest_account,
      lease.accrued_interest_account,
      lease.depreciation_account,
      ...(lease.direct_cost_account ? [lease.direct_cost_account] : []),
    ]
    for (const account of accounts) {
      const ruta = rutaOf(account)
      if (ruta) throw new FinanceLeaseError('FINANCE_LEASE_ACCOUNT_VAT', { lease: lease.name, account, ruta })
    }
  }
}

export async function createFinanceLease(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: FinanceLeaseInput,
): Promise<FinanceLeaseRow> {
  await assertLeaseAccountsOutsideVat(supabase, companyId, [input])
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
 * Books one financial year: the start of every lease that begins in it,
 * then the year-end adjustment for every lease running in it. Refused while
 * the company has not chosen capitalisation, in a year not reported under
 * K3, for a year already booked, for a lease that began before the year
 * without its start booked (its earlier year comes first), and for a lease
 * whose accounts a momsruta reads. The verifikat are drafted here and
 * committed together by commit_finance_lease_year.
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
  const unbooked = rows.filter((row) => !row.initial_entry_id && row.start_date < period.period_start)
  if (unbooked.length > 0) {
    throw new FinanceLeaseError('FINANCE_LEASE_START_NOT_BOOKED', { leases: unbooked.map((row) => row.name) })
  }
  await assertLeaseAccountsOutsideVat(supabase, companyId, rows)

  // The drafts hold no number until commit_finance_lease_year numbers them.
  // A failure on the way leaves none behind: a stray start or year-end draft
  // committed on its own later would post the lease or the year twice.
  const starts: Array<{ leaseId: string; draft: JournalEntry }> = []
  let yearEnd: JournalEntry | null = null
  try {
    for (const row of rows.filter((r) => !r.initial_entry_id)) {
      const lease = leaseFromRow(row)
      const schedule = leaseSchedule(lease)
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
          lines: initialRecognitionLines(lease, schedule, accountsFromRow(row), row.direct_cost_account ?? accountsFromRow(row).leaseCost),
        },
      })
      starts.push({ leaseId: row.id, draft })
    }

    yearEnd = await draftFinanceLeasesYearEnd({
      supabase,
      companyId,
      userId,
      fiscalPeriodId,
      periodStart: period.period_start,
      periodEnd: period.period_end,
      leases: rows.map((row) => {
        const lease = leaseFromRow(row)
        return {
          lease,
          accounts: accountsFromRow(row),
          openingAccruedInterest: accruedInterestAt(lease, leaseSchedule(lease), period.period_start),
        }
      }),
    })

    // The year, the starts and their links, and the year-end verifikat in one
    // transaction: a second booking of the year (a retry, a double click) is
    // refused there before any number is drawn.
    const committed = await postingPort.commitSqlPosting({
      supabase,
      companyId,
      userId,
      fn: 'commit_finance_lease_year',
      args: [{ fiscalPeriodId, starts, yearEnd }],
    })
    return { initialEntries: committed.starts, yearEndEntry: committed.yearEnd }
  } catch (err) {
    for (const draft of [...starts.map((start) => start.draft), ...(yearEnd ? [yearEnd] : [])]) {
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
