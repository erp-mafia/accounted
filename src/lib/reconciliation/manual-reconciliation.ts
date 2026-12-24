import type { SupabaseClient } from '@supabase/supabase-js'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { generateARLedger } from '@/lib/reports/ar-ledger'
import { generateSupplierLedger } from '@/lib/reports/supplier-ledger'
import { generateBookedVacationSpec } from '@/lib/reports/vacation-liability'
import {
  manualAccountKey,
  type BridgeLine,
  type ManualSpecification,
  type ReconciliationAccount,
  type ReconciliationSignoff,
  type ReconciliationStatus,
} from './schemas'
import { todayIsoStockholm } from '@/lib/dates/iso'

const log = createLogger('reconciliation/manual')

/**
 * The manual adapter: every balance sheet account that has no feed of its
 * own (no bank connection, no Skatteverket sync) but still has to be
 * reconciled and attested for a bokslut (Reko 760/765: each material
 * balanspost against its underlag, documented and signed).
 *
 * The ledger side is the account's balance on the balansdag, computed the way
 * the trial balance computes it: the fiscal period's opening balance plus the
 * movement through the date. It is never an all-history sum: year-end posts
 * an opening-balance verifikat in the new year that re-books every balance
 * account, so summing across periods counts a closed year twice.
 *
 * The outside side comes from a specification the system already keeps
 * (kundreskontra for 1510, leverantörsreskontra for 2440, semesterlöneskuld
 * for 2920/2940) or, for every other account, from the balance the signer
 * states from their underlag when they sign off. Each specification is read
 * as of the balansdag: the ledger's reskontra reconstructs any date.
 */

export const BALANCE_TOLERANCE = 0.005

export interface BalanceRow {
  account_number: string
  account_name: string
  opening_balance: number
  movement: number
  closing_balance: number
}

export interface BalanceSheetSnapshot {
  period: { id: string; name: string; period_start: string; period_end: string }
  /** The balansdag the balances are computed through (inclusive). */
  as_of: string
  rows: Map<string, BalanceRow>
}

interface FiscalPeriodRow {
  id: string
  name: string
  period_start: string
  period_end: string
}

/**
 * Class 1-2 balances through `asOfDate`, from the fiscal period that contains
 * the date. Null when no period covers the date (nothing to reconcile there).
 */
export async function loadBalanceSheetSnapshot(
  supabase: SupabaseClient,
  companyId: string,
  asOfDate: string,
): Promise<BalanceSheetSnapshot | null> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end')
    .eq('company_id', companyId)
    .lte('period_start', asOfDate)
    .gte('period_end', asOfDate)
    .order('period_start', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`Kunde inte hämta räkenskapsår: ${error.message}`)
  const period = data as FiscalPeriodRow | null
  if (!period) return null

  const { rows } = await generateTrialBalance(supabase, companyId, period.id, {
    closingEntry: 'include',
    toDate: asOfDate,
  })
  const map = new Map<string, BalanceRow>()
  for (const r of rows) {
    if (r.account_class !== 1 && r.account_class !== 2) continue
    map.set(r.account_number, {
      account_number: r.account_number,
      account_name: r.account_name,
      opening_balance: roundOre(r.opening_debit - r.opening_credit),
      movement: roundOre(r.period_debit - r.period_credit),
      closing_balance: roundOre(r.closing_debit - r.closing_credit),
    })
  }
  return { period, as_of: asOfDate, rows: map }
}

/** A system-kept specification for one balance account, in ledger sign (debit positive). */
export interface SpecificationProvider {
  key: ManualSpecification['provider']
  label_sv: string
  label_en: string
}

/** The control accounts the two reskontra tie-outs specify (BAS 1510 and 2440 in the SE pack). */
const RECEIVABLES_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'accounts_receivable')
const PAYABLES_ACCOUNT = resolveAccountRole(PINNED_JURISDICTION, 'accounts_payable')

export const SPECIFICATION_PROVIDERS: Record<string, SpecificationProvider> = {
  [RECEIVABLES_ACCOUNT]: { key: 'ar', label_sv: 'Kundreskontra, öppna fakturor', label_en: 'Customer ledger, open invoices' },
  [PAYABLES_ACCOUNT]: { key: 'ap', label_sv: 'Leverantörsreskontra, öppna fakturor', label_en: 'Supplier ledger, open invoices' },
  '2920': { key: 'vacation', label_sv: 'Semesterlöneskuld enligt lönekörningar', label_en: 'Vacation liability per payroll runs' },
  '2940': {
    key: 'vacation',
    label_sv: 'Sociala avgifter på semesterlöneskuld enligt lönekörningar',
    label_en: 'Social fees on vacation liability per payroll runs',
  },
}

