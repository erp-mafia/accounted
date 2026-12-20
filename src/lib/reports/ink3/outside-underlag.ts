import type { TrialBalanceRow } from '@/types'
import { outsideFileTriggers, type OutsideFileTrigger } from '@/lib/reports/ink2/outside-file'
import type { Ink3Field, Ink3FirstPageField } from './types'

/**
 * What an INK3 can need that the underlag does not hold, where the books show
 * it: the accounts are INK2's (lib/reports/ink2/outside-file.ts), the points
 * and the words are Skatteverket's for INK3 ("Så fyller du i
 * Inkomstdeklaration 3"). The underlag has the first page without 1.5 and
 * 1.6 (avkastningsskatt), no INK3K, and none of the N-bilagor.
 */

const IN_E_TJANST = 'Fyll i det i Skatteverkets e-tjänst Inkomstdeklaration 2, 3 och 4.'

const MESSAGES: Record<OutsideFileTrigger, (accounts: string) => string> = {
  property: (accounts) =>
    `Konto ${accounts} visar byggnader eller mark, men punkt 1.7-1.14 (fastighetsavgift och fastighetsskatt) är inte ifyllda. "Den som ägde en fastighet den 1 januari ska betala kommunal fastighetsavgift eller statlig fastighetsskatt för hela kalenderåret" (Skatteverket), och beloppet är redan ifyllt på den deklaration som Skatteverket skickar ut. Fyll i samma belopp här, eller 0 om inget är ifyllt där.`,
  pension_provision: (accounts) =>
    `Konto ${accounts} visar avsättningar för pensioner enligt tryggandelagen. Underlaget för avkastningsskatt (punkt 1.5 a) gäller "arbetsgivare som med avdragsrätt har gjort en avsättning till pensioner enligt tryggandelagen" (Skatteverket), och punkten ingår inte i underlaget. ${IN_E_TJANST}`,
  partnership_share: (accounts) =>
    `Konto ${accounts} visar andelar i handelsbolag. Då ska bilagan Andel i handelsbolag (N3B) lämnas tillsammans med deklarationen, och den ingår inte i underlaget. ${IN_E_TJANST}`,
  partnership_result: (accounts) =>
    `Konto ${accounts} visar resultatandelar från handelsbolag. Då ska bilagan Andel i handelsbolag (N3B) lämnas tillsammans med deklarationen, och den ingår inte i underlaget. ${IN_E_TJANST}`,
  replacement_reserve: (accounts) =>
    `Konto ${accounts} visar en ersättningsfond. Då kan blankett N12 Ersättningsfond behövas, och den ingår inte i underlaget. Skatteverket nämner den inte bland bilagorna i e-tjänsten: lämna då hela deklarationen på papper, med N12 (SKV 2159).`,
}

/** 1.7-1.14: fastighetsavgift and fastighetsskatt, entered by the user. */
const isPropertyRuta = (field: Ink3FirstPageField) => field.group === 'fastighetsavgift' || field.group === 'fastighetsskatt'

/** The INK3's warnings for what the books show it needs and the underlag lacks. */
export function outsideUnderlagWarnings(
  closedRows: readonly TrialBalanceRow[],
  preClosingRows: readonly TrialBalanceRow[],
  firstPage: readonly Ink3FirstPageField[],
): string[] {
  // A figure in any of the property rutor, 0 included, is the förening's answer.
  const propertyAnswered = firstPage.some((field) => isPropertyRuta(field) && field.value !== null)
  return outsideFileTriggers(closedRows, preClosingRows)
    .filter(({ trigger }) => trigger !== 'property' || !propertyAnswered)
    .map(({ trigger, accounts }) => MESSAGES[trigger](accounts))
}

/** Income from capital and from a handelsbolag, which INK3K has rows for. */
const CAPITAL_INCOME_RUTOR = ['6.11', '6.12', '6.13']
/** Other taxable income. A sold fastighet counts (7.6, plus or minus, and 7.8): INK3K has a row for the gain, but none for the deductions taken back. */
const OTHER_INCOME_RUTOR = ['6.2', '6.3', '6.4', '6.5', '7.5d', '7.6', '7.8']

/**
 * INK3K in place of INK3R and INK3S: "Om föreningen ... har andra
 * skattepliktiga intäkter utöver intäkterna från kapital och till exempel
 * andelar i handelsbolag, ska du i stället använda Räkenskapsschema (INK3R) och
 * Skattemässiga justeringar (INK3S)". Null while a row of such income waits for
 * the förening's figure. A taxable activity that had only costs this year does
 * not show on the income rows, so the text leaves that to the förening.
 */
export function ink3kWarning(fields: readonly Ink3Field[]): string | null {
  const taxed = (rutor: readonly string[]) =>
    fields.filter(({ ruta, column }) => ruta !== null && rutor.includes(ruta) && column !== 'bokforing')
  const hasAmount = ({ value }: Ink3Field) => typeof value === 'number' && value !== 0
  if (!taxed(CAPITAL_INCOME_RUTOR).some((field) => field.sign === '+' && hasAmount(field))) return null
  if (taxed(OTHER_INCOME_RUTOR).some((field) => field.needsInput || hasAmount(field))) return null
  return 'Föreningens enda skattepliktiga intäkter är kapitalinkomster (punkt 6.11-6.13). Har den ingen annan skattepliktig verksamhet ska den enligt Skatteverket "i stället lämna bilagan Kapitalinkomster m.m. (INK3K)", men underlaget har INK3R och INK3S. Lämna då deklarationen i Skatteverkets e-tjänst Inkomstdeklaration 2, 3 och 4.'
}
