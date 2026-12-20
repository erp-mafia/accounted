import { roundOre } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import { fileInEtjanstInstead } from './filing-path'

/**
 * What an INK2 can need that the SRU file does not contain: the page-1
 * underlag for property (1.8-1.15) and avkastningsskatt (1.6-1.7), and the
 * bilagor N3B, N4, N7, N8, N9, N12 and the fritextbrev (FRI). Skatteverket
 * says when each is needed ("Så här lämnar du in och fyller i
 * inkomstdeklarationen" for an aktiebolag or ekonomisk förening, and SKV 294);
 * the INK2 page and its help list them with those sentences
 * (Ink2OutsideFileNotice), and the declaration warns when the books show one
 * of the triggers that can be read from them.
 */

/** Every item, in the order the notice lists them; the catalogue keys are reports.ink2_outside_<item>. */
export const INK2_OUTSIDE_FILE_ITEMS = ['property', 'avkastningsskatt', 'n3b', 'n4', 'n7', 'n8', 'n9', 'n12', 'fri'] as const

export type Ink2OutsideFileItem = (typeof INK2_OUTSIDE_FILE_ITEMS)[number]

/** What the books can show the declaration needs; INK2 and INK3 each word it for their own form. */
export type OutsideFileTrigger = 'property' | 'pension_provision' | 'partnership_share' | 'partnership_result' | 'replacement_reserve'

interface BookTrigger {
  trigger: OutsideFileTrigger
  /** The BAS accounts that show the trigger. */
  accounts: (accountNumber: string) => boolean
  /** Balance-sheet accounts count when they hold a balance at the start or end of the year; result accounts when they moved. */
  kind: 'balance' | 'result'
}

const inRange = (from: number, to: number) => (accountNumber: string) => {
  const n = Number(accountNumber)
  return n >= from && n <= to
}

const BOOK_TRIGGERS: readonly BookTrigger[] = [
  // 111x Byggnader, 113x Mark.
  { trigger: 'property', accounts: (a) => inRange(1110, 1119)(a) || inRange(1130, 1139)(a), kind: 'balance' },
  // 2210 Avsättningar för pensioner enligt tryggandelagen.
  { trigger: 'pension_provision', accounts: inRange(2210, 2219), kind: 'balance' },
  // 1357 Andelar i handelsbolag.
  { trigger: 'partnership_share', accounts: (a) => a === '1357', kind: 'balance' },
  // 8030, 8130-8133 and 8240 Resultatandelar från handelsbolag.
  { trigger: 'partnership_result', accounts: (a) => a === '8030' || inRange(8130, 8133)(a) || a === '8240', kind: 'result' },
  // 216x Ersättningsfond.
  { trigger: 'replacement_reserve', accounts: inRange(2160, 2169), kind: 'balance' },
]

const INK2_MESSAGES: Record<OutsideFileTrigger, (accounts: string) => string> = {
  property: (accounts) =>
    `Konto ${accounts} visar byggnader eller mark. Underlaget för fastighetsavgift och fastighetsskatt (punkt 1.8-1.15) finns inte i SRU-filen. Skatteverket förifyller underlaget för de fastigheter företaget äger den 1 januari: kontrollera det förifyllda underlaget. ${fileInEtjanstInstead('underlaget i punkt 1.8-1.15')}`,
  pension_provision: (accounts) =>
    `Konto ${accounts} visar avsättningar för pensioner enligt tryggandelagen. Underlag för avkastningsskatt tas upp i punkt 1.6a ("Det gäller t.ex. arbetsgivare som med avdragsrätt gjort en avsättning enligt tryggandelagen", SKV 294), och punkten finns inte i SRU-filen. ${fileInEtjanstInstead('underlaget i punkt 1.6a')}`,
  partnership_share: (accounts) =>
    `Konto ${accounts} visar andelar i handelsbolag. Bilaga N3B lämnas om företaget är delägare i ett handelsbolag eller kommanditbolag, och SRU-filen har ingen N3B. ${fileInEtjanstInstead('bilaga N3B')}`,
  partnership_result: (accounts) =>
    `Konto ${accounts} visar resultatandelar från handelsbolag. Bilaga N3B lämnas om företaget är delägare i ett handelsbolag eller kommanditbolag, och SRU-filen har ingen N3B. ${fileInEtjanstInstead('bilaga N3B')}`,
  replacement_reserve: (accounts) =>
    `Konto ${accounts} visar en ersättningsfond. Bilaga N12 lämnas om företaget begär avdrag för avsättning till ersättningsfond, nyttjar ersättningsfond eller återför ersättningsfond, och SRU-filen har ingen N12.`,
}

function holdsBalance(row: TrialBalanceRow): boolean {
  const opening = roundOre(row.opening_debit - row.opening_credit)
  const closing = roundOre(row.closing_debit - row.closing_credit)
  return opening !== 0 || closing !== 0
}

function moved(row: TrialBalanceRow): boolean {
  return row.period_debit !== 0 || row.period_credit !== 0
}

/**
 * What the books show the declaration needs, with the accounts that show it.
 * `closedRows` is the closed trial balance (balances), `preClosingRows` the
 * year before the resultatavslut (result accounts).
 */
export function outsideFileTriggers(
  closedRows: readonly TrialBalanceRow[],
  preClosingRows: readonly TrialBalanceRow[],
): Array<{ trigger: OutsideFileTrigger; accounts: string }> {
  return BOOK_TRIGGERS.flatMap(({ trigger, accounts: shows, kind }) => {
    const rows = kind === 'balance' ? closedRows : preClosingRows
    const accounts = rows
      .filter((row) => shows(row.account_number) && (kind === 'balance' ? holdsBalance(row) : moved(row)))
      .map((row) => row.account_number)
    return accounts.length > 0 ? [{ trigger, accounts: [...new Set(accounts)].sort().join(', ') }] : []
  })
}

/** The INK2's warnings for what the books show it needs outside the SRU file. */
export function outsideFileWarnings(closedRows: readonly TrialBalanceRow[], preClosingRows: readonly TrialBalanceRow[]): string[] {
  return outsideFileTriggers(closedRows, preClosingRows).map(({ trigger, accounts }) => INK2_MESSAGES[trigger](accounts))
}
