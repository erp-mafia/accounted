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

interface BookTrigger {
  item: Ink2OutsideFileItem
  /** The BAS accounts that show the trigger. */
  accounts: (accountNumber: string) => boolean
  /** Balance-sheet accounts count when they hold a balance at the start or end of the year; result accounts when they moved. */
  kind: 'balance' | 'result'
  message: (accounts: string) => string
}

const inRange = (from: number, to: number) => (accountNumber: string) => {
  const n = Number(accountNumber)
  return n >= from && n <= to
}

const BOOK_TRIGGERS: readonly BookTrigger[] = [
  {
    item: 'property',
    // 111x Byggnader, 113x Mark.
    accounts: (a) => inRange(1110, 1119)(a) || inRange(1130, 1139)(a),
    kind: 'balance',
    message: (accounts) =>
      `Konto ${accounts} visar byggnader eller mark. Underlaget för fastighetsavgift och fastighetsskatt (punkt 1.8-1.15) finns inte i SRU-filen. Skatteverket förifyller underlaget för de fastigheter företaget äger den 1 januari: kontrollera det förifyllda underlaget. ${fileInEtjanstInstead('underlaget i punkt 1.8-1.15')}`,
  },
  {
    item: 'avkastningsskatt',
    // 2210 Avsättningar för pensioner enligt tryggandelagen.
    accounts: inRange(2210, 2219),
    kind: 'balance',
    message: (accounts) =>
      `Konto ${accounts} visar avsättningar för pensioner enligt tryggandelagen. Underlag för avkastningsskatt tas upp i punkt 1.6a ("Det gäller t.ex. arbetsgivare som med avdragsrätt gjort en avsättning enligt tryggandelagen", SKV 294), och punkten finns inte i SRU-filen. ${fileInEtjanstInstead('underlaget i punkt 1.6a')}`,
  },
  {
    item: 'n3b',
    // 1357 Andelar i handelsbolag.
    accounts: (a) => a === '1357',
    kind: 'balance',
    message: (accounts) =>
      `Konto ${accounts} visar andelar i handelsbolag. Bilaga N3B lämnas om företaget är delägare i ett handelsbolag eller kommanditbolag, och SRU-filen har ingen N3B. ${fileInEtjanstInstead('bilaga N3B')}`,
  },
  {
    item: 'n3b',
    // 8030, 8130-8133 and 8240 Resultatandelar från handelsbolag.
    accounts: (a) => a === '8030' || inRange(8130, 8133)(a) || a === '8240',
    kind: 'result',
    message: (accounts) =>
      `Konto ${accounts} visar resultatandelar från handelsbolag. Bilaga N3B lämnas om företaget är delägare i ett handelsbolag eller kommanditbolag, och SRU-filen har ingen N3B. ${fileInEtjanstInstead('bilaga N3B')}`,
  },
  {
    item: 'n12',
    // 216x Ersättningsfond.
    accounts: inRange(2160, 2169),
    kind: 'balance',
    message: (accounts) =>
      `Konto ${accounts} visar en ersättningsfond. Bilaga N12 lämnas om företaget begär avdrag för avsättning till ersättningsfond, nyttjar ersättningsfond eller återför ersättningsfond, och SRU-filen har ingen N12.`,
  },
]

function holdsBalance(row: TrialBalanceRow): boolean {
  const opening = roundOre(row.opening_debit - row.opening_credit)
  const closing = roundOre(row.closing_debit - row.closing_credit)
  return opening !== 0 || closing !== 0
}

function moved(row: TrialBalanceRow): boolean {
  return row.period_debit !== 0 || row.period_credit !== 0
}

/**
 * The warnings for what the books show the declaration needs outside the
 * file. `closedRows` is the closed trial balance (balances), `preClosingRows`
 * the year before the resultatavslut (result accounts).
 */
export function outsideFileWarnings(closedRows: readonly TrialBalanceRow[], preClosingRows: readonly TrialBalanceRow[]): string[] {
  const warnings: string[] = []
  for (const trigger of BOOK_TRIGGERS) {
    const rows = trigger.kind === 'balance' ? closedRows : preClosingRows
    const accounts = rows
      .filter((row) => trigger.accounts(row.account_number) && (trigger.kind === 'balance' ? holdsBalance(row) : moved(row)))
      .map((row) => row.account_number)
    if (accounts.length > 0) warnings.push(trigger.message([...new Set(accounts)].sort().join(', ')))
  }
  return warnings
}
