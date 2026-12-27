import { roundToWholeKronor, sumOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import type { MomsPeriod } from '@/types'
import type { RegistrationFigure } from './classify'
import { append } from './movement'
import type { RegistrationEuSalesRow, RegistrationNote, RegistrationReturnForm, RegistrationReturnLine, VatRegistrationReport } from './types'

/**
 * The figures on the lines of the Dutch and the French VAT return, as an aid
 * for the person who files it. Nothing is sent anywhere.
 *
 * The Netherlands: the fields of the 2026 return (Belastingdienst, notes for
 * businesses not established in the Netherlands). Whole euro, a minus where a
 * credit note is larger than the sales. 5a is the sum of the rounded VAT
 * fields, so each field is rounded before they are added, and 3b is the total
 * of the EU sales list.
 *
 * France: form 3310-CA3-SD 2026 with its notice. Whole euro, 0.50 up, and
 * never a minus: a credited sale has lines of its own (B5 with its VAT on 21,
 * F8 without French VAT) and so has VAT repaid on a credited purchase (15). A
 * minus row beside the rest of its invoice stays on its own line, with a note
 * when the line ends below zero.
 *
 * What the official texts do not settle is never placed without a word: it is
 * left out with its amounts, or placed with a note that says so.
 */

/** A figure in the return's currency. Null only where the SEK amount is null too: see registrationReturnForm. */
export interface TranslatedFigure extends RegistrationFigure {
  base: number | null
  vat: number | null
  deductible: number | null
  asset_deductible: number | null
}

/** An amount in kronor that the return's currency could not be worked out for. */
export const lacksRate = (figure: TranslatedFigure): boolean =>
  figure.vat === null || figure.deductible === null || (figure.base === null && figure.base_sek !== null)

interface Line {
  line: string
  code: string | null
  sv: string
  en: string
}

/** The amounts of each line, in cents until the line is written. */
class Fields {
  private readonly bases = new Map<string, number[]>()
  private readonly vats = new Map<string, number[]>()

  base(line: string, value: number): void {
    append(this.bases, line, value)
  }

  vat(line: string, value: number): void {
    append(this.vats, line, value)
  }

  /** Whole units, half up. */
  baseOf(line: string): number {
    return roundToWholeKronor(sumOre(this.bases.get(line) ?? []))
  }

  vatOf(line: string): number {
    return roundToWholeKronor(sumOre(this.vats.get(line) ?? []))
  }
}

const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0)

const amountText = (value: number) => formatCurrency(value, 'EUR', { minimumFractionDigits: 2 })

/** The figures split into what the return has a line for and what only a note can say. */
function withoutUnknownPurchases(figures: readonly TranslatedFigure[], notes: RegistrationNote[]): TranslatedFigure[] {
  const unknown = figures.filter((figure) => figure.kind === 'unknown')
  if (unknown.length > 0) {
    const owed = amountText(sumOre(unknown.map((figure) => figure.vat ?? 0)))
    const deducted = amountText(sumOre(unknown.map((figure) => figure.deductible ?? 0)))
    notes.push({
      code: 'purchase_kind_unknown',
      message_sv: `Moms på inköp utan leverantörsfaktura är inte med på raderna: ${owed} att redovisa och ${deducted} att dra av. Vilken rad det blir beror på vad som köptes.`,
      message_en: `VAT on purchases without a supplier invoice is not on the lines: ${owed} to report and ${deducted} to deduct. The line depends on what was bought.`,
    })
  }
  return figures.filter((figure) => figure.kind !== 'unknown')
}

/** Local sales the form has no field for: another rate, or VAT no rate explains. */
function withoutOtherRates(
  figures: readonly TranslatedFigure[],
  rates: readonly number[],
  notes: RegistrationNote[],
): TranslatedFigure[] {
  const fits = (figure: TranslatedFigure) =>
    figure.rate !== null ? rates.includes(figure.rate) : figure.section === 'purchases' && figure.vat === 0
  const taxed = (figure: TranslatedFigure) =>
    figure.kind === 'local' || (figure.section === 'purchases' && figure.kind !== 'local_vat')
  const other = figures.filter((figure) => taxed(figure) && !fits(figure))
  if (other.length > 0) {
    const base = amountText(sumOre(other.map((figure) => figure.base ?? 0)))
    const vat = amountText(sumOre(other.map((figure) => figure.vat ?? 0)))
    notes.push({
      code: 'rate_without_line',
      message_sv: `Belopp med en momssats som blanketten inte har är inte med på raderna: ${base} och ${vat} i moms.`,
      message_en: `Amounts at a VAT rate the return has no line for are not on the lines: ${base} and ${vat} of VAT.`,
    })
  }
  return figures.filter((figure) => !other.includes(figure))
}