/**
 * The specification per provider account, or the error when its source could
 * not be read: the system keeps the outside side of the account, and it is
 * not known now. That is not an account without a specification, whose
 * outside side is the balance the signer states.
 */
export type SpecificationAmounts = Map<string, { amount: number; unconverted_fx_count: number } | Error>

/**
 * Compute the specification amounts for the provider accounts, one read per
 * source (the two reskontra tie-outs and the vacation liability). A failed
 * source is logged, and its accounts carry the error.
 */
export function loadSpecificationAmounts(
  supabase: SupabaseClient,
  companyId: string,
  snapshot: BalanceSheetSnapshot,
  onlyAccounts?: ReadonlySet<string>,
): Promise<SpecificationAmounts> {
  // One read per snapshot and account set: a reader that hands the same
  // snapshot to the account list (the bokslutsbilagor) asks for the same
  // specifications the list already read. Keyed on the snapshot object, so
  // nothing outlives the request that built it.
  const key = onlyAccounts ? [...onlyAccounts].sort().join(',') : '*'
  let bySet = specificationReads.get(snapshot)
  if (!bySet) {
    bySet = new Map()
    specificationReads.set(snapshot, bySet)
  }
  const cached = bySet.get(key)
  if (cached && cached.companyId === companyId && cached.supabase === supabase) return cached.read
  const read = readSpecificationAmounts(supabase, companyId, snapshot, onlyAccounts)
  bySet.set(key, { companyId, supabase, read })
  return read
}

const specificationReads = new WeakMap<
  BalanceSheetSnapshot,
  Map<string, { companyId: string; supabase: SupabaseClient; read: Promise<SpecificationAmounts> }>
>()

async function readSpecificationAmounts(
  supabase: SupabaseClient,
  companyId: string,
  snapshot: BalanceSheetSnapshot,
  onlyAccounts?: ReadonlySet<string>,
): Promise<SpecificationAmounts> {
  const wants = (n: string) => !onlyAccounts || onlyAccounts.has(n)
  const out: SpecificationAmounts = new Map()
  const tasks: Array<Promise<void>> = []
  /** The source could not be read, so none of the accounts it specifies has an amount. */
  const unread = (source: ManualSpecification['provider']) => (err: unknown) => {
    log.warn('specification failed', { companyId, source, error: dbError(err, null).message })
    for (const [n, provider] of Object.entries(SPECIFICATION_PROVIDERS)) {
      if (provider.key === source && wants(n)) out.set(n, dbError(err, `Kunde inte läsa det som ${n} stäms av mot`))
    }
  }

  if (wants(RECEIVABLES_ACCOUNT)) {
    tasks.push(
      generateARLedger(supabase, companyId, snapshot.as_of, { strict: true })
        .then((r) => {
          out.set(RECEIVABLES_ACCOUNT, { amount: roundOre(r.total_outstanding), unconverted_fx_count: r.unconverted_fx_count })
        })
        .catch(unread('ar')),
    )
  }
  if (wants(PAYABLES_ACCOUNT)) {
    tasks.push(
      generateSupplierLedger(supabase, companyId, snapshot.as_of, { strict: true })
        .then((r) => {
          // Liabilities carry credit balances: negative in ledger sign.
          out.set(PAYABLES_ACCOUNT, { amount: roundOre(-r.total_outstanding), unconverted_fx_count: r.unconverted_fx_count })
        })
        .catch(unread('ap')),
    )
  }
  if (wants('2920') || wants('2940')) {
    tasks.push(
      // The booked specification alone: what 2920 and 2940 hold is its
      // accrued totals, and the computed liability beside it (a roster
      // valuation of its own) is not read here.
      generateBookedVacationSpec(supabase, companyId, snapshot.as_of)
        .then((r) => {
          if (wants('2920')) out.set('2920', { amount: roundOre(-r.totals.accruedAmount), unconverted_fx_count: 0 })
          if (wants('2940')) out.set('2940', { amount: roundOre(-r.totals.accruedAvgifter), unconverted_fx_count: 0 })
        })
        .catch(unread('vacation')),
    )
  }
  await Promise.all(tasks)
  return out
}

