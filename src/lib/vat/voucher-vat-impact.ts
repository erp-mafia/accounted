/**
 * What a verifikat that is not posted yet would do to the momsdeklaration
 * (crm#1447): the VAT period its date falls in, whether the declaration reads
 * it at all, and how much each ruta moves. The staged gnubok_create_voucher
 * preview carries it, so the agent and the approver see the effect before the
 * voucher is posted instead of in the next VAT report.
 *
 * Which verifikat the declaration reads is decided in SQL, over posted
 * verifikat only (vat_declaration_special_entries, latest definition in
 * migration 20261223102500). A staged voucher is not in the ledger yet, so
 * the per-verifikat part of that decision is restated here over its lines.
 * Only that part: a manual voucher is never tagged vat_settlement, never a
 * kontantmetod cut-off reversal and never the posted bokslut, so what is left
 * is the three momsredovisning shapes (line for line the shape_flags predicates)
 * and the opening-balance rule. The account lists are the ones the app passes
 * to the SQL (VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS, and the SQL's own
 * skattekonto_shape_accounts), so a list can never differ; the predicate
 * cases are those the pg tests pin on the SQL
 * (tests/pg/vat-skattekonto-counter-entries.pg.test.ts,
 * tests/pg/vat-totals-shape-pass.pg.test.ts and
 * tests/pg/vat-net-shape-sales-base.pg.test.ts), repeated in this module's
 * unit test. A change to the shapes in SQL must change
 * momsredovisningShapeOfLines with it.
 *
 * The rutor a counted voucher moves come from vatRutaContributions, the fold
 * rutorFromTotals files, over the voucher's own account totals: the same
 * account-to-ruta map, including the company's own classification. What a line
 * on 242x adds to ruta 05 as an advance from a customer rests on the verifikat
 * before it, so there the posted books are followed with the voucher in them
 * (followCustomerAdvances).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { MomsPeriod, VatDeclarationRutor } from '@/types'
import { ORE_ROUNDING_ACCOUNT, roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import { createLogger } from '@/lib/logger'
import { todayIsoStockholm } from '@/lib/dates/iso'
import {
  ACCOUNT_RUTA,
  fetchAssetSales,
  fetchCustomerAdvanceHistory,
  fetchInvoiceDeferralShares,
  followCustomerAdvances,
  formatPeriodLabel,
  hasCustomerAdvanceLine,
  isMomsAccount,
  isReadAsAssetSale,
  linesKey,
  RUTA_49_TERMS,
  VAT_ACCOUNTS,
  VAT_INPUT_ACCOUNTS,
  VAT_OUTPUT_ACCOUNTS,
  VAT_SETTLEMENT_NET_ACCOUNTS,
  vatRutaContributions,
  type AdvanceEntry,
  type MomsredovisningDetection,
} from '@/lib/reports/vat-declaration'
import {
  dynamicVatAccountsFromRows,
  fetchDynamicVatAccountRows,
  fetchDynamicVatAccounts,
  type DynamicVatAccountRow,
  type DynamicVatAccounts,
} from '@/lib/reports/vat-revenue-accounts'
import { vatPeriodHolding } from '@/lib/reports/vat-settlement'
import { filedVatPeriodsOfDates } from './filed-period-for-date'

const log = createLogger('vat/voucher-vat-impact')

/** One line of the voucher as it would post. Account numbers are strings. */
export interface VoucherImpactLine {
  account_number: string
  debit_amount: number
  credit_amount: number
}

/** A momsredovisning shape, as get_vat_report's excluded_settlement_entries labels it. */
export type VoucherMomsredovisningShape = Exclude<MomsredovisningDetection, 'tagged'>

