/**
 * An employee insured in another EU/EES country or Switzerland while working
 * in Sweden, shown by an A1 certificate.
 *
 *   No arbetsgivaravgifter  SAL (2000:980) 1 kap. 3 §: EU law can limit the
 *                           duty to pay them. The certificate is binding
 *                           until it is withdrawn, and the contributions are
 *                           paid in the country that issued it (Regulation
 *                           (EC) No 987/2009, articles 5 and 21)
 *   Ordinary skatteavdrag   the certificate says nothing about tax
 *                           (Skatteverket, "Anställa utländsk arbetskraft för
 *                           arbete i Sverige")
 *   Declared                FK131 with the tax in FK001 (Skatteverket, "Så
 *                           här fyller du i arbetsgivardeklaration": "lön till
 *                           anställd som tillhör ett annat lands
 *                           socialförsäkring")
 *
 * employees.foreign_social_insurance_from and _to are the days the
 * certificate is valid, both or neither. The country is not asked for: no box
 * of the AGI for work in Sweden takes it.
 *
 * What counts is the days the pay is for, not the day it is paid: pay in
 * advance or in arrears follows the country where the work is or was done
 * (Skatteverket, SKV 401, "För- och efterskottsbetalningar"). A payslip
 * whose every day the certificate covers has no avgiftsunderlag, and
 * FOREIGN_SOCIAL_INSURANCE_CATEGORY is frozen on the row, which is what the
 * AGI reads. Every other payslip carries avgifter on the whole pay, and the
 * calculation and the review before approval say so when the certificate has
 * run out or covers only some of the days: a month is not split.
 *
 * Not for a convention where part of the avgifter is still paid in Sweden
 * (FK305), nor for F-skatt or idrottsersättning, which have their own rules
 * and are read first.
 *
 * Pure.
 */
import type { DateWindow } from './deviation-period'

/** salary_run_employees.avgifter_category of a payslip the certificate covers. */
export const FOREIGN_SOCIAL_INSURANCE_CATEGORY = 'foreign_social_insurance' as const

export interface ForeignSocialInsuranceDates {
  foreign_social_insurance_from?: string | null
  foreign_social_insurance_to?: string | null
}

export interface ForeignSocialInsuranceIssue {
  field: 'foreign_social_insurance_from' | 'foreign_social_insurance_to'
  message: string
}

export const FOREIGN_SOCIAL_INSURANCE_FROM_REQUIRED = 'Ange från och med vilket datum A1-intyget gäller'
export const FOREIGN_SOCIAL_INSURANCE_TO_REQUIRED = 'Ange till och med vilket datum A1-intyget gäller'
export const FOREIGN_SOCIAL_INSURANCE_ORDER = 'A1-intygets slutdatum får inte ligga före startdatumet'

/** Avgifter typed in on a payslip the certificate covers: refused when saved, at the approval, and by the AGI. */
export const FOREIGN_SOCIAL_INSURANCE_AVGIFT_ERROR =
  'Lönebeskedet är beräknat för en anställd som tillhör ett annat lands socialförsäkring (A1-intyg), och är inte underlag för arbetsgivaravgifter. ' +
  'Rensa justeringen av arbetsgivaravgiften i Avancerat läge. ' +
  'Ska avgifter betalas, ändra eller ta bort A1-intyget på den anställde och beräkna om.'

/** The dates of the row as it will be stored: both or neither, in order. */
export function validateForeignSocialInsurance(row: ForeignSocialInsuranceDates): ForeignSocialInsuranceIssue[] {
  const from = row.foreign_social_insurance_from
  const to = row.foreign_social_insurance_to
  if (from && !to) return [{ field: 'foreign_social_insurance_to', message: FOREIGN_SOCIAL_INSURANCE_TO_REQUIRED }]
  if (to && !from) return [{ field: 'foreign_social_insurance_from', message: FOREIGN_SOCIAL_INSURANCE_FROM_REQUIRED }]
  if (from && to && to < from) return [{ field: 'foreign_social_insurance_to', message: FOREIGN_SOCIAL_INSURANCE_ORDER }]
  return []
}

/** True when a sparse patch names either date (an explicit null counts). */
export function touchesForeignSocialInsurance(patch: Record<string, unknown>): boolean {
  return 'foreign_social_insurance_from' in patch || 'foreign_social_insurance_to' in patch
}

/**
 * Whether the employee form asks for the certificate: not with F-skatt or
 * idrottsersättning, which carry no avgifter whatever the certificate says.
 */
export function asksForeignSocialInsurance(tax: { f_skatt_status: string; sports_compensation: boolean }): boolean {
  return tax.f_skatt_status !== 'f_skatt' && !tax.sports_compensation
}

/**
 * What saving the employee form sends: both dates when either changed (null
 * clears), nothing when they are as stored or the form did not ask, so an
 * unrelated edit never wipes a certificate.
 */
