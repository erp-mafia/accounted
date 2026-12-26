/**
 * Request bodies of the byrå's time register. The limits mirror the CHECKs of
 * public.byra_time_entries, so a body that passes here is one the table takes.
 */
import { z } from 'zod'
import { daysBetweenIso } from '@/lib/dates/iso'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { atMostTwoDecimals } from '@/lib/money'
import { MAX_ENTRY_HOURS } from './hours'

export const TIME_KINDS = ['client', 'internal', 'absence'] as const
export type TimeKind = (typeof TIME_KINDS)[number]

/** Entries one call may write. */
export const MAX_ENTRIES_PER_WRITE = 500

const twoDecimals = (value: number) => atMostTwoDecimals(value)
const TWO_DECIMALS = 'at most two decimals'
const Hours = z.number().gt(0).max(MAX_ENTRY_HOURS).refine(twoDecimals, TWO_DECIMALS)
const BillableHours = z.number().min(0).max(MAX_ENTRY_HOURS).refine(twoDecimals, TWO_DECIMALS)
/** Empty text is no text. */
const textOrNull = (text: string | null | undefined) => text || null
const Activity = z.string().trim().max(120)
const Note = z.string().trim().max(1000)
const ClientName = z.string().trim().min(1).max(300)

const entryFields = {
  user_id: z.uuid().optional().describe("Whose hours. Omitted: the key's user. Another member of the team only for an owner or admin."),
  kind: z
    .enum(TIME_KINDS)
    .optional()
    .describe('client, internal (the firm\'s own work) or absence. Omitted with a company_id or client_name: client.'),
  company_id: z.uuid().nullish().describe('Client hours: the client company.'),
  client_name: ClientName.nullish().describe('Client hours for a customer outside Accounted: its name. Not with company_id, whose name is its own.'),
  activity: Activity.nullish().describe('What kind of work, in the firm\'s own words: Löpande bokföring, Lön, Bokslut. Never for absence.'),
  date: saneIsoDateSchema.describe('The day worked, YYYY-MM-DD.'),
  hours: Hours.describe('Hours worked, up to 24, with at most two decimals.'),
  billable_hours: BillableHours.optional().describe('Hours to bill. Omitted: the worked hours for a client, 0 otherwise. 0: not billed.'),
  note: Note.nullish().describe('What was done.'),
}

interface EntryShape {
  kind?: TimeKind
  company_id?: string | null
  client_name?: string | null
  activity?: string | null
  billable_hours?: number
}

const kindOf = (body: EntryShape): TimeKind | undefined => body.kind ?? (body.company_id || body.client_name ? 'client' : undefined)

/** What each kind of hours says and leaves out. */
function checkEntry(body: EntryShape, ctx: z.RefinementCtx) {
  const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
  const kind = kindOf(body)
  if (!kind) return issue('kind', 'kind is required without a company_id or client_name')
  if (kind === 'client') {
    if (!body.company_id && !body.client_name) issue('company_id', 'client hours name a company_id, or a client_name for a customer outside Accounted')
    if (body.company_id && body.client_name) issue('client_name', 'send company_id or client_name, not both')
    return
  }
  if (body.company_id) issue('company_id', `${kind} hours have no client`)
  if (body.client_name) issue('client_name', `${kind} hours have no client`)
  if (body.billable_hours) issue('billable_hours', `${kind} hours are not billed`)
  if (kind === 'absence' && body.activity) issue('activity', 'absence has no activity')
}

/** The entry as the write service takes it: every field said, ids in lower case as the database answers them. */
function normalizeEntry<T extends z.output<z.ZodObject<typeof entryFields>>>(body: T) {
  const kind = kindOf(body) ?? 'internal'
  return {
    user_id: body.user_id?.toLowerCase(),
    kind,
    company_id: body.company_id?.toLowerCase() ?? null,
    client_name: textOrNull(body.client_name),
    activity: textOrNull(body.activity),
    date: body.date,
    hours: body.hours,
    billable_hours: kind === 'client' ? body.billable_hours ?? body.hours : 0,
    note: textOrNull(body.note),
  }
}

/** One entry from the app's own form. */
export const TimeEntryCreateSchema = z
  .object(entryFields)
  .superRefine(checkEntry)
  .transform((body) => ({ ...normalizeEntry(body), external_reference: null as string | null }))

export type TimeEntryInput = z.output<typeof TimeEntryCreateSchema>

/** One entry of a machine door: it carries the caller's own id of the row, so a repeated call never adds it twice. */
export const TimeEntryUpsertSchema = z.object({
  external_reference: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Your own id of the row, unique in the firm. Sent again, it updates the entry instead of adding one.'),
  ...entryFields,
})