/**
 * Why the declaration would leave the voucher out:
 *   - `net_account_shape`: a line on a declaration account AND one on
 *     2650/1650, unless it is a sale or a purchase next to a same-side
 *     2650/1650 line;
 *   - `tax_account_shape`: only 26xx, the skattekonto and 3740, with a 26xx
 *     declaration line and a skattekonto line;
 *   - `moms_clearing_shape`: only 26xx declaration accounts and 3740, every
 *     output VAT line in debit and every input VAT line in credit, one of them
 *     self-assessed (a storno the other way);
 *   - `opening_balance`: an ingående balans dated on the VAT period's first
 *     day, which carries only earlier periods.
 */
export type VoucherVatExclusion = VoucherMomsredovisningShape | 'opening_balance'

const DECLARATION_ACCOUNTS: ReadonlySet<string> = new Set(VAT_ACCOUNTS)
const NET_ACCOUNTS: ReadonlySet<string> = new Set(VAT_SETTLEMENT_NET_ACCOUNTS)
const OUTPUT_VAT_ACCOUNTS: ReadonlySet<string> = new Set(VAT_OUTPUT_ACCOUNTS)
const INPUT_VAT_ACCOUNTS: ReadonlySet<string> = new Set(VAT_INPUT_ACCOUNTS)
/** Self-assessed output VAT (rutor 30-32 and 60-62): 2614/2624/2634, 2615/2625/2635. */
const SELF_ASSESSED_OUTPUT_ACCOUNTS: ReadonlySet<string> = new Set(
  Object.entries(ACCOUNT_RUTA)
    .filter(([, mapping]) => ['ruta30', 'ruta31', 'ruta32', 'ruta60', 'ruta61', 'ruta62'].includes(mapping.box))
    .map(([account]) => account),
)

/**
 * The side a line stands on, as the SQL reads it: debit when debit exceeds
 * credit, credit the other way round, none for a zero line.
 */
function sideOfLine(line: VoucherImpactLine): 'debit' | 'credit' | null {
  const debit = Number(line.debit_amount) || 0
  const credit = Number(line.credit_amount) || 0
  return debit > credit ? 'debit' : debit < credit ? 'credit' : null
}

/**
 * The momsredovisning shape of a verifikat with these lines, or null when it
 * is an ordinary verifikat the rutor read. The shape_flags predicates of
 * vat_declaration_special_entries over one verifikat:
 *
 *   net_shape: a line on a declaration account AND a line on 2650/1650,
 *     unless no declaration-account line stands against a 2650/1650 line
 *     (one in debit, the other in credit) and a declaration line is a sales
 *     or purchase base (a declaration account outside 26xx, on a side): a
 *     sale or a purchase with a 2650/1650 line next to it, which the rutor
 *     read. Only 26xx declaration lines next to a same-side 2650/1650 line
 *     move VAT balances and keep the shape.
 *   tax_shape: a 26xx declaration line, a skattekonto line, no 2650/1650
 *     line, and nothing else but 26xx, the skattekonto and 3740.
 *   clearing_shape: no 2650/1650 or skattekonto line, every line on a 26xx
 *     declaration account or 3740, every output VAT line in debit and every
 *     input VAT line in credit, with a self-assessed output line (rutor 30-32,
 *     60-62) and an input line among them: a momsredovisning that nets to
 *     zero. A storno (`storno`, reverses_id set) is read the other way round.
 *
 * `taxAccounts` is skattekonto_shape_accounts for the company: 1630, plus
 * 2012 for an enskild firma. The shapes are disjoint on the 2650/1650 and the
 * skattekonto line.
 */
