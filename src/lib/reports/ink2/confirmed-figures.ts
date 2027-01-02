import { sumOre, truncateToWholeKronor } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import type { Ink2FieldValues, Ink2InputsBody } from './inputs'
import { isPensionCostAccount } from './pension-cost-accounts'

/**
 * INK2S figures the user confirms: the books give a proposal, read the way
 * Skatteverket's guidance describes the ruta, and the file carries only the
 * amount the user has confirmed or changed (ink2_declaration_inputs). A
 * figure that depends on judgement is never filed from the books alone.
 *
 *   - 4.17 (8020) and 4.18 (8021): "företagets sammanlagda
 *     värdeminskningsavdrag som skett fram till beskattningsårets utgång och
 *     som ska återföras när byggnaden [markanläggningen] säljs" (SKV 294).
 *     Proposed from the tax plans in the asset register
 *     (loadAccumulatedTaxDeductions), asked only when the register holds a
 *     building or markanläggning at the year end. Deductions claimed before
 *     the asset was in Accounted are the plan's from its start, which the
 *     user confirms or corrects.
 *   - 4.20 Lån från aktieägare (8026): "Om företaget lånat pengar från en
 *     eller flera aktieägare (fysiska personer) ska skuldens storlek vid
 *     årets utgång fyllas i vid punkt 4.20. ... De belopp som ska anges är i
 *     princip de som enligt BAS-kontoplanen bokförs på kontona 2393 ... och
 *     2893" (SKV 294). Proposed as the year-end credit balance of 2393 and
 *     2893, for a form with aktieägare only (an aktiebok, keepsShareRegister).
 *     The accounts also hold loans from närstående who are not aktieägare,
 *     and from aktieägare that are not fysiska personer: the user confirms.
 *   - 4.21 Pensionskostnader (8022): "Vid punkt 4.21 ska du ange företagets
 *     samtliga pensionskostnader. Du ska dock inte ta med den särskilda
 *     löneskatten." (SKV 294). Proposed as the year's net on the pension cost
 *     accounts 7400-7499 (isPensionCostAccount); the särskild löneskatt on
 *     753x is outside them, and a credited räntedel (743x) nets the cost down.
 *     Which accounts hold a pensionskostnad is the user's call: the proposal
 *     names them.
 */

/** 7658 and 7757 (4.7 e and f) are confirmed with the share sales (./share-sales), not in ink2ConfirmedFigures. */
export type Ink2ConfirmedFigureCode = '1581' | '8020' | '8021' | '8026' | '8022' | '7658' | '7757'

export interface Ink2ConfirmedFigure {
  code: Ink2ConfirmedFigureCode
  /** The blankett the figure is filed on: the first page (INK2) or INK2S. */
  blankett: 'INK2' | 'INK2S'
  /** The ruta, e.g. "4.21". */
  ruta: string
  /** Skatteverket's label for the ruta. */
  label: string
  /** Skatteverket's wording for what the ruta holds. */
  guidance: string
  /** From the books, whole kronor; null for a figure the books cannot show (1.16), which the user enters. */
  proposal: number | null
  /** The accounts behind the proposal. */
  accounts: string[]
  /** The assets whose tax plans are behind the proposal, by name. */
  assets: string[]
  /** The assets held at the year end without a tax plan, by name: the proposal leaves them out. */
  withoutPlan: string[]
  /** The amount the user confirmed, whole kronor; null when not confirmed. */
  confirmed: number | null
  /**
   * What the books hold behind a figure that is confirmed for it only (4.7 e
   * and f, ./share-sales): stored with the amount, which stands while it is
   * the same.
   */
  basis?: string
}

function netDebit(row: TrialBalanceRow): number {
  return (Number(row.closing_debit) || 0) - (Number(row.closing_credit) || 0)
}

/** 4.21: the net of the pension cost accounts in the income statement, whole kronor. */
export function pensionskostnaderProposal(incomeStatementRows: readonly TrialBalanceRow[]): { amount: number; accounts: string[] } {
  const rows = incomeStatementRows.filter((row) => isPensionCostAccount(row.account_number) && Math.abs(netDebit(row)) >= 0.005)
  return {
    amount: truncateToWholeKronor(sumOre(rows.map(netDebit))),
    accounts: rows.map((row) => row.account_number).sort(),
  }
}

