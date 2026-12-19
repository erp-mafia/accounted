import { multiplyDivideOre, roundOre, sumOre } from '@/lib/money'

/**
 * A salary run whose pay lines come finished from another system
 * (salary_runs.external_pay_lines, migration 20261210220000).
 *
 * A company that keeps its time reporting, kollektivavtal and pay rules in a
 * system of its own calculates every payslip row there. On an ordinary run
 * the calculation derives the base pay, the absence rows, the OB and
 * övertid rows, the förmån and recurring rows, the semesterersättning and
 * the vacation pay itself, and refuses the derived types as hand-entered
 * lines (calculated-line-items.ts), so such a system had to send absence as
 * days, hours as worked days, and the rest as money, and the two halves
 * could disagree.
 *
 * On a run marked external_pay_lines the payslip is the lines it was given:
 *   - the line commands accept every type a payslip can carry, the absence
 *     and shift-premium types and a Grundlön or Timlön of the employee's own
 *     pay type included (payslip-lines.ts);
 *   - the calculation derives no pay row: no Grundlön or Timlön from the
 *     employee or the worked days, no absence rows from the register, no OB
 *     or övertid from the premium rules, no förmån or recurring rows (a
 *     registered one the lines lack is named in a warning), no
 *     semesterersättning, no pay for vacation days (run-calculation.ts);
 *   - the one exception is the semesterlön for the rörliga lönedelar under
 *     sammalöneregeln: the calculation accrues it from the sent lines
 *     (Step 9), so it also pays it after the semesterår or with the final
 *     pay, as on any run, and the other system does not send it;
 *   - Step 1 takes the base pay from the rows of the employee's own base
 *     type (calculation-engine.ts, Step 1). Several such rows
 *     are the fixed pay together: under sammalöneregeln a fixed supplement
 *     (branschvanetillägg) sent as a Grundlön row earns the semestertillägg
 *     with the salary, while an 'other' row is rörlig lön.
 *
 * What the calculation still does from the lines: tax, arbetsgivaravgifter,
 * öresavrundning, the vacation accrual (procentregeln and sammalöneregeln)
 * and its avgifter, the booking and the AGI. A row's flags are still its
 * type's (line-item-roles.ts), so a sjukavdrag sent as a negative
 * sick_day2_14 row is booked and kept out of the semesterunderlag exactly
 * like a derived one. A semesterlöneavdrag (monthly pay under
 * procentregeln) is sent as a negative monthly_salary row, which lowers the
 * base and the procentregeln underlag; hourly pay has none, its Timlön rows
 * carry the hours worked only. Obetald semester is sent as a vacation row of
 * category unpaid that carries the days only, so the vacation ledger counts
 * them, and for monthly pay also as a negative unpaid_leave row, which lowers
 * the procentregeln underlag but not the månadslön the sammalöneregeln
 * semestertillägg is a share of (hourly pay deducts nothing: the hours were
 * never paid). A negative
 * vacation row is refused on such a run (payslip-lines.ts): its type is
 * outside the underlag, so the deduction would not lower it.
 *
 * The absence register is still read, but prices nothing (amountsUnused in
 * derive-absence-line-items.ts): the AGI takes its frånvarouppgifter from it,
 * the calculation its sick-pay notices (läkarintyg from day 8,
 * Försäkringskassan from day 15), the counts on the payslip, hourly pay's
 * semesterlönegrundande hours (Semesterlagen 16 b §), and which share of
 * the VAB and föräldraledighet lies past the 120-day cap of 17 a §, counted
 * per intjänandeår (splitGivenLeaveAtVacationCap). The other
 * system therefore registers the days as well as sending the money.
 *
 * The mark is written when the run is created, and carried to its correction
 * run, never changed: a draft switched over would keep the rows the
 * calculation derived before, now read as given lines.
 */

/** True when the run's payslip lines are taken as given. Absent (column not yet migrated) reads false. */
export function isExternalPayLinesRun(run: { external_pay_lines?: unknown } | null | undefined): boolean {
  return run?.external_pay_lines === true
}

/** The column written on a new run: only when set, so a run created without it names no new column. */
export function externalPayLinesInsertColumns(externalPayLines: boolean | undefined): { external_pay_lines?: true } {
  return externalPayLines === true ? { external_pay_lines: true } : {}
}

/**
 * A run whose pay lines are given prices hourly pay's semesterlönegrundande
 * absence at the employee's timlön (procentregeln); without one the
 * calculation refuses by name instead of leaving the hours out.
 */
export const GIVEN_ABSENCE_HOURLY_RATE_MISSING_MESSAGE =
  'Timlön saknas: den semesterlönegrundande frånvaron i frånvaroregistret värderas med timlönen ' +
  '(Semesterlagen 16 b §). Ange timlön på den anställde och beräkna om.'

/** The absence types an hourly employee's given lines may not deduct under procentregeln: no row of these is negative. */
const GIVEN_HOURLY_ABSENCE_DEDUCTION_TYPES: ReadonlySet<string> = new Set([
  'sick_day2_14',
  'sick_day15_plus',
  'vab',
  'parental_leave',
])