export function momsredovisningShapeOfLines(
  lines: readonly VoucherImpactLine[],
  taxAccounts: readonly string[],
  { storno = false }: { storno?: boolean } = {},
): VoucherMomsredovisningShape | null {
  const tax = new Set(taxAccounts)
  const accounts = lines.map((line) => line.account_number)
  const netLine = accounts.some((a) => NET_ACCOUNTS.has(a))
  if (netLine) {
    if (!accounts.some((a) => DECLARATION_ACCOUNTS.has(a))) return null
    const stands = (on: ReadonlySet<string>, side: 'debit' | 'credit') =>
      lines.some((line) => on.has(line.account_number) && sideOfLine(line) === side)
    const against =
      (stands(DECLARATION_ACCOUNTS, 'debit') && stands(NET_ACCOUNTS, 'credit')) ||
      (stands(DECLARATION_ACCOUNTS, 'credit') && stands(NET_ACCOUNTS, 'debit'))
    const baseLine = lines.some((line) =>
      DECLARATION_ACCOUNTS.has(line.account_number) &&
      !isMomsAccount(line.account_number) &&
      sideOfLine(line) !== null,
    )
    return against || !baseLine ? 'net_account_shape' : null
  }
  const momsDeclarationLine = accounts.some((a) => DECLARATION_ACCOUNTS.has(a) && isMomsAccount(a))
  const taxLine = accounts.some((a) => tax.has(a))
  const otherLine = accounts.some(
    (a) => !isMomsAccount(a) && !tax.has(a) && a !== ORE_ROUNDING_ACCOUNT,
  )
  if (taxLine) return momsDeclarationLine && !otherLine ? 'tax_account_shape' : null
  const undeclaredLine = accounts.some(
    (a) => !(DECLARATION_ACCOUNTS.has(a) && isMomsAccount(a)) && a !== ORE_ROUNDING_ACCOUNT,
  )
  if (undeclaredLine) return null
  const stands = (on: ReadonlySet<string>, side: 'debit' | 'credit') =>
    lines.some((line) => on.has(line.account_number) && sideOfLine(line) === side)
  const [outputSide, inputSide] = storno ? (['credit', 'debit'] as const) : (['debit', 'credit'] as const)
  const opposite = (side: 'debit' | 'credit') => (side === 'debit' ? 'credit' : 'debit')
  const clears =
    stands(SELF_ASSESSED_OUTPUT_ACCOUNTS, outputSide) &&
    stands(INPUT_VAT_ACCOUNTS, inputSide) &&
    !stands(OUTPUT_VAT_ACCOUNTS, opposite(outputSide)) &&
    !stands(INPUT_VAT_ACCOUNTS, opposite(inputSide))
  return clears ? 'moms_clearing_shape' : null
}

type RutaKey = keyof VatDeclarationRutor

/**
 * How much each ruta moves when the declaration reads these lines, signed as
 * filed (ruta 49 positive = more moms att betala). Only the rutor that move;
 * an empty object when the voucher touches no ruta account.
 */
export function rutorChangeOfLines(
  lines: readonly VoucherImpactLine[],
  dynamicVatAccounts?: Pick<DynamicVatAccounts, 'mappingByAccount' | 'explicitAccounts'>,
): Partial<Record<RutaKey, number>> {
  const totals = new Map<string, { debit: number; credit: number }>()
  for (const line of lines) {
    const t = totals.get(line.account_number) ?? { debit: 0, credit: 0 }
    t.debit = roundOre(t.debit + (Number(line.debit_amount) || 0))
    t.credit = roundOre(t.credit + (Number(line.credit_amount) || 0))
    totals.set(line.account_number, t)
  }

  const change: Partial<Record<RutaKey, number>> = {}
  for (const contribution of vatRutaContributions(totals, dynamicVatAccounts)) {
    change[contribution.box] = roundOre((change[contribution.box] ?? 0) + contribution.amount)
  }
  let net = 0
  for (const term of RUTA_49_TERMS) net += term.sign * (change[term.box] ?? 0)
  change.ruta49 = roundOre(net)

  const moved: Partial<Record<RutaKey, number>> = {}
  for (const [box, amount] of Object.entries(change) as Array<[RutaKey, number]>) {
    if (amount !== 0) moved[box] = amount
  }
  return moved
}

