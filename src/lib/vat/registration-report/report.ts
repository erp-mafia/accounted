import { isZeroOre, multiplyDivideOre, roundOre, roundToWholeKronor, sumOre } from '@/lib/money'
import { voucherOf, type RegistrationClassification, type RegistrationFigure } from './classify'
import { accountSide, append, byDayAndNumber, SALE_KIND, type RegistrationAccount } from './movement'
import { assumedFiling } from './period'
import { euSalesListOf, registrationCovers, type VatRegistrationPurpose } from '@/lib/vat/vat-registration-rules'
import { lacksRate, registrationReturnForm, type TranslatedFigure } from './return-lines'
import type {
  BuyerNumberProblem,
  RegistrationDocument,
  RegistrationEuSalesRow,
  RegistrationFigureLine,
  RegistrationPurchaseKind,
  RegistrationPurchasesRow,
  RegistrationSaleKind,
  RegistrationSalesRow,
  RegistrationTieOutRow,
  RegistrationVoucher,
  RegistrationWarning,
  VatRegistrationReport,
} from './types'

/**
 * The report of a VAT registration in another country, from what ./classify.ts
 * made of each verifikat: amounts in the return's currency, sums per kind and
 * rate, the EU sales per buyer, the return's lines and the tie to the ledger.
 *
 * Pure. Every figure is translated at its own rate and then added, so the sum
 * of the rows shown is the total shown.
 */

const SALE_ORDER: readonly RegistrationSaleKind[] = ['local', 'reverse_charge', 'eu', 'export']
const PURCHASE_ORDER: readonly RegistrationPurchaseKind[] = ['local_vat', 'local_reverse_charge', 'eu_acquisition', 'import', 'unknown']

/** SEK per unit of the return's currency on the days no document said one, as published. */
export interface PublishedRates {
  source: 'ecb'
  byDate: ReadonlyMap<string, number>
}

export interface BuildReportInput {
  registration: VatRegistrationReport['registration']
  period: VatRegistrationReport['period']
  accounts: readonly RegistrationAccount[]
  classification: RegistrationClassification
  /** Per verifikat, the day a published rate is read for where that is not its own (./rate-days.ts). */
  rateDays: ReadonlyMap<string, string>
  publishedRates: PublishedRates | null
  /** Each account's debit less credit in the period, read apart from the verifikat. */
  ledger: ReadonlyMap<string, number>
  missingDocuments: MissingDocuments
}

/** Invoices under the registration that belong to the period and are in none of its figures. */
export interface MissingDocuments {
  /** No verifikat stands for them. */
  unbooked: readonly RegistrationDocument[]
  /** Booked in the period, but not on the registration's accounts. */
  elsewhere: readonly RegistrationDocument[]
  /** Booked on a day in another period, whose figures hold them. */
  otherPeriod: readonly RegistrationDocument[]
}

export interface BuiltReport {
  report: VatRegistrationReport
  lines: RegistrationFigureLine[]
}

const rateDayOf = ({ voucher }: RegistrationFigure, rateDays: ReadonlyMap<string, string>) =>
  rateDays.get(voucher.journal_entry_id) ?? voucher.entry_date

/** The days a published rate is needed for: those of the figures whose verifikat and document say none. */
export function datesWithoutRate(figures: readonly RegistrationFigure[], rateDays: ReadonlyMap<string, string>): string[] {
  return [...new Set(figures.filter((figure) => figure.own_rate === null).map((figure) => rateDayOf(figure, rateDays)))].sort()
}

/** Adds, or null once an amount is missing: a sum without one of its parts is no figure. */
const plus = (a: number | null, b: number | null) => (a === null || b === null ? null : roundOre(a + b))

function translate(figure: RegistrationFigure, rate: number | null): TranslatedFigure {
  const inCurrency = (sek: number) => (sek === 0 ? 0 : rate === null ? null : multiplyDivideOre(sek, 1, rate))
  return {
    ...figure,
    base: figure.base_in_currency ?? (figure.base_sek === null ? null : inCurrency(figure.base_sek)),
    vat: inCurrency(figure.vat_sek),
    deductible: inCurrency(figure.deductible_sek),
    asset_deductible: inCurrency(figure.asset_deductible_sek),
  }
}