/**
 * The BAS accounts SKV 294 names for punkt 4.20: 2393 "Lån från närstående
 * personer, långfristig del" and 2893 "Skulder till närstående personer,
 * kortfristig del". The kontrolluppgift check reads the same pair for its
 * own rule (lib/tax/ku-signal.ts), outside the kernel this module is in.
 */
const AKTIEAGARLAN_ACCOUNTS = ['2393', '2893'] as const

/** 4.20: the year-end credit balance of 2393 and 2893, whole kronor, 0 when not a debt. */
export function aktieagarlanProposal(balanceRows: readonly TrialBalanceRow[]): { amount: number; accounts: string[] } {
  const rows = balanceRows.filter(
    (row) => (AKTIEAGARLAN_ACCOUNTS as readonly string[]).includes(row.account_number) && Math.abs(netDebit(row)) >= 0.005,
  )
  const credit = -sumOre(rows.map(netDebit))
  return {
    amount: credit > 0 ? truncateToWholeKronor(credit) : 0,
    accounts: rows.map((row) => row.account_number).sort(),
  }
}

function confirmedAmount(fieldValues: Ink2FieldValues, code: Ink2ConfirmedFigureCode): number | null {
  const value = fieldValues[code]
  return typeof value === 'number' ? value : null
}

/**
 * What a category of real property has had deducted for tax through the
 * year end, as loadAccumulatedTaxDeductions (lib/bokslut) reads it from the
 * register's tax plans: öre, the assets on a plan, the assets without one.
 */
export interface RealPropertyDeductions {
  amount: number
  assets: string[]
  withoutPlan: string[]
}

function swedishList(names: readonly string[]): string {
  return new Intl.ListFormat('sv', { type: 'conjunction' }).format(names)
}

/** "konto 2393, 2893" or "skatteplanen för Kontorshuset": what a proposal is read from, for the warnings. */
export function confirmedFigureSource(figure: Pick<Ink2ConfirmedFigure, 'accounts' | 'assets'>): string | null {
  if (figure.assets.length > 0) {
    return `${figure.assets.length === 1 ? 'skatteplanen' : 'skatteplanerna'} för ${swedishList(figure.assets)}`
  }
  return figure.accounts.length > 0 ? `konto ${figure.accounts.join(', ')}` : null
}

/** 4.17 or 4.18 from the register's tax plans, or null when the register holds no such asset. */
function realPropertyFigure(
  code: '8020' | '8021',
  deductions: RealPropertyDeductions | undefined,
  fieldValues: Ink2FieldValues,
): Ink2ConfirmedFigure | null {
  const confirmed = confirmedAmount(fieldValues, code)
  const held = deductions ? deductions.assets.length + deductions.withoutPlan.length : 0
  if (held === 0 && confirmed === null) return null
  const building = code === '8020'
  return {
    code,
    blankett: 'INK2S',
    ruta: building ? '4.17' : '4.18',
    label: building
      ? 'Årets begärda och tidigare års medgivna värdeminskningsavdrag som finns vid beskattningsårets utgång avseende byggnader'
      : 'Årets begärda och tidigare års medgivna värdeminskningsavdrag som finns vid beskattningsårets utgång avseende markanläggningar',
    guidance: building
      ? 'Vid punkt 4.17 fyller du i företagets sammanlagda värdeminskningsavdrag som skett fram till beskattningsårets utgång och som ska återföras när byggnaden säljs (Skatteverket, SKV 294).'
      : 'Vid punkt 4.18 fyller du i företagets sammanlagda värdeminskningsavdrag som skett fram till beskattningsårets utgång och som ska återföras när markanläggningen säljs (Skatteverket, SKV 294).',
    proposal: truncateToWholeKronor(deductions?.amount ?? 0),
    accounts: [],
    assets: deductions?.assets ?? [],
    withoutPlan: deductions?.withoutPlan ?? [],
    confirmed,
  }
}

/** Skatteverket, Skattereduktion för juridisk person som ger gåvor: the years that claim 2026 gifts without a ruta. */
const GAVA_OVRIG_UPPLYSNING =
  'Juridiska personer vars räkenskapsår slutar mellan maj-juni samt juli-augusti 2026 begär skattereduktion genom att lämna en övrig upplysning i deklarationen'