/** The VAT period a date falls in, in the (period_type, year, period) form gnubok_get_vat_report takes. */
export interface VoucherVatPeriod {
  type: MomsPeriod
  year: number
  period: number
  start: string
  end: string
  label: string
  /**
   * When the company has this period on record as filed (the momsdeklaration
   * filing record, ./filing-record-store.ts), the date it was filed;
   * null when it is not on record as filed.
   */
  filed_on: string | null
}

export interface VoucherVatDeclarationImpact {
  /**
   * `ok`: computed. `not_vat_registered`: the company files no
   * momsdeklaration. `unavailable`: a read failed; nothing is claimed.
   */
  status: 'ok' | 'not_vat_registered' | 'unavailable'
  /** Null when the company has no momsperiod set (or status is not ok). */
  vat_period: VoucherVatPeriod | null
  /**
   * false: the declaration leaves the voucher out and no ruta moves. null:
   * not decided until posting (an opening balance dated after the VAT
   * period's first day counts only when no other verifikat of the period is
   * dated before it), or status is not ok.
   */
  counted: boolean | null
  excluded_as: VoucherVatExclusion | null
  /** Ruta -> signed change as filed, only the rutor that move. Empty when counted is false. */
  rutor_change: Partial<Record<RutaKey, number>>
  /** The same in one Swedish sentence, for the approver. */
  summary: string
}

const RUTA_ORDER: readonly RutaKey[] = [
  'ruta05', 'ruta06', 'ruta07', 'ruta08', 'ruta10', 'ruta11', 'ruta12',
  'ruta20', 'ruta21', 'ruta22', 'ruta23', 'ruta24', 'ruta30', 'ruta31', 'ruta32',
  'ruta35', 'ruta36', 'ruta37', 'ruta38', 'ruta39', 'ruta40', 'ruta41', 'ruta42',
  'ruta48', 'ruta50', 'ruta60', 'ruta61', 'ruta62', 'ruta49',
]

function signedAmount(amount: number): string {
  const formatted = formatCurrency(Math.abs(amount))
  return amount < 0 ? `-${formatted}` : `+${formatted}`
}

function describeChange(change: Partial<Record<RutaKey, number>>): string {
  return RUTA_ORDER
    .filter((box) => change[box] !== undefined)
    .map((box) => `ruta ${box.slice(4)} ${signedAmount(change[box] as number)}`)
    .join(', ')
}

function inPeriod(period: VoucherVatPeriod | null): string {
  return period ? ` för ${period.label}` : ''
}

/** Said when the voucher moves a ruta of a period already filed. */
function filedNote(period: VoucherVatPeriod | null): string {
  return period?.filed_on
    ? ` Momsperioden är redan deklarerad (inlämnad ${period.filed_on}): ändringen når inte Skatteverket av sig själv.`
    : ''
}

type ImpactInput = {
  lines: readonly VoucherImpactLine[]
  entryDate: string
  isOpeningBalance: boolean
  vatPeriod: VoucherVatPeriod | null
  taxAccounts: readonly string[]
  dynamicVatAccounts?: Pick<DynamicVatAccounts, 'mappingByAccount' | 'explicitAccounts'>
  /** A storno of a posted verifikat (reverses_id set), whose momsredovisning shape the SQL reads the other way round. */
  storno?: boolean
  /** What it changes in ruta 05 of its period as an advance from a customer (customerAdvanceChanges). */
  customerAdvance?: number
}

/** What the declaration reads of a verifikat: whether it counts it, why not, and the rutor it moves. */
type VoucherDeclarationReading = Pick<VoucherVatDeclarationImpact, 'counted' | 'excluded_as' | 'rutor_change'>

/**
 * The reading itself, without the sentence that says it: what
 * plainVouchersRutorChanges asks of thousands of verifikat at once. Pure.
 */
