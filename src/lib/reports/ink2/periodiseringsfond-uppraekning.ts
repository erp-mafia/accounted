import type { SupabaseClient } from '@supabase/supabase-js'
import { cohortYearFromAccount, fondAccountNames } from './periodiseringsfond-cohort'
import { roundOre, sumOre, truncateToWholeKronor } from '@/lib/money'
import type { TrialBalanceRow } from '@/types'
import { INK2R_ACCOUNT_MAPPINGS, isAccountInMapping } from './account-mappings'
import { fileInEtjanstInstead } from './filing-path'
import type { FondMove } from './periodiseringsfond-moves'

/**
 * INK2S 4.6d (SRU 7673): the uppräkning on periodiseringsfonder återförda in
 * a beskattningsår that began after 2020-12-31. A fond set aside while
 * bolagsskatten was higher is taken back to tax at more than its booked
 * amount (övergångsbestämmelser to SFS 2018:1206; Skatteverket,
 * "Periodiseringsfond" for aktiebolag):
 *
 *   avsättning for a beskattningsår that began   återförs med
 *   before 2019-01-01                             106 %
 *   2019-01-01 to 2020-12-31                      104 %
 *   after 2020-12-31                              100 %
 *
 * The booked återföring is already in the result (INK2R 3.21); 4.6d takes
 * only the uppräknade part (Skatteverket's example: 60 000 kr at 104 % gives
 * 2 400 kr on 4.6d). The oldest fond is always the one återförd first, for
 * tax, whichever fond account the återföring was booked on.
 *
 * Fail closed, like the schablonintäkt (./schablonintakt): the amount is 0
 * with a warning that names the base when the rule cannot be settled from
 * the books:
 *
 *   - This beskattningsår began before 2021-01-01 (the uppräkning was then
 *     103 % for the oldest fonder).
 *   - A fond held at the year's start has no avsättningsår in its account
 *     number (211x), so the oldest-first order is unknown.
 *   - The beskattningsår a fond was set aside for cannot be told apart
 *     between two readings that give different rates (see taxYearStartFor).
 *   - Part of the fall can be a fond moved to another fond account
 *     (movedBetweenFonder), and the two readings give different amounts.
 *
 * A fond that a verifikat moved to another year's account and that was then
 * återförd (loadFondMoves) is counted by its old account, with a warning when
 * the new one gives another amount. So is an avsättning booked on the account
 * of a fond that was återförd, or net with it (returnedUnderNew): 4.6d follows
 * the fall, with a warning when the whole återföring gives another amount.
 *
 * A missing figure the declaration says must be entered by hand is better
 * than a wrong one in a tax return.
 */

/** One fond account, credit-positive: opening at the year's start, closing at its end. */
export interface FondMovement {
  accountNumber: string
  opening: number
  closing: number
}

/** A räkenskapsår of the company, as fiscal_periods holds it. */
export interface TaxYearSpan {
  start: string
  end: string
}

export interface FondUppraekningRow {
  accountNumber: string
  cohortYear: number
  /** First day of the beskattningsår the fond was set aside for. */
  taxYearStart: string
  /** The part of this year's återföring that, oldest first, falls on this fond. */
  reversed: number
  /** 6, 4 or 0. */
  upliftPercent: number
}

export interface PeriodiseringsfondUppraekning {
  /** Whole kronor for 4.6d; 0 when there is none or it was not computed. */
  amount: number
  /** This year's återföring in total, whole kronor. */
  reversed: number
  rows: FondUppraekningRow[]
  /** Swedish, one per reason the amount was left for the user or needs a look. */
  warnings: string[]
}

/** The uppräkning rule as Skatteverket states it applies to återföring in years from here. */
const FIRST_START_OF_CURRENT_RULE = '2021-01-01'

const LEFT_OUT = `Räkna ut det uppräknade beloppet själv: SRU-filen saknar punkt 4.6d, och punkt 4.15/4.16 och 1.1/1.2 här är utan det. ${fileInEtjanstInstead('det uppräknade beloppet i punkt 4.6d')}`

