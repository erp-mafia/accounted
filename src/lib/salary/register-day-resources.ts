/**
 * The stored days of the two payroll registers as the v1 API answers them:
 * the per-employee lists (/employees/{id}/absence and /worked-days) and the
 * company-wide ones (/salary/absence-days and /salary/worked-days), which add
 * the employee_id.
 */
import { z } from 'zod'
import { AbsenceTypeSchema } from '@/lib/api/schemas'
import type { AbsenceDayRow } from './absence'

export const AbsenceDayResourceSchema = z.object({
  salary_absence_day_id: z.string().uuid(),
  absence_date: z.string(),
  absence_type: AbsenceTypeSchema,
  hours: z.number(),
  notes: z.string().nullable(),
  salary_run_employee_id: z.string().uuid().nullable(),
  carried_to_run_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The later salary run that settles this day (a late day), or null: the run whose deviation window holds the date.'),
  created_at: z.string(),
  updated_at: z.string(),
})

/** A stored absence day as the API answers it. Its twin for worked days: toWorkedDayResource (./worked-days.ts). */
export function toAbsenceDayResource(row: AbsenceDayRow) {
  return {
    salary_absence_day_id: row.id,
    absence_date: row.absence_date,
    absence_type: row.absence_type,
    hours: Number(row.hours),
    notes: row.notes,
    salary_run_employee_id: row.salary_run_employee_id,
    carried_to_run_id: row.carried_to_run_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/** One shift as the API answers it. */
export const WorkedShiftResourceSchema = z.object({
  start_time: z.string().describe('HH:MM:SS, Swedish time.'),
  end_time: z.string().describe('HH:MM:SS, Swedish time. At or before start_time: the next day.'),
})

export const WorkedDayResourceSchema = z.object({
  salary_worked_day_id: z.string().uuid(),
  work_date: z.string().describe('YYYY-MM-DD. The date the work started.'),
  hours: z.number().describe('Hours worked, breaks not counted.'),
  start_time: z.string().nullable().describe('HH:MM:SS. The start of the first shift, or null when the times are not known.'),
  end_time: z.string().nullable().describe('HH:MM:SS. The end of the last shift, or null when the times are not known.'),
  shifts: z
    .array(WorkedShiftResourceSchema)
    .describe('When the day was worked, in order. One item for a day without a break; empty when the times are not known.'),
  notes: z.string().nullable(),
  carried_to_run_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The later salary run that pays these hours (a late day), or null: the run whose deviation window holds the date.'),
  created_at: z.string(),
  updated_at: z.string(),
})