function voucherDeclarationReading(input: ImpactInput): VoucherDeclarationReading {
  const { lines, entryDate, isOpeningBalance, vatPeriod } = input
  // An opening balance is never a shape (the SQL keeps every IB chain member
  // out of them); it counts only when it is the period's first carrier.
  if (isOpeningBalance) {
    return vatPeriod && entryDate <= vatPeriod.start
      ? { counted: false, excluded_as: 'opening_balance', rutor_change: {} }
      : { counted: null, excluded_as: null, rutor_change: rutorChangeOfLines(lines, input.dynamicVatAccounts) }
  }
  const shape = momsredovisningShapeOfLines(lines, input.taxAccounts, { storno: input.storno === true })
  if (shape) return { counted: false, excluded_as: shape, rutor_change: {} }
  const { ruta05 = 0, ...change } = rutorChangeOfLines(lines, input.dynamicVatAccounts)
  const underlag = roundOre(ruta05 + (input.customerAdvance ?? 0))
  return { counted: true, excluded_as: null, rutor_change: underlag === 0 ? change : { ruta05: underlag, ...change } }
}

/** The reading in one Swedish sentence, for the approver. */
function readingSummary(reading: VoucherDeclarationReading, vatPeriod: VoucherVatPeriod | null): string {
  const change = reading.rutor_change
  switch (reading.excluded_as) {
    case 'opening_balance':
      return `Ingår inte i momsdeklarationen${inPeriod(vatPeriod)}: en ingående balans på momsperiodens första dag bär bara tidigare perioder.`
    case 'net_account_shape':
      return `Ingår inte i momsdeklarationen${inPeriod(vatPeriod)}: verifikatet har en rad på ett momsdeklarationskonto och en på 2650/1650 och räknas därför som momsredovisning. Ingen ruta ändras.`
    case 'tax_account_shape':
      return `Ingår inte i momsdeklarationen${inPeriod(vatPeriod)}: verifikatet flyttar bara moms mellan momskonton och skattekontot och räknas därför som momsredovisning. Ingen ruta ändras.`
    case 'moms_clearing_shape':
      return `Ingår inte i momsdeklarationen${inPeriod(vatPeriod)}: verifikatet nollställer utgående moms mot ingående moms och räknas därför som momsredovisning. Ingen ruta ändras.`
  }
  if (Object.keys(change).length === 0) return 'Påverkar ingen ruta i momsdeklarationen.'
  return reading.counted === null
    ? `En ingående balans inne i momsperioden räknas i momsdeklarationen${inPeriod(vatPeriod)} bara om inget annat verifikat i perioden är daterat före den. Räknas den: ${describeChange(change)}.${filedNote(vatPeriod)}`
    : `Ändrar momsdeklarationen${inPeriod(vatPeriod)}: ${describeChange(change)}.${filedNote(vatPeriod)}`
}

/**
 * The impact itself, from what the async loader read. Pure, so every branch
 * is testable without a database.
 */
export function voucherVatDeclarationImpact(input: ImpactInput): VoucherVatDeclarationImpact {
  const reading = voucherDeclarationReading(input)
  return { status: 'ok', vat_period: input.vatPeriod, ...reading, summary: readingSummary(reading, input.vatPeriod) }
}

/** The VAT period of `entryDate` for a company filing `momsPeriod`. */
async function vatPeriodOfDate(
  supabase: SupabaseClient,
  companyId: string,
  momsPeriod: MomsPeriod,
  entryDate: string,
): Promise<VoucherVatPeriod> {
  const year = Number(entryDate.slice(0, 4))
  const month = Number(entryDate.slice(5, 7))
  const period = momsPeriod === 'monthly' ? month : momsPeriod === 'quarterly' ? Math.ceil(month / 3) : 1
  // Helårsmoms is the räkenskapsår that holds the date (vatPeriodHolding),
  // named by the year it ends. Not the one ending in the date's calendar
  // year: on a broken räkenskapsår that one can end before the date.
  const { start, end } = await vatPeriodHolding(supabase, companyId, momsPeriod, entryDate)
  const periodYear = momsPeriod === 'yearly' ? Number(end.slice(0, 4)) : year
  const filed = (await filedVatPeriodsOfDates(supabase, companyId, [entryDate])).get(entryDate)
  return {
    type: momsPeriod,
    year: periodYear,
    period,
    start,
    end,
    label: formatPeriodLabel(momsPeriod, periodYear, period),
    filed_on: filed?.filed_on ?? null,
  }
}