/** The uppräkning in percent for a fond set aside for a beskattningsår that began on `taxYearStart`. */
export function upliftPercentForTaxYearStart(taxYearStart: string): number {
  if (taxYearStart < '2019-01-01') return 6
  if (taxYearStart < FIRST_START_OF_CURRENT_RULE) return 4
  return 0
}

/**
 * The first day of the beskattningsår a fond on a cohort account was set
 * aside for. The product names a fond after the year its räkenskapsår ENDS
 * in (getPeriodiseringsfondCohortAccount is called with the period_end
 * year), so the räkenskapsår in the books that ends in the cohort year is
 * the answer. A fond older than the books has no such year: the company's
 * current layout is assumed (a calendar year starts on 1 January of the
 * cohort year, a brutet år the year before), and the answer is refused when
 * the other reading would give a different rate.
 */
export function taxYearStartFor(
  cohortYear: number,
  fiscalYears: readonly TaxYearSpan[],
  currentStart: string,
): { start: string } | { ambiguous: string[] } {
  const ending = fiscalYears.filter((year) => year.end.slice(0, 4) === String(cohortYear))
  if (ending.length > 0) {
    const starts = [...new Set(ending.map((year) => year.start))].sort()
    const rates = new Set(starts.map(upliftPercentForTaxYearStart))
    return rates.size === 1 ? { start: starts[0] } : { ambiguous: starts }
  }
  const monthDay = currentStart.slice(5)
  const calendarReading = `${cohortYear}-01-01`
  const assumed = monthDay === '01-01' ? calendarReading : `${cohortYear - 1}-${monthDay}`
  if (upliftPercentForTaxYearStart(assumed) !== upliftPercentForTaxYearStart(calendarReading)) {
    return { ambiguous: [...new Set([assumed, calendarReading])].sort() }
  }
  return { start: assumed }
}

const PERIODISERINGSFOND_MAPPING = INK2R_ACCOUNT_MAPPINGS.find((m) => m.sruCode === '7321')

/** Whether INK2R 2.29 reports the account (BAS 2110-2139). */
export function isFondAccount(accountNumber: string): boolean {
  if (!PERIODISERINGSFOND_MAPPING) {
    throw new Error('INK2R mapping for 7321 (periodiseringsfonder) is missing')
  }
  return isAccountInMapping(accountNumber, PERIODISERINGSFOND_MAPPING)
}

/**
 * The fond accounts INK2R 2.29 reports (BAS 2110-2139) as movements over the
 * year, credit-positive, read from the closed books' trial balance.
 */
export function fondMovementsFromTrialBalance(rows: readonly TrialBalanceRow[]): FondMovement[] {
  return rows
    .filter((row) => isFondAccount(row.account_number))
    .map((row) => ({
      accountNumber: row.account_number,
      opening: (Number(row.opening_credit) || 0) - (Number(row.opening_debit) || 0),
      closing: (Number(row.closing_credit) || 0) - (Number(row.closing_debit) || 0),
    }))
}

/** The company's räkenskapsår as fiscal_periods holds them (taxYearStartFor reads them). */
export async function loadTaxYearSpans(supabase: SupabaseClient, companyId: string): Promise<TaxYearSpan[]> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('company_id', companyId)
  if (error) throw new Error(`Failed to load fiscal periods: ${error.message}`)
  return ((data ?? []) as Array<{ period_start: string; period_end: string }>).map((year) => ({
    start: year.period_start,
    end: year.period_end,
  }))
}

export const NO_UPPRAEKNING: PeriodiseringsfondUppraekning = { amount: 0, reversed: 0, rows: [], warnings: [] }

/** What a year shows of its fonder: their accounts, and the result that an återföring or an avsättning is booked on. */
export interface FondYear {
  funds: readonly FondMovement[]
  /** The year's trial balance before the resultatavslut empties the 88xx accounts. */
  resultRows: readonly TrialBalanceRow[]
  /** The year the räkenskapsår ends in. */
  fiscalYear: number
  /** Återföringar in `funds` that are proposed and not booked yet. */
  pendingReturns?: number
}

