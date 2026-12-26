import type { SupabaseClient } from '@supabase/supabase-js'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { class9Warning } from '@/lib/reports/declaration-tie'
import { loadBookedTaxAdjustments } from '@/lib/reports/tax-adjustments'
import { isAccountNumber } from '@/lib/invariants/account-number'
import { formatCurrency } from '@/lib/utils'
import { roundOre, truncateToWholeKronor } from '@/lib/money'
import { companyIdentityFrom } from '@/lib/company/org-number'
import { readRegisteredFormNotice } from '@/lib/company/registered-form'
import { filesIncomeReturn, isEntityType } from '@/lib/company/entity-type'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { revenueMomskodIsMomsfri } from '@/lib/reports/vat-revenue-accounts'
import {
  SIGN_RECLASSIFICATION_RULES,
  isInRanges,
  selectReclassifiedAccounts,
  type AccountRange,
} from '@/lib/reports/sign-reclassification'
import type { FiscalPeriod } from '@/types'
import type {
  NEBalansRuta,
  NEBalansRutor,
  NEDeclaration,
  NEDeclarationRutor,
  NEAccountRange,
  NERuta,
} from './types'
import { NE_ASSET_RUTOR, NE_LIABILITY_RUTOR } from './types'
import { sruSubmitterAddressGap } from '@/lib/reports/sru/submitter-address'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'

/**
 * NE-bilaga (enskild näringsidkare): BAS account balances to rutor R1-R11
 * and the balansräkning B1-B16 (NE_BALANCE_RANGES below).
 *
 * Source: BAS kopplingstabell "NE - Inkomst av näringsverksamhet, Enskilda
 * näringsidkare - övriga" (NE_EJ_K1-Intervall-231002.xlsx, konton i BAS 2023,
 * bas.se/kontoplaner/sru/), the table for a firm that keeps the full BAS chart
 * rather than the förenklat årsbokslut one. A test pins every BAS 2026 class
 * 3-8 account (899x aside) to exactly one range.
 *
 * R11 is the arithmetic of the form, R1+R2+R3+R4 - R5..R10, and must equal
 * the booked result (BAS: 899x). The engine computes both from the same
 * trial balance; an account no range covers is named in a warning and the
 * SRU file is refused, rather than leaving it out of every ruta. A booked
 * periodiseringsfond (881x) or skatt (89xx) refuses it too: an enskild firma
 * claims the first only on the NE-bilaga, and the second is the owner's
 * private tax. Each ruta is in whole kronor, öre truncated toward zero (the
 * NE-bilaga: "Ange belopp i hela kronor"), as on INK2.
 */

/** A range whose balance goes to one ruta whatever its sign. */
function line(start: string, end: string, ruta: NERuta): NEAccountRange {
  return { start, end, income: ruta, cost: ruta }
}

/** BAS (+)/(-): a credit balance is a ränteintäkt (R4), a debit balance a räntekostnad (R8). */
function signed(start: string, end: string): NEAccountRange {
  return { start, end, income: 'R4', cost: 'R8' }
}

/**
 * Disjoint, sorted ranges: an account is in at most one, so order does not
 * matter. BAS lists 30xx-37xx and 39xx on both R1 and R2 ("the ruta follows
 * what is booked on the account"): the split below follows the account's VAT
 * status, R1 for momspliktig (export, VMB and omvänd moms included) and R2
 * for momsfri, with 3100 and 39xx on R2 unless the account says momspliktig.
 * This is the split by BAS number; an account with a momskod of its own is
 * split by that (neRutaForAccount). R3 (bil- och bostadsförmån) has no BAS
 * account.
 */