const NL_LINES: readonly (Line & { base: boolean; vat: boolean })[] = [
  { line: '1a', code: null, base: true, vat: true, sv: 'Försäljning med 21 % moms', en: 'Supplies and services at the high rate, 21%' },
  { line: '1b', code: null, base: true, vat: true, sv: 'Försäljning med 9 % moms', en: 'Supplies and services at the low rate, 9%' },
  { line: '1e', code: null, base: true, vat: false, sv: 'Försäljning där köparen redovisar momsen', en: 'Supplies and services taxed at 0% or not taxed to you' },
  { line: '2a', code: null, base: true, vat: true, sv: 'Inköp i landet med omvänd betalningsskyldighet', en: 'Supplies and services where the VAT has been reversed to you' },
  { line: '3a', code: null, base: true, vat: false, sv: 'Export till länder utanför EU', en: 'Supplies to countries outside the EU (export)' },
  { line: '3b', code: null, base: true, vat: false, sv: 'Försäljning till andra EU-länder', en: 'Supplies to or services in countries within the EU' },
  { line: '4a', code: null, base: true, vat: true, sv: 'Inköp från länder utanför EU', en: 'Supplies and services from countries outside the EU' },
  { line: '4b', code: null, base: true, vat: true, sv: 'Inköp från andra EU-länder', en: 'Supplies and services from countries within the EU' },
  { line: '5a', code: null, base: false, vat: true, sv: 'Moms att redovisa, summan av rutorna ovan', en: 'VAT due, the sum of the boxes above' },
  { line: '5b', code: null, base: false, vat: true, sv: 'Ingående moms', en: 'Input VAT' },
]
const NL_VAT_LINES = ['1a', '1b', '2a', '4a', '4b']
const NL_RATES = [21, 9]
/** Goods to other EU countries in a quarter above which the Dutch list is kept by month (Wet OB art. 37a lid 3). */
const NL_MONTHLY_LIST_ABOVE = 50_000

function netherlands(
  all: readonly TranslatedFigure[],
  euSales: readonly RegistrationEuSalesRow[],
  periodType: MomsPeriod,
): RegistrationReturnForm {
  const notes: RegistrationNote[] = []
  const figures = withoutUnknownPurchases(all, notes)
  const fields = new Fields()

  // One amount per purchase field, whatever the rate: only a sale needs a box for it.
  const sales = withoutOtherRates(figures.filter((figure) => figure.section === 'sales'), NL_RATES, notes)
  for (const figure of sales) {
    if (figure.kind === 'local') {
      const line = figure.rate === 21 ? '1a' : '1b'
      fields.base(line, figure.base ?? 0)
      fields.vat(line, figure.vat ?? 0)
    } else if (figure.kind === 'reverse_charge') fields.base('1e', figure.base ?? 0)
    else if (figure.kind === 'export') fields.base('3a', figure.base ?? 0)
  }
  // The return's 3b must be the total of the list, which is in whole euro per buyer.
  for (const row of euSales) fields.base('3b', row.return_amount ?? 0)

  const purchases = figures.filter((figure) => figure.section === 'purchases')
  for (const figure of purchases) {
    const line = figure.kind === 'local_reverse_charge' ? '2a' : figure.kind === 'import' ? '4a' : figure.kind === 'eu_acquisition' ? '4b' : null
    if (line) {
      fields.base(line, figure.base ?? 0)
      fields.vat(line, figure.vat ?? 0)
    }
    fields.vat('5b', figure.deductible ?? 0)
  }

  if (periodType === 'quarterly' && sumOre(euSales.map((row) => row.amount ?? 0)) > NL_MONTHLY_LIST_ABOVE) {
    notes.push({
      code: 'nl_list_monthly',
      message_sv: 'Varorna till andra EU-länder är över 50 000 euro i kvartalet. Då ska EU-listan (ICP) lämnas varje månad.',
      message_en: 'The goods sent to other EU countries are above EUR 50,000 in the quarter. The EU sales list (ICP) must then be filed every month.',
    })
  }
  if (purchases.some((figure) => figure.kind === 'import')) {
    notes.push({
      code: 'nl_import_permit',
      message_sv: 'Ruta 4a gäller ett företag utan etablering i Nederländerna bara för vissa råvaror, eller med ett artikel 23-tillstånd genom en skatterepresentant. Annars betalas momsen till tullen och dras av i 5b.',
      message_en: 'For a business not established in the Netherlands, box 4a covers only certain raw materials, or needs an article 23 permit through a fiscal representative. Otherwise the VAT is paid to Customs and deducted in 5b.',
    })
  }
  if (sales.some((figure) => figure.kind !== 'local' && figure.reduces)) {
    notes.push({
      code: 'nl_credited_sales_without_vat',
      message_sv: 'Krediterad försäljning utan nederländsk moms är avdragen i samma ruta (1e, 3a eller 3b). Den nederländska skattemyndigheten skriver det bara för 1a, 1b och EU-listan.',
      message_en: 'Credited sales without Dutch VAT are taken off the same box (1e, 3a or 3b). The Dutch tax authority says so in writing only for 1a, 1b and the EU sales list.',
    })
  }
  if (purchases.some((figure) => figure.reduces)) {
    notes.push({
      code: 'nl_credited_purchases',
      message_sv: 'Moms på krediterade inköp sänker 5b och, när företaget självt redovisat den, 2a, 4a eller 4b. Ingen nederländsk källa säger vilken ruta som gäller.',
      message_en: 'VAT on credited purchases lowers 5b and, where the company itself reported it, 2a, 4a or 4b. No Dutch source says which box applies.',
    })
  }

  const vat = new Map(NL_VAT_LINES.map((line) => [line, fields.vatOf(line)]))
  const due = total([...vat.values()])
  const input = fields.vatOf('5b')
  vat.set('5a', due).set('5b', input)
  return {
    form: 'NL',
    lines: NL_LINES.map((line) => ({
      line: line.line,
      code: line.code,
      label_sv: line.sv,
      label_en: line.en,
      base: line.base ? fields.baseOf(line.line) : null,
      vat: line.vat ? vat.get(line.line) ?? 0 : null,
    })),
    vat_to_pay: due - input,
    notes,
  }
}