function grouped<T>(items: readonly T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>()
  for (const item of items) append(groups, keyOf(item), item)
  return [...groups.values()]
}

const vouchersOf = (figures: readonly RegistrationFigure[]) => new Set(figures.map((figure) => figure.voucher.journal_entry_id)).size
const accountsOf = (figures: readonly RegistrationFigure[]) => [...new Set(figures.flatMap((figure) => figure.accounts))].sort()
const addUp = (figures: readonly TranslatedFigure[], pick: (figure: TranslatedFigure) => number | null) =>
  figures.reduce<number | null>((sum, figure) => plus(sum, pick(figure)), 0)

/** Rates from the highest; what has none last. */
const byRate = (a: { rate: number | null }, b: { rate: number | null }) => (b.rate ?? -1) - (a.rate ?? -1)

function salesRows(figures: readonly TranslatedFigure[]): RegistrationSalesRow[] {
  return grouped(figures, (figure) => `${figure.kind}|${figure.rate}`)
    .map((group): RegistrationSalesRow => {
      const credited = group.filter((figure) => figure.reduces)
      return {
        kind: group[0].kind as RegistrationSaleKind,
        rate: group[0].rate,
        base: addUp(group, (figure) => figure.base),
        vat: addUp(group, (figure) => figure.vat),
        base_sek: sumOre(group.map((figure) => figure.base_sek ?? 0)),
        vat_sek: sumOre(group.map((figure) => figure.vat_sek)),
        credited_base: addUp(credited, (figure) => figure.base),
        credited_vat: addUp(credited, (figure) => figure.vat),
        accounts: accountsOf(group),
        voucher_count: vouchersOf(group),
      }
    })
    .sort((a, b) => SALE_ORDER.indexOf(a.kind) - SALE_ORDER.indexOf(b.kind) || byRate(a, b))
}

function purchasesRows(figures: readonly TranslatedFigure[]): RegistrationPurchasesRow[] {
  return grouped(figures, (figure) => `${figure.kind}|${figure.rate}|${figure.base_sek === null}`)
    .map((group): RegistrationPurchasesRow => ({
      kind: group[0].kind as RegistrationPurchaseKind,
      rate: group[0].rate,
      base: addUp(group, (figure) => figure.base),
      base_sek: group[0].base_sek === null ? null : sumOre(group.map((figure) => figure.base_sek ?? 0)),
      vat_owed: addUp(group, (figure) => figure.vat),
      vat_owed_sek: sumOre(group.map((figure) => figure.vat_sek)),
      vat_deductible: addUp(group, (figure) => figure.deductible),
      vat_deductible_sek: sumOre(group.map((figure) => figure.deductible_sek)),
      accounts: accountsOf(group),
      voucher_count: vouchersOf(group),
    }))
    .sort((a, b) => PURCHASE_ORDER.indexOf(a.kind) - PURCHASE_ORDER.indexOf(b.kind) || byRate(a, b))
}

const missingLast = (a: string | null, b: string | null) =>
  Number(a === null) - Number(b === null) || (a ?? '').localeCompare(b ?? '')

/** One row per VAT number, as the country's list of EU sales is kept; per customer, then together, where there is none. */
function euSalesRows(figures: readonly TranslatedFigure[], list: ReturnType<typeof euSalesListOf>): RegistrationEuSalesRow[] {
  const whole = (amount: number | null) => (amount === null ? null : roundToWholeKronor(amount))
  return grouped(figures, ({ buyer }) => buyer?.vat_number ?? `?${buyer?.customer_id ?? ''}`)
    .map((group): RegistrationEuSalesRow => {
      const { buyer } = group[0]
      const credited = group.filter((figure) => figure.reduces)
      const listed = list === 'credited_apart' ? group.filter((figure) => !figure.reduces) : group
      return {
        buyer_vat_number: buyer?.vat_number ?? null,
        buyer_name: buyer?.name ?? null,
        customer_id: buyer?.customer_id ?? null,
        amount: addUp(group, (figure) => figure.base),
        amount_sek: sumOre(group.map((figure) => figure.base_sek ?? 0)),
        return_amount: list && whole(addUp(listed, (figure) => figure.base)),
        return_credited: list === 'credited_apart' ? whole(addUp(credited, (figure) => figure.base && -figure.base)) : null,
        voucher_count: vouchersOf(group),
        problem: buyer ? buyer.problem : 'missing',
      }
    })
    .sort((a, b) => missingLast(a.buyer_vat_number, b.buyer_vat_number) || missingLast(a.buyer_name, b.buyer_name))
}