/** True when a fond held at the year's start fell over the year, or can have been återförd without a fall. */
export function hasFondReversal(year: FondYear): boolean {
  return year.funds.some((fund) => fell(fund) >= 0.005) || returnedUnderNew(year) >= 0.005
}

/** Each account the fonder have on the result (BAS 8810-8819): a cost is positive, an income negative. */
export function fondCostsOnResult(rows: readonly TrialBalanceRow[]): number[] {
  return rows
    .filter((row) => row.account_number.startsWith('881'))
    .map((row) => row.closing_debit - row.closing_credit)
}

/** The återföringar on the result, booked or proposed. */
function incomeOnResult({ resultRows, pendingReturns }: FondYear): number {
  return sumOre([pendingReturns ?? 0, ...fondCostsOnResult(resultRows).map((cost) => Math.max(0, -cost))])
}

/** What was taken off a fond over the year, whether återförd or moved. */
function fell(fund: FondMovement): number {
  return fund.opening >= 0.005 ? Math.max(0, fund.opening - Math.max(0, fund.closing)) : 0
}

/**
 * How much of the year's fall on the fond accounts can be a move to another
 * fond account (a fond booked under the wrong year and put right) instead of
 * an återföring. A move takes nothing back to taxation, so 4.6d has no part
 * of it.
 *
 * Two signs must agree. The fall is not in the result: an återföring is an
 * income on BAS 8810-8819. And an account that names another year than this
 * one grew: this year's avsättning goes on this year's fond, or on one that
 * names no year (211x), and growth there is read as an avsättning.
 *
 * They do not prove a move: an återföring booked net with an avsättning on an
 * account that names another year (the year a brutet räkenskapsår started in)
 * looks the same. So the amount is a possibility, and
 * computePeriodiseringsfondUppraekning settles 4.6d only when it does not
 * matter which of the two it was.
 */
export function movedBetweenFonder(input: FondYear): number {
  const notInResult = sumOre([...input.funds.map(fell), -incomeOnResult(input)])
  const grewOnOtherYears = sumOre(
    input.funds
      .filter((fund) => fondAccountNames(fund.accountNumber, input.fiscalYear) === 'another year')
      .map((fund) => Math.max(0, Math.max(0, fund.closing) - Math.max(0, fund.opening))),
  )
  return Math.max(0, Math.min(notInResult, grewOnOtherYears))
}

/**
 * What was taken off each fond account over the year, and the återföringar on
 * the result that none of them was debited for: booked net with an avsättning.
 */
function takenOff(input: FondYear): { taken: number[]; bookedNet: number } {
  const taken = input.funds.map((fund) => {
    const put = input.resultRows.find((row) => row.account_number === fund.accountNumber)?.period_credit ?? 0
    return Math.max(0, sumOre([fund.opening, put, -fund.closing]))
  })
  return { taken, bookedNet: Math.max(0, sumOre([incomeOnResult(input), ...taken.map((amount) => -amount)])) }
}

/**
 * How much more than the fall of the fond accounts can have been återfört. An
 * avsättning booked on the account of an older fond hides as much of its
 * återföring: 60 000 off 2120 and 30 000 on it is a fall of 30 000.
 *
 * The most that can have been återfört of the older fonder is what was taken
 * off their accounts, up to what each held, and what was booked net, and never
 * more than the återföringar on the result.
 *
 * It is a possibility, as in movedBetweenFonder: an avsättning booked on an
 * older fond's account, and taken back over 8819 there or after it was moved,
 * looks the same. An återföring and an avsättning on one and the same account
 * of the result leave only their net there, and are not seen.
 */