/**
 * 1.16 Underlag för skattereduktion gåva (1581). Entered, never proposed: the
 * books do not show which gifts went to a godkänd gåvomottagare, and the
 * underlag is the calendar year's. The bokslut's Dispositioner step asks it
 * too, as the bolagsskatt booked there is the tax after the reduction: there
 * also for a räkenskapsår whose return has no ruta for it (`hasGavaField` false).
 */
export function gavaFigure(fieldValues: Ink2FieldValues, hasGavaField = true): Ink2ConfirmedFigure {
  return {
    code: '1581',
    blankett: 'INK2',
    ruta: hasGavaField ? '1.16' : '',
    label: 'Underlag för skattereduktion gåva',
    guidance: [
      'Gåvan ska lämnas till en i förväg godkänd gåvomottagare. Gåvan måste vid ett och samma gåvotillfälle uppgå till minst 2 000 kronor för att få räknas in i underlaget för skattereduktionen. Underlaget för skattereduktionen är värdet av gåvor som har betalats under kalenderåret. Det gäller även om gåvogivaren har ett brutet räkenskapsår. Underlaget får uppgå till högst 800 000 kronor för ett kalenderår. Gåvogivaren begär skattereduktion och anger underlaget i den inkomstdeklaration som senast ska lämnas in efter utgången av det kalenderår som gåvan skänktes.',
      hasGavaField
        ? 'Den som lämnar Inkomstdeklaration 2 fyller i underlaget i ruta 1.16. (Skatteverket, Skattereduktion för juridisk person som ger gåvor.) Underlaget förtrycks inte i deklarationen.'
        : `${GAVA_OVRIG_UPPLYSNING}. (Skatteverket, Skattereduktion för juridisk person som ger gåvor.)`,
    ].join(' '),
    proposal: null,
    accounts: [],
    assets: [],
    withoutPlan: [],
    confirmed: confirmedAmount(fieldValues, '1581'),
  }
}

/** The figures with their proposals from the books and the user's confirmed amounts, in ruta order. */
export function ink2ConfirmedFigures(input: {
  /** The year's income statement accounts, before the bokslut's closing entry. */
  incomeStatementRows: readonly TrialBalanceRow[]
  /** The balance sheet at year end. */
  balanceRows: readonly TrialBalanceRow[]
  fieldValues: Ink2FieldValues
  /** The legal form has aktieägare (keeps an aktiebok): 4.20 applies. */
  hasShareholders: boolean
  /** The register's buildings and markanläggningar held at the year end (4.17, 4.18). */
  realProperty?: { buildings: RealPropertyDeductions; landImprovements: RealPropertyDeductions }
  /** The edition of the year has 1.16 Underlag för skattereduktion gåva (1581, 2026P4 on). */
  hasGavaField?: boolean
}): Ink2ConfirmedFigure[] {
  const { fieldValues } = input
  const figures: Ink2ConfirmedFigure[] = []
  if (input.hasGavaField) figures.push(gavaFigure(fieldValues))
  for (const figure of [
    realPropertyFigure('8020', input.realProperty?.buildings, fieldValues),
    realPropertyFigure('8021', input.realProperty?.landImprovements, fieldValues),
  ]) {
    if (figure) figures.push(figure)
  }
  if (input.hasShareholders) {
    const loans = aktieagarlanProposal(input.balanceRows)
    figures.push({
      code: '8026',
      blankett: 'INK2S',
      ruta: '4.20',
      label: 'Lån från aktieägare (fysisk person) vid räkenskapsårets utgång',
      guidance:
        'Om företaget lånat pengar från en eller flera aktieägare (fysiska personer) ska skuldens storlek vid årets utgång fyllas i vid punkt 4.20. Skulder som är hänförliga till inköpstransaktioner, t.ex. leverantörsskulder, ska inte anges. De belopp som ska anges är i princip de som enligt BAS-kontoplanen bokförs på kontona 2393 och 2893 (Skatteverket, SKV 294).',
      proposal: loans.amount,
      accounts: loans.accounts,
      assets: [],
      withoutPlan: [],
      confirmed: confirmedAmount(fieldValues, '8026'),
    })
  }
  const pension = pensionskostnaderProposal(input.incomeStatementRows)
  figures.push(
    {
      code: '8022',
      blankett: 'INK2S',
      ruta: '4.21',
      label: 'Pensionskostnader (som ingår i p. 3.8)',
      guidance:
        'Vid punkt 4.21 ska du ange företagets samtliga pensionskostnader. Du ska dock inte ta med den särskilda löneskatten. Om företaget till exempel gjort en avsättning för direktpension ska även det beloppet tas med vid punkt 4.21 (Skatteverket, SKV 294).',
      proposal: pension.amount,
      accounts: pension.accounts,
      assets: [],
      withoutPlan: [],
      confirmed: confirmedAmount(fieldValues, '8022'),
    },
  )
  return figures
}