/**
 * The rows shown against the ledger, per purpose (and per rate, for sales in
 * the country): the accounts' movement, read apart from the verifikat, less
 * the figures and what was left out of them on purpose must be nothing.
 */
function tieOut(
  input: BuildReportInput,
  sales: readonly RegistrationSalesRow[],
  purchases: readonly RegistrationPurchasesRow[],
): VatRegistrationReport['tie_out'] {
  const shown = (purpose: VatRegistrationPurpose, rate: number | null): number => {
    if (purpose === 'output_vat') return sumOre(sales.map((row) => row.vat_sek))
    if (purpose === 'output_vat_self') return sumOre(purchases.map((row) => row.vat_owed_sek))
    if (purpose === 'input_vat') return sumOre(purchases.map((row) => row.vat_deductible_sek))
    return sumOre(sales.filter((row) => row.kind === SALE_KIND[purpose] && row.rate === rate).map((row) => row.base_sek))
  }
  const groups = grouped(
    input.accounts
      .filter((account) => account.purpose !== 'settlement')
      .map((account) => ({
        number: account.account_number,
        purpose: account.purpose === 'input_vat_self' ? 'input_vat' as const : account.purpose,
        rate: account.purpose === 'sales_local' ? account.rate : null,
      })),
    (account) => `${account.purpose}|${account.rate}`,
  )
  const rows = groups.map((group): RegistrationTieOutRow => {
    const { purpose, rate } = group[0]
    const leftOut = group.map((account) => input.classification.leftOutByAccount.get(account.number))
    const debitLessCredit = sumOre(group.map((account) => input.ledger.get(account.number) ?? 0))
    const row = {
      purpose,
      rate,
      accounts: group.map((account) => account.number).sort(),
      ledger_sek: roundOre(-accountSide(purpose) * debitLessCredit) + 0,
      figures_sek: shown(purpose, rate),
      settled_sek: sumOre(leftOut.map((value) => value?.settled_sek ?? 0)),
      unplaced_sek: sumOre(leftOut.map((value) => value?.unplaced_sek ?? 0)),
      other_sek: sumOre(leftOut.map((value) => value?.other_sek ?? 0)),
    }
    return { ...row, difference_sek: roundOre(row.ledger_sek - row.figures_sek - row.settled_sek - row.unplaced_sek - row.other_sek) }
  }).filter((row) => [row.ledger_sek, row.figures_sek, row.settled_sek, row.unplaced_sek, row.other_sek].some((value) => value !== 0))
  return { rows, ok: rows.every((row) => isZeroOre(row.difference_sek)) }
}

/** The ledger answers verifikat in no order a reader knows. */
const inOrder = <Voucher extends RegistrationVoucher>(vouchers: Iterable<Voucher>): Voucher[] => [...vouchers].sort(byDayAndNumber)

const distinct = (vouchers: readonly RegistrationVoucher[]): RegistrationVoucher[] =>
  inOrder(new Map(vouchers.map((voucher) => [voucher.journal_entry_id, voucherOf(voucher)])).values())

