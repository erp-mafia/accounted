/** The byrå's hours as the agent doors answer them (v1 and MCP), and the shapes the API documents. */
import { z } from 'zod'
import { TIME_KINDS } from './schemas'
import type { TimeWeekTotals } from './load'
import { WORKED_KINDS, type WorkedDay } from './worked'
import type { TimeEntryRow } from './write'

export const TimeEntryWire = z.object({
  time_entry_id: z.string().uuid(),
  user_id: z.string().uuid().nullable().describe('Whose hours. Null once the account is deleted.'),
  user_name: z.string().nullable(),
  kind: z.enum(TIME_KINDS),
  company_id: z.string().uuid().nullable().describe('The client company; null for a customer outside Accounted, internal hours and absence.'),
  client_name: z.string().nullable().describe('Who the client hours were for, as named when they were written.'),
  activity: z.string().nullable(),
  date: z.string().describe('The day worked, YYYY-MM-DD.'),
  hours: z.number(),
  billable_hours: z.number().describe('Hours to bill: 0 when the work is not billed.'),
  note: z.string().nullable(),
  source: z.enum(['app', 'api', 'agent']).describe('Where the entry was first written.'),
  external_reference: z.string().nullable(),
  invoiced: z.boolean().describe('The hours are on an invoice, or a draft of one, and take no change until it is deleted, cancelled or credited.'),
  created_at: z.string(),
  updated_at: z.string(),
})

export type TimeEntryWireRow = z.output<typeof TimeEntryWire>

type Names = ReadonlyMap<string, string | null>

export const timeEntryWire = (row: TimeEntryRow, names: Names): TimeEntryWireRow => ({
  time_entry_id: row.id,
  user_id: row.user_id,
  user_name: (row.user_id && names.get(row.user_id)) || null,
  kind: row.kind,
  company_id: row.company_id,
  client_name: row.client_name,
  activity: row.activity,
  date: row.worked_on,
  hours: row.hours,
  billable_hours: row.billable_hours,
  note: row.note,
  source: row.source,
  external_reference: row.external_reference,
  invoiced: row.invoice_id !== null,
  created_at: row.created_at,
  updated_at: row.updated_at,
})

export const TimeWeekLockWire = z.object({
  user_id: z.string().uuid(),
  week_start: z.string().describe("The week's Monday, YYYY-MM-DD."),
  locked_at: z.string().nullable().describe('Null once the week is open.'),
})

export const TimeWeekWire = z.object({
  user_id: z.string().uuid(),
  user_name: z.string().nullable(),
  week_start: z.string().describe("The week's Monday, YYYY-MM-DD."),
  worked_hours: z.number().describe('Client and internal hours, absence left out.'),
  billable_hours: z.number(),
  internal_hours: z.number(),
  absence_hours: z.number().describe('Hours away. No reason is kept.'),
  locked_at: z.string().nullable().describe('When the week was locked; null while it is open.'),
})

export const timeWeekWire = (row: TimeWeekTotals, names: Names): z.output<typeof TimeWeekWire> => ({
  user_id: row.user_id,
  user_name: names.get(row.user_id) || null,
  week_start: row.week_start,
  worked_hours: row.worked_hours,
  billable_hours: row.billable_hours,
  internal_hours: row.internal_hours,
  absence_hours: row.absence_hours,
  locked_at: row.locked_at,
})

export const WorkedDayWire = z.object({
  company_id: z.string().uuid(),
  client_name: z.string(),
  date: z.string().describe('The day, YYYY-MM-DD.'),
  first_at: z.string().describe('When the first record of the day was made. Not when the work began.'),
  last_at: z.string().describe('When the last one was made. The time between the two is not the time worked.'),
  work: z.array(
    z.object({
      kind: z
        .enum(WORKED_KINDS)
        .describe('vouchers: verifikat booked by hand. reconciliations: accounts signed off. invoice_approvals: supplier invoices approved. payroll, vat, year_end: any work on those.'),
      count: z.number().int().nullable().describe('How many verifikat, accounts or invoices; null for payroll, vat and year_end.'),
    }),
  ),
})

export const workedDayWire = ({ company_id, client_name, date, first_at, last_at, work }: WorkedDay): z.output<typeof WorkedDayWire> => ({
  company_id,
  client_name,
  date,
  first_at,
  last_at,
  work: work.map(({ kind, count }) => ({ kind, count })),
})
