import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ACCOUNT_TO_BOX, BOX_LABELS, isDeclarationVatAccount, isRevenueAccountReadByNumber, vmbBasRate, vmbSalesAccountOf, vmbSoldGoodsAccount, type MomsBox } from '@/lib/vat/moms-box-mapping'
import { isAccountVatBox, isVatBoxAccount, vatBoxRutaMapping } from '@/lib/vat/account-vat-box'
import {
  defaultRateForVatTreatment,
  isAccountVatTreatment,
  isVatTreatmentAllowedForAccountClass,
  NOT_DOMESTIC_SALE,
  resolveVatTreatmentRuta,
  type AccountVatRutaMapping,
} from '@/lib/vat/account-vat-treatment'
import type { VmbMarginGroup, VmbRate } from './vat-vmb-forenklad'

const TAXABLE_RATES = [0.25, 0.12, 0.06]

/**
 * What a class 3 account's momskod says about its revenue: true for momsfri
 * ('exempt', ruta 42), false for every other revenue momskod (25/12/6 %,
 * export, omvänd moms, VMB, OSS, trepartshandel, uttag, frivillig uthyrning:
 * all momspliktig verksamhet), and null when the value is no revenue momskod,
 * so the account's number decides. The NE-bilaga splits R1 and R2 by it, the
 * same column this file reads for the momsdeklaration. Ruta 42 also takes some
 * income of a momspliktig verksamhet without utgående moms (bidrag,
 * försäkringsersättningar); an account coded momsfri for those lands on R2,
 * which SKV 282 utgåva 9 allows ("kan du även redovisa intäkter i din
 * momspliktiga verksamhet i R2 om någon utgående moms inte ska redovisas").
 */
export function revenueMomskodIsMomsfri(treatment: string | null | undefined): boolean | null {
  if (!isAccountVatTreatment(treatment) || !isVatTreatmentAllowedForAccountClass(treatment, 3)) return null
  return treatment === 'exempt'
}
export const RUTA_05_EXCLUDED_ACCOUNTS = new Set([
  '3211', '3212', '3220', '3913',
])
const RUTA_05_STATIC_RATE_ACCOUNTS = new Set(['3000'])
const DOMESTIC_SALES_RATE_BY_SUFFIX: Record<string, number> = { '1': 0.25, '2': 0.12, '3': 0.06 }

/**
 * Infer the domestic-sales VAT rate a class 3 account represents from its
 * number pattern (30x1/30x2/30x3) and a rate-naming account name. Exported
 * for the webshop bulk sweep's revenue-template guard, which must accept an
 * account for a rate exactly when this report logic would count it toward
 * ruta 05 for that rate.
 */
export function inferDomesticSalesRate(accountNumber: string, accountName: string): number | null {
  const accountMatch = /^30\d([123])$/.exec(accountNumber)
  if (!accountMatch || NOT_DOMESTIC_SALE.test(accountName)) return null
  const expectedRate = DOMESTIC_SALES_RATE_BY_SUFFIX[accountMatch[1]]
  const namedRates = new Set(
    [...accountName.matchAll(/\b(25|12|6)\s*%\s*moms\b/gi)].map((match) => Number(match[1]) / 100),
  )
  return namedRates.size === 1 && namedRates.has(expectedRate) ? expectedRate : null
}

/**
 * The chart_of_accounts columns that classify an account for VAT purposes.
 * account_class is optional so callers holding only the number can pass a
 * row straight from a narrower select; it then falls back to the number's
 * leading digit (BAS class).
 */
export interface VatAccountClassificationRow {
  account_number: string
  account_name: string
  account_class?: number
  default_vat_rate: number | string | null
  default_vat_treatment: string | null
}

function accountClassOf(row: VatAccountClassificationRow): number {
  return row.account_class ?? Number(row.account_number.charAt(0))
}

/**
 * The single source of truth for an account's effective VAT rate, precedence
 * included: an explicit momssats always wins, then the rate implied by a
 * configured treatment, and number+name inference (class 3 only) when
 * nothing is configured. fetchDynamicVatAccounts (ruta 05 arithmetic) and
 * the webshop bulk sweep's revenue-template guard both call this, so an
 * account is accepted for a rate exactly when the declaration would count
 * it toward that rate (#1912). Returns null when no rate can be resolved.
 */