const PROBLEM_TEXT: Record<BuyerNumberProblem, { code: string; sv: string; en: string }> = {
  missing: {
    code: 'eu_buyer_missing',
    sv: 'En försäljning till ett annat EU-land saknar köparens momsnummer. Utan ett giltigt nummer är villkoren för 0 % moms inte uppfyllda. Den räknas i försäljningen men kan inte stå på landets lista över EU-försäljning.',
    en: "A sale to another EU country has no VAT number for the buyer. Without a valid number the conditions for 0% VAT are not met. It counts in the sales but cannot be on the country's EU sales list.",
  },
  malformed: {
    code: 'eu_buyer_malformed',
    sv: 'En köpares momsnummer har fel form för sitt land. Rätta det på kundkortet.',
    en: "A buyer's VAT number does not have the form of its country. Correct it on the customer card.",
  },
  not_other_eu_country: {
    code: 'eu_buyer_not_other_country',
    sv: 'En köpares momsnummer är inte från ett annat EU-land än registreringens. Kontrollera om försäljningen ska ha landets moms.',
    en: "A buyer's VAT number is not from an EU country other than the registration's. Check whether the sale should carry the country's VAT.",
  },
}

/** Where the country declares what was credited apart from the sales (France), a difference between them says too little. */
const nettedSales = ({ registration, classification }: BuildReportInput): readonly RegistrationVoucher[] =>
  (euSalesListOf(registration) === 'credited_apart' ? classification.salesNetted : [])