function bridgeFor(
  row: BalanceRow,
  snapshot: BalanceSheetSnapshot,
  specification: ManualSpecification | null,
): BridgeLine[] {
  const lines: BridgeLine[] = []
  if (specification) {
    lines.push({
      key: 'specification',
      label_sv: `${specification.label_sv} per ${snapshot.as_of}`,
      label_en: `${specification.label_en} as of ${snapshot.as_of}`,
      amount: specification.amount,
      count: null,
      items_bucket: null,
    })
  }
  lines.push(
    {
      key: 'opening_balance',
      label_sv: `Ingående balans ${snapshot.period.period_start}`,
      label_en: `Opening balance ${snapshot.period.period_start}`,
      amount: row.opening_balance,
      count: null,
      items_bucket: null,
    },
    {
      key: 'movement',
      label_sv: `Förändring t.o.m. ${snapshot.as_of}`,
      label_en: `Movement through ${snapshot.as_of}`,
      amount: row.movement,
      count: null,
      items_bucket: null,
    },
    {
      key: 'ledger_balance',
      label_sv: `Bokfört på ${row.account_number} per ${snapshot.as_of}`,
      label_en: `Booked on ${row.account_number} as of ${snapshot.as_of}`,
      amount: row.closing_balance,
      count: null,
      items_bucket: null,
    },
  )
  return lines
}

/** Status from an already loaded snapshot and specification map (no reads). */
export function buildManualStatus(
  row: BalanceRow,
  snapshot: BalanceSheetSnapshot,
  specifications: SpecificationAmounts,
): ReconciliationStatus {
  const provider = SPECIFICATION_PROVIDERS[row.account_number]
  const spec = provider ? specifications.get(row.account_number) : undefined
  const specification: ManualSpecification | null =
    provider && spec && !(spec instanceof Error)
      ? {
          provider: provider.key,
          label_sv: provider.label_sv,
          label_en: provider.label_en,
          amount: spec.amount,
          unconverted_fx_count: spec.unconverted_fx_count,
        }
      : null
  const external = specification ? specification.amount : null
  const difference = external == null ? null : roundOre(row.closing_balance - external)
  return {
    account_key: manualAccountKey(row.account_number),
    kind: 'manual',
    account_number: row.account_number,
    currency: 'SEK',
    window: { from: snapshot.period.period_start, to: snapshot.as_of },
    // The balansdag itself: the tiles read "per <date>" from it.
    as_of: `${snapshot.as_of}T00:00:00.000Z`,
    stale: false,
    external_balance: external,
    ledger_balance: row.closing_balance,
    difference,
    // Nothing explains a manual difference but the signer's note.
    unexplained_difference: difference,
    is_reconciled: difference != null && Math.abs(difference) < BALANCE_TOLERANCE,
    bridge: bridgeFor(row, snapshot, specification),
    counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0, matched: 0, ignored: 0 },
    skattekonto: null,
    bank: null,
    manual: {
      period_id: snapshot.period.id,
      period_start: snapshot.period.period_start,
      period_end: snapshot.period.period_end,
      opening_balance: row.opening_balance,
      movement: row.movement,
      closing_balance: row.closing_balance,
      specification,
    },
  }
}

async function resolveRow(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  snapshot: BalanceSheetSnapshot,
): Promise<BalanceRow | null> {
  const row = snapshot.rows.get(accountNumber)
  if (row) return row
  // No activity in the period: the account is still reconcilable (a zero
  // balance is a claim too) as long as it exists in the company's chart.
  const { data, error } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name, account_class')
    .eq('company_id', companyId)
    .eq('account_number', accountNumber)
    .maybeSingle()
  if (error) throw new Error(`Kunde inte hämta konto: ${error.message}`)
  const account = data as { account_number: string; account_name: string; account_class: number } | null
  if (!account || (account.account_class !== 1 && account.account_class !== 2)) return null
  return {
    account_number: account.account_number,
    account_name: account.account_name,
    opening_balance: 0,
    movement: 0,
    closing_balance: 0,
  }
}

export interface ManualStatusOptions {
  /** The balansdag. Defaults to today. */
  asOf?: string | null
  today?: string
}

/**
 * Status for one manual account. Null when the date falls outside every
 * fiscal period or the account is not a balance account of this company.
 * Throws when its specification could not be read: shown as an account
 * without one, it took any balance the signer stated.
 */
export async function getManualReconciliationStatus(
  supabase: SupabaseClient,
  companyId: string,
  accountNumber: string,
  options: ManualStatusOptions = {},
): Promise<ReconciliationStatus | null> {
  const today = options.today ?? todayIsoStockholm()
  const asOf = options.asOf ?? today
  const snapshot = await loadBalanceSheetSnapshot(supabase, companyId, asOf)
  if (!snapshot) return null
  const row = await resolveRow(supabase, companyId, accountNumber, snapshot)
  if (!row) return null
  const specifications = SPECIFICATION_PROVIDERS[accountNumber]
    ? await loadSpecificationAmounts(supabase, companyId, snapshot, new Set([accountNumber]))
    : new Map()
  const specification = specifications.get(accountNumber)
  if (specification instanceof Error) throw specification
  return buildManualStatus(row, snapshot, specifications)
}

