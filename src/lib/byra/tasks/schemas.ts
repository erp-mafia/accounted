/**
 * Request bodies of the byrå task routes (src/app/api/byra/tasks). The limits
 * mirror the CHECKs of public.byra_task_rules, so a body that passes here is
 * one the table takes.
 */
import { z } from 'zod'
import { SCHEDULE_FIELDS, TASK_CADENCES, scheduleFor, type ScheduleField, type TaskCadence } from './schedule'

/** Clients one create may name at once: a firm's whole client list in one go. */
const MAX_CLIENTS_PER_CREATE = 500

const Title = z.string().trim().min(1).max(200)
const NoteText = z.string().trim().max(2000)
/** An empty note is no note. */
const noteOrNull = (note: string | null | undefined) => note || null
const Weekday = z.number().int().min(1).max(7)
const MonthDay = z.number().int().min(1).max(31)
const Month = z.number().int().min(1).max(12)

interface ScheduleFields {
  cadence?: TaskCadence
  weekday?: number | null
  month_day?: number | null
  month?: number | null
}

const ALL_FIELDS: readonly ScheduleField[] = ['weekday', 'month_day', 'month']

/** A schedule names the fields of its cadence (SCHEDULE_FIELDS) and no other. */
function checkSchedule(body: ScheduleFields, ctx: z.RefinementCtx, required: boolean) {
  if (body.cadence === undefined) {
    if (required || ALL_FIELDS.some((field) => body[field] != null)) {
      ctx.addIssue({ code: 'custom', path: ['cadence'], message: 'cadence is required with a weekday, a day of the month or a month' })
    }
    return
  }
  for (const field of ALL_FIELDS) {
    const used = SCHEDULE_FIELDS[body.cadence].includes(field)
    if (used && body[field] == null) ctx.addIssue({ code: 'custom', path: [field], message: `${field} is required for a ${body.cadence} task` })
    if (!used && body[field] != null) ctx.addIssue({ code: 'custom', path: [field], message: `${field} is not used by a ${body.cadence} task` })
  }
}

export const TaskRuleCreateSchema = z
  .object({
    company_ids: z.array(z.uuid()).min(1).max(MAX_CLIENTS_PER_CREATE),
    title: Title,
    note: NoteText.nullish().transform(noteOrNull),
    assignee_user_id: z.uuid(),
    cadence: z.enum(TASK_CADENCES),
    weekday: Weekday.nullish(),
    month_day: MonthDay.nullish(),
    month: Month.nullish(),
  })
  .superRefine((body, ctx) => checkSchedule(body, ctx, true))
  .transform((body) => ({
    ...body,
    // The database answers ids in lower case: an id sent in capitals is the same client.
    company_ids: [...new Set(body.company_ids.map((id) => id.toLowerCase()))],
    assignee_user_id: body.assignee_user_id.toLowerCase(),
    ...scheduleFor(body.cadence, body),
  }))

export type TaskRuleCreateInput = z.output<typeof TaskRuleCreateSchema>

export const TaskRuleUpdateSchema = z
  .object({
    title: Title.optional(),
    note: NoteText.nullish(),
    assignee_user_id: z.uuid().optional(),
    cadence: z.enum(TASK_CADENCES).optional(),
    weekday: Weekday.nullish(),
    month_day: MonthDay.nullish(),
    month: Month.nullish(),
  })
  .superRefine((body, ctx) => {
    checkSchedule(body, ctx, false)
    if (Object.values(body).every((value) => value === undefined)) {
      ctx.addIssue({ code: 'custom', path: [], message: 'nothing to change' })
    }
  })
  .transform((body) => ({
    title: body.title,
    // undefined leaves the note as it is; null or an empty string removes it.
    note: body.note === undefined ? undefined : noteOrNull(body.note),
    assignee_user_id: body.assignee_user_id?.toLowerCase(),
    schedule: body.cadence === undefined ? undefined : scheduleFor(body.cadence, body),
  }))

export type TaskRuleUpdateInput = z.output<typeof TaskRuleUpdateSchema>