function warnings(input: BuildReportInput, figures: readonly TranslatedFigure[], tie: VatRegistrationReport['tie_out']): RegistrationWarning[] {
  const { classification: found } = input
  const list: RegistrationWarning[] = []
  const add = (code: string, message_sv: string, message_en: string, vouchers: RegistrationVoucher[] = [], documents: RegistrationDocument[] = []) =>
    list.push({ code, message_sv, message_en, vouchers, documents })
  const warn = (code: string, message_sv: string, message_en: string, vouchers: readonly RegistrationVoucher[]) => {
    if (vouchers.length > 0) add(code, message_sv, message_en, distinct(vouchers))
  }
  const warnOf = (code: string, message_sv: string, message_en: string, documents: readonly RegistrationDocument[]) => {
    if (documents.length > 0) add(code, message_sv, message_en, [], [...documents].sort((a, b) => a.date.localeCompare(b.date) || missingLast(a.number, b.number)))
  }

  const outside = figures.map((figure) => figure.voucher).filter((voucher) => !registrationCovers(input.registration, voucher.entry_date))
  if (!registrationHeld(input) || outside.length > 0) {
    const { valid_from: from, valid_to: to } = input.registration
    const [sv, en] = registrationHeld(input)
      ? ['Siffrorna har verifikat från dagar då registreringen inte gällde', 'The figures hold vouchers from days the registration did not hold on']
      : ['Registreringen gällde inte i perioden', 'The registration did not hold in the period']
    add(
      'outside_registration',
      `${sv}: den gäller${from ? ` från ${from}` : ''}${to ? ` till ${to}` : ''}. Rätta datumen under Inställningar, Moms och skatt om de är fel.`,
      `${en}: it holds${from ? ` from ${from}` : ''}${to ? ` to ${to}` : ''}. Correct the dates under Settings, VAT and tax if they are wrong.`,
      distinct(outside),
    )
  }
  warnOf(
    'documents_not_booked',
    'Fakturor som hör till perioden är inte bokförda och saknas i siffrorna.',
    'Invoices that belong to the period are not booked and are missing from the figures.',
    input.missingDocuments.unbooked,
  )
  warnOf(
    'documents_booked_elsewhere',
    'Fakturor under registreringen är bokförda på konton utanför den och saknas i siffrorna.',
    'Invoices under the registration are booked on accounts outside it and are missing from the figures.',
    input.missingDocuments.elsewhere,
  )
  warnOf(
    'documents_booked_in_other_period',
    'Fakturor som hör till perioden är bokförda på ett datum i en annan period och räknas där.',
    'Invoices that belong to the period are booked on a date in another period and count there.',
    input.missingDocuments.otherPeriod,
  )
  warn(
    'vat_without_sale',
    'Moms är bokförd utan någon försäljning i landet i samma verifikat. Den är inte med i siffrorna. Gäller den en försäljning: boka momsen och försäljningen i samma verifikat. Är det betalningen av en inlämnad deklaration: boka den mot avräkningskontot.',
    'VAT is booked without a sale in the country in the same voucher. It is not in the figures. If it belongs to a sale: book the VAT and the sale in the same voucher. If it is the payment of a filed return: book it against the settlement account.',
    found.unplaced.filter((voucher) => voucher.reason === 'vat_without_sale'),
  )
  const everyMonth = assumedFiling(input.registration.country, input.period.period_type) === 'monthly'
  warn(
    'vat_without_purchase',
    `Moms är flyttad utan att verifikatet säger vad den gällde. Den är inte med i siffrorna. Gav en leverantör eller tullen tillbaka den: registrera det som en kreditfaktura under registreringen. Är det betalningen eller återbetalningen av en inlämnad deklaration: boka den mot avräkningskontot. Rapporten känner igen den när den gäller en hel period och räknar med en deklaration per ${everyMonth ? 'månad' : 'kvartal'}.`,
    `VAT is moved and the voucher does not say what it was for. It is not in the figures. If a supplier or Customs gave it back: register that as a credit note under the registration. If it is the payment or the refund of a filed return: book it against the settlement account. The report recognises one of a whole period and assumes one return per ${everyMonth ? 'month' : 'quarter'}.`,
    found.unplaced.filter((voucher) => voucher.reason === 'vat_without_purchase'),
  )
  warn(
    'opening_balance',
    'En ingående balans i perioden har moms på registreringens konton. Den säger inte vad som såldes och är inte med i siffrorna.',
    "An opening balance in the period holds VAT on the registration's accounts. It does not say what was sold and is not in the figures.",
    found.unplaced.filter((voucher) => voucher.reason === 'opening_balance'),
  )
  warn(
    'sales_vat_mismatch',
    'Bokförd moms stämmer inte med kontots momssats gånger försäljningen. Beloppen visas som de är bokförda.',
    "The VAT booked is not the account's rate of the sales. The amounts are shown as booked.",
    found.salesVatMismatch,
  )
  warn(
    'sale_and_credit_netted',
    'Ett verifikat utan faktura har både försäljning och avdrag av samma slag, och siffrorna har skillnaden. Är avdraget en kreditering, och inte en rabatt på samma köp, ska det stå för sig: på rad B5 och 21 när försäljningen har fransk moms, annars på rad F8, och med kod 25 i listan när köparen är i ett annat EU-land.',
    'A voucher without an invoice has both sales and a deduction of the same kind, and the figures have the difference. If the deduction is a credit, and not a discount on the same purchase, it goes by itself: on lines B5 and 21 when the sale has French VAT, otherwise on line F8, and with code 25 in the list when the buyer is in another EU country.',
    nettedSales(input),
  )
  warn(
    'purchase_vat_mismatch',
    'Bokförd moms på ett inköp stämmer inte med leverantörsfakturans. Momsen visas som den är bokförd och beloppet utan moms som på fakturan.',
    'The VAT booked on a purchase is not that of the supplier invoice. The VAT is shown as booked, and the amount excluding VAT as on the invoice.',
    found.purchaseVatMismatch,
  )
  warn(
    'purchase_without_document',
    'Moms som företaget självt redovisar är bokförd utan leverantörsfaktura. Typen av inköp är okänd.',
    'VAT the company itself accounts for is booked without a supplier invoice. The kind of purchase is unknown.',
    found.purchaseWithoutDocument,
  )
  warn(
    'settlement_not_due',
    'En momsavräkning för bort mer moms än som fanns på ett konto, eller lägger till moms där. Är det en försäljning, ett inköp eller en kreditering saknas det i siffrorna: boka det utan avräkningskontot.',
    'A settlement takes more VAT off an account than it held, or adds VAT to it. If it is a sale, a purchase or a credit note, it is missing from the figures: book it without the settlement account.',
    found.settlementNotDue,
  )
  for (const problem of ['missing', 'malformed', 'not_other_eu_country'] as const) {
    const { code, sv, en } = PROBLEM_TEXT[problem]
    warn(code, sv, en, figures
      .filter((figure) => figure.kind === 'eu' && (figure.buyer ? figure.buyer.problem : 'missing') === problem)
      .map((figure) => figure.voucher))
  }
  warn(
    'rate_unavailable',
    `Ingen valutakurs hittades för ett eller flera verifikat, så belopp i ${input.registration.currency} saknas. Försök igen senare.`,
    `No exchange rate was found for one or more vouchers, so amounts in ${input.registration.currency} are missing. Try again later.`,
    figures.filter(lacksRate).map((figure) => figure.voucher),
  )
  if (!tie.ok) {
    const accounts = tie.rows.filter((row) => !isZeroOre(row.difference_sek)).flatMap((row) => row.accounts).join(', ')
    add(
      'tie_out_difference',
      `Siffrorna stämmer inte med bokföringen på konto ${accounts}. Ladda om rapporten och kontakta supporten om skillnaden är kvar.`,
      `The figures do not match the ledger on account ${accounts}. Reload the report, and contact support if the difference remains.`,
    )
  }
  return list
}