export const NE_ACCOUNT_RANGES: readonly NEAccountRange[] = [
  line('3000', '3003', 'R1'),
  line('3004', '3004', 'R2'), // Försäljning inom Sverige, momsfri
  line('3005', '3099', 'R1'),
  line('3100', '3100', 'R2'),
  line('3101', '3403', 'R1'),
  line('3404', '3404', 'R2'), // Egna uttag, momsfria
  line('3405', '3799', 'R1'),
  line('3800', '3899', 'R4'), // 38xx
  line('3900', '3912', 'R2'),
  line('3913', '3914', 'R1'), // Frivilligt och övriga momspliktiga hyresintäkter
  line('3915', '3999', 'R2'),
  line('4000', '4999', 'R5'), // 40xx-49xx
  line('5000', '6999', 'R6'), // 50xx-69xx
  line('7000', '7699', 'R7'), // 70xx-76xx
  line('7710', '7719', 'R10'),
  line('7720', '7729', 'R9'),
  line('7730', '7739', 'R10'),
  line('7740', '7749', 'R8'),
  line('7760', '7769', 'R10'),
  line('7770', '7779', 'R9'),
  line('7780', '7789', 'R10'),
  line('7790', '7799', 'R8'),
  line('7810', '7819', 'R10'),
  line('7820', '7829', 'R9'),
  line('7830', '7839', 'R10'),
  line('7840', '7849', 'R9'),
  line('7900', '7999', 'R8'), // 79xx
  line('8010', '8019', 'R4'),
  signed('8020', '8039'),
  line('8070', '8089', 'R8'),
  line('8110', '8119', 'R4'),
  signed('8120', '8139'),
  line('8170', '8189', 'R8'),
  line('8200', '8219', 'R4'),
  // 822x(+/-), 823x(+) on R4 and unsigned on R8, 824x(+/-): signed throughout.
  signed('8220', '8249'),
  line('8250', '8269', 'R4'),
  line('8270', '8289', 'R8'),
  signed('8290', '8299'),
  line('8300', '8319', 'R4'),
  signed('8320', '8339'),
  line('8340', '8349', 'R4'),
  signed('8350', '8359'),
  line('8360', '8369', 'R4'),
  line('8370', '8389', 'R8'),
  line('8390', '8399', 'R4'),
  line('8400', '8429', 'R8'),
  signed('8430', '8439'),
  line('8440', '8449', 'R4'),
  signed('8450', '8459'),
  line('8460', '8469', 'R8'),
  line('8480', '8489', 'R8'),
  signed('8490', '8499'),
  // 88xx (bokslutsdispositioner) exactly as the table lists it: 881x, 886x,
  // 888x and 889x (+/-). 880x, 882x-884x (koncernbidrag, gottgörelser) and
  // 887x are absent, so they have no ruta and refuse the SRU file. 885x is
  // listed on both R9 and R10, to follow what is booked on it: 8852
  // (byggnader och markanläggningar) to R9; 8851 (immateriella), 8853
  // (maskiner och inventarier) and the group account 8850 to R10. The rest of
  // 88xx gets a named warning; a booked periodiseringsfond (881x) or skatt
  // (89xx) refuses the SRU file.
  signed('8810', '8819'),
  line('8850', '8851', 'R10'),
  line('8852', '8852', 'R9'),
  line('8853', '8859', 'R10'),
  signed('8860', '8869'),
  signed('8880', '8899'),
  line('8900', '8989', 'R8'), // 89xx exkl. 899x
]

const REVENUE_RUTOR: ReadonlySet<NERuta> = new Set<NERuta>(['R1', 'R2', 'R3', 'R4'])

/**
 * Balansräkning B1-B16 from the same BAS kopplingstabell (NE_EJ_K1, konton i
 * BAS 2023), the vanligt årsbokslut's. Disjoint and sorted. B10 Eget kapital
 * lists 201x and 205x, but the form defines it as tillgångar - skulder, so it
 * is computed, not summed. B14 Skatteskulder lists no account ("Inget
 * redovisas här"); the förenklat årsbokslut fills it (NE_FORENKLAT_TAX_GROUPS).
 * A balance account no range covers (25xx, 240x, 202x-204x, 206x-209x) is
 * named in a warning and stays out of B11-B16, which leaves it inside B10.
 */