/** A French line with its code, as the form prints the two: 'T6 1010'. */
function printed(lineAndCode: string): Pick<Line, 'line' | 'code'> {
  const [line, code] = lineAndCode.split(' ')
  return { line: line!, code: code! }
}

/** Net on the lines of frame A, in the order of the form. */
const FR_BASE_LINES: readonly Line[] = [
  { ...printed('A1 0979'), sv: 'Försäljning med fransk moms, utan moms', en: 'Sales with French VAT, excluding VAT' },
  { ...printed('A4 0056'), sv: 'Import, utan moms', en: 'Imports, excluding VAT' },
  { ...printed('B2 0031'), sv: 'Varuinköp från andra EU-länder, utan moms', en: 'Goods bought from other EU countries, excluding VAT' },
  { ...printed('B4 0040'), sv: 'Inköp i Frankrike där företaget redovisar momsen, utan moms', en: 'Purchases in France where the company accounts for the VAT, excluding VAT' },
  { ...printed('B5 0036'), sv: 'Krediterad försäljning med fransk moms, utan moms', en: 'Credited sales with French VAT, excluding VAT' },
  { ...printed('E1 0032'), sv: 'Export till länder utanför EU', en: 'Exports outside the EU' },
  { ...printed('F2 0034'), sv: 'Varuförsäljning till andra EU-länder', en: 'Goods sold to other EU countries' },
  { ...printed('F7 0043'), sv: 'Försäljning där köparen redovisar momsen', en: 'Sales where the buyer accounts for the VAT' },
  { ...printed('F8 0039'), sv: 'Krediterad försäljning utan fransk moms', en: 'Credited sales without French VAT' },
]
/** Net and tax by rate; imports have lines of their own. */
const FR_RATE_LINES: readonly (Line & { rate: number; imports: boolean })[] = [
  { ...printed('08 0207'), rate: 20, imports: false, sv: 'Belopp med 20 % moms', en: 'Amounts taxed at 20%' },
  { ...printed('09 0105'), rate: 5.5, imports: false, sv: 'Belopp med 5,5 % moms', en: 'Amounts taxed at 5.5%' },
  { ...printed('9B 0151'), rate: 10, imports: false, sv: 'Belopp med 10 % moms', en: 'Amounts taxed at 10%' },
  { ...printed('T6 1010'), rate: 2.1, imports: false, sv: 'Belopp med 2,1 % moms', en: 'Amounts taxed at 2.1%' },
  { ...printed('I1 0210'), rate: 20, imports: true, sv: 'Import med 20 % moms', en: 'Imports taxed at 20%' },
  { ...printed('I2 0211'), rate: 10, imports: true, sv: 'Import med 10 % moms', en: 'Imports taxed at 10%' },
  { ...printed('I4 0213'), rate: 5.5, imports: true, sv: 'Import med 5,5 % moms', en: 'Imports taxed at 5.5%' },
  { ...printed('I5 0214'), rate: 2.1, imports: true, sv: 'Import med 2,1 % moms', en: 'Imports taxed at 2.1%' },
]
const FR_RATES = [20, 10, 5.5, 2.1]