/** Whether the registration was in force on any day of the period. */
const registrationHeld = ({ registration: { valid_from, valid_to }, period }: BuildReportInput) =>
  (valid_from === null || valid_from <= period.end) && (valid_to === null || valid_to >= period.start)

export function buildVatRegistrationReport(input: BuildReportInput): BuiltReport {
  const { classification: found, publishedRates, missingDocuments } = input
  const rateOf = (figure: RegistrationFigure) =>
    figure.own_rate ?? publishedRates?.byDate.get(rateDayOf(figure, input.rateDays)) ?? null
  const figures = found.figures.map((figure) => translate(figure, rateOf(figure)))
  const sales = figures.filter((figure) => figure.section === 'sales')
  const purchases = figures.filter((figure) => figure.section === 'purchases')
  const euSales = euSalesRows(sales.filter((figure) => figure.kind === 'eu'), euSalesListOf(input.registration))

  const outputVat = plus(addUp(sales, (figure) => figure.vat), addUp(purchases, (figure) => figure.vat))
  const inputVat = addUp(purchases, (figure) => figure.deductible)
  const outputVatSek = sumOre(figures.map((figure) => figure.vat_sek))
  const inputVatSek = sumOre(purchases.map((figure) => figure.deductible_sek))

  const withoutOwnRate = figures.filter((figure) => figure.own_rate === null)
  const missing = withoutOwnRate.filter(lacksRate)
  const translated = vouchersOf(withoutOwnRate.filter((figure) => !lacksRate(figure)))
  const salesShown = salesRows(sales)
  const purchasesShown = purchasesRows(purchases)
  const tie = tieOut(input, salesShown, purchasesShown)

  return {
    report: {
      registration: input.registration,
      period: input.period,
      sales: salesShown,
      purchases: purchasesShown,
      totals: {
        output_vat: outputVat,
        input_vat: inputVat,
        vat_to_pay: outputVat === null || inputVat === null ? null : roundOre(outputVat - inputVat),
        output_vat_sek: outputVatSek,
        input_vat_sek: inputVatSek,
        vat_to_pay_sek: roundOre(outputVatSek - inputVatSek),
      },
      eu_sales: euSales,
      return_form: registrationReturnForm(input.registration, input.period.period_type, figures, euSales),
      settlements: inOrder(found.settlements),
      unplaced: inOrder(found.unplaced),
      exchange: {
        translated_vouchers: translated,
        source: translated > 0 ? publishedRates?.source ?? null : null,
        missing_vouchers: vouchersOf(missing),
      },
      tie_out: tie,
      warnings: warnings(input, figures, tie),
      nil_return: figures.length === 0 && found.unplaced.length === 0 && found.settlementNotDue.length === 0 && nettedSales(input).length === 0
        && Object.values(missingDocuments).every((documents) => documents.length === 0)
        && tie.ok && registrationHeld(input),
    },
    lines: inOrder(figures.map((figure): RegistrationFigureLine => ({
      ...figure.voucher,
      section: figure.section,
      kind: figure.kind,
      rate: figure.rate,
      base: figure.base,
      vat: figure.vat,
      vat_deductible: figure.deductible,
      base_sek: figure.base_sek,
      vat_sek: figure.vat_sek,
      vat_deductible_sek: figure.deductible_sek,
      exchange_rate: rateOf(figure),
      buyer_vat_number: figure.buyer?.vat_number ?? null,
    }))),
  }
}
