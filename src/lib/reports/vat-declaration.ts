import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  HelarsmomsDecisions,
  VatDeclaration,
  VatDeclarationRutor,
  VatPeriodType,
  VatRevenueAccountWithoutRuta,
  VatAccountWithoutRuta,
  VatVmbForenklad,
} from '@/types'
import { multiplyOre, ORE_ROUNDING_ACCOUNT, roundOre } from '@/lib/money'
import { isRevenueAccountReadByNumber, VAT_ACCOUNT_TABLE } from '@/lib/vat/moms-box-mapping'
import {
  carryVmbForward,
  declareForenkladVmb,
  isVmbRate,
  vmbMarginsByGroup,
  type VmbRate,
} from './vat-vmb-forenklad'
import { readVmbForenklad } from '@/lib/company/vat-vmb-forenklad'
import { mapWithConcurrency } from '@/lib/concurrency'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'
import { impliedSalesBase, type VatCheckAccountTotals } from './vat-declaration-checks'
import { rcBasisTotalsByRate } from './vat-filing-gate'
import {
  fetchDynamicVatAccounts,
  revenueAccountNeedsVatCode,
  vmbMarginGroups,
  type DynamicVatAccounts,
} from './vat-revenue-accounts'
import { createLogger } from '@/lib/logger'
import { dbError } from '@/lib/errors/db-error'
import { codedRefusal } from '@/lib/errors/refusal'
import { calculatePeriodDates, fiscalPeriodForVatYear } from './period-dates'
import { buildFiledAmounts } from './vat-manual-filing'
import { addDaysIso, addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'
import { isInterimBalanceAccount } from '@/lib/bookkeeping/accruals/account-suggestions'
import { readVatDecisions, redovisningsperiodOf, yearAfterDecidedPeriods } from './vat-skatteverket-decisions'
import { fiscalPeriodOrNull } from '@/lib/bookkeeping/fiscal-period-row'
import { fetchEntriesWithAccountLines, type AccountLinesEntry } from '@/lib/bookkeeping/entry-lines'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'

const log = createLogger('reports/vat-declaration')

// Calendar period bounds are shared with periodisk sammanställning; re-exported
// because callers have always imported them from here.
export { calculatePeriodDates }
// The kontoplan half of revenueAccountsWithoutRuta, kept where the account
// classification is so the import wizard can read it without this module.
export { revenueAccountNeedsVatCode }

/**
 * Calculate VAT declaration (Momsdeklaration) for a given period.
 *
 * Reads directly from the general ledger: sums posted journal entry lines
 * on 26xx (VAT) and 3xxx (revenue) accounts for the period. This makes the
 * momsdeklaration a pure projection from the double-entry bookkeeping ledger.
 *
 * The accounting method (accrual vs cash) is already reflected in when
 * journal entries were created by the entry generators, so no separate
 * filtering logic is needed here.
 */

/**
 * Account-to-ruta mapping for the Swedish momsdeklaration (SKV 4700): the
 * declared rows of VAT_ACCOUNT_TABLE (lib/vat/moms-box-mapping.ts, where the
 * accounts and their rutor are listed and explained), keyed by ruta field.
 *
 * Pure ledger projection: every Ruta on the SKV 4700 form maps to one or more
 * BAS account balances aggregated over the period. Reverse-charge purchase
 * bases are read from the cost account the journal entry posted to (debit
 * balance), not from supplier classification. The company's OWN class 3
 * accounts marked with a moms-sats join ruta 05 on top of this fixed list: see
 * fetchDynamicRuta05Accounts (#1261).
 */
export const ACCOUNT_RUTA: Readonly<Record<string, { box: keyof VatDeclarationRutor; side: 'credit' | 'debit' }>> =
  Object.fromEntries(
    Object.entries(VAT_ACCOUNT_TABLE)
      .filter(([, row]) => row.declared !== false)
      .map(([account, row]) => [account, { box: `ruta${row.box}` as keyof VatDeclarationRutor, side: row.side }]),
  )

/**
 * The fixed BAS accounts that define a momsdeklaration line, and with it the
 * settlement SHAPE detector passed as `p_ruta_accounts` to both
 * get_vat_declaration_totals and get_vat_ruta_source_lines. Exported so the
 * ruta drill-down route detects shape from the same list the figure does; a
 * second copy is what let the two disagree.
 */
export const VAT_ACCOUNTS = Object.keys(ACCOUNT_RUTA)

/**
 * 26xx output VAT accounts feeding rutor 10/11/12, 30/31/32 and 60/61/62.
 * Derived from ACCOUNT_RUTA so the KPI vatLiability widget reads the same
 * accounts as the momsdeklaration.
 */
export const VAT_OUTPUT_ACCOUNTS = Object.entries(ACCOUNT_RUTA)
  .filter(([account, mapping]) => account.startsWith('26') && mapping.side === 'credit')
  .map(([account]) => account)

/** Input VAT accounts feeding ruta 48 (2640-2649 series). */
export const VAT_INPUT_ACCOUNTS = Object.entries(ACCOUNT_RUTA)
  .filter(([, mapping]) => mapping.box === 'ruta48')
  .map(([account]) => account)

/**
 * The reverse-charge INPUT VAT accounts the momsdeklaration completeness check
 * compares rutor 30-32 against: 2645 (beräknad ingående moms på förvärv från
 * utlandet, EU and non-EU) and 2647 (ingående moms, omvänd betalningsskyldighet
 * i Sverige). The other five ruta 48 accounts are not reverse charge and stay
 * out, 2649 (blandad verksamhet) above all: counting it would reintroduce the
 * aggregation the sharpened check exists to remove.
 *
 * Mirrors RC_INPUT_ACCOUNTS in ./vat-declaration-checks, which keeps its copy
 * private. The two lists are pinned together behaviourally in
 * __tests__/vat-declaration.test.ts: it feeds the projected pair and a full
 * totals map carrying a balance on every OTHER ruta 48 account to
 * runVatDeclarationChecks and asserts identical findings, so widening the list
 * on one side without the other fails there.
 */
export const RC_INPUT_VAT_ACCOUNTS = ['2645', '2647'] as const

/**
 * Resolve the start/end dates for a VAT period.
 *
 * Monthly and quarterly VAT periods are always calendar months/quarters
 * (kalendermånad / kalenderkvartal per SFL 26 kap), so they use the plain
 * calendar calculation.
 *
 * Annual VAT (helårsmoms), however, is reported per *räkenskapsår* (the
 * beskattningsår), not per calendar year (SFL 26 kap 10-11 §§). A räkenskapsår
 * can be extended or shortened (up to 18 months for a first/changed year per
 * BFL 3 kap 3 §), so a calendar Jan-Dec span would silently drop part of an
 * extended year (e.g. a first year 2025-07-03 → 2026-12-31). When the caller
 * supplies the fiscal period we therefore use its actual bounds, and otherwise
 * the recorded räkenskapsår that ends in `year`, the year that names the
 * period (the deadline calendar's recorded years, fiscalYearsEndingIn).
 *
 * When the company has recorded räkenskapsår and none ends in `year`, there is
 * no helårsmoms period `year`, and this refuses (VAT_REPORT_FISCAL_YEAR_NOT_FOUND,
 * naming the years that exist) instead of computing January to December: an
 * extended first year starting mid-year once got a period over the calendar
 * year it started in, which the next year's declaration then counted again.
 * Only a company with no räkenskapsår recorded at all still gets the calendar
 * year: it has no verifikat (each one belongs to a fiscal period), so the
 * figures are zero whatever the range.
 *
 * A helårsmoms period starts later than its räkenskapsår when Skatteverket's
 * decisions show the year was declared in shorter periods up to a switch
 * (placeYearByDecisions below): every reader of the period, the declaration
 * and the momsredovisning first, then gets the same months.
 *
 * `source` names the branch that answered, so a caller that puts the range on
 * the wire can tell a resolved räkenskapsår from that calendar year.
 */
export type VatPeriodSource = 'fiscal_period' | 'calendar' | 'calendar_fallback'

/** A VAT period's dates, which branch produced them, and for helårsmoms how decisions placed them. */
export interface ResolvedVatPeriod {
  start: string
  end: string
  source: VatPeriodSource
  /** Set when Skatteverket decided an earlier period of the räkenskapsår on its own (HelarsmomsDecisions). */
  helarsmomsDecisions?: HelarsmomsDecisions
}

/** The refusal for a helårsmoms year no recorded räkenskapsår ends in. */
function noFiscalYearEndsIn(
  year: number,
  recorded: readonly { period_start: string; period_end: string }[],
): Error {
  const named = recorded
    .map((fy) => `${fy.period_start}..${fy.period_end} (year ${fy.period_end.slice(0, 4)})`)
    .join(', ')
  return codedRefusal(
    'VAT_REPORT_FISCAL_YEAR_NOT_FOUND',
    `No räkenskapsår ends in ${year}, so there is no helårsmoms period ${year}: helårsmoms is declared per ` +
      `räkenskapsår (SFL 26 kap. 10-11 §§) and named by the year it ends. The company's räkenskapsår: ${named}.`,
    {
      description:
        'Pass year = the year one of the company\'s räkenskapsår ends (period_type yearly, period 1). ' +
        'gnubok_list_fiscal_periods lists them.',
      tool: 'gnubok_list_fiscal_periods',
    },
  )
}

export async function resolvePeriodDates(
  supabase: SupabaseClient,
  companyId: string,
  periodType: VatPeriodType,
  year: number,
  period: number,
  fiscalPeriodId?: string
): Promise<ResolvedVatPeriod> {
  if (periodType === 'yearly') {
    if (fiscalPeriodId) {
      const periodRead = await supabase
        .from('fiscal_periods')
        .select('period_start, period_end')
        .eq('id', fiscalPeriodId)
        .eq('company_id', companyId)
        .maybeSingle()
      const fp = fiscalPeriodOrNull(periodRead)
      if (fp?.period_start && fp?.period_end) {
        return placeYearByDecisions(supabase, companyId, fp)
      }
    }
    // No fiscal period given (or not one of the company's): the räkenskapsår
    // ending in `year`, never an assumed calendar FY. Helårsmoms is filed per
    // räkenskapsår (SFL 26 kap 10-11 §§), so for a broken or extended year the
    // calendar-year assumption would put both the redovisningsperiod and the
    // figures on the wrong period. For calendar-FY companies this is Jan-Dec
    // of `year`. The year the picker names (fiscalPeriodForVatYear); one that
    // has not started only when nothing else ends in `year`.
    const { data: years, error: yearsError } = await supabase
      .from('fiscal_periods')
      .select('period_start, period_end')
      .eq('company_id', companyId)
      .order('period_start', { ascending: true })
    if (yearsError) throw new Error(`fiscal_periods read failed: ${yearsError.message}`, { cause: dbError(yearsError, null) })
    const recorded = (years ?? []) as { period_start: string; period_end: string }[]
    const candidates = recorded
      .filter((fy) => fy.period_end?.startsWith(`${year}-`))
      .sort((a, b) => (a.period_end < b.period_end ? 1 : a.period_end > b.period_end ? -1 : 0))
    const fp = fiscalPeriodForVatYear(candidates, year, todayIsoStockholm()) ?? candidates[0]
    if (fp?.period_start && fp?.period_end) {
      return placeYearByDecisions(supabase, companyId, fp)
    }
    if (recorded.length > 0) throw noFiscalYearEndsIn(year, recorded)
  }
  return {
    ...calculatePeriodDates(periodType, year, period),
    // Monthly and quarterly ARE calendar periods by law; only the yearly
    // branch landing here means the company has no räkenskapsår recorded.
    source: periodType === 'yearly' ? 'calendar_fallback' : 'calendar',
  }
}

/**
 * A helårsmoms period over its räkenskapsår, or over the months after the
 * last period Skatteverket decided on its own inside it.
 *
 * A change of redovisningsperiod to a beskattningsår applies after the end of
 * the beskattningsår in which Skatteverket was told (SFL 26 kap. 16 §), so a
 * company that moves from kvartalsmoms to helårsmoms declares that
 * räkenskapsår in quarters and the period ending with it covers only the
 * months after the last one. The books cannot tell that year from a
 * helårsmoms year; the decisions the Skatteverket connection stored can
 * (lib/reports/vat-skatteverket-decisions.ts). Over the whole räkenskapsår the
 * period counted the quarters already declared a second time.
 *
 * The period starts after the last separately decided period only when
 * Skatteverket's decision for the period ending with the räkenskapsår equals
 * the books' net as filed for the months after it: that amount is what shows
 * the decision covered those months and not the year. Otherwise, or with no
 * such decision stored, the period stays the whole räkenskapsår and
 * `helarsmomsDecisions` says why, for the Moms page and the agent report. A
 * year without a separately decided period is untouched.
 */
async function placeYearByDecisions(
  supabase: SupabaseClient,
  companyId: string,
  year: { period_start: string; period_end: string },
): Promise<ResolvedVatPeriod> {
  const whole: ResolvedVatPeriod = { start: year.period_start, end: year.period_end, source: 'fiscal_period' }
  const decisions = await readVatDecisions(
    supabase, companyId, redovisningsperiodOf(year.period_start), redovisningsperiodOf(year.period_end),
  )
  const placed = yearAfterDecidedPeriods(year, decisions)
  if (!placed) return whole
  let remainderNet: number | null = null
  if (placed.yearEndDecidedNet !== null) {
    const ledger = await loadVatDeclarationLedger(supabase, companyId, placed.remainderStart, year.period_end)
    remainderNet = buildFiledAmounts(ledger.rutor).net
  }
  const applied = remainderNet !== null && remainderNet === placed.yearEndDecidedNet
  return {
    ...whole,
    start: applied ? placed.remainderStart : year.period_start,
    helarsmomsDecisions: { applied, fiscalYearStart: year.period_start, ...placed, remainderNet },
  }
}

/**
 * Accounts a momsredovisning settles the period's net against: 2650
 * (Redovisningskonto för moms, att betala) and 1650 (Momsfordran, att återfå).
 * Mirrors VAT_SETTLEMENT_ACCOUNT/VAT_REFUND_ACCOUNT in vat-settlement.ts,
 * which imports from this module and therefore cannot be imported here.
 */
export const VAT_SETTLEMENT_NET_ACCOUNTS = ['2650', '1650']

/**
 * BAS 26xx, the moms accounts: what the SQL's tax-account shape reads as VAT
 * (vat_account_pattern '26%' in get_vat_declaration_totals). A momsredovisning
 * clears these; 2650 among them is the net it settles to.
 */
export function isMomsAccount(account: string): boolean {
  return account.startsWith('26')
}

/**
 * How a verifikat kept out of the rutor was recognised as a momsredovisning,
 * as the MCP VAT report labels it:
 *   - `tagged`: source_type 'vat_settlement';
 *   - `net_account_shape`: a declaration account AND a 2650/1650 line, not
 *     a sale or a purchase with a same-side 2650/1650 line;
 *   - `tax_account_shape`: a pure 26xx / skattekonto (/ 3740) verifikat;
 *   - `moms_clearing_shape`: a pure 26xx (/ 3740) verifikat that clears
 *     output VAT in debit against input VAT in credit, a momsredovisning
 *     that nets to zero (a storno the other way round).
 * The classification itself is get_vat_declaration_totals' (migration
 * 20260920182259, shapes in vat_declaration_special_entries, newest in
 * 20261223102500); no TypeScript copy decides a posted verifikat. The one
 * restatement, momsredovisningShapeOfLines in lib/vat/voucher-vat-impact.ts, answers
 * for a voucher not posted yet (the staged create_voucher preview, crm#1447):
 * a change to the shapes in SQL changes it too.
 */
export type MomsredovisningDetection = 'tagged' | 'net_account_shape' | 'tax_account_shape' | 'moms_clearing_shape'

/** A momsredovisning entry detected by shape rather than source_type. */
export interface VatSettlementShapedEntry {
  id: string
  status: string
  entry_date: string
  source_type: string | null
  voucher_series: string | null
  voucher_number: number | null
}

export interface VatAccountTotals {
  totals: Map<string, { debit: number; credit: number }>
  /**
   * Untagged momsredovisning entries found in the period, by either shape
   * (manual vouchers, SIE-imported settlements, stornos of a settlement, VAT
   * moved straight against the skattekonto). Already excluded from `totals`;
   * surfaced so the settlement proposal can warn and gate.
   */
  settlementShapedEntries: VatSettlementShapedEntry[]
  /**
   * Posted/reversed entry counts per source_type for the whole period,
   * INCLUDING tagged vat_settlement entries (they never match the
   * invoice/transaction buckets, and the metadata scan always counted them).
   * Comes back in the same RPC round trip so the declaration metadata no
   * longer needs its own paginated entry scan.
   */
  sourceTypeCounts: Record<string, number>
  /**
   * The opening balances this period's declaration counts (crm#1333): an IB
   * dated inside the period with nothing of the period before it in the
   * books. The SQL decides; the momsredovisning matcher reads it
   * (carriedIntoPeriod). Empty when the deployed function predates the key.
   */
  countedOpeningBalances: CountedOpeningBalance[]
}

/** An opening balance a period's declaration counts. */
export interface CountedOpeningBalance {
  id: string
  status: string
  entry_date: string
}

/** Wire shape of the get_vat_declaration_totals RPC jsonb payload. */
interface VatTotalsRpcPayload {
  totals: Array<{ account_number: string; debit: number; credit: number }>
  settlement_shaped_entries: VatSettlementShapedEntry[]
  source_type_counts: Record<string, number>
  counted_opening_balances?: CountedOpeningBalance[]
}

/**
 * Fetch and aggregate debit/credit totals per VAT-relevant account
 * (ACCOUNT_RUTA) for a period. Shared by the declaration calculation, the
 * settlement proposal (lib/reports/vat-settlement.ts) and the MCP VAT report
 * and close check, so none of them can disagree on which ledger lines count.
 * Never re-derive this from a journal scan: a second definition is how the
 * MCP report came to count the bokslutsverifikat (crm#1139).
 *
 * The period's posted closing entry (fiscal_periods.closing_entry_id) is
 * excluded: it moves the class 3-8 balances to equity (2099/2010), which is no
 * sale or purchase, and counting it zeroes ruta 05 and rutor 20-24 once a year
 * is closed.
 *
 * Momsredovisning entries are excluded. They are bookkeeping about the
 * declaration, not VAT-bearing business activity; including them would zero
 * out the rutor the moment the settlement is booked, turning the report, its
 * exports, and a later Skatteverket submission into an empty declaration
 * (#984). Intent is not recorded on manual and imported verifikat, so beyond
 * the tag it is inferred from shape. Four detection paths, all in the SQL:
 *
 *   - tagged: source_type 'vat_settlement' (the app's own settlement flow),
 *     filtered in the query;
 *   - net-account shape: an entry with at least one line on a declaration
 *     account (ACCOUNT_RUTA) and at least one on 2650/1650. This catches
 *     settlements booked before the tagged flow existed, manual vouchers,
 *     SIE-imported settlements, and storno reversals of a settlement
 *     (source_type 'storno', which would otherwise re-inflate the rutor after
 *     annullera). Deliberately broad on amounts: every arithmetic narrowing
 *     tried against production broke real settlements, so none is compared.
 *     One kind is left to the rutor: a sale or a purchase with a 2650/1650
 *     line next to it, read from the sides. No declaration-account line
 *     stands against a 2650/1650 line (a momsredovisning moves balances
 *     between them, one in debit and the other in credit) and a declaration
 *     line is a sales or purchase base outside 26xx. Only 26xx lines next to
 *     a same-side 2650/1650 line move VAT balances and keep the shape;
 *   - tax-account shape (#2805): an entry with a 26xx declaration account and
 *     a skattekonto line (1630), no 2650/1650 line,
 *     and NOTHING else but 26xx and 3740. VAT settled, refunded or reassessed
 *     straight against 1630 is a movement between a VAT account and the
 *     skattekonto, not a sale or a purchase. Purity is what keeps business
 *     verifikat in: 1630 D / 3980 K (a bidrag) and 5410 D / 2641 D / 1630 K
 *     still count.
 *   - moms clearing shape: no 2650/1650 or skattekonto line,
 *     nothing but 26xx and 3740, and an output VAT line in debit against an
 *     input VAT line in credit. A period whose output VAT equals its input
 *     VAT is settled without a 2650 amount, and the SIE import drops the zero
 *     2650 line the source system wrote. The direction keeps business
 *     verifikat in: reverse-charge or import VAT booked on its own (2645 D /
 *     2614 K) charges VAT and still counts. A storno is read the other way
 *     round, so the annulled pair stays out together.
 *
 * Opening balances (crm#1333). For a company that keeps books, VAT belongs
 * to the period in which it is booked or should have been booked under god
 * redovisningssed (ML 2023:200 7 kap. 14 § output, 31 § input; SFL 26 kap.
 * 5 § 2 st., 10-11 §§). An IB dated on the period's first day carries only
 * earlier periods, so it never counts. One dated inside the period counts
 * only when the books hold no other verifikat of the period before it (a
 * migration mid-period: the IB is the only carrier of those days' VAT); with
 * them in the books (the year-end roll-forward into a räkenskapsår starting
 * mid-period, an import that brought them) it would count them twice. A
 * storno or rättelse follows the IB at the root of its reverses_id /
 * correction_of_id chain, and a counted chain stays out of the shapes, so a
 * corrected IB nets to nothing instead of its storno passing for a
 * momsredovisning.
 *
 * The shapes cannot tell a settlement from a business verifikat with a
 * declaration-account line against 2650 (a supplier invoice with input VAT
 * booked against 2650, say), or from a purchase whose only declaration line
 * is 26xx next to a same-side 2650/1650 line. No rule separates that tail; it
 * has the explicit per-entry override (vat_momsredovisning_marks).
 *
 * Periodiseringar on customer invoices (crm#1919): the totals of a revenue
 * account hold the sale an invoice deferred to 29xx or accrued on 17xx on
 * the invoice's date, and the months of its schedules net to nothing. See
 * fetchInvoiceDeferralShares.
 */
export async function fetchVatAccountTotals(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
  dynamicRuta05Accounts: string[] = []
): Promise<VatAccountTotals> {
  // Aggregation, settlement-shape detection, and source_type counts all
  // happen in one SQL pass (get_vat_declaration_totals). The previous
  // implementation paged every entry + line for the period through PostgREST
  // and reduced in JS: dozens of round trips for a busy quarter. The account
  // lists are parameters so ACCOUNT_RUTA stays the single source of truth.
  //
  // The company's own ruta 05 accounts join p_accounts (they must be summed)
  // but deliberately NOT p_ruta_accounts. That second list is the settlement
  // SHAPE detector: an entry with a line on it plus a line on 2650/1650 (or,
  // for its 26xx members, a pure movement against the skattekonto) is
  // classified a momsredovisning and dropped from the totals entirely. A
  // voucher booked 3013 D / 2650 K (a company moving moms straight off its
  // revenue account) would then vanish from its own declaration. The fixed
  // ACCOUNT_RUTA list is what defines settlement shape; user accounts widen
  // what is measured, never what counts as a momsredovisning.
  const { data, error } = await supabase.rpc('get_vat_declaration_totals', {
    p_company_id: companyId,
    p_start: start,
    p_end: end,
    p_accounts: [...VAT_ACCOUNTS, ...VAT_SETTLEMENT_NET_ACCOUNTS, ...dynamicRuta05Accounts],
    p_ruta_accounts: VAT_ACCOUNTS,
    p_net_accounts: VAT_SETTLEMENT_NET_ACCOUNTS,
  })
  if (error) {
    throw new Error(`get_vat_declaration_totals failed: ${error.message}`, { cause: dbError(error, null) })
  }

  const payload = (data ?? {}) as Partial<VatTotalsRpcPayload>
  const totals = new Map<string, { debit: number; credit: number }>()
  for (const row of payload.totals ?? []) {
    totals.set(row.account_number, {
      debit: Number(row.debit) || 0,
      credit: Number(row.credit) || 0,
    })
  }

  return {
    totals,
    settlementShapedEntries: payload.settlement_shaped_entries ?? [],
    sourceTypeCounts: payload.source_type_counts ?? {},
    countedOpeningBalances: payload.counted_opening_balances ?? [],
  }
}

/** Why vat_declaration_special_entries leaves a verifikat out of the rutor. Its one other reason, counted_opening_balance, is in them. */
export const VAT_LEFT_OUT_REASONS: ReadonlySet<string> = new Set([
  'kontantmetod_cutoff',
  'carried_opening_balance',
  'momsredovisning_shape',
])

/** The verifikat of the period the totals treat specially, asked of the function get_vat_declaration_totals reads itself. */
export async function fetchVatSpecialEntries(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
): Promise<Array<{ journal_entry_id: string; reason: string }>> {
  return fetchAllRows<{ journal_entry_id: string; reason: string }>(({ from, to }) =>
    supabase.rpc('vat_declaration_special_entries', {
      p_company_id: companyId,
      p_start: start,
      p_end: end,
      p_net_shape_ruta_accounts: VAT_ACCOUNTS,
      p_net_shape_net_accounts: VAT_SETTLEMENT_NET_ACCOUNTS,
      p_ruta_accounts: VAT_ACCOUNTS,
      p_net_accounts: VAT_SETTLEMENT_NET_ACCOUNTS,
    }).order('journal_entry_id', { ascending: true }).order('reason', { ascending: true }).range(from, to),
  )
}

/**
 * Per verifikat, the revenue accounts its interim lines read as, and at which
 * part: `share` of its 29xx lines, `accrued_share` of its 17xx lines (none
 * when absent: a database before 20261122200000 answers 29xx parts only).
 */
export type InvoiceDeferralShares = ReadonlyMap<
  string,
  ReadonlyArray<{ target_account: string; share: number; accrued_share?: number }>
>

/**
 * Which verifikat's interim lines the momsdeklaration reads as a sale, and on
 * which revenue account (crm#1919). A periodiserad invoice line credits an
 * interim account instead of its revenue account, with its whole moms on
 * 26xx the same day: 29xx for a förutbetald intäkt, which the schedule
 * releases to the revenue account in the months after, and 17xx for an
 * upplupen intäkt, whose months before the invoice credited the revenue
 * account already; neither month carries moms. The beskattningsunderlag is
 * the ersättning (ML 2023:200 8 kap. 2 §) and ruta 05 is the underlag of the
 * moms in rutorna 10 to 12, so the sale is reported in the period that
 * carries its moms: the invoice's (7 kap. 14 §, the invoice date under
 * faktureringsmetoden).
 *
 * The SQL decides (vat_invoice_deferral_shares, migrations 20261122140000
 * and 20261122200000), for a periodisering whose line carries Swedish moms:
 * every interim line of the invoice's verifikat and its kreditfaktura (at the
 * invoice's parts), of each month of its schedules (whole, on its schedule's
 * revenue account), of the months of a manual periodisering spread out of
 * what a rättelse added to the invoice's lines of the plan's interim class
 * (up to that part) and of every storno and rättelse down from any of them
 * is read as the sale, with its own sign. So a month (Dr 29xx or 17xx / Cr
 * the revenue account) nets to nothing, and a rättelse that moves the
 * periodisering to another account of its class still reads it. The parts
 * are per interim class, each taken of what the invoice booked on that
 * class, so a rättelse of one row of an invoice that both defers and accrues
 * moves only that row's sale; a month's part reads its lines of both.
 * The figure and the drill-down apply it in SQL; a fold over one verifikat's
 * own lines (the changes to a filed period) reads it here and applies it with
 * readDeferredSaleLines.
 *
 * A database that has not run the migration yet (the deploy window) has no
 * such function: no verifikat reads that way there, so the answer is empty.
 * One that has run 20261122140000 only answers no accrued_share: its 17xx
 * lines read as they always did.
 */
export async function fetchInvoiceDeferralShares(
  supabase: SupabaseClient,
  companyId: string,
): Promise<InvoiceDeferralShares> {
  type ShareRow = {
    journal_entry_id: string
    target_account: string
    share: number | string
    accrued_share?: number | string | null
  }
  let rows: ShareRow[]
  try {
    // Paged in a total order: the answer covers the company's whole history,
    // and PostgREST cuts an unpaged one at 1000 rows.
    rows = await fetchAllRows<ShareRow>(({ from, to }) =>
      supabase
        .rpc('vat_invoice_deferral_shares', { p_company_id: companyId })
        .order('journal_entry_id')
        .order('target_account')
        .range(from, to),
    )
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (code === 'PGRST202' || code === '42883') {
      log.warn('vat_invoice_deferral_shares is not deployed yet: no deferred sale is read', { companyId })
      return new Map()
    }
    throw new Error(`vat_invoice_deferral_shares failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  }
  const shares = new Map<string, Array<{ target_account: string; share: number; accrued_share: number }>>()
  for (const row of rows) {
    const ofEntry = shares.get(row.journal_entry_id) ?? []
    ofEntry.push({
      target_account: row.target_account,
      share: Number(row.share),
      accrued_share: Number(row.accrued_share ?? 0),
    })
    shares.set(row.journal_entry_id, ofEntry)
  }
  return shares
}

/**
 * One verifikat's lines as the momsdeklaration reads them: on a verifikat the
 * SQL reads as booking a deferred or accrued sale (fetchInvoiceDeferralShares),
 * every interim line (isInterimBalanceAccount: the SQL's ^(17|29)[0-9]{2}$)
 * adds that sale on each revenue account at the part of its class, `share`
 * for a 29xx line and `accrued_share` for a 17xx line, rounded to öre per
 * line and part as the SQL's round(amount * share, 2) rounds it
 * (multiplyOre). The interim line itself stays; it reaches no ruta.
 */
export function readDeferredSaleLines(
  entryId: string,
  lines: ReadonlyArray<{ account_number: string; debit_amount: number; credit_amount: number }>,
  shares: InvoiceDeferralShares,
): Array<{ account_number: string; debit_amount: number; credit_amount: number }> {
  const read = [...lines]
  const ofEntry = shares.get(entryId)
  if (!ofEntry) return read
  for (const line of lines) {
    if (!isInterimBalanceAccount(line.account_number)) continue
    const accrued = line.account_number.startsWith('17')
    for (const part of ofEntry) {
      const share = accrued ? (part.accrued_share ?? 0) : part.share
      if (share === 0) continue
      read.push({
        account_number: part.target_account,
        debit_amount: multiplyOre(Number(line.debit_amount) || 0, share),
        credit_amount: multiplyOre(Number(line.credit_amount) || 0, share),
      })
    }
  }
  return read
}

/**
 * The rutor ruta 49 nets (FK009): summaMoms = (10 + 11 + 12 + 30 + 31 + 32 +
 * 60 + 61 + 62) - 48, as box and sign. rutorFromTotals spells the same sum
 * out; a breakdown of ruta 49 by account (the vat_payable measure,
 * lib/measures) reads it from here, and a test there pins the two together.
 */
export const RUTA_49_TERMS: ReadonlyArray<{ box: keyof VatDeclarationRutor; sign: 1 | -1 }> = [
  { box: 'ruta10', sign: 1 },
  { box: 'ruta11', sign: 1 },
  { box: 'ruta12', sign: 1 },
  { box: 'ruta30', sign: 1 },
  { box: 'ruta31', sign: 1 },
  { box: 'ruta32', sign: 1 },
  { box: 'ruta60', sign: 1 },
  { box: 'ruta61', sign: 1 },
  { box: 'ruta62', sign: 1 },
  { box: 'ruta48', sign: -1 },
]

/** One account's balance as it lands in one ruta, unrounded. */
export interface VatRutaContribution {
  account_number: string
  box: keyof VatDeclarationRutor
  side: 'credit' | 'debit'
  /** The account's balance on its ruta's side: credit - debit for 'credit'. */
  amount: number
}

type DynamicRutaAccounts =
  | (Pick<DynamicVatAccounts, 'mappingByAccount' | 'explicitAccounts'> & Partial<Pick<DynamicVatAccounts, 'rateByAccount' | 'staticRateByAccount'>>)
  | string[]

/**
 * What each account adds to its ruta, in the order rutorFromTotals adds it:
 * the fixed BAS map (ACCOUNT_RUTA) first, minus the accounts the company
 * classified itself, then the company's own classification. rutorFromTotals
 * is a fold over this list, so a breakdown read from it cannot disagree with
 * the filed rutor.
 */
export function vatRutaContributions(
  totals: Map<string, { debit: number; credit: number }>,
  dynamicVatAccounts?: DynamicRutaAccounts,
): VatRutaContribution[] {
  const dynamic = Array.isArray(dynamicVatAccounts)
    ? {
        mappingByAccount: new Map(dynamicVatAccounts.map((account) => [
          account, { box: 'ruta05' as const, side: 'credit' as const },
        ])),
        explicitAccounts: new Set<string>(),
      }
    : dynamicVatAccounts
  const contributions: VatRutaContribution[] = []

  for (const [account, mapping] of Object.entries(ACCOUNT_RUTA)) {
    if (dynamic?.explicitAccounts.has(account)) continue
    const t = totals.get(account)
    if (!t) continue
    const balance = mapping.side === 'credit'
      ? t.credit - t.debit
      : t.debit - t.credit
    contributions.push({ account_number: account, box: mapping.box, side: mapping.side, amount: balance })
  }

  for (const [account, mapping] of dynamic?.mappingByAccount ?? []) {
    const t = totals.get(account)
    if (!t) continue
    const balance = mapping.side === 'credit' ? t.credit - t.debit : t.debit - t.credit
    contributions.push({ account_number: account, box: mapping.box, side: mapping.side, amount: balance })
  }

  return contributions
}

/**
 * Map aggregated per-account totals to the momsdeklaration boxes, including
 * the recomputed ruta 49 net (FK009). Pure projection over ACCOUNT_RUTA plus
 * the company's own ruta 05 accounts (fetchDynamicRuta05Accounts), folded
 * over vatRutaContributions.
 *
 * `dynamicRuta05Accounts` is optional so callers that only need the 26xx boxes
 * keep working untouched: ruta 05 is a beskattningsunderlag, not moms, so it
 * never reaches ruta 49 and the settlement proposal nets the same either way.
 */
export function rutorFromTotals(
  totals: Map<string, { debit: number; credit: number }>,
  dynamicVatAccounts?: DynamicRutaAccounts,
): VatDeclarationRutor {
  const rutor: VatDeclarationRutor = {
    ruta05: 0, ruta06: 0, ruta07: 0, ruta08: 0,
    ruta10: 0, ruta11: 0, ruta12: 0,
    ruta20: 0, ruta21: 0, ruta22: 0, ruta23: 0, ruta24: 0,
    ruta30: 0, ruta31: 0, ruta32: 0,
    ruta35: 0, ruta36: 0, ruta37: 0, ruta38: 0,
    ruta39: 0, ruta40: 0, ruta41: 0, ruta42: 0,
    ruta48: 0, ruta49: 0,
    ruta50: 0, ruta60: 0, ruta61: 0, ruta62: 0,
  }

  for (const contribution of vatRutaContributions(totals, dynamicVatAccounts)) {
    rutor[contribution.box] = roundOre(rutor[contribution.box] + contribution.amount)
  }

  // FK009: summaMoms = (10 + 11 + 12 + 30 + 31 + 32 + 60 + 61 + 62) - 48
  rutor.ruta49 = roundOre(
    rutor.ruta10 + rutor.ruta11 + rutor.ruta12 +
    rutor.ruta30 + rutor.ruta31 + rutor.ruta32 +
    rutor.ruta60 + rutor.ruta61 + rutor.ruta62 -
    rutor.ruta48
  )

  return rutor
}

/** The momsdeklaration of a period as the ledger gives it, before any presentation. */
export interface VatDeclarationLedger extends VatAccountTotals {
  dynamicVatAccounts: DynamicVatAccounts
  rutor: VatDeclarationRutor
}

/**
 * The one definition of a period's rutor: the company's own account
 * classification (momskod on class 3-6 accounts, momsruta on 26xx accounts),
 * the ledger totals measured over those accounts and the fixed BAS map, and
 * rutorFromTotals over both. The declaration and the settlement proposal both
 * read it, so the net the settlement books is the net the declaration files.
 * The settlement once called rutorFromTotals without the company's accounts:
 * a 26xx account with its own momsruta then landed in its BAS ruta (or, for a
 * number BAS does not know, in none), and the whole-krona net moved.
 */
export async function loadVatDeclarationLedger(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
): Promise<VatDeclarationLedger> {
  // Which of the company's OWN class 3 accounts count as momspliktig
  // försäljning. Resolved from their "Standard moms" rather than a fixed BAS
  // list, because Accounted seeds no varugrupp accounts: every 3011/3013-style
  // konto is user-added and would otherwise never be fetched at all (#1261).
  const dynamicVatAccounts = await fetchDynamicVatAccounts(supabase, companyId)

  // The unconfigured class 3 accounts and moms accounts ride along so the
  // declaration can name the ones with a balance (revenueAccountsWithoutRuta,
  // vatAccountsWithoutRuta). They join p_accounts only, which measures:
  // rutorFromTotals never sums them, and the settlement shapes read only the
  // ruta and net lists (a 26xx line is never an "other" line), so no filed
  // figure moves.
  const ledger = await fetchVatAccountTotals(
    supabase, companyId, start, end,
    [
      ...dynamicVatAccounts.accounts,
      ...dynamicVatAccounts.unconfiguredRevenueAccounts.keys(),
      ...dynamicVatAccounts.unconfiguredVatAccounts.keys(),
    ],
  )

  return { ...ledger, dynamicVatAccounts, rutor: rutorFromTotals(ledger.totals, dynamicVatAccounts) }
}

/**
 * Every VAT account (26xx) a VAT ruta of this declaration reads: the fixed BAS
 * output accounts (rutor 10-12, 30-32, 60-62) and input accounts (ruta 48),
 * plus any 26xx account the company routed to a ruta itself (vat_box, e.g. a
 * Fortnox chart's 2617). These are the accounts a momsredovisning clears.
 */
export function vatClearingAccounts(
  dynamicVatAccounts: Pick<DynamicVatAccounts, 'mappingByAccount'>,
): string[] {
  const accounts = new Set([...VAT_OUTPUT_ACCOUNTS, ...VAT_INPUT_ACCOUNTS])
  for (const account of dynamicVatAccounts.mappingByAccount.keys()) {
    if (account.startsWith('26')) accounts.add(account)
  }
  return [...accounts].sort()
}

/**
 * Project the reverse-charge input pair (2645/2647) out of a full totals map,
 * for `VatDeclaration.rcInputAccountTotals`.
 *
 * Both keys are always present, zeros included, so the wire shape is stable and
 * an absent field keeps meaning "this producer does not carry the pair" rather
 * than "no reverse charge in the period".
 */
function rcInputTotals(
  totals: Map<string, { debit: number; credit: number }>
): Record<string, { debit: number; credit: number }> {
  const pair: Record<string, { debit: number; credit: number }> = {}
  for (const account of RC_INPUT_VAT_ACCOUNTS) {
    const t = totals.get(account)
    pair[account] = { debit: roundOre(t?.debit ?? 0), credit: roundOre(t?.credit ?? 0) }
  }
  return pair
}

/** BAS 2616/2626/2636, utgående moms VMB 25/12/6 %, and the rate key of the ruta each one files in. */
const VMB_OUTPUT_VAT_RATE_BY_BOX: Readonly<Partial<Record<keyof VatDeclarationRutor, 'r25' | 'r12' | 'r6'>>> = {
  ruta10: 'r25', ruta11: 'r12', ruta12: 'r6',
}
const VMB_OUTPUT_VAT_ACCOUNTS: ReadonlySet<string> = new Set(['2616', '2626', '2636'])

/**
 * The period's VMB output VAT per momssats, for `VatDeclaration.vmbOutputVatByRate`:
 * what 2616/2626/2636 add to rutor 10-12, read through vatRutaContributions so
 * an account the company routed to another ruta (a momsruta of its own) is not
 * read as VMB moms.
 */
export function vmbOutputVatByRate(
  totals: Map<string, { debit: number; credit: number }>,
  dynamicVatAccounts?: DynamicRutaAccounts,
): { r25: number; r12: number; r6: number } {
  const byRate = { r25: 0, r12: 0, r6: 0 }
  for (const contribution of vatRutaContributions(totals, dynamicVatAccounts)) {
    if (!VMB_OUTPUT_VAT_ACCOUNTS.has(contribution.account_number)) continue
    const rate = VMB_OUTPUT_VAT_RATE_BY_BOX[contribution.box]
    if (rate) byRate[rate] = roundOre(byRate[rate] + contribution.amount)
  }
  return byRate
}

/**
 * Rebuild the per-account totals map `runVatDeclarationChecks` takes as its
 * optional second argument, from a declaration that may have arrived as JSON
 * over HTTP.
 *
 * Returns undefined when the pair is absent, which makes the check fall back to
 * its weaker ruta 48 comparison. That is deliberate: an empty map would read as
 * "0 kr beräknad ingående moms" and turn a correct declaration into a warning.
 */
export function rcInputTotalsFromDeclaration(
  declaration: Pick<VatDeclaration, 'rcInputAccountTotals'>
): VatCheckAccountTotals | undefined {
  const pair = declaration.rcInputAccountTotals
  return pair ? new Map(Object.entries(pair)) : undefined
}

/**
 * 3950 Återvunna, tidigare avskrivna kundfordringar. A recovery booked by
 * lib/customer-loss reaches ruta 05 through the customer-loss rule below (its
 * recorded base), so only that part of the account's balance is left out of
 * the REVENUE_ACCOUNT_WITHOUT_RUTA warning; 3950 booked any other way (by
 * hand, say) is warned about as before.
 */
const CUSTOMER_LOSS_RECOVERY_ACCOUNT = '3950'

/**
 * The kundförlust rule for rutorna 05 to 08 (build spec 4.2 G and H, ML 8 kap
 * 16 § and 7 kap 43 §).
 *
 * A konstaterad kundförlust reduces the beskattningsunderlag as well as the
 * output VAT, and a recovery reports both again. The voucher moves the VAT
 * on 26xx (rutorna 10 to 12) but books the net on 6351 and 3950, which no
 * class-3 sum sees. So the declaration reads the per-account bases the
 * decision recorded (invoice_write_offs.vat_by_rate[].base, checked against
 * the voucher by record_invoice_write_off), dated by the voucher: a
 * konstaterad row lowers the base, a recovery raises it, and the annulment a
 * storno leaves undoes either in the storno's period. Each base goes back to
 * the ruta its sale was declared in, read off the output VAT account: hyra
 * under frivillig skattskyldighet (2613/2623/2633) to ruta 08, vinstmarginal
 * (2616/2626/2636) to ruta 07, uttag (2612/2622/2632) to ruta 06, every
 * other sale to ruta 05. Rows without a VAT share (export, reverse charge,
 * exempt, or a never-booked kontantmetod invoice) carry no base and move
 * nothing.
 */
export interface CustomerLossVatAdjustment {
  ruta05: number
  ruta06: number
  ruta07: number
  ruta08: number
  /** The ruta 05 part per rate (the declaration's base25/12/6 breakdown). */
  base25: number
  base12: number
  base6: number
  /**
   * The net the recoveries put on 3950 in the period, less what the
   * annulment of a recovery took back: the part of 3950 this rule declares.
   */
  recoveredNet: number
}

/** The ruta of the sale behind an output VAT account (ruta 05 unless listed). */
const BASE_RUTA_OF_OUTPUT_VAT: Readonly<Record<string, 'ruta06' | 'ruta07' | 'ruta08'>> = {
  '2612': 'ruta06', '2622': 'ruta06', '2632': 'ruta06',
  '2616': 'ruta07', '2626': 'ruta07', '2636': 'ruta07',
  '2613': 'ruta08', '2623': 'ruta08', '2633': 'ruta08',
}

interface CustomerLossVatRow {
  kind: string
  vat_by_rate: Array<{ account?: string; rate: number; vat?: number; base: number }> | null
  /** On 3950 for a recovery (and copied onto its annulment). */
  net_amount?: number | string | null
  /** For an annulment: the kind of the decision it annuls. */
  reversed_kind?: string | null
}

export function customerLossVatAdjustment(rows: CustomerLossVatRow[]): CustomerLossVatAdjustment {
  const out: CustomerLossVatAdjustment = { ruta05: 0, ruta06: 0, ruta07: 0, ruta08: 0, base25: 0, base12: 0, base6: 0, recoveredNet: 0 }
  for (const row of rows) {
    const effective = row.kind === 'annulled' ? row.reversed_kind : row.kind
    const sign =
      effective === 'confirmed' ? -1 : effective === 'recovered' ? 1 : 0
    if (sign === 0) continue
    const direction = row.kind === 'annulled' ? -sign : sign
    if (effective === 'recovered') out.recoveredNet = roundOre(out.recoveredNet + direction * (Number(row.net_amount) || 0))
    for (const share of row.vat_by_rate ?? []) {
      const base = Number(share.base) || 0
      if (base === 0) continue
      const ruta = (share.account && BASE_RUTA_OF_OUTPUT_VAT[share.account]) || 'ruta05'
      out[ruta] = roundOre(out[ruta] + direction * base)
      if (ruta !== 'ruta05') continue
      const bucket = share.rate === 25 ? 'base25' : share.rate === 12 ? 'base12' : share.rate === 6 ? 'base6' : null
      if (bucket) out[bucket] = roundOre(out[bucket] + direction * base)
    }
  }
  return out
}

/** Adds a kundförlust adjustment to rutor projected from the ledger (05 to 08; 10 to 12 already moved with 26xx). */
export function applyCustomerLossVatAdjustment<T extends { ruta05: number; ruta06: number; ruta07: number; ruta08: number }>(
  rutor: T,
  adjustment: CustomerLossVatAdjustment,
): T {
  rutor.ruta05 = roundOre(rutor.ruta05 + adjustment.ruta05)
  rutor.ruta06 = roundOre(rutor.ruta06 + adjustment.ruta06)
  rutor.ruta07 = roundOre(rutor.ruta07 + adjustment.ruta07)
  rutor.ruta08 = roundOre(rutor.ruta08 + adjustment.ruta08)
  return rutor
}

/** The rutor of utgående moms on försäljning (10 to 12), and the breakdown base of each one's rate. */
const SALES_MOMS_BOXES = { ruta10: 'base25', ruta11: 'base12', ruta12: 'base6' } as const
/** The rutor of försäljning that carries no utgående moms of the seller's (35, 36 and 38 to 42). */
const MOMSLESS_SALES_BOXES: ReadonlySet<keyof VatDeclarationRutor> = new Set([
  'ruta35', 'ruta36', 'ruta38', 'ruta39', 'ruta40', 'ruta41', 'ruta42',
])

/** The momsbehandlingar an asset is sold with moms at, and the breakdown base of each. */
const ASSET_SALE_BASES = { standard_25: 'base25', reduced_12: 'base12', reduced_6: 'base6' } as const

/** An asset's sale with moms as the register recorded it: the price without moms, the moms, and its rate's base. */
export interface AssetSale {
  price: number
  moms: number
  base: (typeof ASSET_SALE_BASES)[keyof typeof ASSET_SALE_BASES]
}

/** Per verifikat of an asset's sale with moms, the sale as the register recorded it (fetchAssetSales). */
export type AssetSales = ReadonlyMap<string, AssetSale>

/**
 * Which verifikat the momsdeklaration reads an asset sale's underlag from.
 *
 * The avyttring books the moms of the whole price on 2611, but only the gain
 * or the loss on 397x/797x (övrig rörelseintäkt or -kostnad), so no account
 * holds the price the moms was charged on, and ruta 10 was declared without
 * its ruta 05. The underlag is the ersättning, all the seller gets for the
 * asset (ML 2023:200 8 kap. 2 and 3 §§), not the gain over its book value, and
 * Skatteverket puts it in ruta 05, in the period of its moms: "Du ska också
 * redovisa försäljning av inventarier som du haft rätt att dra av moms för"
 * and "Beloppen i fält 05-08 ska gälla samma redovisningsperiod som momsen i
 * fält 10-12" (Fylla i momsdeklarationen). A sale without moms (momsfri,
 * export, omvänd) has none to follow and is not read here.
 *
 * The verifikat are the avyttringar the asset register booked and every storno
 * and rättelse down from them, each in its own period. No other verifikat is
 * read, whatever accounts it is on: nothing in it says that it is about the
 * asset, and a guess from 397x/797x reads a momsfri sale, a periodiserad
 * invoice or a reopened bokslut as one. So a price also put on 3001 by a
 * verifikat of its own is declared twice; SALES_OUTPUT_VAT_SHORTFALL names it
 * (fetchAssetSalesBookedTwice).
 *
 * A fold over one verifikat's lines applies it with assetSaleUnderlag.
 */
export async function fetchAssetSales(supabase: SupabaseClient, companyId: string): Promise<AssetSales> {
  const sold = await fetchAllRows<{
    id: string
    disposal_journal_entry_id: string | null
    disposed_proceeds: number | string
    disposed_proceeds_vat: number | string
    disposed_vat_treatment: keyof typeof ASSET_SALE_BASES
  }>(({ from, to }) =>
    supabase
      .from('assets')
      .select('id, disposal_journal_entry_id, disposed_proceeds, disposed_proceeds_vat, disposed_vat_treatment')
      .eq('company_id', companyId)
      .in('disposed_vat_treatment', Object.keys(ASSET_SALE_BASES))
      .order('id', { ascending: true })
      .range(from, to),
  )
  const sales = new Map<string, AssetSale>()
  for (const asset of sold) {
    const moms = Number(asset.disposed_proceeds_vat)
    if (!asset.disposal_journal_entry_id || !(moms > 0)) continue
    sales.set(asset.disposal_journal_entry_id, {
      price: roundOre(Number(asset.disposed_proceeds) - moms),
      moms,
      base: ASSET_SALE_BASES[asset.disposed_vat_treatment],
    })
  }

  let parents = [...sales.keys()]
  while (parents.length > 0) {
    const found: string[] = []
    for (const ids of chunk(parents, 200)) {
      for (const link of ['reverses_id', 'correction_of_id'] as const) {
        const children = await fetchAllRows<{ id: string; reverses_id: string | null; correction_of_id: string | null }>(
          ({ from, to }) =>
            supabase
              .from('journal_entries')
              .select('id, reverses_id, correction_of_id')
              .eq('company_id', companyId)
              .in(link, ids)
              .order('id', { ascending: true })
              .range(from, to),
        )
        for (const child of children) {
          const sale = sales.get(child[link] as string)
          if (!sale || sales.has(child.id)) continue
          sales.set(child.id, sale)
          found.push(child.id)
        }
      }
    }
    parents = found
  }
  return sales
}

/**
 * What one verifikat's lines add to ruta 05 as the sale of an
 * anläggningstillgång (fetchAssetSales): the underlag its utgående moms
 * answers to, less what the lines put in ruta 05 through an account. The gain
 * on 3973 is there already when the company has given the account a momskod,
 * and so is a sale a rättelse wrote out on 3001: the price is declared once.
 * A storno's lines take it back with their own sign.
 *
 * Moms on an account of uttag, uthyrning or VMB is left out
 * (BASE_RUTA_OF_OUTPUT_VAT): its underlag is not ruta 05's. A verifikat that
 * books an underlag in ruta 06 or 08 is read with those two rutor and all its
 * moms but VMB's, since uttag and uthyrning are booked on 2611 as well. 0 for
 * any other verifikat, and for three that do not book such a sale: one without
 * its moms, whose lines are read as any others, so a price on 3001 without
 * moms still shows; one with a line on 2650/1650, whose moms the rutor leave
 * out (VAT_SETTLEMENT_NET_ACCOUNTS); and one whose gain the company's own momskod puts in a ruta of momsfri
 * försäljning, which the price in ruta 05 would declare a second time.
 */
export function assetSaleUnderlag(
  entryId: string,
  lines: AssetSaleLines,
  sales: AssetSales,
  dynamicVatAccounts?: DynamicRutaAccounts,
): number {
  const sale = sales.get(entryId)
  return sale ? readAssetSale(sale, lines, dynamicVatAccounts).underlag : 0
}

/**
 * Whether assetSaleUnderlag reads the verifikat's underlag whole, an advance
 * used in it included. It does not for one without moms of its own (the price
 * was paid in advance), whose lines are read as any others.
 */
export function isReadAsAssetSale(
  entryId: string,
  lines: AssetSaleLines,
  sales: AssetSales,
  dynamicVatAccounts?: DynamicRutaAccounts,
): boolean {
  const sale = sales.get(entryId)
  return sale !== undefined && readAssetSale(sale, lines, dynamicVatAccounts).bySale
}

type AssetSaleLines = ReadonlyArray<{ account_number: string; debit_amount: number | string | null; credit_amount: number | string | null }>

/** One verifikat's lines summed per account, as the ruta folds take them. */
function accountTotalsOf(lines: AssetSaleLines): Map<string, { debit: number; credit: number }> {
  const totals = new Map<string, { debit: number; credit: number }>()
  for (const line of lines) {
    const t = totals.get(line.account_number) ?? { debit: 0, credit: 0 }
    totals.set(line.account_number, {
      debit: roundOre(t.debit + (Number(line.debit_amount) || 0)),
      credit: roundOre(t.credit + (Number(line.credit_amount) || 0)),
    })
  }
  return totals
}

/** The BAS försäljningskonton that carry their momssats in the number, and breakdown.invoices' base of it. */
const SALES_ACCOUNT_BASES: ReadonlyArray<readonly [string, AssetSale['base']]> = [['3001', 'base25'], ['3002', 'base12'], ['3003', 'base6']]
const RATE_BUCKET: Readonly<Record<number, AssetSale['base']>> = { 0.25: 'base25', 0.12: 'base12', 0.06: 'base6' }

/** The breakdown base an account's revenue is in: BAS's own, or the momssats set on the konto. Null when neither says. */
function revenueRateBase(account: string, dynamicVatAccounts?: DynamicRutaAccounts): AssetSale['base'] | null {
  const dynamic = Array.isArray(dynamicVatAccounts) ? undefined : dynamicVatAccounts
  const bas = SALES_ACCOUNT_BASES.find(([number]) => number === account)
  if (bas && !dynamic?.explicitAccounts.has(account)) return bas[1]
  return RATE_BUCKET[dynamic?.rateByAccount?.get(account) ?? dynamic?.staticRateByAccount?.get(account) ?? 0] ?? null
}

/** Ruta 05 per momssats, as breakdown.invoices splits it. */
type RateBases = Record<AssetSale['base'], number>

/** assetSaleUnderlag, with its split per momssats: a rättelse can book another sats than the sale's, or two. */
function readAssetSale(
  sale: AssetSale,
  lines: AssetSaleLines,
  dynamicVatAccounts?: DynamicRutaAccounts,
): { bySale: boolean; underlag: number; inRuta05: number; bases: RateBases } {
  const none = { bySale: false, underlag: 0, inRuta05: 0, bases: { base25: 0, base12: 0, base6: 0 } }
  if (lines.some((line) => VAT_SETTLEMENT_NET_ACCOUNTS.includes(line.account_number))) return none
  const contributions = vatRutaContributions(accountTotalsOf(lines), dynamicVatAccounts)
  if (contributions.some(({ box, amount }) => MOMSLESS_SALES_BOXES.has(box) && amount !== 0)) return none
  const { moms, satser, read, readInRuta05, readByRate } = salesOfContributions(contributions, salesBasesOf(contributions), dynamicVatAccounts)
  // The recorded price to the öre when the moms is the sale's own; moms over
  // sats when a verifikat books another price or another sats.
  if (satser.length === 0) return none
  const ofSale = satser.length === 1 && SALES_MOMS_BOXES[satser[0]] === sale.base && Math.abs(moms[satser[0]]) === sale.moms
  const underlag = ofSale ? Math.sign(moms[satser[0]]) * sale.price : impliedSalesBase(moms)
  const total = roundOre(underlag - read)
  return { bySale: true, underlag: total, inRuta05: roundOre(total + readInRuta05), bases: splitPerRate(total, moms, readByRate) }
}

type SalesMoms = Record<keyof typeof SALES_MOMS_BOXES, number>

/** The rutor of `moms` that hold any, 10 to 12. */
function satserOf(moms: SalesMoms): Array<keyof SalesMoms> {
  return (Object.keys(moms) as Array<keyof SalesMoms>).filter((box) => moms[box] !== 0)
}

/** The rutor the underlag of a verifikat's moms can be in: ruta 05, with 06 and 08 when it books an underlag there. */
function salesBasesOf(contributions: readonly VatRutaContribution[]): ReadonlySet<string> {
  return contributions.some(({ box, amount }) => (box === 'ruta06' || box === 'ruta08') && amount !== 0)
    ? new Set(['ruta05', 'ruta06', 'ruta08'])
    : new Set(['ruta05'])
}

/** Of one verifikat, the utgående moms whose underlag belongs in `bases`, and what its accounts put in those rutor, per momssats where one is known. */
function salesOfContributions(
  contributions: readonly VatRutaContribution[],
  bases: ReadonlySet<string>,
  dynamicVatAccounts?: DynamicRutaAccounts,
): { moms: SalesMoms; satser: Array<keyof SalesMoms>; read: number; readInRuta05: number; readByRate: Map<AssetSale['base'], number> } {
  const moms: SalesMoms = { ruta10: 0, ruta11: 0, ruta12: 0 }
  let read = 0
  let readInRuta05 = 0
  const readByRate = new Map<AssetSale['base'], number>()
  for (const { box, account_number, amount } of contributions) {
    if (box in SALES_MOMS_BOXES && bases.has(BASE_RUTA_OF_OUTPUT_VAT[account_number] ?? 'ruta05')) {
      const momsBox = box as keyof SalesMoms
      moms[momsBox] = roundOre(moms[momsBox] + amount)
    }
    if (!bases.has(box)) continue
    read = roundOre(read + amount)
    if (box === 'ruta05') readInRuta05 = roundOre(readInRuta05 + amount)
    const rate = revenueRateBase(account_number, dynamicVatAccounts)
    if (rate) readByRate.set(rate, roundOre((readByRate.get(rate) ?? 0) + amount))
  }
  return { moms, satser: satserOf(moms), read, readInRuta05, readByRate }
}

/**
 * `total` of ruta 05 per momssats: each sats' own moms' share, less what the
 * accounts of that sats hold. The rest (the öre of a price, an account without
 * a known sats) goes to the booked sats it comes closest to settling, so the
 * split adds up to the total. Without moms the satser are the accounts' own,
 * and a total no account names a sats for is left out of the split.
 */
function splitPerRate(total: number, moms: SalesMoms, readByRate: ReadonlyMap<AssetSale['base'], number>): RateBases {
  const split: RateBases = { base25: 0, base12: 0, base6: 0 }
  const booked = satserOf(moms)
  for (const box of booked) split[SALES_MOMS_BOXES[box]] = roundOre(impliedSalesBase({ ruta10: 0, ruta11: 0, ruta12: 0, [box]: moms[box] }))
  for (const [rate, amount] of readByRate) split[rate] = roundOre(split[rate] - amount)
  const rates = booked.length > 0 ? booked.map((box) => SALES_MOMS_BOXES[box]) : [...readByRate.keys()]
  if (rates.length === 0) return split
  const rest = roundOre(total - split.base25 - split.base12 - split.base6)
  const main = rates.reduce((a, b) => (Math.abs(split[b] + rest) < Math.abs(split[a] + rest) ? b : a))
  split[main] = roundOre(split[main] + rest)
  return split
}

/** A verifikat of the period in an asset's sale with moms (fetchAssetSales), what it adds to ruta 05, and that per momssats. */
export interface AssetSaleOfPeriod {
  id: string
  entry_date: string
  voucher_series: string | null
  voucher_number: number
  description: string | null
  lines: Array<{ account_number: string; debit_amount: number | string; credit_amount: number | string }>
  /** The register's sale it belongs to: one and the same object for the avyttring, its storno and its rättelse. */
  sale: AssetSale
  /** Whether its underlag is read from the sale (isReadAsAssetSale). */
  bySale: boolean
  underlag: number
  /** All it puts in ruta 05: the underlag and what its lines put there through an account. */
  inRuta05: number
  bases: RateBases
}

/**
 * The period's verifikat of asset sales with moms (fetchAssetSales) in date
 * order, each at what it adds to ruta 05 (assetSaleUnderlag): the figure and
 * the drill-down of ruta 05 both read it.
 */
export async function fetchAssetSalesOfPeriod(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
  dynamicVatAccounts: DynamicRutaAccounts,
): Promise<AssetSaleOfPeriod[]> {
  const sales = await fetchAssetSales(supabase, companyId)
  const ofPeriod: AssetSaleOfPeriod[] = []
  for (const ids of chunk([...sales.keys()], 200)) {
    const entries = await fetchAllRows<Omit<AssetSaleOfPeriod, 'sale' | 'bySale' | 'underlag' | 'inRuta05' | 'bases'>>(({ from, to }) =>
      supabase
        .from('journal_entries')
        .select('id, entry_date, voucher_series, voucher_number, description, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
        .eq('company_id', companyId)
        .in('id', ids)
        .in('status', ['posted', 'reversed'])
        .gte('entry_date', start)
        .lte('entry_date', end)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const entry of entries) {
      const sale = sales.get(entry.id) as AssetSale
      ofPeriod.push({ ...entry, sale, ...readAssetSale(sale, entry.lines, dynamicVatAccounts) })
    }
  }
  return ofPeriod.sort((a, b) => a.entry_date.localeCompare(b.entry_date) || a.voucher_number - b.voucher_number)
}

/** A verifikat that books the price of a sold anläggningstillgång on a försäljningskonto too (fetchAssetSalesBookedTwice). */
export interface AssetSaleBookedTwice {
  voucher: string
  amount: number
  /** Its storno is dated in another period, so this one still counts it. */
  reversedElsewhere?: true
}

/** A verifikat of the period that adds a price to ruta 05 no account shows, and the sale it is part of. */
type SaleOfPeriod = Pick<AssetSaleOfPeriod, 'id' | 'underlag' | 'inRuta05'> & { sale: object }

/** What each sale still in ruta 05 adds there, as one verifikat and in all: the amounts a second booking of its price can have. */
function standingPrices(sales: readonly SaleOfPeriod[]): Set<number> {
  const net = new Map<object, { underlag: number; inRuta05: number }>()
  for (const { sale, underlag, inRuta05 } of sales) {
    const sum = net.get(sale) ?? { underlag: 0, inRuta05: 0 }
    net.set(sale, { underlag: roundOre(sum.underlag + underlag), inRuta05: roundOre(sum.inRuta05 + inRuta05) })
  }
  return new Set([...sales, ...[...net].map(([sale, sum]) => ({ sale, ...sum }))]
    .filter(({ sale }) => (net.get(sale)?.inRuta05 ?? 0) > 0)
    .flatMap(({ underlag, inRuta05 }) => [underlag, inRuta05])
    .filter((amount) => amount > 0))
}

/**
 * Each advance of the period with the payment it is part of: a storno with its
 * original, and an advance whose price left ruta 05 with no sale (moved to
 * 29xx, set off against an invoice) with a payment of that price. The sale it
 * is recognised as after that is no second booking of the payment.
 */
function withTheirPayment(advances: readonly CustomerAdvanceOfPeriod[]): SaleOfPeriod[] {
  const byId = new Map(advances.map((advance) => [advance.id, advance]))
  const takenBack = new Set(advances.map((advance) => advance.reverses_id))
  const payments = advances.filter((advance) => advance.inRuta05 > 0 && !takenBack.has(advance.id))
  return advances.map((advance) => {
    const original = byId.get(advance.reverses_id ?? '')
    if (original) return { ...advance, sale: original }
    const at = advance.inRuta05 < 0 ? payments.findIndex((payment) => payment.inRuta05 === -advance.inRuta05) : -1
    return { ...advance, sale: at >= 0 ? payments.splice(at, 1)[0] : advance }
  })
}

/**
 * The period's verifikat that look like one of its asset sales booked once
 * more: no utgående moms, and in ruta 05 through an account exactly what the
 * sale adds there, or did before a rättelse, with or without the gain a momskod
 * on 3973 put there. A sale taken back in the period is not one of them, nor is
 * a verifikat that is itself taken back in it, or one the rutor do not read as
 * a sale: a momsredovisning (tagged, or `settlementShaped`) and a month of a
 * periodiserad invoice (fetchInvoiceDeferralShares). An advance from a
 * customer is asked about the same way (withTheirPayment), but not of a
 * verifikat with a line on 242x: followCustomerAdvances has read that one as
 * the sale of other money. Before the declaration read the price from the
 * register and from 242x, such a verifikat was the way to fill ruta 05.
 * Nothing links it to the asset or the advance, so it changes no figure:
 * SALES_OUTPUT_VAT_SHORTFALL names it, also when the period's other sales are
 * too large for the comparison to show it. Reads nothing for a period without
 * such a sale. A failed read is logged and answers null, which the warning
 * says: the declaration itself does not depend on it.
 */
export async function fetchAssetSalesBookedTwice(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
  assetSales: readonly SaleOfPeriod[],
  advances: readonly CustomerAdvanceOfPeriod[],
  dynamicVatAccounts: DynamicVatAccounts,
  settlementShaped: ReadonlyArray<Pick<VatSettlementShapedEntry, 'id'>>,
): Promise<AssetSaleBookedTwice[] | null> {
  const ofAssets = standingPrices(assetSales)
  const ofAdvances = standingPrices(withTheirPayment(advances))
  if (ofAssets.size === 0 && ofAdvances.size === 0) return []
  const read = (box: keyof VatDeclarationRutor) => box === 'ruta05' || box in SALES_MOMS_BOXES
  const accounts = [
    ...Object.entries(ACCOUNT_RUTA).filter(([account, { box }]) => read(box) && !dynamicVatAccounts.explicitAccounts.has(account)),
    ...[...dynamicVatAccounts.mappingByAccount].filter(([, { box }]) => read(box)),
  ].map(([account]) => account)
  if (ofAdvances.size > 0) accounts.push(...CUSTOMER_ADVANCE_ACCOUNTS)
  try {
    const entries = await fetchEntriesWithAccountLines(supabase, companyId, { start, end, accounts, statuses: ['posted', 'reversed'], allLines: false }) ?? []
    // A storno has its original's accounts, so one dated in the period is among them.
    const takenBack = new Set(entries.map((entry) => entry.reverses_id))
    const notByHand = new Set([...assetSales, ...advances, ...settlementShaped].map(({ id }) => id))
    const found = entries.flatMap((entry) => {
      if (notByHand.has(entry.id) || entry.source_type === 'vat_settlement' || entry.reverses_id || takenBack.has(entry.id)) return []
      const rutor = rutorFromTotals(accountTotalsOf(entry.lines), dynamicVatAccounts)
      if (rutor.ruta10 !== 0 || rutor.ruta11 !== 0 || rutor.ruta12 !== 0) return []
      if (!ofAssets.has(rutor.ruta05) && (!ofAdvances.has(rutor.ruta05) || hasCustomerAdvanceLine(entry.lines))) return []
      return [{ entry, amount: rutor.ruta05 }]
    })
    if (found.length === 0) return []
    const deferrals = await fetchInvoiceDeferralShares(supabase, companyId)
    // Read from the storno, not the status: one moved out of a locked period
    // leaves its original posted (postedStornosOf).
    const reversed = new Set<string | null>()
    for (const ids of chunk(found.map(({ entry }) => entry.id), 200)) {
      const stornon = await fetchAllRows<{ id: string; reverses_id: string | null }>(({ from, to }) =>
        supabase
          .from('journal_entries')
          .select('id, reverses_id')
          .eq('company_id', companyId)
          .in('reverses_id', ids)
          .eq('status', 'posted')
          .order('id', { ascending: true })
          .range(from, to),
      )
      for (const storno of stornon) reversed.add(storno.reverses_id)
    }
    return found.filter(({ entry }) => !deferrals.has(entry.id)).map(({ entry, amount }) => ({
      voucher: formatVoucher(entry),
      amount,
      ...(reversed.has(entry.id) ? { reversedElsewhere: true as const } : {}),
    }))
  } catch (err) {
    log.error('asset sales booked twice could not be read', err as Error, { companyId })
    return null
  }
}

/** BAS group 242, Förskott från kunder: 2420, 2421 Ej inlösta presentkort and 2429 Övriga förskott. */
const CUSTOMER_ADVANCE_ACCOUNTS: readonly string[] = Array.from({ length: 10 }, (_, i) => `242${i}`)
const CUSTOMER_ADVANCE_ACCOUNT_SET: ReadonlySet<string> = new Set(CUSTOMER_ADVANCE_ACCOUNTS)

/** Whether any of the lines is on an account for advances from customers (BAS 242x). */
export function hasCustomerAdvanceLine(lines: ReadonlyArray<{ account_number: string }>): boolean {
  return lines.some((line) => CUSTOMER_ADVANCE_ACCOUNT_SET.has(line.account_number))
}

/** A verifikat as followCustomerAdvances reads it. */
export type AdvanceEntry =
  Pick<AccountLinesEntry, 'id' | 'entry_date' | 'reverses_id'> & {
    voucher_number: number | null
    lines: AssetSaleLines
    /** The ingående balans the books start from: it gives 242x its balance and adds nothing to ruta 05. */
    openingBalance?: true
  }

/** What a verifikat adds to ruta 05 through its lines on 242x (followCustomerAdvances). */
export interface CustomerAdvance {
  /** Below 0 when an advance is used or paid back. */
  underlag: number
  /** All the verifikat puts in ruta 05: the underlag and what its lines put there through an account. */
  inRuta05: number
  bases: RateBases
}

/** A verifikat as it was followed: what it changed on each 242x account, and the one it takes back, linked to it or not. */
interface FollowedAdvance {
  underlag: number
  takesBack: string | null
  steps: ReadonlyMap<string, Pick<AdvanceAccount, 'declared' | 'opening'>>
}

/** One 242x account's lines of a verifikat, summed. */
interface AdvanceMove { account: string; debit: number; credit: number }

/** What a 242x account holds as it is followed. */
interface AdvanceAccount {
  balance: number
  /** The part of the balance that ruta 05 holds. Below 0 when a payment was taken back before the delivery that used it. */
  declared: number
  /** What is left of an ingående balans: its moms, if any, was declared before these books. */
  opening: number
}

const EMPTY_ADVANCE_ACCOUNT: AdvanceAccount = { balance: 0, declared: 0, opening: 0 }

/**
 * What each verifikat with a line on 242x adds to ruta 05 as an advance from a
 * customer (förskott, a conto or an enfunktionsvoucher). A verifikat that adds
 * nothing is not in the answer. `entries` are the books from their start
 * (fetchCustomerAdvanceHistory), in any order.
 *
 * The moms of an advance arises when it is paid (ML 2023:200 7 kap. 7 §) and
 * is reported in that period (7 kap. 14 § 3), while its price is no income
 * until the delivery and stays on 242x. No class 3 account holds it then, so
 * ruta 10 was declared without its ruta 05, and at the delivery ruta 05 took
 * the price with no moms. Ruta 05 is the underlag of the moms in rutorna 10
 * to 12 and follows it: "Beloppen i fält 05-08 ska gälla samma
 * redovisningsperiod som momsen i fält 10-12" (Skatteverket, Fylla i
 * momsdeklarationen).
 *
 * So each 242x account is followed with the part of its balance that ruta 05
 * already holds. A verifikat with more moms than its sales accounts answer to
 * adds to that part (the payment), and one with sales and no moms for them
 * takes from it (the delivery, a final invoice). A sale can take back only
 * what an advance booked with moms put there: against an advance without moms,
 * or one from an ingående balans, whose moms these books do not show, the
 * delivery is in ruta 05 as any sale is. The part is never above the balance,
 * so an advance that leaves 242x for another account than a sales account is
 * taken back too, and no price is in ruta 05 twice or lost from it. A sold
 * anläggningstillgång has its price on 10xx-12xx and its gain or loss, not on a
 * sales account (assetPriceOf): it uses the advance as a delivery does, and the
 * underlag stays where the advance put it.
 *
 * An advance paid back with its moms was declared, also when it came with an
 * ingående balans: the moms taken back takes its underlag with it.
 *
 * Moms that answers to no amount on 242x says nothing of an advance: the
 * verifikat is read by its accounts alone. So books with no advance booked
 * with moms (overpayments, presentkort) have the ruta 05 their accounts give.
 * Neither does moms booked off 242x in a verifikat of its own: an advance
 * booked gross is in ruta 05 at its delivery, as its accounts say.
 *
 * The lines name no customer: on an account that holds advances both with and
 * without moms, a delivery without moms takes from the part with it.
 */
export function followCustomerAdvances(
  entries: readonly AdvanceEntry[],
  dynamicVatAccounts: DynamicRutaAccounts | undefined,
  deferrals: InvoiceDeferralShares,
): Map<string, CustomerAdvance> {
  return followAdvanceAccounts(entries, dynamicVatAccounts, deferrals).advances
}

/** followCustomerAdvances, with every verifikat it followed in the order it did. */
function followAdvanceAccounts(
  entries: readonly AdvanceEntry[],
  dynamicVatAccounts: DynamicRutaAccounts | undefined,
  deferrals: InvoiceDeferralShares,
): { advances: Map<string, CustomerAdvance>; followed: ReadonlyMap<string, FollowedAdvance> } {
  const advances = new Map<string, CustomerAdvance>()
  const accounts = new Map<string, AdvanceAccount>()
  const followed = new Map<string, FollowedAdvance>()
  const byLines = new Map<string, string>()
  const sameDay = sameDayReversals(entries)
  for (const entry of inBookingOrder(entries, sameDay)) {
    const totals = accountTotalsOf(readDeferredSaleLines(entry.id, entry.lines.map(amountsOf), deferrals))
    const moves = CUSTOMER_ADVANCE_ACCOUNTS.flatMap((account): AdvanceMove[] => {
      const total = totals.get(account)
      return total ? [{ account, ...total }] : []
    })
    if (moves.length === 0) continue
    if (entry.openingBalance) {
      for (const { account, debit, credit } of moves) {
        const before = accounts.get(account) ?? EMPTY_ADVANCE_ACCOUNT
        const brought = roundOre(credit - debit)
        accounts.set(account, { ...before, balance: roundOre(before.balance + brought), opening: roundOre(before.opening + brought) })
      }
      continue
    }
    const contributions = vatRutaContributions(totals, dynamicVatAccounts)
    const sales = salesOfContributions(contributions, salesBasesOf(contributions), dynamicVatAccounts)
    const assetPrice = assetPriceOf(totals)
    const amounts = amountsOn242x(moves, entry.lines)
    // Moms moved between 242x and its own account and nothing else. Taken off
    // 242x it names no price: that can be on the account still or be sold
    // already, so it adds nothing. Put back there it takes its underlag with it.
    // 3740 takes the öre when the moms is booked in hela kronor.
    const momsMoved = sales.satser.length > 0 &&
      [...totals].every(([account, t]) =>
        CUSTOMER_ADVANCE_ACCOUNT_SET.has(account) || account.startsWith('26') || account === ORE_ROUNDING_ACCOUNT || roundOre(t.debit - t.credit) === 0) &&
      Math.abs(moves.reduce((sum, { debit, credit }) => sum + credit - debit, 0) + sales.moms.ruta10 + sales.moms.ruta11 + sales.moms.ruta12) <= 0.5
    const answered = momsMoved
      ? Math.min(0, roundOre(impliedSalesBase(sales.moms)))
      : assetPrice > 0
        ? wantedAdvance({ moms: sales.moms, read: assetPrice }, amounts, 0)
        : wantedAdvance(sales, amounts, unreadPriceOf(totals, new Set(contributions.map((c) => c.account_number))))
    // Taken back by a verifikat without a link to it (typed by hand, or from an
    // SIE file): a delivery, whose moms does not say which advance it was, or
    // moms moved the other way.
    const reverses = entry.reverses_id ?? sameDay.get(entry.id)?.id ?? ((sales.satser.length === 0 && answered > 0) || momsMoved ? byLines.get(linesKey(entry.lines, true)) : undefined)
    const original = followed.get(reverses ?? '')
    // Income moved to 242x with no moms in the verifikat: nothing says whether
    // the income had any, so it is read by its accounts alone.
    const wanted = !original && sales.satser.length === 0 ? Math.min(0, answered) : answered
    // The moms taken back is of what left 242x, not of another sale beside it.
    const paidBack = !original && wanted < 0 && sales.read === 0 && impliedSalesBase(sales.moms) < 0 &&
      amounts.includes(wanted)
    // Paid out of the bank without moms, or sold in a ruta for sales without
    // moms: that is money without moms, also when it is as much as the part with it.
    const wentAsUntaxed = [...totals].some(([account, t]) => account.startsWith('19') && t.credit > t.debit) ||
      contributions.some(({ account_number, amount }) => account_number.startsWith('3') && amount > 0)

    // The declared part of each account: a storno puts back what its original
    // changed, any other verifikat keeps what its own lines leave room for.
    const steps = moves.map(({ account, debit, credit }) => {
      const before = accounts.get(account) ?? EMPTY_ADVANCE_ACCOUNT
      const opening = Math.max(0, before.opening)
      const balance = roundOre(before.balance + credit - debit)
      const used = Math.min(before.declared, Math.max(0, roundOre(before.declared - debit)))
      // Nothing but the amount says which money went out: more than the part
      // without moms was not that part, nor was, with no moms at all, exactly
      // the part with it.
      const untaxed = roundOre(before.balance - before.declared)
      const taxedWentOut = wanted === 0 &&
        (debit > untaxed + 1 || (sales.satser.length === 0 && !wentAsUntaxed && Math.abs(debit - before.declared) <= 1 && Math.abs(debit - untaxed) > 1))
      const kept = taxedWentOut ? used : before.declared
      const most = Math.min(Math.max(0, balance), original ? Infinity : credit > 0 ? roundOre(before.declared + credit) : kept)
      // Delivered or paid back, and exactly what is left of the ingående
      // balans: it is that advance, not one paid since.
      const ofOpening = wanted < 0 && Math.abs(debit + wanted) <= 1 &&
        Math.abs(debit - opening) <= 1 && Math.abs(debit - before.declared) > 1
      const least = original ? -Infinity : momsMoved && wanted < 0 ? Math.min(0, before.declared) : ofOpening ? most : Math.min(most, used)
      const undone = original?.steps.get(account) ?? { declared: 0, opening: 0 }
      const start = roundOre(before.declared - undone.declared)
      return {
        account, before: before.declared, balance, opening, openingLeft: roundOre(opening - undone.opening), debit, most, least,
        declared: Math.min(most, Math.max(least, start)), exact: amountsOn242x([{ account, debit, credit }], entry.lines.filter((line) => line.account_number === account)).includes(wanted),
      }
    })
    const changed = () => roundOre(steps.reduce((sum, step) => sum + step.declared - step.before, 0))
    if (!original) {
      for (const step of [...steps].sort((a, b) => Number(b.exact) - Number(a.exact))) {
        step.declared = Math.min(step.most, Math.max(step.least, roundOre(step.declared + wanted - changed())))
      }
    }
    const opened = new Map(steps.map(({ account, balance, declared, openingLeft }) => [account, Math.min(openingLeft, Math.max(0, roundOre(balance - declared)))]))
    for (const { account, balance, declared } of steps) accounts.set(account, { balance, declared, opening: opened.get(account) ?? 0 })

    let underlag = changed()
    if (original) {
      underlag = roundOre(underlag - original.underlag + [...original.steps.values()].reduce((sum, step) => sum + step.declared, 0))
    } else if (paidBack && underlag > wanted) {
      // The rest came with the ingående balans when it holds all of it.
      const beyond = Math.max(0, roundOre(underlag - wanted))
      const carried = steps.reduce((sum, step) => sum + Math.min(step.debit, step.opening), 0)
      if (beyond <= carried + 1) underlag = roundOre(underlag - Math.min(beyond, carried))
    } else {
      // The advance left 242x for a sales account, and the moms says that sale
      // is another one (a delivery with moms of its own) or ruta 05 has no
      // account for it (a forfeited advance on 3990): its underlag stays.
      const taken = Math.max(0, -wanted)
      // What the moms takes back is a refund, not a sale of the verifikat.
      const sold = Math.max(0, roundOre(taken + Math.min(0, impliedSalesBase(sales.moms))))
      underlag = roundOre(underlag + Math.min(Math.max(0, -underlag - taken), Math.max(0, revenueOf(totals) - sold)))
      // So does the price of a sold asset, as far as no account puts it in ruta 05.
      if (assetPrice > 0) underlag = roundOre(underlag + Math.min(Math.max(0, -underlag), Math.max(0, assetPrice - sales.read)))
    }
    followed.set(entry.id, { underlag, takesBack: original && reverses ? reverses : null, steps: new Map(steps.map((step) => [
      step.account, { declared: roundOre(step.declared - step.before), opening: roundOre((opened.get(step.account) ?? 0) - step.opening) },
    ])) })
    byLines.set(linesKey(entry.lines), entry.id)
    if (underlag === 0) continue
    advances.set(entry.id, {
      underlag,
      inRuta05: roundOre(underlag + sales.readInRuta05),
      bases: splitPerRate(underlag, sales.moms, sales.readByRate),
    })
  }
  return { advances, followed }
}

function amountsOf(line: AssetSaleLines[number]): { account_number: string; debit_amount: number; credit_amount: number } {
  return { account_number: line.account_number, debit_amount: Number(line.debit_amount) || 0, credit_amount: Number(line.credit_amount) || 0 }
}

/** What the lines say, in any order: two verifikat with the same key are the same booking. `reversed` reads them the other way round. */
export function linesKey(lines: AssetSaleLines, reversed = false): string {
  return lines
    .map(amountsOf)
    .map(({ account_number, debit_amount, credit_amount }) => {
      const [debit, credit] = reversed ? [credit_amount, debit_amount] : [debit_amount, credit_amount]
      return `${account_number}|${roundOre(debit)}|${roundOre(credit)}`
    })
    .sort()
    .join()
}

/** Net credit on class 3, or with `on` on those of its accounts alone. */
function revenueOf(totals: ReadonlyMap<string, { debit: number; credit: number }>, on?: ReadonlySet<string>): number {
  return roundOre([...totals].reduce((sum, [account, t]) => (account.startsWith('3') && (!on || on.has(account)) ? sum + t.credit - t.debit : sum), 0))
}

/**
 * What a verifikat sells that no ruta reads: its income on the class 3
 * accounts not in `read`, and a cost billed on, credited on its own account.
 */
function unreadPriceOf(totals: ReadonlyMap<string, { debit: number; credit: number }>, read: ReadonlySet<string>): number {
  return [...totals].reduce(
    (sum, [account, { debit, credit }]) => (/^[4-7]/.test(account) && !read.has(account) ? roundOre(sum + Math.max(0, credit - debit)) : sum),
    roundOre(revenueOf(totals) - revenueOf(totals, read)),
  )
}

/**
 * What a verifikat that sells an anläggningstillgång sells for: what it takes
 * off 10xx-12xx with the loss on 79xx, and its income (the gain, and any goods
 * sold with it). Avskrivning and nedskrivning (77xx-78xx) take value off
 * 10xx-12xx for no price. 0 for one that takes nothing off 10xx-12xx.
 */
function assetPriceOf(totals: ReadonlyMap<string, { debit: number; credit: number }>): number {
  let sold = false
  let price = 0
  for (const [account, { debit, credit }] of totals) {
    const asset = /^1[0-2]/.test(account)
    if (asset && credit > debit) sold = true
    if (asset || /^(3|7[789])/.test(account)) price = roundOre(price + credit - debit)
  }
  return sold ? Math.max(0, price) : 0
}

/**
 * The amounts a verifikat has on 242x, above 0 when put there: in all, per
 * account and per line. An advance and the overpayment beside it can be two
 * lines on one account.
 */
function amountsOn242x(moves: readonly AdvanceMove[], lines: AssetSaleLines): number[] {
  const credit = roundOre(moves.reduce((sum, move) => sum + move.credit, 0))
  const debit = roundOre(moves.reduce((sum, move) => sum + move.debit, 0))
  const ofLines = lines.map(amountsOf).filter((line) => CUSTOMER_ADVANCE_ACCOUNT_SET.has(line.account_number))
  return [
    credit, -debit, roundOre(credit - debit),
    ...moves.flatMap((move) => [move.credit, -move.debit]),
    ...ofLines.flatMap((line) => [roundOre(line.credit_amount), -roundOre(line.debit_amount)]),
  ]
}

/**
 * What a verifikat's moms says its 242x lines are of ruta 05: the underlag the
 * moms answers to, less what the lines put there through an account. The
 * booked price to the öre when the two agree, and nothing when the moms agrees
 * with the sales accounts alone. They agree within what moms rounded to hela
 * kronor can be off by, 0,50 kr per sats.
 *
 * `unread` is what the verifikat sells that no ruta reads (unreadPriceOf):
 * moms left over is theirs before it is an advance's. What is then left is an
 * advance only when it is an amount put on 242x: moms of a sale booked in
 * another verifikat, or rounded per receipt over a day in the till, is not of
 * the overpayment or the presentkort beside it.
 */
function wantedAdvance({ moms, read }: { moms: SalesMoms; read: number }, amounts: readonly number[], unread: number): number {
  const missing = roundOre(impliedSalesBase(moms) - read)
  const half = (box: keyof SalesMoms) => (moms[box] === 0 ? 0 : 0.5)
  const tolerance = Math.max(1, impliedSalesBase({ ruta10: half('ruta10'), ruta11: half('ruta11'), ruta12: half('ruta12') }))
  if (missing > 0 && unread > 0 && Math.abs(missing - unread) <= tolerance) return 0
  const bookedAs = (underlag: number) => {
    const nearest = [0, ...amounts].reduce((a, b) => (Math.abs(b - underlag) < Math.abs(a - underlag) ? b : a))
    return Math.abs(nearest - underlag) <= tolerance ? nearest : null
  }
  return bookedAs(missing) ?? (missing > 0 ? Math.max(0, bookedAs(roundOre(missing - Math.max(0, unread))) ?? 0) : missing)
}

/**
 * In date order, and within a day what comes in on 242x ahead of what goes
 * out: a delivery uses the advance paid the same day. A storno dated as its
 * original comes right after it, whichever way it goes: it puts back what the
 * original changed. So does one without a link to it (sameDayReversals).
 */
function inBookingOrder(entries: readonly AdvanceEntry[], reversals: ReadonlyMap<string, AdvanceEntry>): AdvanceEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  return entries
    .map((entry) => {
      // The day's verifikat that a storno (or a storno of one) takes back.
      let of = entry
      let after = 0
      for (;;) {
        const original = byId.get(of.reverses_id ?? '') ?? reversals.get(of.id)
        if (original?.entry_date !== entry.entry_date || after === entries.length) break
        of = original
        after += 1
      }
      return { entry, of, after, out: takenOff242x(of) > 0 ? 1 : 0 }
    })
    .sort((a, b) =>
      a.entry.entry_date.localeCompare(b.entry.entry_date) || a.out - b.out || byVoucherNumber(a.of, b.of) || a.after - b.after)
    .map(({ entry }) => entry)
}

/**
 * What takes back a verifikat of the same day by the same lines the other way
 * round, with the one it takes back: typed by hand, or from an SIE file, which
 * has no links. The two change no account between them, whichever has the lower
 * number, so they are read as a verifikat and its storno: one by one, a
 * delivery taken back would be read as other money put there and another sale.
 * Not when a storno with a link takes the original back: that one is its storno.
 */
function sameDayReversals(entries: readonly AdvanceEntry[]): Map<string, AdvanceEntry> {
  const linked = new Set(entries.map((entry) => entry.reverses_id))
  const unlinked = entries.filter((entry) => !entry.reverses_id && !entry.openingBalance).sort(byVoucherNumber)
  const originals = new Map<string, AdvanceEntry[]>()
  for (const entry of unlinked) {
    if (originalOfPair(entry) <= 0 || linked.has(entry.id)) continue
    const key = `${entry.entry_date}|${linesKey(entry.lines)}`
    originals.set(key, [...(originals.get(key) ?? []), entry])
  }
  const reversals = new Map<string, AdvanceEntry>()
  for (const entry of unlinked) {
    const original = originalOfPair(entry) < 0 ? originals.get(`${entry.entry_date}|${linesKey(entry.lines, true)}`)?.shift() : undefined
    if (original) reversals.set(entry.id, original)
  }
  return reversals
}

/**
 * Of two verifikat with the same lines the other way round: above 0 for the
 * one that was booked first in substance, below 0 for the one that takes it
 * back. That is the one that books utgående moms (a payment, a final invoice),
 * and with no moms the one that takes money off 242x (a delivery). 0 for one
 * that changes nothing on 242x in all.
 */
function originalOfPair(entry: AdvanceEntry): number {
  const takenOff = roundOre(takenOff242x(entry))
  if (takenOff === 0) return 0
  const moms = entry.lines.map(amountsOf).reduce((sum, line) =>
    /^26[123]/.test(line.account_number) ? sum + line.credit_amount - line.debit_amount : sum, 0)
  return roundOre(moms) || takenOff
}

function byVoucherNumber(a: AdvanceEntry, b: AdvanceEntry): number {
  const [first, second] = [a.voucher_number ?? Infinity, b.voucher_number ?? Infinity]
  return (first === second ? 0 : first - second) || a.id.localeCompare(b.id)
}

/** What a verifikat takes off 242x in all, below 0 when it puts money there. */
function takenOff242x(entry: AdvanceEntry): number {
  return entry.lines.map(amountsOf).reduce((sum, line) =>
    CUSTOMER_ADVANCE_ACCOUNT_SET.has(line.account_number) ? sum + line.debit_amount - line.credit_amount : sum, 0)
}

/** The day ruta 05 began to read the price of an advance at its payment and not at its delivery. */
const ADVANCES_READ_AT_PAYMENT_SINCE = '2026-12-31'
/**
 * The last day of the first period whose return could still be open then:
 * November by the month, and for helårsmoms the räkenskapsår that ended in May,
 * due in January (SFL 26 kap. 33 b §).
 */
const FIRST_RETURN_OPEN_THEN: Record<VatPeriodType, string> = { monthly: '2026-11-30', quarterly: '2026-11-30', yearly: '2026-05-31' }

/**
 * The first day of the period that had not ended when the reading changed: an
 * advance paid before it can be in a return without its price. Months and
 * quarters are counted back from this period; a helårsmoms period is the
 * räkenskapsår's, whose length can differ from this one's.
 */
async function firstPeriodReadAtPayment(supabase: SupabaseClient, companyId: string, periodType: VatPeriodType, start: string): Promise<string> {
  if (start <= ADVANCES_READ_AT_PAYMENT_SINCE) return start
  if (periodType === 'yearly') {
    const { data, error } = await supabase
      .from('fiscal_periods')
      .select('id')
      .eq('company_id', companyId)
      .gte('period_end', ADVANCES_READ_AT_PAYMENT_SINCE)
      .order('period_start', { ascending: true })
      .limit(1)
    if (error) throw new Error(`fiscal_periods read failed: ${error.message}`, { cause: dbError(error, null) })
    const year = (data as { id: string }[] | null)?.[0]
    if (year) return (await resolvePeriodDates(supabase, companyId, 'yearly', Number(start.slice(0, 4)), 1, year.id)).start
  }
  const months = { monthly: 1, quarterly: 3, yearly: 12 }[periodType]
  let first = start
  while (first > ADVANCES_READ_AT_PAYMENT_SINCE) first = addMonthsIso(first, -months)
  return first
}

/** A payment in an earlier period whose return can lack its price, and what this period takes out of ruta 05 of it. */
export interface AdvancePaidEarlier {
  voucher: string
  /** The day it was paid: voucher numbers start over each year. */
  paid: string
  amount: number
}

/**
 * What the period uses of advances paid before `readSince` (ADVANCE_PAID_EARLIER),
 * per payment. The part of each 242x account that ruta 05 holds is followed once
 * more, as the payments it came from, those since `readSince` too: the one that
 * came to the account first is counted as used first, one moved to another 242x
 * account goes with it, and a verifikat that takes another back puts back what
 * that one used.
 */
function usedOfEarlierReturns(
  history: AdvanceHistory['read'],
  followed: ReadonlyMap<string, FollowedAdvance>,
  start: string,
  readSince: string,
): AdvancePaidEarlier[] {
  type Part = { account: string; payment: string; amount: number }
  const byId = new Map(history.map((entry) => [entry.id, entry]))
  const held = new Map<string, Map<string, number>>()
  const partsOf = new Map<string, Part[]>()
  const used = new Map<string, number>()
  for (const [id, { underlag, takesBack, steps }] of followed) {
    const date = byId.get(id)?.entry_date ?? ''
    let parts = partsOf.get(takesBack ?? '')?.map((part) => ({ ...part, amount: -part.amount }))
    if (!parts) {
      const out: Part[] = []
      for (const [account, { declared }] of steps) {
        let leaves = -declared
        if (leaves <= 0) continue
        const onAccount = [...(held.get(account) ?? [])]
        // A payment taken back after its delivery and booked again was used already.
        let gone = onAccount.reduce((sum, [, amount]) => sum + Math.max(0, -amount), 0)
        for (const [payment, amount] of onAccount) {
          if (leaves <= 0) break
          const taken = Math.min(leaves, amount - gone)
          gone = Math.max(0, roundOre(gone - Math.max(0, amount)))
          if (taken <= 0) continue
          leaves = roundOre(leaves - taken)
          out.push({ account, payment, amount: -taken })
        }
      }
      parts = [...out]
      const moving = out.map(({ payment, amount }) => ({ payment, amount: -amount }))
      for (const [account, { declared }] of steps) {
        let comes = declared
        for (const from of moving) {
          const moved = Math.min(comes, from.amount)
          if (moved <= 0) continue
          comes = roundOre(comes - moved)
          from.amount = roundOre(from.amount - moved)
          parts.push({ account, payment: from.payment, amount: moved })
        }
        if (comes > 0) parts.push({ account, payment: id, amount: comes })
      }
    }
    partsOf.set(id, parts)
    // Counted as far as the verifikat moves ruta 05: a price that is kept there
    // (3990, a sold asset) says nothing. Nor does one taken back after it was used.
    // Per payment: what is moved to another account is as much there as it was here.
    const less = new Map<string, number>()
    for (const { account, payment, amount } of parts) {
      const onAccount = held.get(account) ?? new Map<string, number>()
      held.set(account, onAccount)
      const before = onAccount.get(payment) ?? 0
      const after = roundOre(before + amount)
      onAccount.set(payment, after)
      less.set(payment, roundOre((less.get(payment) ?? 0) + Math.max(0, before) - Math.max(0, after)))
    }
    if (date < start) continue
    let out = Math.max(0, -underlag)
    let back = Math.max(0, underlag)
    for (const [payment, amount] of less) {
      const counted = Math.max(-back, Math.min(out, amount))
      if (counted > 0) out = roundOre(out - counted)
      else back = roundOre(back + counted)
      used.set(payment, roundOre((used.get(payment) ?? 0) + counted))
    }
  }
  return [...used].flatMap(([payment, amount]) => {
    const entry = byId.get(payment)
    return entry && entry.entry_date < readSince && amount > 0 ? [{ voucher: formatVoucher(entry), paid: entry.entry_date, amount }] : []
  })
}

/** Before any bookkeeping in the app: the first day advances are looked for. */
const FIRST_DAY = '2000-01-01'

/** The verifikat dated in [start, end] with a line on 242x, whole. */
async function fetchEntriesOnCustomerAdvances(supabase: SupabaseClient, companyId: string, start: string, end: string): Promise<AccountLinesEntry[]> {
  const entries = await fetchEntriesWithAccountLines(supabase, companyId, {
    start, end, accounts: CUSTOMER_ADVANCE_ACCOUNTS, statuses: ['posted', 'reversed'], allLines: true,
  })
  // Said aloud: a declaration read without the advances would miss their ruta 05.
  if (!entries) throw new Error('customer advances: get_entries_with_account_lines is not in this database')
  return entries
}

/**
 * The books followCustomerAdvances follows, up to and with `end`: every
 * verifikat with a line on 242x that the rutor read, and the ingående balans
 * the books start from with its rättelser. A later one carries what these
 * verifikat made, and is left out (vat_declaration_special_entries names
 * every ingående balans and what the rutor leave out).
 */
export async function fetchCustomerAdvanceHistory(
  supabase: SupabaseClient,
  companyId: string,
  end: string,
): Promise<AdvanceHistory['read']> {
  return (await fetchCustomerAdvanceBooks(supabase, companyId, end)).read
}

/** The verifikat with a line on 242x: those followCustomerAdvances follows, and those the rutor leave out by their shape. */
export interface AdvanceHistory {
  read: Array<AccountLinesEntry & Pick<AdvanceEntry, 'openingBalance'>>
  momsredovisningar: AccountLinesEntry[]
}

/** fetchCustomerAdvanceHistory, with what an inline rättelse can have turned into a momsredovisning, or out of one. */
export async function fetchCustomerAdvanceBooks(
  supabase: SupabaseClient,
  companyId: string,
  end: string,
): Promise<AdvanceHistory> {
  const entries = await fetchEntriesOnCustomerAdvances(supabase, companyId, FIRST_DAY, end)
  if (entries.length === 0) return { read: [], momsredovisningar: [] }
  const first = entries.reduce((earliest, { entry_date }) => (entry_date < earliest ? entry_date : earliest), end)
  const special = new Map((await fetchVatSpecialEntries(supabase, companyId, first, end)).map((row) => [row.journal_entry_id, row.reason]))
  const read = entries.filter((entry) => entry.source_type !== 'vat_settlement' && !special.has(entry.id))
  const momsredovisningar = entries.filter((entry) => special.get(entry.id) === 'momsredovisning_shape')
  const ofBalance = [...special].filter(([, reason]) => reason.endsWith('_opening_balance')).map(([id]) => id)
  const balances = entries.filter((entry) => special.get(entry.id)?.endsWith('_opening_balance'))
  // A rättelse can move an ingående balans to 242x from another account: the
  // one it corrects is then not among the entries, and is read for its date.
  const chain: BalanceLink[] = balances.some((entry) => entry.source_type !== 'opening_balance')
    ? await fetchBalanceLinks(supabase, companyId, ofBalance)
    : balances
  const links = new Map(chain.map((link) => [link.id, link]))
  const startOf = (id: string | null): string | null => {
    const link = links.get(id ?? '')
    if (!link || link.source_type === 'opening_balance') return link?.entry_date ?? null
    return startOf(link.reverses_id) ?? startOf(link.correction_of_id)
  }
  const starts = new Map(balances.map((entry) => [entry.id, startOf(entry.id)]))
  const start = [...starts.values()].filter((date) => date !== null).sort()[0]
  if (!start || read.some((entry) => entry.entry_date < start)) return { read, momsredovisningar }
  const opening = balances.filter((entry) => starts.get(entry.id) === start).map((entry) => ({ ...entry, openingBalance: true as const }))
  return { read: [...opening, ...read], momsredovisningar }
}

/** What ties a storno or a rättelse to the ingående balans it corrects. */
type BalanceLink = Pick<AccountLinesEntry, 'id' | 'entry_date' | 'source_type' | 'reverses_id' | 'correction_of_id'>

async function fetchBalanceLinks(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<BalanceLink[]> {
  const links: BalanceLink[] = []
  for (const part of chunk([...ids], 200)) {
    links.push(...await fetchAllRows<BalanceLink>(({ from, to }) =>
      supabase
        .from('journal_entries')
        .select('id, entry_date, source_type, reverses_id, correction_of_id')
        .eq('company_id', companyId)
        .in('id', part)
        .order('id', { ascending: true })
        .range(from, to),
    ))
  }
  return links
}

/** A verifikat of the period that adds to ruta 05 as an advance from a customer, or takes one back. */
export type CustomerAdvanceOfPeriod =
  Pick<AccountLinesEntry, 'id' | 'entry_date' | 'voucher_series' | 'voucher_number' | 'description' | 'reverses_id'> & CustomerAdvance

/**
 * The period's advances from customers in date order, each at what it adds to
 * ruta 05 (followCustomerAdvances): the figure and the drill-down of ruta 05
 * both read it. An asset sale whose underlag assetSaleUnderlag reads whole is
 * followed but not listed (isReadAsAssetSale). The books before the period are
 * read only when it has a line on 242x. `paidEarlier` is what they use of
 * advances whose own return may lack the price (usedOfEarlierReturns), for a
 * caller that says how the company declares.
 */
export async function fetchCustomerAdvancesOfPeriod(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
  dynamicVatAccounts: DynamicRutaAccounts,
  assetSales: ReadonlyArray<Pick<AssetSaleOfPeriod, 'id' | 'bySale'>>,
  periodType?: VatPeriodType,
): Promise<{ ofPeriod: CustomerAdvanceOfPeriod[]; paidEarlier: AdvancePaidEarlier[] }> {
  if ((await fetchEntriesOnCustomerAdvances(supabase, companyId, start, end)).length === 0) return { ofPeriod: [], paidEarlier: [] }
  const [history, deferrals] = await Promise.all([
    fetchCustomerAdvanceHistory(supabase, companyId, end),
    fetchInvoiceDeferralShares(supabase, companyId),
  ])
  const { advances, followed } = followAdvanceAccounts(history, dynamicVatAccounts, deferrals)
  const ofAssetSale = new Set(assetSales.filter(({ bySale }) => bySale).map(({ id }) => id))
  const ofPeriod = history
    .flatMap((entry) => {
      const advance = advances.get(entry.id)
      if (!advance || entry.entry_date < start || ofAssetSale.has(entry.id)) return []
      const { id, entry_date, voucher_series, voucher_number, description, reverses_id } = entry
      return [{ id, entry_date, voucher_series, voucher_number, description, reverses_id, ...advance }]
    })
    .sort((a, b) => a.entry_date.localeCompare(b.entry_date) || a.voucher_number - b.voucher_number)
  const paidEarlier = !periodType || end < FIRST_RETURN_OPEN_THEN[periodType]
    ? []
    : usedOfEarlierReturns(history, followed, start, await firstPeriodReadAtPayment(supabase, companyId, periodType, start))
  return { ofPeriod, paidEarlier }
}

/**
 * Ruta 07 as it is declared. Ruta 07 is the beskattningsunderlag at
 * vinstmarginalbeskattning, read from the books as the VMB sales less the
 * purchase price of the goods sold (3211 less 4211), and that can come out
 * below 0. Skatteverket: "Beskattningsunderlaget är det belopp som momsen
 * beräknas på. Om vinstmarginalen är negativ skriver du 0 kronor." (Fylla i
 * momsdeklarationen, Fält 07). So a negative ruta 07 is set to 0, and the
 * margin it held is returned (0 when none) for VMB_NEGATIVE_MARGIN to show.
 *
 * It is not carried into another period here: a loss on one item may be set
 * off against other goods only under förenklad vinstmarginalbeskattning (ML
 * 2023:200 20 kap. 13 §), and only then may purchases above the period's sales
 * be added to the purchases of a later period, at the same skattesats
 * (20 kap. 15 §). A company that has said it applies förenklad VMB has that
 * carry made before this runs (vmbForenkladOfPeriod), so what is left below 0
 * here comes from the kundförlust adjustment. Run after every adjustment of
 * ruta 07 (applyCustomerLossVatAdjustment).
 */
export function declareVinstmarginal(rutor: VatDeclarationRutor): number {
  if (rutor.ruta07 >= 0) return 0
  const negative = rutor.ruta07
  rutor.ruta07 = 0
  return negative
}

/**
 * The company's VAT periods of `periodType` before the one starting on
 * `start`, oldest first, from the first räkenskapsår in its books: calendar
 * months or quarters, or for helårsmoms each räkenskapsår that ends before it
 * (and the months of its own räkenskapsår before it, when Skatteverket's
 * decisions start it later, as one period). The periods a förenklad VMB excess
 * is rolled through (vmbForenkladOfPeriod). Earlier periods are read in the
 * company's present cadence: the books do not say which cadence a past period
 * was declared in.
 */
export async function earlierVatPeriods(
  supabase: SupabaseClient,
  companyId: string,
  periodType: VatPeriodType,
  start: string,
): Promise<Array<{ start: string; end: string }>> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('company_id', companyId)
    .order('period_start', { ascending: true })
  if (error) throw new Error(`fiscal_periods read failed: ${error.message}`, { cause: dbError(error, null) })
  const years = ((data ?? []) as Array<{ period_start: string; period_end: string }>)
    .filter((fy) => fy.period_start && fy.period_end && fy.period_start < start)
  if (years.length === 0) return []

  if (periodType === 'yearly') {
    return years.map((fy) => ({ start: fy.period_start, end: fy.period_end < start ? fy.period_end : addDaysIso(start, -1) }))
  }

  const periods: Array<{ start: string; end: string }> = []
  const perYear = periodType === 'monthly' ? 12 : 4
  const firstMonth = Number(years[0].period_start.slice(5, 7))
  let year = Number(years[0].period_start.slice(0, 4))
  let period = periodType === 'monthly' ? firstMonth : Math.ceil(firstMonth / 3)
  for (;;) {
    const dates = calculatePeriodDates(periodType, year, period)
    if (dates.start >= start) break
    periods.push(dates)
    period += 1
    if (period > perYear) {
      period = 1
      year += 1
    }
  }
  return periods
}

/** The momssats set on each of `accounts` in the kontoplan, where it is one a VMB margin is computed at. */
async function fetchVmbStatedRates(
  supabase: SupabaseClient,
  companyId: string,
  accounts: readonly string[],
): Promise<Map<string, VmbRate>> {
  const { data, error } = await supabase
    .from('chart_of_accounts')
    .select('account_number, default_vat_rate')
    .eq('company_id', companyId)
    .in('account_number', [...accounts])
  if (error) throw new Error(`chart_of_accounts read failed: ${error.message}`, { cause: dbError(error, null) })
  const rates = new Map<string, VmbRate>()
  for (const row of (data ?? []) as Array<{ account_number: string; default_vat_rate: number | string | null }>) {
    const rate = row.default_vat_rate === null ? null : Number(row.default_vat_rate)
    if (isVmbRate(rate)) rates.set(row.account_number, rate)
  }
  return rates
}

/**
 * Förenklad vinstmarginalbeskattning for the period (./vat-vmb-forenklad.ts).
 * Null for a company without accounts in ruta 07, which is read no further.
 * Otherwise its answer (readVmbForenklad); and when it applies förenklad VMB,
 * ruta 07 as the momssatser declare it: each one's margin in the period less
 * the excess its margins in the earlier periods carried in (ML 2023:200 20
 * kap. 15 §, rolled on with no limit in time).
 *
 * Each earlier period's margin is read the way its own declaration reads it,
 * through get_vat_declaration_totals over the period (fetchVatAccountTotals)
 * and the company's present classification of its accounts: a raw read of
 * the lines would count the bokslut and every momsredovisning the declaration
 * leaves out. ruta07 is null when the company does not apply förenklad VMB.
 */
export async function vmbForenkladOfPeriod(
  supabase: SupabaseClient,
  companyId: string,
  periodType: VatPeriodType,
  start: string,
  totals: Map<string, { debit: number; credit: number }>,
  dynamicVatAccounts: DynamicVatAccounts,
): Promise<{ forenklad: VatVmbForenklad; ruta07: number | null } | null> {
  const ruta07Accounts = [...dynamicVatAccounts.mappingByAccount]
    .filter(([, mapping]) => mapping.box === 'ruta07')
    .map(([account]) => account)
  if (ruta07Accounts.length === 0) return null
  const answer = await readVmbForenklad(supabase, companyId)
  if (answer !== true) return { forenklad: { answer }, ruta07: null }

  const statedRates = await fetchVmbStatedRates(supabase, companyId, ruta07Accounts)
  const groups = vmbMarginGroups(ruta07Accounts, (account) => statedRates.get(account) ?? null)
  const earlier = await earlierVatPeriods(supabase, companyId, periodType, start)
  const history = await mapWithConcurrency(earlier, 4, async (earlierPeriod) => {
    const ledger = await fetchVatAccountTotals(supabase, companyId, earlierPeriod.start, earlierPeriod.end, ruta07Accounts)
    return vmbMarginsByGroup(vatRutaContributions(ledger.totals, dynamicVatAccounts), groups)
  })
  const declared = declareForenkladVmb(
    vmbMarginsByGroup(vatRutaContributions(totals, dynamicVatAccounts), groups),
    carryVmbForward(history),
    groups,
  )
  return { forenklad: { answer, groups: declared.groups }, ruta07: declared.ruta07 }
}

/**
 * PostgREST's "table not in the schema cache" and Postgres' undefined_table:
 * a deployment that serves before the invoice_write_offs migration applied.
 */
function isMissingTable(error: { code?: string } | null | undefined): boolean {
  return error?.code === 'PGRST205' || error?.code === '42P01'
}

/**
 * The kundförlust decisions dated in the period, with what each annulment
 * annuls. Read on every declaration whatever CUSTOMER_LOSS_ENABLED says: a
 * filed figure includes every decision that exists. A database without the
 * table yet (the deployment ran ahead of its migration) holds no decisions:
 * no rows, with a warning; any other failure throws.
 */
/**
 * Whether a reverse-charge supplier invoice of the period (dated in it, or
 * paid in it under kontantmetoden) has a row that deducts only part of its
 * self-assessed moms (reverse_charge_deduction_share, ML 2023:200 13 kap.
 * 29 §). Then the output moms in rutor 30-32 is above the input moms on
 * 2645/2647 by design, and the checks do not read that as moms forgotten
 * (VatDeclaration.rcDeductionShareStated). Read only when rutor 30-32 exceed
 * that input, over the period's reverse-charge invoices alone. A failed read
 * answers false: the checks then judge the period as they did before shares
 * existed.
 */
export async function fetchRcDeductionShareStated(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
): Promise<boolean> {
  type Row = { id: string; supplier_invoice_items: Array<{ reverse_charge_deduction_share: number | string | null }> | null }
  const states = (rows: Row[]) => rows.some((row) => (row.supplier_invoice_items ?? []).some((item) => item.reverse_charge_deduction_share != null))
  try {
    // Dated in the period (the registration), or paid in it (kontantmetoden).
    const dated = await fetchAllRows<Row>(({ from, to }) =>
      supabase
        .from('supplier_invoices')
        .select('id, supplier_invoice_items(reverse_charge_deduction_share)')
        .eq('company_id', companyId)
        .eq('reverse_charge', true)
        .gte('invoice_date', start)
        .lte('invoice_date', end)
        .order('id', { ascending: true })
        .range(from, to),
    )
    if (states(dated)) return true
    const paid = await fetchAllRows<Row>(({ from, to }) =>
      supabase
        .from('supplier_invoices')
        .select('id, supplier_invoice_items(reverse_charge_deduction_share)')
        .eq('company_id', companyId)
        .eq('reverse_charge', true)
        .gte('paid_at', start)
        .lte('paid_at', `${end}T23:59:59.999Z`)
        .order('id', { ascending: true })
        .range(from, to),
    )
    return states(paid)
  } catch (err) {
    log.warn('reverse-charge deduction share read failed; the checks judge the period without it', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

export async function fetchCustomerLossVatAdjustment(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
): Promise<CustomerLossVatAdjustment> {
  let tableMissing = false
  // Paged: a filed figure must never rest on PostgREST's silent row cap.
  const rows = await fetchAllRows<CustomerLossVatRow & { id: string; reverses_id: string | null }>(async ({ from, to }) => {
    const page = await supabase
      .from('invoice_write_offs')
      .select('id, kind, vat_by_rate, net_amount, reverses_id')
      .eq('company_id', companyId)
      .in('kind', ['confirmed', 'recovered', 'annulled'])
      .gte('entry_date', start)
      .lte('entry_date', end)
      .order('id', { ascending: true })
      .range(from, to)
    if (isMissingTable(page.error)) {
      tableMissing = true
      return { data: [], error: null }
    }
    return page
  })
  if (tableMissing) {
    log.warn('invoice_write_offs is missing: the momsdeklaration counts no kundförlust decisions until its migration is applied', { companyId })
  }
  const reversedIds = [...new Set(rows.filter((r) => r.kind === 'annulled' && r.reverses_id).map((r) => r.reverses_id as string))]
  const reversedKind = new Map<string, string>()
  for (let i = 0; i < reversedIds.length; i += 200) {
    const { data: reversed, error: reversedError } = await supabase
      .from('invoice_write_offs')
      .select('id, kind')
      .eq('company_id', companyId)
      .in('id', reversedIds.slice(i, i + 200))
    if (reversedError) throw new Error(`invoice_write_offs lookup failed: ${reversedError.message}`, { cause: dbError(reversedError, null) })
    for (const r of (reversed ?? []) as Array<{ id: string; kind: string }>) reversedKind.set(r.id, r.kind)
  }
  return customerLossVatAdjustment(
    rows.map((r) => ({ ...r, reversed_kind: r.reverses_id ? reversedKind.get(r.reverses_id) ?? null : null })),
  )
}

/**
 * The class 3 accounts with a balance in the period that this declaration puts
 * in no ruta (#3387): no momskod, no momssats (configured or inferred) and not
 * in ACCOUNT_RUTA. Feeds the REVENUE_ACCOUNT_WITHOUT_RUTA warning.
 *
 * Derived from the SAME resolution the figures use, so the warning and the
 * declaration cannot disagree: `unconfiguredRevenueAccounts` is what
 * fetchDynamicVatAccounts left out of `mappingByAccount` for want of any
 * classification, and ACCOUNT_RUTA is exactly what rutorFromTotals sums by
 * number. An account in ACCOUNT_TO_BOX (lib/vat/moms-box-mapping.ts) but not
 * in ACCOUNT_RUTA is listed on purpose: the declaration does not sum it.
 *
 * Read-only: nothing here changes a filed figure. Whether such an account
 * should be inferred into ruta 05 is an open decision; until then the user is
 * told and sets the momskod.
 *
 * `amount` is the net credit balance rounded to öre; zero balances (activity
 * that nets out) are dropped because they understate nothing. Sorted by
 * account number so the message is stable.
 */
export function revenueAccountsWithoutRuta(
  totals: VatCheckAccountTotals,
  dynamicVatAccounts: Partial<Pick<DynamicVatAccounts, 'unconfiguredRevenueAccounts'>>,
  /** The period's kundförlust adjustment: its recoveries on 3950 are declared through ruta 05 already. */
  customerLoss?: Pick<CustomerLossVatAdjustment, 'recoveredNet'> | null,
  /** The asset sales in ruta 05 (fetchAssetSalesOfPeriod): the gain on 397x is part of the price declared there. */
  assetSales: ReadonlyArray<Pick<AssetSaleOfPeriod, 'lines' | 'underlag'>> = [],
): VatRevenueAccountWithoutRuta[] {
  const result: VatRevenueAccountWithoutRuta[] = []
  for (const [account, name] of dynamicVatAccounts.unconfiguredRevenueAccounts ?? []) {
    if (isRevenueAccountReadByNumber(account)) continue
    const t = totals.get(account)
    if (!t) continue
    const recovered = account === CUSTOMER_LOSS_RECOVERY_ACCOUNT ? (customerLoss?.recoveredNet ?? 0) : 0
    const gain = assetSales
      .flatMap((sale) => (sale.underlag === 0 ? [] : sale.lines))
      .filter((line) => line.account_number === account)
      .reduce((sum, line) => sum + Number(line.credit_amount) - Number(line.debit_amount), 0)
    const amount = roundOre(t.credit - t.debit - recovered - gain)
    if (amount === 0) continue
    result.push({ account_number: account, account_name: name, amount })
  }
  return result.sort((a, b) => a.account_number.localeCompare(b.account_number))
}

/**
 * The moms accounts (BAS 2610-2649) with a balance in the period that this
 * declaration puts in no ruta: not in ACCOUNT_RUTA and without a momsruta of
 * the company's own (DynamicVatAccounts.unconfiguredVatAccounts). Feeds the
 * VAT_ACCOUNT_WITHOUT_RUTA warning. Typically a chart that predates BAS 2026
 * (2617/2627/2637 utgående moms omvänd skattskyldighet, 2643/2644 ingående
 * moms) brought in by an import, which never sets a momsruta.
 *
 * Read-only: no filed figure moves. Which ruta the account belongs in is the
 * user's to say (the account name varies between charts), so the declaration
 * names it and the user sets the momsruta on the account.
 *
 * `amount` is the balance on the account's own side, rounded to öre: credit
 * for utgående moms (2610-2639), debit for ingående moms (2640-2649). Zero
 * balances are dropped. Sorted by account number so the message is stable.
 */
export function vatAccountsWithoutRuta(
  totals: VatCheckAccountTotals,
  dynamicVatAccounts: Partial<Pick<DynamicVatAccounts, 'unconfiguredVatAccounts'>>,
): VatAccountWithoutRuta[] {
  const result: VatAccountWithoutRuta[] = []
  for (const [account, name] of dynamicVatAccounts.unconfiguredVatAccounts ?? []) {
    if (ACCOUNT_RUTA[account]) continue
    const t = totals.get(account)
    if (!t) continue
    const amount = roundOre(account < '2640' ? t.credit - t.debit : t.debit - t.credit)
    if (amount === 0) continue
    result.push({ account_number: account, account_name: name, amount })
  }
  return result.sort((a, b) => a.account_number.localeCompare(b.account_number))
}

/**
 * The declaration plus what a reader of it needs and the declaration itself
 * does not carry: which branch of resolvePeriodDates produced the range, and
 * the untagged verifikat the totals left out as momsredovisning. The agent VAT
 * report and close check (./vat-close-check.ts) read these, so they show the
 * filed rutor instead of projecting the aggregate a second time.
 */
export interface ComputedVatDeclaration {
  declaration: VatDeclaration
  periodSource: VatPeriodSource
  settlementShapedEntries: VatSettlementShapedEntry[]
}

/**
 * Calculate VAT declaration from the general ledger.
 *
 * Sums posted journal entry lines on the BAS accounts in ACCOUNT_RUTA per the
 * SKV 4700 form mapping. Pure ledger projection: no supplier classification
 * or other side-channel signals.
 *
 *   - ruta 49 = (10 + 11 + 12 + 30 + 31 + 32 + 60 + 61 + 62) - 48
 *
 * INVARIANT: the company's accounting method (faktureringsmetoden vs
 * kontantmetoden) needs no parameter here and must not become one. The method
 * is already baked into journal entry TIMING: kontantmetod companies post
 * VAT-bearing entries at payment date, faktureringsmetod companies at invoice
 * date, so summing posted lines per period is correct for both. A method
 * parameter existed until 2026-07-23 and was silently ignored; it was removed
 * so no future code path can branch on a value that callers hard-code.
 */
export async function computeVatDeclaration(
  supabase: SupabaseClient,
  companyId: string,
  periodType: VatPeriodType,
  year: number,
  period: number,
  options: { fiscalPeriodId?: string } = {}
): Promise<ComputedVatDeclaration> {
  // For yearly VAT this resolves to the räkenskapsår bounds (when a fiscal
  // period is supplied), not the calendar year, or to its months after the
  // periods Skatteverket decided on their own: see resolvePeriodDates.
  const { start, end, source: periodSource, helarsmomsDecisions } = await resolvePeriodDates(
    supabase, companyId, periodType, year, period, options.fiscalPeriodId
  )

  // The rutor, the per-account totals behind them and the per-source_type
  // entry counts for the metadata, from the one definition the settlement
  // proposal reads too (loadVatDeclarationLedger).
  const { totals, sourceTypeCounts, settlementShapedEntries, dynamicVatAccounts, rutor } =
    await loadVatDeclarationLedger(supabase, companyId, start, end)

  // Kundförlust: rutorna 05 to 08 follow the output VAT a write-off or a
  // recovery moved (see customerLossVatAdjustment).
  const customerLoss = await fetchCustomerLossVatAdjustment(supabase, companyId, start, end)
  // Sold anläggningstillgångar: ruta 05 follows the utgående moms of the
  // price, which no account holds (see fetchAssetSales).
  const assetSales = await fetchAssetSalesOfPeriod(supabase, companyId, start, end, dynamicVatAccounts)
  // Advances from customers: ruta 05 follows the utgående moms of the payment,
  // whose price waits on 242x for the delivery (see followCustomerAdvances).
  const { ofPeriod: customerAdvances, paidEarlier: advancesPaidEarlier } = await fetchCustomerAdvancesOfPeriod(supabase, companyId, start, end, dynamicVatAccounts, assetSales, periodType)
  const assetSalesBookedTwice = await fetchAssetSalesBookedTwice(
    supabase, companyId, start, end, assetSales, customerAdvances, dynamicVatAccounts, settlementShapedEntries,
  )
  // Whether a reverse-charge purchase of the period states a deduction
  // share: read only when the output moms in rutor 30-32 is above the input
  // moms on 2645/2647, the one case it can explain.
  const rcInputBalance = Object.values(rcInputTotals(totals)).reduce((sum, t) => sum + t.debit - t.credit, 0)
  const rcDeductionShareStated = rutor.ruta30 + rutor.ruta31 + rutor.ruta32 > rcInputBalance + 0.5
    ? await fetchRcDeductionShareStated(supabase, companyId, start, end)
    : false
  // Förenklad vinstmarginalbeskattning (ML 20 kap. 14 and 15 §§): a company
  // that has said it applies it declares ruta 07 per momssats, each margin
  // less the excess carried from the earlier periods (vmbForenkladOfPeriod).
  // Before the kundförlust adjustment, which stays as it was.
  const vmbForenklad = await vmbForenkladOfPeriod(supabase, companyId, periodType, start, totals, dynamicVatAccounts)
  if (vmbForenklad && vmbForenklad.ruta07 !== null) rutor.ruta07 = vmbForenklad.ruta07
  applyCustomerLossVatAdjustment(rutor, customerLoss)
  for (const sale of [...assetSales, ...customerAdvances]) rutor.ruta05 = roundOre(rutor.ruta05 + sale.underlag)
  // A negative vinstmarginal is declared as 0 in ruta 07 (declareVinstmarginal).
  const negativeVinstmarginal = declareVinstmarginal(rutor)

  // Compute per-rate base amounts from individual revenue accounts. The
  // company's own accounts carry their rate on the konto itself, so they land
  // in the same three buckets: without that, a 3013 company would show a
  // ruta 05 base that none of base25/12/6 accounts for.
  //
  // These three are REPORTING metadata (breakdown.invoices), not check inputs:
  // vat-declaration-checks.ts derives its expected base from the output-VAT
  // rutor (ruta10/0.25 + ruta11/0.12 + ruta12/0.06) and never reads base25/12/6.
  // So an incomplete split understates nothing that gets filed; it only makes
  // the breakdown fail to add up to ruta 05.
  const revenueByRate = {
    base25: 0,  // 3001
    base12: 0,  // 3002
    base6: 0,   // 3003
  }
  for (const [account, rate] of SALES_ACCOUNT_BASES) {
    if (dynamicVatAccounts.explicitAccounts.has(account)) continue
    const t = totals.get(account)
    if (t) revenueByRate[rate] = roundOre(t.credit - t.debit)
  }
  for (const [account, rate] of dynamicVatAccounts.rateByAccount) {
    const t = totals.get(account)
    if (!t) continue
    const bucket = RATE_BUCKET[rate]
    if (!bucket) continue
    revenueByRate[bucket] = roundOre(revenueByRate[bucket] + (t.credit - t.debit))
  }
  revenueByRate.base25 = roundOre(revenueByRate.base25 + customerLoss.base25)
  revenueByRate.base12 = roundOre(revenueByRate.base12 + customerLoss.base12)
  revenueByRate.base6 = roundOre(revenueByRate.base6 + customerLoss.base6)
  for (const { bases } of [...assetSales, ...customerAdvances]) {
    for (const rate of ['base25', 'base12', 'base6'] as const) revenueByRate[rate] = roundOre(revenueByRate[rate] + bases[rate])
  }
  // Accounts the static map ALREADY sums into ruta 05 (3000, the 30xx
  // gruppkonto) but whose rate only exists as the konto's "Standard moms".
  // Rate-only on purpose: their balance is in ruta 05 either way, so adding
  // them to dynamicRuta05.accounts would double the filed figure.
  for (const [account, rate] of dynamicVatAccounts.staticRateByAccount) {
    const t = totals.get(account)
    if (!t) continue
    const bucket = RATE_BUCKET[rate]
    if (!bucket) continue
    revenueByRate[bucket] = roundOre(revenueByRate[bucket] + (t.credit - t.debit))
  }

  // Entry counts by source type for metadata: aggregated by the RPC in the
  // same round trip as the totals (SQL GROUP BY, so a busy VAT period can
  // never truncate the counts).
  const invoiceSources = new Set([
    'invoice_created', 'invoice_paid', 'invoice_cash_payment', 'credit_note',
  ])
  let invoiceCount = 0
  let transactionCount = 0
  for (const [sourceType, n] of Object.entries(sourceTypeCounts)) {
    if (invoiceSources.has(sourceType)) invoiceCount += n
    else if (sourceType === 'bank_transaction') transactionCount += n
  }

  const declaration: VatDeclaration = {
    period: { type: periodType, year, period, start, end },
    rutor,
    // The 2645/2647 pair travels with the declaration so an HTTP caller can run
    // the sharp RC_INPUT_VAT_MISMATCH comparison instead of the ruta 48
    // fallback: see VatDeclaration.rcInputAccountTotals.
    rcInputAccountTotals: rcInputTotals(totals),
    // A stated limited deduction on a reverse-charge purchase of the period:
    // see VatDeclaration.rcDeductionShareStated.
    ...(rcDeductionShareStated ? { rcDeductionShareStated: true } : {}),
    // Per-momssats RC basis balances (44xx/45xx), the downgrade evidence for
    // the per-voucher gap tiering: see VatDeclaration.rcBasisByRate.
    rcBasisByRate: rcBasisTotalsByRate(totals, dynamicVatAccounts),
    // The VMB moms on 2616/2626/2636, for VMB_BASE_VAT_MISMATCH: see
    // VatDeclaration.vmbOutputVatByRate.
    vmbOutputVatByRate: vmbOutputVatByRate(totals, dynamicVatAccounts),
    // The negative margin ruta 07 does not carry, for VMB_NEGATIVE_MARGIN: see
    // VatDeclaration.negativeVinstmarginal.
    ...(negativeVinstmarginal < 0 ? { negativeVinstmarginal } : {}),
    // The answer on förenklad VMB and what it carried: see
    // VatDeclaration.vmbForenklad.
    ...(vmbForenklad ? { vmbForenklad: vmbForenklad.forenklad } : {}),
    // Class 3 balances that reach no ruta, for REVENUE_ACCOUNT_WITHOUT_RUTA:
    // see VatDeclaration.revenueAccountsWithoutRuta.
    revenueAccountsWithoutRuta: revenueAccountsWithoutRuta(totals, dynamicVatAccounts, customerLoss, assetSales),
    // The price of a sold asset or of an advance booked by hand as well, for
    // SALES_OUTPUT_VAT_SHORTFALL: see VatDeclaration.assetSalesBookedTwice.
    ...(assetSalesBookedTwice?.length === 0 ? {} : { assetSalesBookedTwice }),
    // Advances used here and paid in a return that may lack their price, for
    // ADVANCE_PAID_EARLIER: see VatDeclaration.advancesPaidEarlier.
    ...(advancesPaidEarlier.length > 0 ? { advancesPaidEarlier } : {}),
    // Moms accounts whose balance reaches no ruta, for VAT_ACCOUNT_WITHOUT_RUTA:
    // see VatDeclaration.vatAccountsWithoutRuta.
    vatAccountsWithoutRuta: vatAccountsWithoutRuta(totals, dynamicVatAccounts),
    // Where Skatteverket's decisions placed a helårsmoms period, and why: see
    // VatDeclaration.helarsmomsDecisions.
    ...(helarsmomsDecisions ? { helarsmomsDecisions } : {}),
    invoiceCount,
    transactionCount,
    breakdown: {
      invoices: {
        ruta05: rutor.ruta05,
        ruta06: rutor.ruta06,
        ruta07: rutor.ruta07,
        ruta10: rutor.ruta10,
        ruta11: rutor.ruta11,
        ruta12: rutor.ruta12,
        ruta39: rutor.ruta39,
        ruta40: rutor.ruta40,
        base25: revenueByRate.base25,
        base12: revenueByRate.base12,
        base6: revenueByRate.base6,
      },
      transactions: { ruta48: rutor.ruta48 },
      receipts: { ruta48: 0 },
      reverseCharge: {
        ruta20: rutor.ruta20,
        ruta21: rutor.ruta21,
        ruta22: rutor.ruta22,
        ruta23: rutor.ruta23,
        ruta24: rutor.ruta24,
        ruta30: rutor.ruta30,
        ruta31: rutor.ruta31,
        ruta32: rutor.ruta32,
      },
    },
  }
  return { declaration, periodSource, settlementShapedEntries }
}

/**
 * The momsdeklaration as filed (computeVatDeclaration's declaration), for callers
 * that only need the declaration itself.
 */
export async function calculateVatDeclaration(
  supabase: SupabaseClient,
  companyId: string,
  periodType: VatPeriodType,
  year: number,
  period: number,
  options: { fiscalPeriodId?: string } = {}
): Promise<VatDeclaration> {
  return (await computeVatDeclaration(supabase, companyId, periodType, year, period, options)).declaration
}

/**
 * Format period label for display
 */
export function formatPeriodLabel(
  periodType: VatPeriodType,
  year: number,
  period: number
): string {
  switch (periodType) {
    case 'monthly':
      const monthNames = [
        'Januari', 'Februari', 'Mars', 'April', 'Maj', 'Juni',
        'Juli', 'Augusti', 'September', 'Oktober', 'November', 'December'
      ]
      return `${monthNames[period - 1]} ${year}`
    case 'quarterly':
      return `Kvartal ${period} ${year}`
    case 'yearly':
      return `Helår ${year}`
    default:
      return `${year}`
  }
}
