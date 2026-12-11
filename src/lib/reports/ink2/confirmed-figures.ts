import { sumOre, truncateToWholeKronor } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import type { Ink2FieldValues } from './inputs'
import { isPensionCostAccount } from './pension-cost-accounts'

/**
 * INK2S figures the user confirms: the books give a proposal, read the way
 * Skatteverket's guidance describes the ruta, and the file carries only the
 * amount the user has confirmed or changed (ink2_declaration_inputs). A
 * figure that depends on judgement is never filed from the books alone.
 *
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

export type Ink2ConfirmedFigureCode = '8026' | '8022'

export interface Ink2ConfirmedFigure {
  code: Ink2ConfirmedFigureCode
  /** The ruta on INK2S, e.g. "4.21". */
  ruta: string
  /** Skatteverket's label for the ruta. */
  label: string
  /** Skatteverket's wording for what the ruta holds. */
  guidance: string
  /** From the books, whole kronor. */
  proposal: number
  /** The accounts behind the proposal. */
  accounts: string[]
  /** The amount the user confirmed, whole kronor; null when not confirmed. */
  confirmed: number | null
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

/** The figures with their proposals from the books and the user's confirmed amounts, in ruta order. */
export function ink2ConfirmedFigures(input: {
  /** The year's income statement accounts, before the bokslut's closing entry. */
  incomeStatementRows: readonly TrialBalanceRow[]
  /** The balance sheet at year end. */
  balanceRows: readonly TrialBalanceRow[]
  fieldValues: Ink2FieldValues
  /** The legal form has aktieägare (keeps an aktiebok): 4.20 applies. */
  hasShareholders: boolean
}): Ink2ConfirmedFigure[] {
  const { fieldValues } = input
  const figures: Ink2ConfirmedFigure[] = []
  if (input.hasShareholders) {
    const loans = aktieagarlanProposal(input.balanceRows)
    figures.push({
      code: '8026',
      ruta: '4.20',
      label: 'Lån från aktieägare (fysisk person) vid räkenskapsårets utgång',
      guidance:
        'Om företaget lånat pengar från en eller flera aktieägare (fysiska personer) ska skuldens storlek vid årets utgång fyllas i vid punkt 4.20. Skulder som är hänförliga till inköpstransaktioner, t.ex. leverantörsskulder, ska inte anges. De belopp som ska anges är i princip de som enligt BAS-kontoplanen bokförs på kontona 2393 och 2893 (Skatteverket, SKV 294).',
      proposal: loans.amount,
      accounts: loans.accounts,
      confirmed: confirmedAmount(fieldValues, '8026'),
    })
  }
  const pension = pensionskostnaderProposal(input.incomeStatementRows)
  figures.push(
    {
      code: '8022',
      ruta: '4.21',
      label: 'Pensionskostnader (som ingår i p. 3.8)',
      guidance:
        'Vid punkt 4.21 ska du ange företagets samtliga pensionskostnader. Du ska dock inte ta med den särskilda löneskatten. Om företaget till exempel gjort en avsättning för direktpension ska även det beloppet tas med vid punkt 4.21 (Skatteverket, SKV 294).',
      proposal: pension.amount,
      accounts: pension.accounts,
      confirmed: confirmedAmount(fieldValues, '8022'),
    },
  )
  return figures
}

/** A warning for each figure the books give an amount for that the user has not confirmed. */
export function confirmedFigureWarnings(figures: readonly Ink2ConfirmedFigure[]): string[] {
  return figures
    .filter((figure) => figure.confirmed === null && figure.proposal !== 0)
    .map(
      (figure) =>
        `Punkt ${figure.ruta} ${figure.label} är inte bekräftad. Bokföringen ger ${figure.proposal} kr (konto ${figure.accounts.join(', ')}). Bekräfta eller ändra beloppet under Uppgifter att bekräfta; SRU-filen lämnar punkten tom tills dess.`,
    )
}