/**
 * The given lines of an hourly employee under procentregeln that pay absent
 * hours as Timlön, named by description: a negative row of
 * GIVEN_HOURLY_ABSENCE_DEDUCTION_TYPES, and a karensavdrag larger than the
 * sjuklön of days 1-14 it is taken from (sjuklönelagen 6 §; the part a month's
 * sjuklön does not cover comes off the following sick days of the
 * sjuklöneperiod, or of a new one begun within five calendar days of its end
 * (7 §), on the next run too, and otherwise lapses, as the calculation's own
 * derivation does). The given lines name no sjuklöneperiod, so this is
 * checked per payslip, not per period. Hourly pay's Timlön rows carry
 * the hours worked only, and the calculation adds the registered
 * semesterlönegrundande absence hours to the procentregeln base at the timlön
 * itself; absent hours paid as Timlön and then deducted stay in the base
 * (twice within the semesterlönegrundande caps of Semesterlagen 17 and 17 a §,
 * 180 days for sickness and 120 for VAB and parental leave, 180 for a single
 * parent, wrongly past them).
 * A negative unpaid_leave lowers the base itself and is not among them.
 */
export function givenHourlyAbsenceDeductionRows(
  lines: ReadonlyArray<{ item_type: string; amount: number; description?: string | null }>,
): string[] {
  const name = (li: { item_type: string; description?: string | null }) => li.description || li.item_type
  const refused = lines
    .filter((li) => GIVEN_HOURLY_ABSENCE_DEDUCTION_TYPES.has(li.item_type) && roundOre(Number(li.amount)) < 0)
    .map(name)
  // A positive sick_karens row repays an earlier karensavdrag; it does not cover this month's.
  const karens = lines.filter((li) => li.item_type === 'sick_karens' && Number(li.amount) < 0)
  // The sjuklön the karensavdrag comes off: days 1-14, the paid rows only (a
  // negative one is refused above on its own).
  const sickPay = lines.filter((li) => li.item_type === 'sick_day2_14' && Number(li.amount) > 0)
  if (roundOre([...karens, ...sickPay].reduce((sum, li) => sum + Number(li.amount), 0)) < 0) {
    refused.push(...karens.map(name))
  }
  return refused
}

/** A refusal by givenHourlyAbsenceDeductionRows (run-calculation.ts). */
export const GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE =
  'Under procentregeln skickas Timlön (hourly_salary) för en timavlönad bara för de arbetade timmarna: den ' +
  'semesterlönegrundande frånvaron i frånvaroregistret läggs till semesterunderlaget med timlönen (Semesterlagen 16 b §), ' +
  'och frånvarotimmar som betalats som Timlön och sedan dragits av ligger kvar i underlaget. Därför får raderna ' +
  'Sjuklön dag 1-14 (sick_day2_14), Sjuklön dag 15- (sick_day15_plus), VAB (vab) och Föräldraledighet (parental_leave) ' +
  'inte vara negativa, och karensavdragen (negativa sick_karens-rader; en positiv rad är ett återbetalt karensavdrag och räknas inte) inte tillsammans vara större än sjuklönen dag 1-14 ' +
  '(sick_day2_14). Skicka all sjuklön dag 1-14, också sjuklönen på utebliven OB och övertid, som positiva ' +
  'sick_day2_14-rader, aldrig som OB- eller övertidsrader, och karensavdraget som en negativ rad; den del av ' +
  'karensavdraget som månadens sjuklön inte täcker dras från sjuklönen för de följande sjukdagarna i sjuklöneperioden, ' +
  'eller i en ny sjuklöneperiod som börjar inom fem kalenderdagar efter att den förra slutade (sjuklönelagen 7 §), ' +
  'också i nästa månads körning, och faller annars bort. För VAB och föräldraledighet skickas ingen avdragsrad: registrera ' +
  'dagarna i frånvaroregistret, och skicka inte månadens frånvaro som ett annat bruttoavdrag. För mycket utbetald ' +
  'sjuklön för en månad som redan betalats ut kvittas som ett bruttolöneavdrag (gross_deduction_other) i den här ' +
  'körningen, också efter ett årsskifte, där kvittning är tillåten (lag om arbetsgivares kvittningsrätt, till exempel ' +
  'med den anställdes medgivande), annars återkrävs bruttobeloppet av den anställde utanför lönekörningen och ' +
  'ersättningen rättas i arbetsgivardeklarationen för den månaden med oförändrat skatteavdrag; en rättelsekörning av ' +
  'månaden passar bara för ett fel som upptäcks innan månaden betalats ut och redovisats. Timlön som betalats för ' +
  'frånvarotimmar en tidigare månad kvittas på samma villkor som en negativ Timlönerad (hourly_salary), som också sänker ' +
  'underlaget, inte som ett bruttolöneavdrag.'

/** GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE in English, for the v1 door. */
export const GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE_EN =
  'Under procentregeln an hourly employee\'s hourly_salary lines carry the hours worked only: the registered ' +
  'semesterlönegrundande absence is added to the semesterunderlag at the timlön (Semesterlagen 16 b §), and absent ' +
  'hours paid as Timlön and then deducted stay in the underlag. So no sick_day2_14, sick_day15_plus, vab or ' +
  'parental_leave line may be negative, and the negative sick_karens lines (a positive one is a repaid karensavdrag and is not counted) may not together exceed the day 1-14 sjuklön ' +
  '(sick_day2_14). Send all day 1-14 sjuklön, the sjuklön on lost OB and overtime included, as positive sick_day2_14 ' +
  'lines, never as an OB or overtime line, and the karensavdrag as a negative line; the part of the karensavdrag ' +
  'this month\'s sjuklön does not cover comes off the sjuklön of the following sick days of the sjuklöneperiod, or of ' +
  'a new one begun within five calendar days after it ended (sjuklönelagen 7 §), on next month\'s run too, and ' +
  'otherwise lapses. Send no deduction line for VAB or parental leave: register the days, and do not send this month\'s ' +
  'absence as another gross deduction. Sjuklön overpaid for a month already paid out is offset as ' +
  'gross_deduction_other on this run, also after a year end, where the offset is lawful (lag om arbetsgivares ' +
  'kvittningsrätt, for example with the employee\'s consent); otherwise the gross amount is reclaimed from the ' +
  'employee outside the payroll and the pay corrected in that month\'s AGI with the skatteavdrag unchanged. A ' +
  'correction run of that month suits only an error found before that month was paid and declared. Timlön paid for ' +
  'absent hours in an earlier month is offset on the same terms as a negative hourly_salary line, which also lowers ' +
  'the underlag, not as a gross deduction.'

/** A negative vacation row on a run whose pay lines are given (payslip-lines.ts). */
export const GIVEN_VACATION_DEDUCTION_MESSAGE =
  'En negativ semesterrad räknas inte in i semesterunderlaget, så avdraget skulle inte sänka det (Semesterlagen 16 b §). ' +
  'Skicka semesterlöneavdraget för en månadsavlönad som en negativ rad Grundlön (monthly_salary), och obetald semester ' +
  'som en semesterrad i kategorin Obetalda dagar (vacation_category unpaid) med bara dagarna, för en månadsavlönad tillsammans med en negativ rad ' +
  'Tjänstledig utan lön (unpaid_leave). En timavlönad har varken semesterlöneavdrag eller avdrag för obetald semester: ' +
  'Timlön skickas bara för de arbetade timmarna.'

/**
 * The two leave types whose semesterlönegrundande days stop at the 120-day cap
 * (Semesterlagen 17 a §), counted per intjänandeår as the absence derivation does;
 * the law counts 120 days, 180 for a single parent, per intjänandeår for VAB
 * and per child for föräldraledighet.
 */
const CAPPED_LEAVE_TYPES = ['vab', 'parental_leave'] as const

/**
 * The engine rows for a given run's sent VAB and föräldraledighet
 * deductions, split at the 120-day cap. Each type's flags keep the whole
 * deduction out of the semesterunderlag (the leave is semesterlönegrundande);
 * past the cap it is not, and the deduction lowers the procentregeln base.
 * The register's own derivation of the same days says how much of the
 * period's leave lies past the cap: each sent row of the type is split in
 * that proportion, the past-cap part flagged is_vacation_basis. The parts
 * sum to the sent amount, so gross, tax and avgifter are unchanged; only the
 * underlag moves. Rows of other types, and a type the register has no
 * past-cap days of, pass through as they are.
 */
export function splitGivenLeaveAtVacationCap<T extends { item_type: string; amount: number; is_vacation_basis: boolean }>(
  sent: T[],
  derived: ReadonlyArray<{ item_type: string; amount: number; is_vacation_basis: boolean }>,
): T[] {
  const pastCapShare = new Map<string, { pastCap: number; total: number }>()
  for (const type of CAPPED_LEAVE_TYPES) {
    const ofType = derived.filter((row) => row.item_type === type)
    const total = sumOre(ofType.map((row) => row.amount))
    const pastCap = sumOre(ofType.filter((row) => row.is_vacation_basis).map((row) => row.amount))
    if (total === 0 || pastCap === 0) continue
    const share = pastCap / total
    // A share outside 0..1 is clamped; inside it the part is taken on the
    // decimals (multiplyDivideOre), not on the float quotient.
    if (share >= 1) pastCapShare.set(type, { pastCap: 1, total: 1 })
    else if (share > 0) pastCapShare.set(type, { pastCap, total })
    else pastCapShare.set(type, { pastCap: 0, total: 1 })
  }
  return sent.flatMap((row) => {
    const share = pastCapShare.get(row.item_type)
    if (share === undefined || row.is_vacation_basis) return [row]
    const pastCapAmount = multiplyDivideOre(row.amount, share.pastCap, share.total)
    const withinCapAmount = roundOre(row.amount - pastCapAmount)
    return [
      ...(withinCapAmount !== 0 ? [{ ...row, amount: withinCapAmount }] : []),
      ...(pastCapAmount !== 0 ? [{ ...row, amount: pastCapAmount, is_vacation_basis: true }] : []),
    ]
  })
}
