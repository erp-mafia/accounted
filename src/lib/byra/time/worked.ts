/**
 * What a person did at the byrå's clients, by client and day, and which of
 * those days have no hours yet: "Arbete utan tid" on the Tid page, and the
 * same list on the agent doors. Pure, so the page can take a day off the list
 * the moment its hours are in.
 *
 * It says what was done and between which times, never how long it took: the
 * first and the last record of a day are often minutes apart after hours of
 * work, or hours apart around work for someone else. The person writes the
 * hours.
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import { CLIENT_ACTIVITIES } from './activities'
import type { TimeEntryRow } from './write'

/** What a record in a client's books says the person did there, in the order it is told. */
export const WORKED_KINDS = ['year_end', 'payroll', 'vat', 'vouchers', 'reconciliations', 'invoice_approvals'] as const
export type WorkedKind = (typeof WORKED_KINDS)[number]

/** The kinds that are told with a number: how many verifikat, accounts or invoices. */
const COUNTED: ReadonlySet<WorkedKind> = new Set(['vouchers', 'reconciliations', 'invoice_approvals'])

/** One record that names the person: a verifikat they booked, a salary run they approved. */
export interface WorkedRecord {
  company_id: string
  kind: WorkedKind
  at: string
}

/** One client on one day. */
export interface WorkedDay {
  company_id: string
  client_name: string
  /** The Swedish calendar day. */
  date: string
  /** The first and the last record of the day; the same when there is one. */
  first_at: string
  last_at: string
  /** `count` is null for a kind that is not counted (payroll, VAT, year-end). */
  work: Array<{ kind: WorkedKind; count: number | null }>
}

const dayKey = (companyId: string, date: string) => `${companyId}|${date}`

/** The records as days, newest first, then by client. A record at a client without a name is left out. */
export function workedDays(records: readonly WorkedRecord[], clientNames: ReadonlyMap<string, string>): WorkedDay[] {
  const days = new Map<string, { day: Omit<WorkedDay, 'work'>; counts: Map<WorkedKind, number> }>()
  for (const { company_id, kind, at } of records) {
    const client_name = clientNames.get(company_id)
    if (client_name === undefined) continue
    const instant = new Date(at).toISOString()
    const date = todayIsoStockholm(new Date(at))
    const key = dayKey(company_id, date)
    const found = days.get(key) ?? { day: { company_id, client_name, date, first_at: instant, last_at: instant }, counts: new Map<WorkedKind, number>() }
    if (instant < found.day.first_at) found.day.first_at = instant
    if (instant > found.day.last_at) found.day.last_at = instant
    found.counts.set(kind, (found.counts.get(kind) ?? 0) + 1)
    days.set(key, found)
  }
  return [...days.values()]
    .map(({ day, counts }) => ({
      ...day,
      work: WORKED_KINDS.flatMap((kind) => {
        const count = counts.get(kind)
        return count === undefined ? [] : [{ kind, count: COUNTED.has(kind) ? count : null }]
      }),
    }))
    .sort((a, b) => b.date.localeCompare(a.date) || a.client_name.localeCompare(b.client_name, 'sv'))
}

/** The days without any hours of the person's on that client. */
export function withoutTime(days: readonly WorkedDay[], entries: ReadonlyArray<Pick<TimeEntryRow, 'company_id' | 'worked_on'>>): WorkedDay[] {
  const logged = new Set(entries.flatMap((entry) => (entry.company_id ? [dayKey(entry.company_id, entry.worked_on)] : [])))
  return days.filter((day) => !logged.has(dayKey(day.company_id, day.date)))
}

/**
 * The activity a day's hours start with, bokslut, payroll or VAT when it had
 * any, else the bookkeeping, and the work that name leaves unsaid.
 */
export function workedActivity(day: Pick<WorkedDay, 'work'>, locale: string): { activity: string; besides: WorkedDay['work'] } {
  const said = (['year_end', 'payroll', 'vat'] as const).find((kind) => day.work.some((work) => work.kind === kind))
  return {
    activity: CLIENT_ACTIVITIES[said ?? 'bookkeeping'][locale === 'en' ? 'en' : 'sv'],
    besides: day.work.filter((work) => work.kind !== said),
  }
}