export function foreignSocialInsurancePatch(
  tax: Required<ForeignSocialInsuranceDates> & { f_skatt_status: string; sports_compensation: boolean },
  stored: ForeignSocialInsuranceDates | null | undefined,
): ForeignSocialInsuranceDates {
  const { foreign_social_insurance_from, foreign_social_insurance_to } = tax
  const changed =
    foreign_social_insurance_from !== (stored?.foreign_social_insurance_from ?? null) ||
    foreign_social_insurance_to !== (stored?.foreign_social_insurance_to ?? null)
  return asksForeignSocialInsurance(tax) && changed ? { foreign_social_insurance_from, foreign_social_insurance_to } : {}
}

/** The database's own copy of validateForeignSocialInsurance (migration 20261229034000). */
export const FOREIGN_SOCIAL_INSURANCE_CHECK = 'employees_foreign_social_insurance_dates_check'

/** The issue behind a rejection by the CHECK: another request changed the other date meanwhile. */
export function foreignSocialInsuranceIssueFromDbError(error: unknown): ForeignSocialInsuranceIssue | null {
  if (typeof error !== 'object' || error === null) return null
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (code !== '23514' || typeof message !== 'string' || !message.includes(`"${FOREIGN_SOCIAL_INSURANCE_CHECK}"`)) return null
  return {
    field: 'foreign_social_insurance_to',
    message: 'A1-intyget måste ha både startdatum och slutdatum. Ladda om uppgifterna och försök igen',
  }
}

/**
 * How much of the days a payslip pays for the certificate covers: `whole`,
 * `part`, `expired` (it ended before the first of them), or `none` (no
 * certificate, or one that starts after the last of them and covers no part of
 * another).
 *
 * `otherDays` are days outside `days` that the payslip pays for as well
 * (otherDaysPaidFor): one the certificate does not cover makes it `part`.
 * Where the others are all it pays for (`ownDaysPaid` false: hourly pay for
 * late hours alone, say) it is `whole` when the certificate covers them.
 *
 * Only days in the employment count, so somebody hired mid-month needs no
 * certificate for the days before. Final pay paid the month after the last day
 * is for the last day. A single date counts as it is: late hours can be from an
 * earlier employment. A window without days (a changed deviation period) does
 * not say which days are paid for: both its ends count.
 */
export type CertificateCoverage = 'whole' | 'part' | 'expired' | 'none'

export function certificateCoverage(
  employee: ForeignSocialInsuranceDates & { employment_start: string; employment_end?: string | null },
  days: DateWindow,
  otherDays: readonly DateWindow[] = [],
  ownDaysPaid = true,
): CertificateCoverage {
  const from = employee.foreign_social_insurance_from
  const to = employee.foreign_social_insurance_to
  if (!from || !to) return 'none'
  const inEmployment = ({ start, end }: DateWindow) => ({
    first: withinEmployment(start <= end ? start : end, employee),
    last: withinEmployment(start <= end ? end : start, employee),
  })
  const bounds = (window: DateWindow) =>
    window.start === window.end ? { first: window.start, last: window.end } : inEmployment(window)
  const covers = (window: DateWindow) => {
    const { first, last } = bounds(window)
    return from <= first && last <= to
  }
  const touches = (window: DateWindow) => {
    const { first, last } = bounds(window)
    return from <= last && first <= to
  }
  if (!ownDaysPaid && otherDays.length > 0 && otherDays.every(covers)) return 'whole'
  if (covers(days)) return otherDays.every(covers) ? 'whole' : 'part'
  const { first, last } = inEmployment(days)
  if (to < first) return 'expired'
  return from > last && !otherDays.some(touches) ? 'none' : 'part'
}

/** Whether the certificate is valid on the day, or was on the last day of an employment that has ended by then. */
export function certificateValidOn(
  employee: ForeignSocialInsuranceDates & { employment_start: string; employment_end?: string | null },
  day: string,
): boolean {
  const { foreign_social_insurance_from: from, foreign_social_insurance_to: to } = employee
  const counted = withinEmployment(day, employee)
  return Boolean(from && to && from <= counted && counted <= to)
}

/**
 * The days a payslip pays for besides its own (payslipPaidDays): the dates
 * its hours, premiums, pay inputs, sjuklön, vacation and semesterersättning
 * are for, late ones included, the days of the earlier payslips whose variable
 * pay it pays semesterlön for (`windows`), and the deviation window for a typed
 * addition, which carries no date. A typed bonus for an earlier time on a run
 * that reads its own month cannot be told from that month's pay.
 */
export function otherDaysPaidFor(payslip: {
  dates: readonly string[]
  windows?: readonly DateWindow[]
  undatedAdditions: boolean
  deviation: DateWindow
}): DateWindow[] {
  return [
    ...payslip.dates.map((date) => ({ start: date, end: date })),
    ...(payslip.windows ?? []),
    ...(payslip.undatedAdditions ? [payslip.deviation] : []),
  ]
}

function withinEmployment(day: string, employee: { employment_start: string; employment_end?: string | null }): string {
  if (day < employee.employment_start) return employee.employment_start
  return employee.employment_end && day > employee.employment_end ? employee.employment_end : day
}