export function returnedUnderNew(input: FondYear): number {
  const { taken, bookedNet } = takenOff(input)
  const held = input.funds.map((fund) => Math.max(0, fund.opening))
  const offOlder = sumOre([bookedNet, ...held.map((amount, i) => Math.min(amount, taken[i]))])
  const most = Math.min(incomeOnResult(input), offOlder, sumOre(held))
  return Math.max(0, sumOre([most, ...input.funds.map((fund) => -fell(fund))]))
}

/**
 * The least that can be left of the fond an account held at the year's start,
 * read as returnedUnderNew reads it. What the account holds beside it can be
 * this year's own avsättning.
 */
export function leftOfFond(accountNumber: string, input: FondYear): number {
  const i = input.funds.findIndex((fund) => fund.accountNumber === accountNumber)
  if (i < 0) return 0
  const { taken, bookedNet } = takenOff(input)
  const held = Math.max(0, input.funds[i].opening)
  return roundOre(held - Math.min(held, taken[i] + bookedNet, incomeOnResult(input)))
}

/** The fonder as if each had stood on its new account from the year's start, and the moves that touched a fond held then. */
function onNewAccounts(funds: readonly FondMovement[], moves: readonly FondMove[]): { funds: FondMovement[]; moves: FondMove[] } {
  const byAccount = new Map(funds.map((fund) => [fund.accountNumber, { ...fund }]))
  const applied: FondMove[] = []
  for (const { from, to, amount } of moves) {
    const source = byAccount.get(from)
    const held = roundOre(Math.min(amount, Math.max(0, source?.opening ?? 0)))
    if (!source || held < 0.005) continue
    const target = byAccount.get(to) ?? { accountNumber: to, opening: 0, closing: 0 }
    source.opening = roundOre(source.opening - held)
    target.opening = roundOre(target.opening + held)
    byAccount.set(to, target)
    applied.push({ from, to, amount: held })
  }
  return { funds: [...byAccount.values()], moves: applied }
}

/** Whole kronor, öre dropped; integer öre math so no float product lands under a krona. */
function upliftWholeKronor(rows: readonly FondUppraekningRow[]): number {
  let ore = 0
  for (const row of rows) {
    ore += Math.round(row.reversed * 100) * row.upliftPercent
  }
  return Math.floor(ore / 10_000)
}

interface UppraekningInput {
  funds: readonly FondMovement[]
  periodStart: string
  fiscalYears: readonly TaxYearSpan[]
}

/** A reading that gave an amount, or found nothing återfört. */
function isSettled(reading: PeriodiseringsfondUppraekning): boolean {
  return reading.reversed === 0 || reading.rows.length > 0
}

export function computePeriodiseringsfondUppraekning(
  {
    moves,
    ...input
  }: UppraekningInput & {
    /** The part of the fall that movedBetweenFonder says can be a move. */
    moved: number
    /** What returnedUnderNew says can be återfört beyond the fall. */
    underNew: number
    /** The moves the year's verifikat show (loadFondMoves). */
    moves: readonly FondMove[]
  },
): PeriodiseringsfondUppraekning {
  const byBalances = uppraekningByBalances(input)
  const onNew = onNewAccounts(input.funds, moves)
  // Nothing återfört, or left to the user already.
  if (onNew.moves.length === 0 || byBalances.reversed === 0 || byBalances.rows.length === 0) return byBalances

  // The percentage follows the beskattningsår the avdrag was made for. The
  // company moved the fond, so the old account may name the wrong one. That is
  // the company's to answer: the amount stays, and the warning says what the
  // new account gives.
  // What the listed moves explain is no longer a fall there; the rest of `moved` is still open.
  const explained = sumOre([...input.funds.map(fell), ...onNew.funds.map((fund) => -fell(fund))])
  const byNewAccounts = uppraekningByBalances({
    ...input,
    funds: onNew.funds,
    moved: Math.max(0, sumOre([input.moved, -explained])),
  })
  if (isSettled(byNewAccounts) && byNewAccounts.amount === byBalances.amount) return byBalances

  const seen = onNew.moves
    .map(({ from, to, amount }) => `${truncateToWholeKronor(amount)} kr från konto ${from} till konto ${to}`)
    .join(' och ')
  // An amount the books cannot give may still be the same one.
  const [other, consequence] = isSettled(byNewAccounts)
    ? [`Det nya kontot ger ett annat belopp, ${byNewAccounts.amount} kr.`, 'gäller inte beloppet i SRU-filen']
    : ['Med det nya kontot går beloppet inte att räkna ut av bokföringen.', 'kan beloppet i SRU-filen vara fel']
  return {
    ...byBalances,
    warnings: [
      ...byBalances.warnings,
      `Under året flyttades ${seen}, och periodiseringsfonder återfördes. Uppräkningen i punkt 4.6d beror på vilket beskattningsår avsättningen gjordes för. Den är räknad efter det gamla kontot: ${byBalances.amount} kr. ${other} Kontrollera vilket år som är rätt. Är det nya kontot rätt ${consequence}. ${fileInEtjanstInstead('rätt belopp i punkt 4.6d')}`,
    ],
  }
}