export function resolveEffectiveVatRate(row: VatAccountClassificationRow): number | null {
  const accountClass = accountClassOf(row)
  const configured = row.default_vat_rate === null ? null : Number(row.default_vat_rate)
  if (isAccountVatTreatment(row.default_vat_treatment)) {
    return configured ?? defaultRateForVatTreatment(row.default_vat_treatment, accountClass)
  }
  if (accountClass === 3) {
    return configured ?? inferDomesticSalesRate(row.account_number, row.account_name)
  }
  return configured
}

/**
 * Whether a class 3 account is unclassified for VAT: no momskod and no
 * momssats, configured or inferred from its number and name. The test
 * fetchDynamicVatAccounts applies before it lists an account in
 * unconfiguredRevenueAccounts, for a caller that holds one row.
 */
export function isUnclassifiedRevenueAccount(row: VatAccountClassificationRow): boolean {
  if (accountClassOf(row) !== 3 || isAccountVatTreatment(row.default_vat_treatment)) return false
  return resolveEffectiveVatRate(row) === null
}

/**
 * Whether a class 3 account needs a momskod before the declaration can read
 * it: no momskod, no momssats (configured, or inferred from its number and
 * name), not summed by its number and not an account without omsättning. The
 * account's half of revenueAccountsWithoutRuta, which adds the period's
 * balance: the same resolution fetchDynamicVatAccounts runs, for a caller
 * that holds the kontoplan and no period (the import's mapping step, the
 * import result of the books act).
 */
export function revenueAccountNeedsVatCode(row: VatAccountClassificationRow): boolean {
  return isUnclassifiedRevenueAccount(row) && !isRevenueAccountReadByNumber(row.account_number)
}

/**
 * The momsdeklaration box a revenue (class 3) account feeds: a configured
 * treatment wins (its ruta, or null for OSS which is declared outside the
 * momsdeklaration), otherwise the static BAS map. Null when neither
 * classifies the account, which is the common case for company-specific
 * momsfri/export accounts that were never configured.
 */
export function resolveRevenueVatBox(row: VatAccountClassificationRow): MomsBox | null {
  if (isAccountVatTreatment(row.default_vat_treatment)) {
    const mapping = resolveVatTreatmentRuta(
      row.default_vat_treatment,
      accountClassOf(row),
      row.account_number,
    )
    if (!mapping) return null
    const code = mapping.box.replace(/^ruta/, '')
    return code in BOX_LABELS ? (code as MomsBox) : null
  }
  return ACCOUNT_TO_BOX[row.account_number] ?? null
}

/**
 * The momsdeklaration box a revenue (class 3) account's sales actually land
 * in, the way fetchDynamicVatAccounts reaches it: a configured treatment's box
 * (null for OSS), else the static BAS box, else ruta 05 when the account
 * resolves to a taxable Swedish rate (the unconfigured branch, number and
 * name inference included). Null when the declaration does not read the
 * account. The webshop country rules use it to keep a sale taxed abroad out
 * of ruta 05.
 */
export function resolveRevenueDeclarationBox(row: VatAccountClassificationRow): MomsBox | null {
  if (isAccountVatTreatment(row.default_vat_treatment)) return resolveRevenueVatBox(row)
  const staticBox = ACCOUNT_TO_BOX[row.account_number]
  if (staticBox) return staticBox
  if (RUTA_05_EXCLUDED_ACCOUNTS.has(row.account_number)) return null
  const rate = resolveEffectiveVatRate(row)
  return rate !== null && TAXABLE_RATES.includes(rate) ? '05' : null
}