export const NE_BALANCE_RANGES: ReadonlyArray<{ start: string; end: string; ruta: NEBalansRuta }> = [
  { start: '1000', end: '1099', ruta: 'B1' },
  { start: '1100', end: '1129', ruta: 'B2' },
  { start: '1130', end: '1149', ruta: 'B3' },
  { start: '1150', end: '1179', ruta: 'B2' },
  { start: '1180', end: '1189', ruta: 'B3' },
  { start: '1190', end: '1199', ruta: 'B2' },
  { start: '1200', end: '1290', ruta: 'B4' },
  { start: '1291', end: '1291', ruta: 'B3' },
  { start: '1292', end: '1299', ruta: 'B4' },
  { start: '1300', end: '1399', ruta: 'B5' },
  { start: '1400', end: '1499', ruta: 'B6' },
  { start: '1500', end: '1599', ruta: 'B7' },
  { start: '1600', end: '1899', ruta: 'B8' },
  { start: '1900', end: '1999', ruta: 'B9' },
  { start: '2010', end: '2019', ruta: 'B10' },
  { start: '2050', end: '2059', ruta: 'B10' },
  { start: '2100', end: '2199', ruta: 'B11' },
  { start: '2200', end: '2299', ruta: 'B12' },
  { start: '2300', end: '2399', ruta: 'B13' },
  { start: '2410', end: '2419', ruta: 'B13' },
  { start: '2420', end: '2439', ruta: 'B16' },
  { start: '2440', end: '2449', ruta: 'B15' },
  { start: '2450', end: '2459', ruta: 'B16' },
  { start: '2460', end: '2479', ruta: 'B15' },
  { start: '2480', end: '2489', ruta: 'B13' },
  { start: '2490', end: '2499', ruta: 'B16' },
  { start: '2600', end: '2999', ruta: 'B16' },
]

/**
 * Which årsbokslut the NE's balansräkning follows. The file declares a
 * förenklat årsbokslut unless it carries 7023, so the engine fills the
 * balansräkning the förenklat way.
 */
export type NeArsbokslut = 'forenklat' | 'vanligt'

/** The shared momsavräkning rule (2610-2659, settled as one unit). */
const VAT_RULE = (() => {
  const rule = SIGN_RECLASSIFICATION_RULES.find((r) => r.id === 'vat_liability_debit_to_receivable')
  if (!rule) throw new Error('vat_liability_debit_to_receivable is missing from SIGN_RECLASSIFICATION_RULES')
  return rule
})()

/**
 * The förenklat årsbokslut's skatteskulder (Skatteverket, SKV 282 utg. 9).
 * S. 36: "Skatter som redovisas i en moms-, arbetsgivar- eller
 * punktskattedeklaration hör däremot till företaget", and "momsskuld
 * redovisas, tillsammans med skuld för arbetsgivaravgifter och skatt, i ruta
 * B14". S. 37: "Har du en momsfordran ska den inte kvittas mot eventuell skuld
 * för arbetsgivaravgifter och skatt. I stället för du momsfordran till ruta
 * B8". S. 33 lists "Fordran p.g.a. för mycket inbetalda arbetsgivaravgifter
 * respektive avdragen skatt för anställda" under B8.
 *
 * So each declaration is one debt (B14) or one fordran (B8), never netted
 * against another: the momsavräkning (the shared rule's range, netted the way
 * every balance sheet nets it), personalskatt with the arbetsgivaravgifter
 * (one arbetsgivardeklaration, netted), and punktskatter and OSS-moms
 * (2660-2699, each account by its own sign). The vanligt årsbokslut's table
 * (NE_EJ_K1) puts all of them in B16.
 */
export const NE_FORENKLAT_TAX_GROUPS: ReadonlyArray<{
  id: 'moms' | 'arbetsgivare' | 'ovriga'
  ranges: AccountRange[]
  netted: boolean
}> = [
  { id: 'moms', ranges: VAT_RULE.ranges, netted: true },
  { id: 'arbetsgivare', ranges: [{ start: '2710', end: '2719' }, { start: '2730', end: '2731' }], netted: true },
  { id: 'ovriga', ranges: [{ start: '2660', end: '2699' }], netted: false },
]

/**
 * 2732 Avräkning särskild löneskatt is no debt in a förenklat årsbokslut (SKV
 * 282 s. 37): the särskild löneskatt on employees' pensions is booked "som
 * kostnad (debet) och eget kapital (egen insättning). Dessa skatter räknas av
 * mot F-skatten och är därför ingen skuld." No row covers it, so it is named
 * in the warning and stays inside B10.
 */
const NE_FORENKLAT_NO_ROW: AccountRange[] = [{ start: '2732', end: '2732' }]

function forenklatTaxGroup(accountNumber: string) {
  return NE_FORENKLAT_TAX_GROUPS.find((group) => isInRanges(accountNumber, group.ranges)) ?? null
}

/**
 * The balansräkning row a balance account goes to, or null when no range
 * covers it. Under a förenklat årsbokslut a tax account (NE_FORENKLAT_TAX_GROUPS)
 * answers B14, its row as a debt; neBalansFromBalances moves a fordran (its
 * group's net, or the account's own balance, is a debit) to B8.
 */