/**
 * Whether a figure waits for the user: the books give an amount for it, or
 * leave an asset out of it, and it is not confirmed. An entered figure (no
 * proposal) asks nothing: the books cannot tell whether there is one.
 */
export function awaitsConfirmation({ confirmed, proposal, withoutPlan }: Pick<Ink2ConfirmedFigure, 'confirmed' | 'proposal' | 'withoutPlan'>): boolean {
  return confirmed === null && proposal !== null && (proposal !== 0 || withoutPlan.length > 0)
}

/**
 * Whether the page shows what the books give beside a confirmed figure: for
 * one confirmed for what the books hold (a `basis`), at another amount. The
 * file carries the confirmed amount.
 */
export function booksGiveAnother({ confirmed, proposal, basis }: Pick<Ink2ConfirmedFigure, 'confirmed' | 'proposal' | 'basis'>): boolean {
  return basis !== undefined && confirmed !== null && confirmed !== proposal
}

/** The inputs patch that confirms `amount` for a figure, for the bookings it was shown with. */
export function confirmFigurePatch({ code, basis }: Pick<Ink2ConfirmedFigure, 'code' | 'basis'>, amount: number): Ink2InputsBody {
  return { field_values: { [code]: amount }, ...(basis === undefined ? {} : { confirmed_against: { [code]: basis } }) }
}

/**
 * Whether a figure is in the SRU file: confirmed and not 0, on the first page
 * (INK2) only above 0. The Granska step lists the same ones; the API instance
 * also carries a confirmed 0, as it carries every 0 (ink2-xbrl.ts).
 */
export function confirmedFigureFiled<F extends Pick<Ink2ConfirmedFigure, 'blankett' | 'confirmed'>>(
  figure: F,
): figure is F & { confirmed: number } {
  if (figure.confirmed === null) return false
  return figure.blankett === 'INK2' ? figure.confirmed > 0 : figure.confirmed !== 0
}

/** A warning for each figure that waits for the user (awaitsConfirmation). */
export function confirmedFigureWarnings(figures: readonly Ink2ConfirmedFigure[]): string[] {
  return figures
    .filter(awaitsConfirmation)
    .map((figure) => {
      const source = confirmedFigureSource(figure)
      return [
        `Punkt ${figure.ruta} ${figure.label} är inte bekräftad. Bokföringen ger ${figure.proposal} kr${source ? ` (${source})` : ''}.`,
        ...(figure.withoutPlan.length > 0
          ? [`Förslaget tar inte med ${swedishList(figure.withoutPlan)}, som saknar skatteplan i anläggningsregistret.`]
          : []),
        'Bekräfta eller ändra beloppet under Uppgifter att bekräfta; SRU-filen lämnar punkten tom tills dess.',
      ].join(' ')
    })
}

/**
 * A räkenskapsår ending in May to August 2026 files on an edition without
 * 1.16 (1581): Skatteverket, Skattereduktion för juridisk person som ger
 * gåvor (GAVA_OVRIG_UPPLYSNING). Null for every other year: from 2026P4 the
 * underlag has its ruta, and before 2026 there is no skattereduktion. An
 * `underlag` entered in the bokslut is named, as the return must state it.
 */
export function gavaOvrigUpplysningWarning(periodEnd: string, underlag = 0): string | null {
  if (periodEnd < '2026-05-01' || periodEnd > '2026-08-31') return null
  return `Har företaget betalat gåvor till en godkänd gåvomottagare under 2026 begär det skattereduktionen i en övrig upplysning i deklarationen: "${GAVA_OVRIG_UPPLYSNING}" (Skatteverket). SRU-filen har ingen ruta för underlaget det här året.`
    + (underlag > 0 ? ` Underlaget som är sparat i bokslutet är ${underlag} kr: skriv det i upplysningen.` : '')
}