export interface DynamicVatAccounts {
  accounts: string[]
  mappingByAccount: Map<string, AccountVatRutaMapping>
  explicitAccounts: Set<string>
  rateByAccount: Map<string, number>
  staticRateByAccount: Map<string, number>
  rcBasisRateByAccount: Map<string, number>
  /**
   * Class 3 accounts this resolution cannot classify at all: no momskod
   * (treatment) and no momssats, configured or inferred, keyed by account
   * number to the account name. Not summed into any ruta here; the
   * declaration reads them only to tell the user (REVENUE_ACCOUNT_WITHOUT_RUTA,
   * #3387). An account in the fixed BAS ruta map is listed too: that map lives
   * in vat-declaration.ts, which is where revenueAccountsWithoutRuta drops it.
   */
  unconfiguredRevenueAccounts: Map<string, string>
  /**
   * VAT accounts (BAS 2610-2649, isDeclarationVatAccount) without a momsruta
   * of the company's own, keyed by account number to the account name. Not
   * summed into any ruta here; the declaration reads them only to name the
   * ones with a balance no ruta reads (VAT_ACCOUNT_WITHOUT_RUTA). An account
   * in the fixed BAS ruta map is listed too: vatAccountsWithoutRuta in
   * vat-declaration.ts drops it, as revenueAccountsWithoutRuta does.
   */
  unconfiguredVatAccounts: Map<string, string>
}

const emptyDynamicVatAccounts = (): DynamicVatAccounts => ({
  accounts: [], mappingByAccount: new Map(), explicitAccounts: new Set(),
  rateByAccount: new Map(), staticRateByAccount: new Map(),
  rcBasisRateByAccount: new Map(), unconfiguredRevenueAccounts: new Map(),
  unconfiguredVatAccounts: new Map(),
})

/** A chart_of_accounts row as the VAT classification reads it. */
export interface DynamicVatAccountRow {
  account_number: string
  account_name: string
  account_class: number
  default_vat_rate: number | string | null
  default_vat_treatment: string | null
  vat_box?: string | null
}

/** Explicit account treatments win; accounts without one keep BAS fallback. */
export async function fetchDynamicVatAccounts(
  supabase: SupabaseClient,
  companyId: string,
): Promise<DynamicVatAccounts> {
  return dynamicVatAccountsFromRows(await fetchDynamicVatAccountRows(supabase, companyId))
}

/**
 * The kontoplan rows fetchDynamicVatAccounts classifies, for a caller that
 * classifies the kontoplan as a change it judges will leave it (an SIE
 * import's reviewed momskoder).
 */
export async function fetchDynamicVatAccountRows(
  supabase: SupabaseClient,
  companyId: string,
): Promise<DynamicVatAccountRow[]> {
  return fetchAllRows<DynamicVatAccountRow>(
    ({ from, to }) => supabase.from('chart_of_accounts')
      .select('account_number, account_name, account_class, default_vat_rate, default_vat_treatment, vat_box')
      .eq('company_id', companyId)
      // Class 2 rides along for the 26xx momsruta override (vat_box); every
      // other class-2 row is dropped in dynamicVatAccountsFromRows.
      .in('account_class', [2, 3, 4, 5, 6])
      .order('account_number', { ascending: true })
      .range(from, to),
  )
}

/**
 * The company's VAT classification from chart rows already read, for a caller
 * that holds the whole chart (the kontoplan export): the resolution
 * fetchDynamicVatAccounts applies to the rows it reads. Rows outside classes 2
 * to 6 classify nothing, as the read above never selects them.
 */