export function neBalansRutaForAccount(
  accountNumber: string,
  arsbokslut: NeArsbokslut = 'vanligt',
): NEBalansRuta | null {
  if (!isAccountNumber(accountNumber)) return null
  if (arsbokslut === 'forenklat') {
    if (forenklatTaxGroup(accountNumber)) return 'B14'
    if (isInRanges(accountNumber, NE_FORENKLAT_NO_ROW)) return null
  }
  return NE_BALANCE_RANGES.find((r) => accountNumber >= r.start && accountNumber <= r.end)?.ruta ?? null
}

const BALANS_RUTOR: readonly NEBalansRuta[] = [...NE_ASSET_RUTOR, 'B10', ...NE_LIABILITY_RUTOR]

/**
 * B1-B16 from balance accounts' closing balances (debit-positive). Assets
 * are filed debit-positive, B11-B16 credit-positive, each row in whole
 * kronor with the öre dropped; B10 is the difference of those rows, so the
 * balansräkning the form shows always ties. Year-end's result transfer only
 * moves the result between 2010 and the result accounts, so the pre-closing
 * books give the same assets and liabilities as the closed ones.
 */
export function neBalansFromBalances(
  balances: ReadonlyMap<string, number>,
  accountNames: ReadonlyMap<string, string>,
  arsbokslut: NeArsbokslut = 'vanligt',
): {
  balans: NEBalansRutor
  breakdown: NEDeclaration['balansBreakdown']
  unmapped: Array<{ accountNumber: string; accountName: string; balance: number }>
} {
  const raw = Object.fromEntries(BALANS_RUTOR.map((ruta) => [ruta, 0])) as Record<NEBalansRuta, number>
  const breakdown = Object.fromEntries(
    BALANS_RUTOR.map((ruta) => [ruta, { accounts: [] as NEDeclaration['balansBreakdown']['B1']['accounts'], total: 0 }]),
  ) as NEDeclaration['balansBreakdown']
  const unmapped: Array<{ accountNumber: string; accountName: string; balance: number }> = []
  const place = (ruta: NEBalansRuta, accountNumber: string, accountName: string, balance: number) => {
    const amount = NE_ASSET_RUTOR.includes(ruta) ? balance : -balance
    raw[ruta] += amount
    breakdown[ruta].accounts.push({ accountNumber, accountName, amount: truncateToWholeKronor(amount) })
  }
  // Förenklat: each tax group is one debt (B14) or one fordran (B8), decided
  // once every account is read (NE_FORENKLAT_TAX_GROUPS).
  const taxAccounts = new Map<string, Array<{ accountNumber: string; accountName: string; balance: number }>>()
  for (const [accountNumber, balance] of balances) {
    if (Math.abs(balance) < 0.01 || !/^[12]/.test(accountNumber)) continue
    const accountName = accountNames.get(accountNumber) || `Konto ${accountNumber}`
    const taxGroup = arsbokslut === 'forenklat' ? forenklatTaxGroup(accountNumber) : null
    if (taxGroup) {
      taxAccounts.set(taxGroup.id, [...(taxAccounts.get(taxGroup.id) ?? []), { accountNumber, accountName, balance }])
      continue
    }
    const ruta = neBalansRutaForAccount(accountNumber, arsbokslut)
    // B10 is computed below as tillgångar minus skulder, so an equity account
    // needs no row. Every BAS class 20 account is eget kapital, including the
    // aktiebolag ones (2091, 2099) that books imported from another system
    // carry; the table names only 2010-2019 and 2050-2059.
    if (ruta === 'B10' || accountNumber.startsWith('20')) continue
    if (!ruta) {
      unmapped.push({ accountNumber, accountName, balance })
      continue
    }
    place(ruta, accountNumber, accountName, balance)
  }
  for (const group of NE_FORENKLAT_TAX_GROUPS) {
    const accounts = taxAccounts.get(group.id) ?? []
    // A netted group's net debit is a fordran; the moms net is the shared rule's.
    const netIsFordran =
      group.id === 'moms'
        ? selectReclassifiedAccounts(VAT_RULE, new Map(accounts.map((a) => [a.accountNumber, a.balance]))).length > 0
        : roundOre(accounts.reduce((sum, a) => sum + a.balance, 0)) > 0
    for (const a of accounts) {
      const fordran = group.netted ? netIsFordran : a.balance > 0
      place(fordran ? 'B8' : 'B14', a.accountNumber, a.accountName, a.balance)
    }
  }
  const balans = Object.fromEntries(
    BALANS_RUTOR.map((ruta) => [ruta, truncateToWholeKronor(raw[ruta])]),
  ) as unknown as NEBalansRutor
  balans.B10 =
    NE_ASSET_RUTOR.reduce((sum, ruta) => sum + balans[ruta], 0)
    - NE_LIABILITY_RUTOR.reduce((sum, ruta) => sum + balans[ruta], 0)
  for (const ruta of BALANS_RUTOR) breakdown[ruta].total = balans[ruta]
  return { balans, breakdown, unmapped }
}

