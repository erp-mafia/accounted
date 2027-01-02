import type { Ink2ConfirmedFigure } from './confirmed-figures'
import type { INK2Rutor, INK2SRutor } from './types'

/** What a line of the INK2S computation is: its label's key, never its text. */
export type Ink2sComputationKey =
  | 'result'
  | 'booked_tax'
  | 'financial_write_downs'
  | 'non_deductible'
  | 'dividends'
  | 'non_taxable'
  | 'schablon'
  | 'fund_reversal'
  | 'share_booked_gain'
  | 'share_booked_loss'
  | 'share_taxable_gain'
  | 'share_deductible_loss'
  | 'partnership_booked_gain'
  | 'partnership_booked_loss'
  | 'building_plus'
  | 'building_minus'
  | 'deficit_brought'
  | 'deficit_amount_block'
  | 'deficit_group_block'

export interface Ink2sComputationLine {
  key: Ink2sComputationKey
  /** The point on the INK2S form, as printed ('4.3a'). */
  point: string
  /** The point's words on the form (Skatteverket's, Swedish in every locale). */
  label: string
  /** How the line counts towards 4.15/4.16; the result line starts the sum. */
  sign: '' | '+' | '-'
  amount: number
}

export interface Ink2sTaxComputation {
  /** The result line, then every adjustment that is not zero, in the form's order. */
  lines: Ink2sComputationLine[]
  /** 4.15: the överskott the bolagsskatt is taken on. */
  surplus: number
  /** 4.16: the underskott carried to the next year. */
  deficit: number
  /** 4.3a: the tax booked on the year's result. */
  bookedTax: number
}

type AdjustmentField = Exclude<keyof INK2SRutor, '7011' | '7012' | '7650' | '7750' | '7670' | '7770'>

/**
 * The INK2S adjustments in the order and with the signs the INK2 engine adds
 * them into 4.15/4.16 (ink2-engine.ts, taxableResult): the result, plus the
 * booked tax and the costs that are not deductible, minus the income that is
 * not taxable, plus schablonintäkt and uppräkning, the share sales (4.7 a
 * and 4.8 a minus, 4.7 b and 4.8 c plus, 4.7 e plus, 4.7 f minus), the 4.9
 * net, minus the underskott brought forward, plus its two reductions.
 */
const ADJUSTMENTS: readonly { field: AdjustmentField; key: Ink2sComputationKey; point: string; sign: '+' | '-'; label: string }[] = [
  { field: '7651', key: 'booked_tax', point: '4.3a', sign: '+', label: 'Skatt på årets resultat (ej avdragsgill)' },
  { field: '7652', key: 'financial_write_downs', point: '4.3b', sign: '+', label: 'Nedskrivning av finansiella tillgångar' },
  { field: '7653', key: 'non_deductible', point: '4.3c', sign: '+', label: 'Andra ej avdragsgilla kostnader' },
  { field: '7753', key: 'dividends', point: '4.5b', sign: '-', label: 'Utdelning' },
  { field: '7754', key: 'non_taxable', point: '4.5c', sign: '-', label: 'Andra ej skattepliktiga intäkter' },
  { field: '7654', key: 'schablon', point: '4.6a', sign: '+', label: 'Beräknad schablonintäkt på periodiseringsfonder vid beskattningsårets ingång' },
  { field: '7673', key: 'fund_reversal', point: '4.6d', sign: '+', label: 'Uppräknat belopp vid återföring av periodiseringsfond' },
  { field: '7755', key: 'share_booked_gain', point: '4.7a', sign: '-', label: 'Avyttring av delägarrätter: bokförd vinst' },
  { field: '7656', key: 'share_booked_loss', point: '4.7b', sign: '+', label: 'Avyttring av delägarrätter: bokförd förlust' },
  { field: '7658', key: 'share_taxable_gain', point: '4.7e', sign: '+', label: 'Kapitalvinst för beskattningsåret' },
  { field: '7757', key: 'share_deductible_loss', point: '4.7f', sign: '-', label: 'Kapitalförlust som ska dras av' },
  { field: '7758', key: 'partnership_booked_gain', point: '4.8a', sign: '-', label: 'Andel i handelsbolag: bokförd intäkt/vinst' },
  { field: '7660', key: 'partnership_booked_loss', point: '4.8c', sign: '+', label: 'Andel i handelsbolag: bokförd kostnad/förlust' },
  { field: '7666', key: 'building_plus', point: '4.9', sign: '+', label: 'Skattemässig justering för avskrivning på byggnader och annan fast egendom (+)' },
  { field: '7765', key: 'building_minus', point: '4.9', sign: '-', label: 'Skattemässig justering för avskrivning på byggnader och annan fast egendom (-)' },
  { field: '7763', key: 'deficit_brought', point: '4.14a', sign: '-', label: 'Outnyttjat underskott från föregående beskattningsår' },
  { field: '7671', key: 'deficit_amount_block', point: '4.14b', sign: '+', label: 'Reduktion med hänsyn till beloppsspärr, ackord eller konkurs' },
  { field: '7672', key: 'deficit_group_block', point: '4.14c', sign: '+', label: 'Reduktion med hänsyn till koncernbidragsspärr m.m. (även i punkt 1.2)' },
]