/** The rows of a machine door before the rules across fields, for a tool's JSON schema. */
export const TimeEntriesWriteShape = z.object({
  entries: z.array(TimeEntryUpsertSchema).min(1).max(MAX_ENTRIES_PER_WRITE),
})

export const TimeEntriesWriteSchema = z.object({
  entries: z
    .array(
      TimeEntryUpsertSchema.superRefine(checkEntry).transform(
        (body): TimeEntryInput => ({ ...normalizeEntry(body), external_reference: body.external_reference }),
      ),
    )
    .min(1)
    .max(MAX_ENTRIES_PER_WRITE)
    .superRefine((entries, ctx) => {
      const seen = new Set<string | null>()
      entries.forEach((entry, index) => {
        if (seen.has(entry.external_reference)) ctx.addIssue({ code: 'custom', path: [index, 'external_reference'], message: 'the same external_reference twice in one call' })
        seen.add(entry.external_reference)
      })
    }),
})

/** The fields a change may name. The person never changes: delete the entry and add it for the other. */
export const TimeEntryPatchShape = z.object({
  kind: z.enum(TIME_KINDS).optional().describe('client, internal or absence. Leaving client also drops the client and the hours to bill.'),
  company_id: entryFields.company_id,
  client_name: entryFields.client_name,
  activity: entryFields.activity,
  date: saneIsoDateSchema.optional().describe('The day worked, YYYY-MM-DD.'),
  hours: Hours.optional().describe('Hours worked. Hours to bill follow along while they are the same as the hours worked.'),
  billable_hours: BillableHours.optional().describe('Hours to bill. 0: not billed.'),
  note: entryFields.note,
})

export const TimeEntryUpdateSchema = TimeEntryPatchShape.superRefine((body, ctx) => {
  if (Object.values(body).every((value) => value === undefined)) {
    ctx.addIssue({ code: 'custom', path: [], message: 'nothing to change' })
  }
  if (body.company_id && body.client_name) ctx.addIssue({ code: 'custom', path: ['client_name'], message: 'send company_id or client_name, not both' })
}).transform((body) => ({
  ...body,
  company_id: body.company_id?.toLowerCase() ?? body.company_id,
  activity: body.activity === undefined ? undefined : textOrNull(body.activity),
  note: body.note === undefined ? undefined : textOrNull(body.note),
}))

export type TimeEntryUpdateInput = z.output<typeof TimeEntryUpdateSchema>

/** What a list of hours can be narrowed to, on both agent doors. */
export const TimeListFilterSchema = z.object({
  from: saneIsoDateSchema.optional().describe('Hours worked on or after this day, YYYY-MM-DD.'),
  to: saneIsoDateSchema.optional().describe('Hours worked on or before this day, YYYY-MM-DD.'),
  company_id: z.uuid().optional().describe('Only the hours for this client company.'),
  user_id: z.uuid().optional().describe('Only the hours of this person.'),
  kind: z.enum(TIME_KINDS).optional().describe('Only client, internal or absence hours.'),
})

/** Lock or unlock one person's week. */
export const TimeWeekLockSchema = z.object({
  locked: z.boolean().describe('true locks the week, false opens it again.'),
  user_id: z.uuid().optional().describe("Whose week. Omitted: the key's user. Another member of the team only for an owner or admin."),
})

/** Days one read of the work without hours may span. */
export const MAX_WORKED_RANGE_DAYS = 31

export const WorkedRangeSchema = z
  .object({
    from: saneIsoDateSchema.describe('The first day, YYYY-MM-DD.'),
    to: saneIsoDateSchema.describe('The last day, YYYY-MM-DD, at most 31 days in all.'),
  })
  .superRefine((range, ctx) => {
    const days = daysBetweenIso(range.from, range.to)
    if (days < 0) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to is before from' })
    if (days >= MAX_WORKED_RANGE_DAYS) ctx.addIssue({ code: 'custom', path: ['to'], message: `at most ${MAX_WORKED_RANGE_DAYS} days in all` })
  })

/** Days a range of weekly sums may span: a year and the days its first and last week reach into. */
const MAX_RANGE_DAYS = 380

export const TimeWeeksRangeSchema = z
  .object({
    from: saneIsoDateSchema.describe('Any day of the first week, YYYY-MM-DD.'),
    to: saneIsoDateSchema.describe('Any day of the last week, YYYY-MM-DD.'),
  })
  .superRefine((range, ctx) => {
    const days = daysBetweenIso(range.from, range.to)
    if (days < 0) ctx.addIssue({ code: 'custom', path: ['to'], message: 'to is before from' })
    if (days > MAX_RANGE_DAYS) ctx.addIssue({ code: 'custom', path: ['to'], message: `at most ${MAX_RANGE_DAYS} days from from` })
  })