/**
 * The ruta an account balance goes to, or null when no range covers the
 * account. `balance` is debit minus credit.
 *
 * `vatTreatment` is the account's own momskod. On an account the ranges send
 * to R1 or R2 it decides, as the momsdeklaration reads it: momsfri ('exempt',
 * ruta 42) is R2 and any other revenue momskod is R1 (revenueMomskodIsMomsfri).
 * Skatteverket, "Deklarera enskild näringsverksamhet": "I R1 redovisar du
 * intäkter från din momspliktiga verksamhet. Det gäller även om du inte
 * redovisar någon utgående moms på intäkten" and "I R2 redovisar du intäkter
 * som hör till momsfri verksamhet"; SKV 282 utgåva 9, "Beräkning av momsfria
 * intäkter (R2)". Without a revenue momskod the account's number decides.
 */
export function neRutaForAccount(
  accountNumber: string,
  balance: number,
  vatTreatment?: string | null,
): NERuta | null {
  if (!isAccountNumber(accountNumber)) return null
  const range = NE_ACCOUNT_RANGES.find((r) => accountNumber >= r.start && accountNumber <= r.end)
  if (!range) return null
  const ruta = balance < 0 ? range.income : range.cost
  if (ruta !== 'R1' && ruta !== 'R2') return ruta
  const momsfri = revenueMomskodIsMomsfri(vatTreatment)
  if (momsfri === null) return ruta
  return momsfri ? 'R2' : 'R1'
}

/**
 * The momskod on each class 3 account that has one, the column the
 * momsdeklaration reads (fetchDynamicVatAccounts), so R1 and R2 split the
 * revenue the way ruta 05-42 do.
 */