function isMomsPeriod(value: unknown): value is MomsPeriod {
  return value === 'monthly' || value === 'quarterly' || value === 'yearly'
}

/**
 * The kontoplan's VAT classification as the approval being judged leaves it
 * (an SIE import that sets reviewed momskoder on the accounts it books on),
 * from its rows as they are now.
 */
export type KontoplanAfter = (rows: readonly DynamicVatAccountRow[]) => DynamicVatAccountRow[]

/** The company's VAT registration and cadence, as the impact reads them. Throws when the read fails. */
async function readVatSettings(
  supabase: SupabaseClient,
  companyId: string,
): Promise<{ vat_registered?: boolean | null; moms_period?: unknown } | null> {
  const { data, error } = await supabase
    .from('company_settings')
    .select('vat_registered, moms_period')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return (data ?? null) as { vat_registered?: boolean | null; moms_period?: unknown } | null
}

/**
 * What a verifikat's lines are read by: the skattekonto accounts of the SQL
 * that decides the shapes, and the company's own account classification.
 * Throws when a read fails.
 */
async function readImpactAccounts(
  supabase: SupabaseClient,
  companyId: string,
  kontoplanAfter?: KontoplanAfter,
): Promise<{ taxAccounts: string[]; dynamicVatAccounts: DynamicVatAccounts }> {
  const [taxAccountsResult, dynamicVatAccounts] = await Promise.all([
    supabase.rpc('skattekonto_shape_accounts', { p_company_id: companyId }),
    kontoplanAfter
      ? fetchDynamicVatAccountRows(supabase, companyId).then((rows) => dynamicVatAccountsFromRows(kontoplanAfter(rows)))
      : fetchDynamicVatAccounts(supabase, companyId),
  ])
  if (taxAccountsResult.error) throw new Error(taxAccountsResult.error.message)
  const taxAccounts = taxAccountsResult.data
  if (!Array.isArray(taxAccounts) || !taxAccounts.every((a) => typeof a === 'string')) {
    throw new Error('skattekonto_shape_accounts returned no account list')
  }
  return { taxAccounts, dynamicVatAccounts }
}

/** A voucher about to be posted. */
interface StagedVoucher {
  entryDate: string
  lines: readonly VoucherImpactLine[]
  /** A storno of a posted verifikat, and which one when the caller knows. */
  storno?: boolean
  reversesId?: string
}

/** What one verifikat changes in ruta 05 as an advance from a customer: `voucher` is its place among the vouchers, null for a posted one. */
export interface AdvanceChange {
  entry_date: string
  ruta05: number
  voucher: number | null
}

/**
 * What posting the vouchers changes in ruta 05 as advances from customers
 * (followCustomerAdvances): the posted books are followed without them and
 * with them, and every verifikat that then reads otherwise is named. A
 * delivery is in ruta 05 until the advance it was paid by is booked, so a
 * posted one changes too, in the voucher's period or in a later one.
 *
 * Left out, as the declaration leaves them out: a voucher that is a
 * momsredovisning, and an advance an asset sale's own reading holds
 * (isReadAsAssetSale). A storno whose original the caller does not name is
 * matched by its lines. The books are read to today, to the last voucher, and
 * to `until` when the caller names a later day: a posted verifikat can be
 * dated ahead. Nothing is read when no voucher has a line on 242x. Throws when
 * a read fails.
 */