export interface ListManualAccountsOptions {
  /** The balansdag the list is computed through. */
  asOf: string
  /** The balances through asOf when the caller reads them anyway (loadBalanceSheetSnapshot(asOf)). */
  balanceSheet?: Promise<BalanceSheetSnapshot | null>
  /** Account numbers other adapters already own (cash accounts' ledger accounts, 1630 when the skattekonto is present). */
  exclude: ReadonlySet<string>
  /** Latest active sign-off per account key, as the service already loaded them; null when they could not be read. */
  signoffs: ReadonlyMap<string, ReconciliationSignoff | null> | null
  withStatus?: boolean
}

function manualState(
  status: ReconciliationStatus,
  signedOffThrough: string | null,
  asOf: string,
  /** The specification or the sign-offs could not be read. */
  unread: boolean,
): ReconciliationAccount['status'] {
  // A manual account has no live feed, so the attestation is its state: signed
  // through the balansdag counts as reconciled; otherwise the specification
  // decides, and an account without one is simply not reconciled yet. With
  // either of them unread, only the one that settles the account still does.
  const attested = signedOffThrough != null && signedOffThrough >= asOf
  const reconciled = attested || status.is_reconciled
  if (!reconciled && unread) return null
  const state: NonNullable<ReconciliationAccount['status']>['state'] = reconciled ? 'reconciled' : 'open'
  return {
    state,
    as_of: status.as_of,
    unexplained_difference: status.unexplained_difference,
    open_counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0 },
  }
}

/**
 * Every balance account with a balance or a movement through the date, plus
 * any account that carries a sign-off, minus the accounts other adapters own.
 * One trial balance read for the balances; one read per specification source.
 * An account whose state rests on something that could not be read is listed
 * without its status.
 */
export async function listManualAccounts(
  supabase: SupabaseClient,
  companyId: string,
  options: ListManualAccountsOptions,
): Promise<ReconciliationAccount[]> {
  const snapshot = await (options.balanceSheet ?? loadBalanceSheetSnapshot(supabase, companyId, options.asOf))
  if (!snapshot) return []
  const withStatus = options.withStatus ?? true

  const candidates = new Map<string, BalanceRow>()
  for (const row of snapshot.rows.values()) {
    if (options.exclude.has(row.account_number)) continue
    if (Math.abs(row.closing_balance) < BALANCE_TOLERANCE && Math.abs(row.movement) < BALANCE_TOLERANCE) continue
    candidates.set(row.account_number, row)
  }
  for (const [key, signoff] of options.signoffs ?? []) {
    if (!signoff || !key.startsWith('manual:')) continue
    const accountNumber = key.slice('manual:'.length)
    if (options.exclude.has(accountNumber) || candidates.has(accountNumber)) continue
    const row = snapshot.rows.get(accountNumber) ?? {
      account_number: accountNumber,
      account_name: `Konto ${accountNumber}`,
      opening_balance: 0,
      movement: 0,
      closing_balance: 0,
    }
    candidates.set(accountNumber, row)
  }

  const providerAccounts = new Set([...candidates.keys()].filter((n) => SPECIFICATION_PROVIDERS[n]))
  const specifications =
    withStatus && providerAccounts.size > 0
      ? await loadSpecificationAmounts(supabase, companyId, snapshot, providerAccounts)
      : new Map()

  return [...candidates.values()]
    .sort((a, b) => a.account_number.localeCompare(b.account_number))
    .map((row): ReconciliationAccount => {
      const key = manualAccountKey(row.account_number)
      const signedOffThrough = options.signoffs?.get(key)?.through_date ?? null
      const status = withStatus ? buildManualStatus(row, snapshot, specifications) : null
      const unread = options.signoffs === null || specifications.get(row.account_number) instanceof Error
      return {
        account_key: key,
        kind: 'manual',
        account_number: row.account_number,
        name: row.account_name,
        currency: 'SEK',
        logo_url: null,
        source: { type: 'manual', synced_at: null, stale: false },
        status: status ? manualState(status, signedOffThrough, options.asOf, unread) : null,
        superseded_by: null,
        signed_off_through: signedOffThrough,
      }
    })
}