async function fetchRevenueVatTreatments(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Map<string, string>> {
  const rows = await fetchAllRows<{ account_number: string; default_vat_treatment: string | null }>(
    ({ from, to }) =>
      supabase
        .from('chart_of_accounts')
        .select('account_number, default_vat_treatment')
        .eq('company_id', companyId)
        .eq('account_class', 3)
        .not('default_vat_treatment', 'is', null)
        .order('account_number', { ascending: true })
        .range(from, to),
  )
  const treatments = new Map<string, string>()
  for (const row of rows) {
    if (row.default_vat_treatment) treatments.set(row.account_number, row.default_vat_treatment)
  }
  return treatments
}

/** An income statement account: class 3-8, except the result accounts 899x. */
function isResultAccount(accountNumber: string): boolean {
  return /^[3-8]/.test(accountNumber) && !accountNumber.startsWith('899')
}

/** Bokslutsdispositioner (88xx): AB accounts an enskild firma normally does not use. */
function isBokslutsdisposition(accountNumber: string): boolean {
  return accountNumber >= '8800' && accountNumber <= '8899'
}

/**
 * Accounts an enskild firma never books, though the table gives them a ruta.
 * Each refuses the SRU file; the amount stays in its ruta, so R11 is still
 * the booked result.
 */
const NEVER_BOOKED_BY_ENSKILD_FIRMA: ReadonlyArray<{ start: string; end: string; explain: string }> = [
  {
    // Avsättning and återföring are made only on the NE-bilaga, the opposite of an AB.
    start: '8810',
    end: '8819',
    explain:
      'bokför en periodiseringsfond. En enskild firma bokför inte periodiseringsfond: avsättning och ' +
      'återföring görs bara i deklarationen (NE-bilagan R34 och R32). SRU-filen kan inte laddas ner ' +
      'förrän periodiseringsfonden är borttagen ur bokföringen.',
  },
  {
    // Preliminär- and slutskatt are the owner's private tax: an eget uttag (2013), never a cost.
    start: '8900',
    end: '8989',
    explain:
      'bokför skatt som en kostnad. En enskild firma bokför inte skatt i resultaträkningen: preliminärskatt ' +
      'och slutlig skatt är ägarens egen skatt och bokförs som eget uttag (2013), återbetald skatt som ' +
      'egen insättning (2018). SRU-filen kan inte laddas ner förrän skatten är ombokad.',
  },
]

/** "1 234,56 kr debet": a balance as a bookkeeper reads it. */
function describeBalance(balance: number): string {
  const side = balance < 0 ? 'kredit' : 'debet'
  return `${formatCurrency(Math.abs(balance), 'SEK', { minimumFractionDigits: 2 })} ${side}`
}

/** "8470 Egen post (100,00 kr debet), 8811 ...": accounts named for a warning. */
function nameAccounts(accounts: Array<{ accountNumber: string; accountName: string; balance: number }>): string {
  return accounts
    .map((a) => `${a.accountNumber} ${a.accountName} (${describeBalance(a.balance)})`)
    .join(', ')
}

/**
 * Generate NE declaration for a fiscal period
 */
export async function generateNEDeclaration(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string
): Promise<NEDeclaration> {

  // Fetch fiscal period
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('*')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  // Fetch company settings
  const { data: settings } = await supabase
    .from('company_settings')
    .select('company_name, org_number, entity_type, address_line1, postal_code, city, email')
    .eq('company_id', companyId)
    .single()

  const { orgNumber, entityType } = await companyIdentityFrom(supabase, companyId, settings)

  if (!isEntityType(entityType) || filesIncomeReturn(entityType) !== 'NE') {
    throw new Error('NE declaration is only for enskild firma (sole proprietorship)')
  }

  // R1-R11 are an income statement, so read the PRE-CLOSING books. The
  // resultatavslut zeroes every P&L account against 2019/2099 at year-end, and
  // NE-bilaga is always filed after bokslut, so including it would report an
  // empty näringsverksamhet. 'exclude-final' drops only the result transfer
  // into equity (ours, or one booked in the previous system or by hand):
  // avskrivningar and other bokslut entries also carry source_type 'year_end'
  // and belong on the form.
  const [trialBalance, registeredForm] = await Promise.all([
    generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'exclude-final' }),
    // An aktiebolag or a handelsbolag set up as an enskild firma files INK2 or INK4, not an NE.
    readRegisteredFormNotice(supabase, companyId, orgNumber, entityType),
  ])
  const revenueVatTreatments = await fetchRevenueVatTreatments(supabase, companyId)

  const accountNameMap = new Map<string, string>()
  const accountBalances = new Map<string, number>()
  for (const row of trialBalance.rows) {
    accountNameMap.set(row.account_number, row.account_name)
    accountBalances.set(
      row.account_number,
      (Number(row.closing_debit) || 0) - (Number(row.closing_credit) || 0),
    )
  }

  // Map account balances to NE rutor
  const rutor: NEDeclarationRutor = {
    R1: 0,
    R2: 0,
    R3: 0,
    R4: 0,
    R5: 0,
    R6: 0,
    R7: 0,
    R8: 0,
    R9: 0,
    R10: 0,
    R11: 0,
  }

  const breakdown: Record<keyof NEDeclarationRutor, {
    accounts: Array<{ accountNumber: string; accountName: string; amount: number }>
    total: number
  }> = {
    R1: { accounts: [], total: 0 },
    R2: { accounts: [], total: 0 },
    R3: { accounts: [], total: 0 },
    R4: { accounts: [], total: 0 },
    R5: { accounts: [], total: 0 },
    R6: { accounts: [], total: 0 },
    R7: { accounts: [], total: 0 },
    R8: { accounts: [], total: 0 },
    R9: { accounts: [], total: 0 },
    R10: { accounts: [], total: 0 },
    R11: { accounts: [], total: 0 },
  }

  const warnings: string[] = []
  const unmapped: Array<{ accountNumber: string; accountName: string; balance: number }> = []
  const neverBooked = NEVER_BOOKED_BY_ENSKILD_FIRMA.map(() =>
    [] as Array<{ accountNumber: string; accountName: string; balance: number }>,
  )
  // Unrounded ruta sums and the booked result, both in öre, from the same rows.
  const rawRutor: Record<NERuta, number> = {
    R1: 0, R2: 0, R3: 0, R4: 0, R5: 0, R6: 0, R7: 0, R8: 0, R9: 0, R10: 0,
  }
  let bookedResult = 0

  for (const [accountNumber, balance] of accountBalances) {
    if (Math.abs(balance) < 0.01) continue
    if (!isResultAccount(accountNumber)) continue

    bookedResult -= balance
    const accountName = accountNameMap.get(accountNumber) || `Konto ${accountNumber}`
    const ruta = neRutaForAccount(accountNumber, balance, revenueVatTreatments.get(accountNumber))
    if (!ruta) {
      unmapped.push({ accountNumber, accountName, balance })
      continue
    }

    // Net balance is debit - credit: revenue rutor carry it negated, cost
    // rutor as is, so a credit on a cost account reduces its ruta.
    const amount = REVENUE_RUTOR.has(ruta) ? -balance : balance
    rawRutor[ruta] += amount
    breakdown[ruta].accounts.push({ accountNumber, accountName, amount: truncateToWholeKronor(amount) })

    const never = NEVER_BOOKED_BY_ENSKILD_FIRMA.findIndex(
      (r) => accountNumber >= r.start && accountNumber <= r.end,
    )
    if (never >= 0) {
      neverBooked[never].push({ accountNumber, accountName, balance })
    } else if (isBokslutsdisposition(accountNumber)) {
      warnings.push(
        `Konto ${accountNumber} ${accountName} (${describeBalance(balance)}) är ett konto för ` +
          `bokslutsdispositioner som en enskild firma normalt inte använder. Beloppet ` +
          `ingår i ${ruta} enligt BAS kopplingstabell för NE; kontrollera bokföringen.`,
      )
    }
  }
  bookedResult = roundOre(bookedResult)

  // Whole kronor, öre truncated toward zero (the NE-bilaga: "Ange belopp i hela kronor")
  for (const key of Object.keys(rawRutor) as NERuta[]) {
    rutor[key] = truncateToWholeKronor(rawRutor[key])
    breakdown[key].total = rutor[key]
  }

  // Calculate R11 (Årets resultat)
  // Result = Revenue (R1+R2+R3+R4) - Expenses (R5+R6+R7+R8+R9+R10)
  const totalRevenue = rutor.R1 + rutor.R2 + rutor.R3 + rutor.R4
  const totalExpenses = rutor.R5 + rutor.R6 + rutor.R7 + rutor.R8 + rutor.R9 + rutor.R10
  rutor.R11 = totalRevenue - totalExpenses
  breakdown.R11.total = rutor.R11

  // R11 may differ from the booked result only by the öre truncation of
  // R1-R10: compared unrounded, the two are equal to the öre unless an
  // account is missing from the rutor.
  const unroundedR11 = roundOre(
    rawRutor.R1 + rawRutor.R2 + rawRutor.R3 + rawRutor.R4 -
      (rawRutor.R5 + rawRutor.R6 + rawRutor.R7 + rawRutor.R8 + rawRutor.R9 + rawRutor.R10),
  )
  const unexplained = roundOre(bookedResult - unroundedR11)
  const sruBlockers: string[] = registeredForm?.stops ? [registeredForm.text] : []
  if (unmapped.length > 0 || unexplained !== 0) {
    const parts: string[] = []
    if (unmapped.length > 0) {
      const named = nameAccounts(unmapped)
      parts.push(
        unmapped.length === 1
          ? `Konto ${named} hör inte till någon ruta i NE-bilagan.`
          : `Kontona ${named} hör inte till någon ruta i NE-bilagan.`,
      )
    }
    if (unexplained !== 0) {
      parts.push(
        `R11 blir ${formatCurrency(rutor.R11)} men bokfört resultat är ${formatCurrency(bookedResult, 'SEK', { minimumFractionDigits: 2 })}.`,
      )
    }
    parts.push('SRU-filen kan inte laddas ner förrän beloppen är bokförda på BAS-konton som hör till en ruta.')
    sruBlockers.push(parts.join(' '))
  }
  NEVER_BOOKED_BY_ENSKILD_FIRMA.forEach((r, i) => {
    const accounts = neverBooked[i]
    if (accounts.length === 0) return
    sruBlockers.push(`${accounts.length === 1 ? 'Konto' : 'Kontona'} ${nameAccounts(accounts)} ${r.explain}`)
  })
  // No ruta takes class 9. Off zero, a cost or an income moved there is missing from R1-R10.
  const class9 = class9Warning(trialBalance.rows)
  if (class9) sruBlockers.push(class9)
  // A register form that does not stop the file leads the warnings after the reasons.
  if (registeredForm && !registeredForm.stops) warnings.unshift(registeredForm.text)
  warnings.unshift(...sruBlockers)
  // INFO.SRU names the submitter's postnummer and postort, but the NE is
  // imported in the e-tjänst Inkomstdeklaration 1 from BLANKETTER.SRU alone,
  // so a missing address leaves INFO.SRU out of the zip instead of refusing.
  const addressGap = sruSubmitterAddressGap({ postalCode: settings?.postal_code, city: settings?.city })
  if (addressGap) {
    warnings.push(
      `${addressGap} INFO.SRU lämnas därför utanför ZIP-filen. Importen i e-tjänsten Inkomstdeklaration 1 läser bara BLANKETTER.SRU, så filen fungerar ändå; fyll i adressen under Inställningar → Företaget → Företagsuppgifter.`,
    )
  }

  // Balansräkning B1-B16 from the same rows, the förenklat way: the SRU file
  // declares a förenklat årsbokslut (it carries no 7023).
  const balansResult = neBalansFromBalances(accountBalances, accountNameMap, 'forenklat')
  if (balansResult.unmapped.length > 0) {
    const named = nameAccounts(balansResult.unmapped)
    warnings.push(
      `${balansResult.unmapped.length === 1 ? 'Konto' : 'Kontona'} ${named} hör inte till någon rad i NE-bilagans balansräkning. ` +
        `B14 Skatteskulder tar skulder för moms, punktskatt, arbetsgivaravgifter och personalskatt. ` +
        `Preliminärskatt och slutlig skatt är ägarens egen skatt och bokförs som eget uttag (2013); ` +
        `särskild löneskatt och fastighetsskatt bokförs som kostnad mot egen insättning (2018) och är ingen skuld. ` +
        `Beloppet ingår därför i B10 Eget kapital; kontrollera bokföringen.`,
    )
  }

  // Add warnings
  if (!(period as FiscalPeriod).is_closed) {
    warnings.push('Räkenskapsåret är inte stängt; deklarationen kan genereras, men siffrorna kan ändras om fler bokföringar görs.')
  }

  if (rutor.R11 === 0 && totalRevenue === 0) {
    warnings.push('Inga bokförda intäkter eller kostnader hittades för perioden.')
  }

  // Sida 2 R13 and R14: representation, föreningsavgifter, böter and the
  // skattekonto's kostnadsränta added back, its inkomstränta taken out
  // (Skatteverket, "Skattemässiga justeringar" for the NE-bilaga), read the
  // way INK2S reads them, from the same trial balance as R1-R11.
  const adjustments = await loadBookedTaxAdjustments(supabase, companyId, fiscalPeriodId, entityType, trialBalance.rows)
  const sida2Items = (type: 'non_deductible_expense' | 'non_taxable_income') =>
    adjustments.items
      .filter((item) => item.included && item.amount > 0 && item.adjustmentType === type)
      .map((item) => ({ accountNumber: item.accountNumber, description: item.description, amount: item.amount }))
  const sida2 = {
    R12: rutor.R11,
    R13: truncateToWholeKronor(adjustments.nonDeductibleExpenses),
    R14: truncateToWholeKronor(adjustments.nonTaxableIncome),
  }

  return {
    fiscalYear: {
      id: period.id,
      name: period.name,
      start: period.period_start,
      end: period.period_end,
      isClosed: period.is_closed,
    },
    rutor,
    breakdown,
    balans: balansResult.balans,
    balansBreakdown: balansResult.breakdown,
    sida2,
    sida2Breakdown: {
      R13: { items: sida2Items('non_deductible_expense'), total: sida2.R13 },
      R14: { items: sida2Items('non_taxable_income'), total: sida2.R14 },
    },
    companyInfo: {
      companyName: settings?.company_name || 'Okänt företag',
      orgNumber,
      entityType,
      addressLine1: settings?.address_line1 || null,
      postalCode: settings?.postal_code || null,
      city: settings?.city || null,
      email: settings?.email || null,
    },
    warnings,
    bookedResult,
    resultWithOre: unroundedR11,
    sruBlockers,
    registeredForm,
  }
}