async function customerAdvanceChanges(
  supabase: SupabaseClient,
  companyId: string,
  vouchers: readonly StagedVoucher[],
  { taxAccounts, dynamicVatAccounts }: { taxAccounts: string[]; dynamicVatAccounts: DynamicVatAccounts },
  until = '',
): Promise<AdvanceChange[]> {
  const onAdvances = vouchers
    .map((voucher, index) => ({ ...voucher, index }))
    .filter(({ lines, storno }) => hasCustomerAdvanceLine(lines) && !momsredovisningShapeOfLines(lines, taxAccounts, { storno: storno === true }))
  if (onAdvances.length === 0) return []
  const end = [todayIsoStockholm(), until, ...onAdvances.map((voucher) => voucher.entryDate)].reduce((a, b) => (a > b ? a : b))
  const [posted, deferrals, assetSales] = await Promise.all([
    fetchCustomerAdvanceHistory(supabase, companyId, end),
    fetchInvoiceDeferralShares(supabase, companyId),
    fetchAssetSales(supabase, companyId),
  ])
  const reversed = new Set(posted.map((entry) => entry.reverses_id))
  const originalOf = ({ entryDate, lines, storno, reversesId }: StagedVoucher): string | null => {
    if (!storno) return null
    if (reversesId) return reversesId
    const key = linesKey(lines, true)
    const alike = posted.filter((entry) => !reversed.has(entry.id) && linesKey(entry.lines) === key)
    const original = alike.find((entry) => entry.entry_date === entryDate) ?? alike[0]
    if (original) reversed.add(original.id)
    return original?.id ?? null
  }
  const staged = onAdvances.map((voucher): AdvanceEntry & { voucher: number } => ({
    id: `staged:${voucher.index}`, entry_date: voucher.entryDate, voucher_number: null,
    reverses_id: originalOf(voucher), lines: voucher.lines, voucher: voucher.index,
  }))
  const before = followCustomerAdvances(posted, dynamicVatAccounts, deferrals)
  const after = followCustomerAdvances([...posted, ...staged], dynamicVatAccounts, deferrals)
  return [...posted.map((entry) => ({ ...entry, voucher: null })), ...staged].flatMap(({ id, entry_date, lines, voucher }) => {
    const ruta05 = roundOre((after.get(id)?.underlag ?? 0) - (before.get(id)?.underlag ?? 0))
    return ruta05 === 0 || isReadAsAssetSale(id, lines, assetSales, dynamicVatAccounts) ? [] : [{ entry_date, ruta05, voucher }]
  })
}

/**
 * customerAdvanceChanges with the company's VAT setup read for it, for a
 * caller that judges the filed periods the vouchers reach. A rättelse is two
 * vouchers: the storno of its original, and its own. Empty for a company that
 * files no momsdeklaration.
 */
export async function vouchersAdvanceChanges(
  supabase: SupabaseClient,
  companyId: string,
  vouchers: readonly StagedVoucher[],
  options: { kontoplanAfter?: KontoplanAfter } = {},
): Promise<AdvanceChange[]> {
  if (!vouchers.some((voucher) => hasCustomerAdvanceLine(voucher.lines))) return []
  if ((await readVatSettings(supabase, companyId))?.vat_registered === false) return []
  return customerAdvanceChanges(supabase, companyId, vouchers, await readImpactAccounts(supabase, companyId, options.kontoplanAfter))
}

/**
 * What the declaration reads of each of the many verifikat one approval
 * posts (an SIE file's vouchers, the stornos of an import), with the
 * company's setup read once for all of them: the rutor each moves when the
 * declaration counts it, null for one it leaves out (a momsredovisning).
 * Without what they change as advances from customers, which reaches other
 * verifikat than these (vouchersAdvanceChanges). Plain verifikat only, neither an ingående balans nor a rättelse: an
 * ingående balans is never a change one can name (previewVoucherVatDeclaration
 * leaves it out or decides it at posting), and a rättelse is judged as the
 * pair it posts (./voucher-filed-period-warning.ts). Null when the company
 * files no momsdeklaration. Throws when a read fails.
 */