/** 4.6d as the balances of the fond accounts and the result tell it. */
function uppraekningByBalances(
  { moved, underNew, ...input }: UppraekningInput & { moved: number; underNew: number },
): PeriodiseringsfondUppraekning {
  const fallen = sumOre(input.funds.map(fell))
  const allReturned = uppraekningOfReturned(input, fallen)
  if (underNew >= 0.005) return besideReturnedUnderNew(allReturned, input, fallen, underNew)
  if (moved < 0.005) return allReturned

  const restReturned = uppraekningOfReturned(input, sumOre([fallen, -moved]))
  // The same amount either way.
  if (isSettled(allReturned) && isSettled(restReturned) && allReturned.amount === restReturned.amount) return restReturned

  const seen = `Konton för periodiseringsfonder har minskat med ${truncateToWholeKronor(moved)} kr i år medan andra fondkonton har ökat, och resultatet visar ingen återföring av beloppet.`
  return {
    amount: 0,
    reversed: restReturned.reversed,
    rows: [],
    warnings: [
      restReturned.reversed === 0
        ? `${seen} Är det bara en flytt mellan fondkonton ska punkt 4.6d vara tom. Är det en återföring som är bokförd netto mot årets avsättning ska punkt 4.6d fyllas i. I så fall: ${LEFT_OUT}`
        : `${seen} Därför går det inte att avgöra hur mycket som har återförts. ${LEFT_OUT}`,
    ],
  }
}

/**
 * `byFall`, with a warning when 4.6d is another amount if `underNew` was
 * återfört too. How much was is the company's to answer, so the amount stays.
 */
function besideReturnedUnderNew(
  byFall: PeriodiseringsfondUppraekning,
  input: UppraekningInput,
  fallen: number,
  underNew: number,
): PeriodiseringsfondUppraekning {
  const returned = sumOre([fallen, underNew])
  const whole = uppraekningOfReturned(input, returned, 'kan ha')
  if (isSettled(whole) && whole.amount === byFall.amount) return byFall

  const fall = fallen < 0.005 ? 'inte minskat' : `bara minskat med ${truncateToWholeKronor(fallen)} kr`
  const seen = `Enligt resultatet kan ${truncateToWholeKronor(returned)} kr ha återförts från periodiseringsfonder i år, men fondkontona har ${fall}. Så kan det bli när årets avsättning är bokförd på samma konto som en äldre fond, eller netto mot återföringen.`
  if (!isSettled(whole)) {
    return { ...whole, warnings: [...whole.warnings, `${seen} Räkna på det belopp som har återförts.`] }
  }
  return {
    ...byFall,
    warnings: [
      ...byFall.warnings,
      `${seen} Punkt 4.6d är räknad på minskningen: ${byFall.amount} kr. Har hela beloppet återförts ska den vara ${whole.amount} kr. Boka då om avsättningen till ett eget konto för årets fond, så räknas punkten om. Är årsredovisningen redan undertecknad eller fastställd bokar du om den nästa år i stället, och då gäller inte beloppet i SRU-filen. ${fileInEtjanstInstead('rätt belopp i punkt 4.6d')}`,
    ],
  }
}