export function dynamicVatAccountsFromRows(rows: readonly DynamicVatAccountRow[]): DynamicVatAccounts {
  const result = emptyDynamicVatAccounts()
  for (const row of rows) {
    if (row.account_class < 2 || row.account_class > 6) continue
    const account = row.account_number

    if (row.account_class === 2) {
      // A VAT account with an explicit momsruta leaves its BAS box (explicit)
      // and feeds the chosen one. A class-2 row without an override is not a
      // VAT classification at all; a moms account among them is listed, so
      // the declaration can name a balance on it that no ruta reads.
      if (!isVatBoxAccount(account)) continue
      if (!isAccountVatBox(row.vat_box)) {
        if (isDeclarationVatAccount(account)) result.unconfiguredVatAccounts.set(account, row.account_name)
        continue
      }
      result.explicitAccounts.add(account)
      result.mappingByAccount.set(account, vatBoxRutaMapping(row.vat_box))
      result.accounts.push(account)
      continue
    }

    if (isAccountVatTreatment(row.default_vat_treatment)) {
      result.explicitAccounts.add(account)
      const mapping = resolveVatTreatmentRuta(
        row.default_vat_treatment,
        row.account_class,
        row.account_number,
      )
      if (!mapping) continue
      result.mappingByAccount.set(account, mapping)
      // Always include an explicit account in the ledger filter. The Set in
      // fetchVatAccountTotals deduplicates static BAS accounts, while this also
      // covers accounts that exist only in the separate moms-box mirror.
      result.accounts.push(account)
      const rate = resolveEffectiveVatRate(row)
      if (mapping.box === 'ruta05' && rate !== null && TAXABLE_RATES.includes(rate)) {
        const target = ACCOUNT_TO_BOX[account] ? result.staticRateByAccount : result.rateByAccount
        target.set(account, rate)
      }
      if (
        ['ruta20', 'ruta21', 'ruta22', 'ruta23', 'ruta24'].includes(mapping.box) &&
        rate !== null && TAXABLE_RATES.includes(rate)
      ) {
        result.rcBasisRateByAccount.set(account, rate)
      }
      continue
    }

    if (row.account_class !== 3) continue
    const rate = resolveEffectiveVatRate(row)
    if (rate === null) {
      result.unconfiguredRevenueAccounts.set(account, row.account_name)
      continue
    }
    if (!TAXABLE_RATES.includes(rate)) continue
    if (ACCOUNT_TO_BOX[account]) {
      if (RUTA_05_STATIC_RATE_ACCOUNTS.has(account)) {
        result.staticRateByAccount.set(account, rate)
      }
      continue
    }
    if (RUTA_05_EXCLUDED_ACCOUNTS.has(account)) continue
    result.accounts.push(account)
    result.mappingByAccount.set(account, { box: 'ruta05', side: 'credit' })
    result.rateByAccount.set(account, rate)
  }
  addVmbSoldGoodsAccounts(result)
  return result
}

/**
 * Ruta 07 is the margin, not the sale: a VMB sales account in ruta 07 brings
 * the BAS account its sold goods are costed on (3211: 4211, vmbSoldGoodsAccount)
 * into the same ruta on the credit side, so the purchase price lowers the box.
 * Run after every row is read: the cost account sorts after its sales account,
 * and one with a momskod of its own keeps it.
 */
function addVmbSoldGoodsAccounts(result: DynamicVatAccounts): void {
  for (const [account, mapping] of [...result.mappingByAccount]) {
    if (mapping.box !== 'ruta07') continue
    const soldGoods = vmbSoldGoodsAccount(account)
    if (!soldGoods || result.explicitAccounts.has(soldGoods) || result.mappingByAccount.has(soldGoods)) continue
    result.mappingByAccount.set(soldGoods, { box: 'ruta07', side: 'credit' })
    result.accounts.push(soldGoods)
  }
}

/**
 * Each ruta 07 account's margin group under förenklad vinstmarginalbeskattning
 * (./vat-vmb-forenklad.ts): margins are set off, and an excess carried, only
 * within one momssats (ML 2023:200 20 kap. 14 and 15 §§). The momssats set on
 * the account (`statedRate`) counts, else the one BAS names it by (vmbBasRate,
 * 3211: 25 %), else the account is a group of its own. A sold-goods account
 * (4211) joins the group of the sales account it is costed for.
 */
export function vmbMarginGroups(
  ruta07Accounts: readonly string[],
  statedRate: (account: string) => VmbRate | null,
): Map<string, VmbMarginGroup> {
  const groupOf = (salesAccount: string): VmbMarginGroup => {
    const rate = statedRate(salesAccount) ?? vmbBasRate(salesAccount)
    return rate === null
      ? { key: `konto:${salesAccount}`, rate: null }
      : { key: `sats:${Math.round(rate * 100)}`, rate }
  }
  const groups = new Map<string, VmbMarginGroup>()
  for (const account of ruta07Accounts) groups.set(account, groupOf(vmbSalesAccountOf(account) ?? account))
  return groups
}