export async function plainVouchersRutorChanges(
  supabase: SupabaseClient,
  companyId: string,
  vouchers: ReadonlyArray<{ entryDate: string; lines: readonly VoucherImpactLine[]; storno?: boolean }>,
  options: { kontoplanAfter?: KontoplanAfter } = {},
): Promise<Array<Partial<Record<RutaKey, number>> | null> | null> {
  if ((await readVatSettings(supabase, companyId))?.vat_registered === false) return null
  const { taxAccounts, dynamicVatAccounts } = await readImpactAccounts(supabase, companyId, options.kontoplanAfter)
  return vouchers.map((voucher) => {
    // The VAT period decides only an ingående balans and the sentence: neither is asked here.
    const reading = voucherDeclarationReading({
      lines: voucher.lines,
      entryDate: voucher.entryDate,
      isOpeningBalance: false,
      vatPeriod: null,
      taxAccounts,
      dynamicVatAccounts,
      storno: voucher.storno === true,
    })
    return reading.counted === true ? reading.rutor_change : null
  })
}

/**
 * Read what the impact needs (the company's VAT settings and filing record,
 * its skattekonto accounts from the SQL that decides the shapes, its own
 * account classification) and compute it. Read-only, and it never throws: a failed
 * read answers `unavailable` so a staging tool stages either way, and says
 * so instead of claiming the voucher changes nothing.
 */
export async function previewVoucherVatDeclaration(
  supabase: SupabaseClient,
  companyId: string,
  input: {
    entryDate: string
    lines: readonly VoucherImpactLine[]
    isOpeningBalance: boolean
    /** A storno of a posted verifikat (reverses_id set), whose momsredovisning shape the SQL reads the other way round. */
    storno?: boolean
    /** Its lines alone, for a caller that adds vouchersAdvanceChanges itself. */
    withoutAdvances?: boolean
  },
): Promise<VoucherVatDeclarationImpact> {
  try {
    const row = await readVatSettings(supabase, companyId)
    if (row?.vat_registered === false) {
      return {
        status: 'not_vat_registered',
        vat_period: null,
        counted: null,
        excluded_as: null,
        rutor_change: {},
        summary: 'Företaget är inte momsregistrerat: ingen momsdeklaration påverkas.',
      }
    }

    const [{ taxAccounts, dynamicVatAccounts }, vatPeriod] = await Promise.all([
      readImpactAccounts(supabase, companyId),
      isMomsPeriod(row?.moms_period)
        ? vatPeriodOfDate(supabase, companyId, row.moms_period, input.entryDate)
        : Promise.resolve(null),
    ])
    // What the period's posted verifikat then read otherwise is part of its change.
    const customerAdvance = input.isOpeningBalance || input.withoutAdvances
      ? 0
      : (await customerAdvanceChanges(supabase, companyId, [input], { taxAccounts, dynamicVatAccounts }, vatPeriod?.end))
          .filter(({ voucher, entry_date }) => voucher !== null || (vatPeriod && vatPeriod.start <= entry_date && entry_date <= vatPeriod.end))
          .reduce((sum, { ruta05 }) => roundOre(sum + ruta05), 0)

    return voucherVatDeclarationImpact({
      lines: input.lines,
      entryDate: input.entryDate,
      isOpeningBalance: input.isOpeningBalance,
      vatPeriod,
      taxAccounts,
      dynamicVatAccounts,
      storno: input.storno === true,
      customerAdvance,
    })
  } catch (err) {
    log.warn('voucher VAT impact unavailable', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return {
      status: 'unavailable',
      vat_period: null,
      counted: null,
      excluded_as: null,
      rutor_change: {},
      summary: 'Momspåverkan kunde inte beräknas: kontrollera momsrapporten för perioden efter bokföring.',
    }
  }
}
