import type { AbsenceType } from '@/lib/salary/absence-types'
import { addDays } from './days'

/**
 * The employee's own absence reports as their page holds them, and the calls
 * that make and withdraw one: /api/account/employments/[id]/absence-requests,
 * which answers for the signed-in person alone. A report is a period with a
 * first and a last day; nothing in the model is open-ended, so being sick
 * "until I am back" is a report for today and a question the next day.
 */
export interface AbsenceReport {
  id: string
  status: 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'
  decision_note: string | null
  date_from: string
  date_to: string
  absence_type: AbsenceType
  /** Hours away per day; null for whole days. */
  hours_per_day: number | null
  note: string | null
  created_at: string
}

type Answer = { ok: true } | { ok: false; body: unknown; status: number }

const url = (employmentId: string) => `/api/account/employments/${employmentId}/absence-requests`

export async function reportAbsence(
  employmentId: string,
  report: { date_from: string; date_to: string; absence_type: AbsenceType; hours_per_day: number | null; note?: string | null },
): Promise<Answer> {
  const res = await fetch(url(employmentId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: null, ...report }),
  })
  if (res.ok) return { ok: true }
  return { ok: false, body: await res.json().catch(() => null), status: res.status }
}

export async function withdrawAbsence(employmentId: string, reportId: string): Promise<Answer> {
  const res = await fetch(`${url(employmentId)}/${reportId}`, { method: 'DELETE' })
  if (res.ok) return { ok: true }
  return { ok: false, body: await res.json().catch(() => null), status: res.status }
}

const stands = (report: AbsenceReport) => report.status !== 'withdrawn' && report.status !== 'rejected'
const sickOrVab = (report: AbsenceReport) => report.absence_type === 'sick' || report.absence_type === 'vab'

/** The sick or vab report that covers the day, if one stands. */
export function absenceCovering(reports: AbsenceReport[], day: string): AbsenceReport | null {
  return reports.find((report) => stands(report) && sickOrVab(report) && report.date_from <= day && day <= report.date_to) ?? null
}

/**
 * The sick or vab report that ended on one of the last few days, when none
 * covers today: the person may be back, or still away. Three days back, so a
 * weekend between is bridged.
 */
export function absenceJustEnded(reports: AbsenceReport[], today: string): AbsenceReport | null {
  if (absenceCovering(reports, today)) return null
  const earliest = addDays(today, -3)
  const ended = reports.filter((report) => stands(report) && sickOrVab(report) && report.date_to < today && report.date_to >= earliest)
  return ended.sort((a, b) => (a.date_to < b.date_to ? 1 : -1))[0] ?? null
}

/**
 * The first day of the sick period the day belongs to: sick reports that
 * follow each other with at most a weekend between are one period. Null
 * when the day is not a sick day.
 */
export function sickSince(reports: AbsenceReport[], day: string): string | null {
  const sick = reports.filter((report) => stands(report) && report.absence_type === 'sick')
  let current = sick.find((report) => report.date_from <= day && day <= report.date_to)
  if (!current) return null
  let first = current.date_from
  for (let guard = 0; guard < 100; guard += 1) {
    const earliest = addDays(first, -3)
    const before = sick.find((report) => report.id !== current?.id && report.date_to < first && report.date_to >= earliest)
    if (!before) break
    current = before
    first = before.date_from
  }
  return first
}