/** INK2S as the declaration holds it (INK2SRutor), or as the year-end flow reads it from the API (any record). */
type Ink2sFields = Readonly<Partial<Record<keyof INK2SRutor, unknown>>>

function amountOf(rutor: Ink2sFields, field: keyof INK2SRutor): number {
  const value = rutor[field]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * How the declared 4.15/4.16 came about, line by line, for a person to read:
 * the rutor the INK2 engine filled in (GET /api/reports/ink2), never worked
 * out again. Every signed line added up gives 4.15 minus 4.16.
 */
export function ink2sTaxComputation(rutor: Ink2sFields): Ink2sTaxComputation {
  const profit = amountOf(rutor, '7650')
  const loss = amountOf(rutor, '7750')
  const lines: Ink2sComputationLine[] = [
    loss > 0
      ? { key: 'result', point: '4.2', label: 'Årets resultat (förlust)', sign: '', amount: -loss }
      : { key: 'result', point: '4.1', label: 'Årets resultat (vinst)', sign: '', amount: profit },
  ]
  for (const adjustment of ADJUSTMENTS) {
    const amount = amountOf(rutor, adjustment.field)
    const { key, point, label, sign } = adjustment
    if (amount !== 0) lines.push({ key, point, label, sign, amount })
  }
  return {
    lines,
    surplus: amountOf(rutor, '7670'),
    deficit: amountOf(rutor, '7770'),
    bookedTax: amountOf(rutor, '7651'),
  }
}

/**
 * The INK2 first-page figures the slutlig skatt of an aktiebolag or
 * ekonomisk förening is taken on: 1.1 Överskott av näringsverksamhet (7104),
 * 1.4 Underlag för särskild löneskatt på pensionskostnader (7132) and 1.5
 * Negativt underlag för särskild löneskatt (7133), as the INK2 engine filled
 * them in.
 */
export function ink2SlutligSkattFigures(ink2: Readonly<Pick<INK2Rutor, '7104' | '7132' | '7133'>>): {
  surplus: number
  slpUnderlag: number
  slpNegativtUnderlag: number
} {
  const amount = (value: number) => (Number.isFinite(value) ? value : 0)
  return { surplus: amount(ink2['7104']), slpUnderlag: amount(ink2['7132']), slpNegativtUnderlag: amount(ink2['7133']) }
}

/**
 * The declaration's 1.16 Underlag för skattereduktion gåva (1581), which the
 * slutlig skatt is lowered on (bolagsskattAfterGava): 0 when nothing is
 * entered, or the year's edition has no 1.16.
 */
export function gavaUnderlagOf(figures: readonly Pick<Ink2ConfirmedFigure, 'code' | 'confirmed'>[]): number {
  return Math.max(0, figures.find((figure) => figure.code === '1581')?.confirmed ?? 0)
}