/** 4.6d when `reversedTotal` was återfört, or may have been. */
function uppraekningOfReturned(
  input: UppraekningInput,
  reversedTotal: number,
  was: 'har' | 'kan ha' = 'har',
): PeriodiseringsfondUppraekning {
  const held = input.funds.filter((fund) => fund.opening >= 0.005)
  // A fond is a credit balance. A fond set aside this year opens at 0 and adds nothing here.
  const reversed = truncateToWholeKronor(reversedTotal)
  if (reversedTotal < 0.005) return NO_UPPRAEKNING

  const notComputed = (reason: string): PeriodiseringsfondUppraekning => ({
    amount: 0,
    reversed,
    rows: [],
    warnings: [`Periodiseringsfonder på ${reversed} kr ${was} återförts i år${reason} ${LEFT_OUT}`],
  })

  if (input.periodStart < FIRST_START_OF_CURRENT_RULE) {
    return notComputed('. Uppräkningen räknas inte ut automatiskt för räkenskapsår som börjat före 2021.')
  }

  const undated = held.filter((fund) => cohortYearFromAccount(fund.accountNumber) === null)
  if (undated.length > 0) {
    return notComputed(
      `, och konto ${undated.map((fund) => fund.accountNumber).join(', ')} saknar avsättningsår i kontonumret, så det går inte att avgöra vilken fond som är äldst och återförs först.`,
    )
  }

  const dated: Array<FondMovement & { cohortYear: number; taxYearStart: string }> = []
  for (const fund of held) {
    const cohortYear = cohortYearFromAccount(fund.accountNumber) as number
    const start = taxYearStartFor(cohortYear, input.fiscalYears, input.periodStart)
    if ('ambiguous' in start) {
      return notComputed(
        `, och fonden på konto ${fund.accountNumber} (${cohortYear}) kan vara avsatt för ett beskattningsår som började ${start.ambiguous.join(' eller ')}, vilket ger olika uppräkning.`,
      )
    }
    dated.push({ ...fund, cohortYear, taxYearStart: start.start })
  }

  // Oldest first, for tax, whatever account the booking used.
  dated.sort((a, b) => a.taxYearStart.localeCompare(b.taxYearStart) || a.accountNumber.localeCompare(b.accountNumber))
  let remaining = reversedTotal
  const rows: FondUppraekningRow[] = []
  for (const fund of dated) {
    if (remaining < 0.005) break
    const share = Math.min(remaining, fund.opening)
    remaining -= share
    rows.push({
      accountNumber: fund.accountNumber,
      cohortYear: fund.cohortYear,
      taxYearStart: fund.taxYearStart,
      reversed: roundOre(share),
      upliftPercent: upliftPercentForTaxYearStart(fund.taxYearStart),
    })
  }

  const warnings: string[] = []
  // The books took a younger fond before an older one: the form follows the
  // oldest-first rule, and the fond left in the books is then younger for
  // tax than its account says, which moves its sexårsgräns.
  const bookedOutOfOrder = rows.some((row) => {
    const fund = dated.find((f) => f.accountNumber === row.accountNumber)
    const bookedReversal = fund ? fell(fund) : 0
    // Less was taken off it than falls on it. What was taken off a younger one besides can be a move.
    return row.reversed - bookedReversal >= 0.005
  })
  if (bookedOutOfOrder) {
    warnings.push(
      `Återföringen är bokförd på en yngre periodiseringsfond än den äldsta. Skattemässigt återförs alltid den äldsta fonden först, så punkt 4.6d räknas så: ${rows.map((row) => `${row.reversed} kr från fonden ${row.cohortYear}`).join(', ')}. Kontrollera vilka fonder som finns kvar och när de ska återföras.`,
    )
  }

  return { amount: upliftWholeKronor(rows), reversed, rows, warnings }
}