function france(all: readonly TranslatedFigure[]): RegistrationReturnForm {
  const notes: RegistrationNote[] = []
  const known = withoutOtherRates(withoutUnknownPurchases(all, notes), FR_RATES, notes)
  const selfAssessed = (figure: TranslatedFigure) => figure.section === 'purchases' && figure.kind !== 'local_vat'
  const credited = known.filter((figure) => selfAssessed(figure) && figure.reduces)
  const fields = new Fields()
  const byRate = (figure: TranslatedFigure) => {
    const { line } = FR_RATE_LINES.find(({ rate, imports }) => rate === figure.rate && imports === (figure.kind === 'import'))!
    fields.base(line, figure.base ?? 0)
    fields.vat(line, figure.vat ?? 0)
  }

  for (const figure of known) {
    const base = figure.base ?? 0
    const deductible = figure.deductible ?? 0
    if (figure.section === 'sales') {
      if (figure.kind === 'local') {
        if (figure.reduces) {
          fields.base('B5', -base)
          fields.vat('21', -(figure.vat ?? 0))
        } else {
          fields.base('A1', base)
          byRate(figure)
        }
      } else if (figure.reduces) fields.base('F8', -base)
      else fields.base(figure.kind === 'eu' ? 'F2' : figure.kind === 'export' ? 'E1' : 'F7', base)
      continue
    }
    if (selfAssessed(figure)) {
      if (figure.reduces) continue
      fields.base(figure.kind === 'import' ? 'A4' : figure.kind === 'eu_acquisition' ? 'B2' : 'B4', base)
      if (figure.rate !== null) byRate(figure)
      if (figure.kind === 'eu_acquisition') fields.vat('17', figure.vat ?? 0)
      if (figure.kind === 'import') fields.vat('24', deductible)
    } else if (figure.reduces) {
      fields.vat('15', -deductible)
      continue
    }
    const onAssets = figure.asset_deductible ?? 0
    fields.vat('19', onAssets)
    fields.vat('20', deductible - onAssets)
  }

  if (credited.length > 0) {
    const owed = sumOre(credited.map((figure) => figure.vat ?? 0))
    const deducted = sumOre(credited.map((figure) => figure.deductible ?? 0))
    // One amount says both when all that is owed is deducted.
    const [sv, en] = owed === deducted
      ? [`${amountText(0 - owed)} i moms`, `${amountText(0 - owed)} of VAT`]
      : [`${amountText(owed)} att redovisa och ${amountText(deducted)} att dra av`, `${amountText(owed)} to report and ${amountText(deducted)} to deduct`]
    notes.push({
      code: 'fr_credited_self_assessed',
      message_sv: `Krediterade inköp där företaget självt redovisar momsen är inte med på raderna: ${sv}. Blankettens anvisning säger inte vilken rad som gäller.`,
      message_en: `Credited purchases where the company itself accounts for the VAT are not on the lines: ${en}. The notice to the form does not say which line applies.`,
    })
  }
  if (fields.baseOf('B4') !== 0) {
    notes.push({
      code: 'fr_b4_supplier',
      message_sv: 'Rad B4 gäller säljare som inte är etablerade i Frankrike. Kontrollera raden om säljaren är fransk.',
      message_en: 'Line B4 is for sellers that are not established in France. Check the line if the seller is French.',
    })
  }
  if (fields.baseOf('A4') !== 0) {
    notes.push({
      code: 'fr_import_prefilled',
      message_sv: 'Importraderna är ifyllda i förväg med tullens uppgifter. Jämför beloppen.',
      message_en: 'The import lines are filled in beforehand from the customs data. Compare the amounts.',
    })
  }
  if (known.some((figure) => figure.assets_unclear)) {
    notes.push({
      code: 'fr_assets_unclear',
      message_sv: 'Ett verifikat utan leverantörsfaktura har både anläggningstillgångar och annat. Momsen står på rad 20: flytta tillgångarnas del till rad 19.',
      message_en: 'A voucher without a supplier invoice has both fixed assets and other purchases. Its VAT is on line 20: move the part on the assets to line 19.',
    })
  }
  const ownOperations = ['A1', 'A4', 'B2', 'B4'].some((line) => fields.baseOf(line) !== 0)
  if (fields.baseOf('F7') !== 0 && !ownOperations) {
    notes.push({
      code: 'fr_f7_alone',
      message_sv: 'Rad F7 fylls bara i av ett företag som också har verksamhet i Frankrike som det självt redovisar moms för. Det finns ingen sådan i perioden.',
      message_en: 'Line F7 is only for a company that also has business in France it accounts for VAT on itself. There is none in the period.',
    })
  }

  const rateLines = FR_RATE_LINES.map((line) => ({ ...line, base: fields.baseOf(line.line), vat: fields.vatOf(line.line) }))
  const repaid = fields.vatOf('15')
  const due = total(rateLines.map((line) => line.vat)) + repaid
  const deductible = fields.vatOf('19') + fields.vatOf('20') + fields.vatOf('21')
  const line = (spec: Line, base: number | null, vat: number | null): RegistrationReturnLine => ({
    line: spec.line, code: spec.code, label_sv: spec.sv, label_en: spec.en, base, vat,
  })
  const filled = (candidate: RegistrationReturnLine) => (candidate.base ?? 0) !== 0 || (candidate.vat ?? 0) !== 0
  const lines = [
    ...FR_BASE_LINES.map((spec) => line(spec, fields.baseOf(spec.line), null)).filter(filled),
    ...rateLines.map((spec) => line(spec, spec.base, spec.vat)).filter(filled),
    ...[line({ ...printed('15 0600'), sv: 'Moms att betala tillbaka på krediterade inköp', en: 'VAT to repay on credited purchases' }, null, repaid)].filter(filled),
    line({ line: '16', code: null, sv: 'Moms att redovisa, summan av raderna ovan', en: 'VAT due, the sum of the lines above' }, null, due),
    ...[line({ ...printed('17 0035'), sv: 'Varav på varuinköp från andra EU-länder', en: 'Of which on goods from other EU countries' }, null, fields.vatOf('17'))].filter(filled),
    ...[
      line({ ...printed('19 0703'), sv: 'Avdragsgill moms på anläggningstillgångar', en: 'Deductible VAT on fixed assets' }, null, fields.vatOf('19')),
      line({ ...printed('20 0702'), sv: 'Avdragsgill moms på andra varor och tjänster', en: 'Deductible VAT on other goods and services' }, null, fields.vatOf('20')),
      line({ ...printed('21 0059'), sv: 'Annan moms att dra av: krediterad försäljning', en: 'Other VAT to deduct: credited sales' }, null, fields.vatOf('21')),
    ].filter(filled),
    line({ line: '23', code: null, sv: 'Avdragsgill moms, summan av raderna 19 till 21', en: 'Deductible VAT, the sum of lines 19 to 21' }, null, deductible),
    ...[line({ ...printed('24 0710'), sv: 'Varav på import', en: 'Of which on imports' }, null, fields.vatOf('24'))].filter(filled),
    due >= deductible
      ? line({ ...printed('TD 8900'), sv: 'Moms att betala', en: 'VAT to pay' }, null, due - deductible)
      : line({ ...printed('25 0705'), sv: 'Moms att få tillbaka', en: 'VAT to get back' }, null, deductible - due),
  ]
  const below = lines.filter((each) => (each.base ?? 0) < 0 || (each.vat ?? 0) < 0).map((each) => each.line).join(', ')
  if (below) {
    notes.push({
      code: 'fr_line_below_zero',
      message_sv: `Blanketten tar inga minusbelopp. Under noll här: rad ${below}. Det kommer från en minusrad på en faktura: dra av beloppet på raden där resten av fakturan står.`,
      message_en: `The form takes no minus amounts. Below zero here: line ${below}. It comes from a minus row on an invoice: take the amount off the line where the rest of that invoice is.`,
    })
  }
  return { form: 'FR', lines, vat_to_pay: due - deductible, notes }
}

/** The countries whose return the report knows the lines of. */
export const RETURN_FORM_COUNTRIES: readonly string[] = ['NL', 'FR']

/** Whether the country's list of EU sales is kept in whole units, one amount per buyer that the return adds up. */
export const listsWholeUnits = (country: string): boolean => country === 'NL'

/**
 * The country's return lines, or null: another country, a return that is not
 * in euro, or an amount no exchange rate was found for.
 */
export function registrationReturnForm(
  { country, currency }: Pick<VatRegistrationReport['registration'], 'country' | 'currency'>,
  periodType: MomsPeriod,
  figures: readonly TranslatedFigure[],
  euSales: readonly RegistrationEuSalesRow[],
): RegistrationReturnForm | null {
  if (currency !== 'EUR' || !RETURN_FORM_COUNTRIES.includes(country)) return null
  if (figures.some(lacksRate)) return null
  return country === 'NL' ? netherlands(figures, euSales, periodType) : france(figures)
}
