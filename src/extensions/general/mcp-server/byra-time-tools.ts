/**
 * The accounting firm's time register as MCP tools: read the hours, the week
 * sums and the days worked without hours, log, change and remove hours, and lock a week.
 *
 * Company-less, like gnubok_list_byra_tasks: the register is the firm's, the
 * key's user is who the call is for, and a key limited to some companies
 * reaches the hours of those clients only. The rules live in lib/byra/time,
 * the same for v1. The writes reach neither bookkeeping nor payroll, so they
 * commit directly (DIRECT_WRITE_SCOPES, time:write). Search-only: tools/list
 * is frozen.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { PaginationQueryShape, UpdatedSinceQueryShape } from '@/lib/api/v1/pagination'
import { fieldValidationError, zodFieldIssues } from '@/lib/errors/refusal'
import { OperationError } from '@/lib/operations/errors'
import {
  agentDeleteTimeEntry,
  agentListTimeEntries,
  agentListTimeWeeks,
  agentListWorkWithoutTime,
  agentLockTimeWeek,
  agentUpdateTimeEntry,
  agentWriteTimeEntries,
  type TimeCaller,
} from '@/lib/byra/time/agent'
import {
  TimeEntriesWriteSchema,
  TimeEntriesWriteShape,
  TimeEntryPatchShape,
  TimeEntryUpdateSchema,
  TimeListFilterSchema,
  TimeWeekLockSchema,
  TimeWeeksRangeSchema,
  WorkedRangeSchema,
} from '@/lib/byra/time/schemas'
import { TimeEntryWire, TimeWeekLockWire, TimeWeekWire, WorkedDayWire } from '@/lib/byra/time/wire'
import type { TimeResult } from '@/lib/byra/time/write'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { effectiveCompanyRestriction } from './company-routing'
import { toolInputSchema, toolOutputSchema } from './operation-tools'
import type { ActorContext, McpTool, McpToolAnnotations } from './server'

/** Rows a page of gnubok_list_byra_time holds when the caller names no limit. */
const DEFAULT_PAGE = 50

// company_id beside a tool's own arguments is the dispatcher's (the company a
// call runs in), so a filter on the client is named for what it is.
const { company_id: clientFilter, ...listFilter } = TimeListFilterSchema.shape
const ListInput = z.object({
  ...listFilter,
  client_company_id: clientFilter,
  ...UpdatedSinceQueryShape,
  ...PaginationQueryShape,
})
const LogShape = TimeEntriesWriteShape.extend({ dry_run: z.boolean().optional().describe('true: answer what would be written, and write nothing.') })
const LogInput = z.intersection(TimeEntriesWriteSchema, LogShape.pick({ dry_run: true }))
const EntryId = z.uuid().describe('The entry, from gnubok_list_byra_time.')
const UpdateShape = z.object({ time_entry_id: EntryId, changes: TimeEntryPatchShape.describe('The fields to change; the rest stay as they are. null empties activity or note.') })
const UpdateInput = z.object({ time_entry_id: EntryId, changes: TimeEntryUpdateSchema })
const RemoveInput = z.object({ time_entry_id: EntryId })
const LockInput = TimeWeekLockSchema.extend({ week: saneIsoDateSchema.describe('Any day of the week, YYYY-MM-DD.') })

/** The call's own arguments as the schema says them, or VALIDATION_ERROR naming every field at fault. */
function parse<S extends z.ZodType>(schema: S, args: Record<string, unknown>): z.output<S> {
  // Private dispatcher fields (__keyScopes, ...) are not the caller's input.
  const own = Object.fromEntries(Object.entries(args).filter(([name]) => !name.startsWith('__')))
  const parsed = schema.safeParse(own)
  if (parsed.success) return parsed.data
  throw fieldValidationError('Invalid arguments', zodFieldIssues(parsed.error, own))
}

/** The result's data, or its refusal thrown with the code and sentences v1 answers. */
function dataOf<T>(result: TimeResult<T>): T {
  if (result.ok) return result.data
  throw new OperationError(result.code, { messageSv: result.messageSv, messageEn: result.messageEn, details: result.details })
}

const callerOf = (service: SupabaseClient, userId: string, actor: ActorContext | undefined, dryRun = false): TimeCaller => ({
  service,
  userId,
  source: 'agent',
  restrictTo: effectiveCompanyRestriction(actor),
  readOnly: actor?.readOnlyCompanyIds,
  dryRun,
})

export function createByraTimeTools(annotations: { readOnly: McpToolAnnotations; write: McpToolAnnotations; remove: McpToolAnnotations }): McpTool[] {
  return [
    {
      name: 'gnubok_list_byra_time',
      keywords: ['tid', 'tidrapport', 'tidrapportering', 'timmar', 'nedlagd tid', 'arbetad tid', 'timesheet', 'hours', 'fakturerbar'],
      title: 'List Firm Hours',
      description:
        "The hours an accounting firm's team has worked: person, day, client, activity, hours worked and to bill, newest first. A member sees their own; an owner or admin the team's client hours too. Others' internal hours and absence show only as sums in gnubok_byra_time_weeks.",
      inputSchema: toolInputSchema(ListInput),
      outputSchema: toolOutputSchema(z.object({ entries: z.array(TimeEntryWire), next_cursor: z.string().nullable() })),
      annotations: annotations.readOnly,
      catalogVisibility: 'search',
      async execute(args, _companyId, userId, supabase, actor) {
        const { client_company_id, limit, ...filter } = parse(ListInput, args)
        const { entries, nextCursor } = dataOf(
          await agentListTimeEntries(callerOf(supabase, userId, actor), { ...filter, company_id: client_company_id, limit: limit ?? DEFAULT_PAGE }),
        )
        return { entries, next_cursor: nextCursor ?? null }
      },
    },
    {
      name: 'gnubok_byra_time_weeks',
      keywords: ['tid', 'veckosummering', 'beläggning', 'debiteringsgrad', 'låst vecka', 'frånvaro', 'timmar per vecka', 'utilization'],
      title: 'Firm Hours per Week',
      description:
        "Hours per person and week in the accounting firm: worked, billable, internal, absence, and when the week was locked. The team for an owner or admin, else the person alone. Billable share is billable_hours / worked_hours; absence is not work.",
      inputSchema: toolInputSchema(TimeWeeksRangeSchema),
      outputSchema: toolOutputSchema(z.object({ weeks: z.array(TimeWeekWire) })),
      annotations: annotations.readOnly,
      catalogVisibility: 'search',
      async execute(args, _companyId, userId, supabase, actor) {
        return dataOf(await agentListTimeWeeks(callerOf(supabase, userId, actor), parse(TimeWeeksRangeSchema, args)))
      },
    },
    {
      name: 'gnubok_byra_work_without_time',
      keywords: ['tid', 'glömd tid', 'tid saknas', 'föreslå tid', 'fyll i veckan', 'vad har jag gjort', 'missing hours', 'unlogged work'],
      title: 'Work Without Hours',
      description:
        "Days the key's user worked at a client of the accounting firm and logged no hours on it: verifikat booked by hand, accounts signed off, invoices approved, payroll, VAT, year-end. Only their own. No durations: ask the person how long each took before logging it.",
      inputSchema: toolInputSchema(WorkedRangeSchema),
      outputSchema: toolOutputSchema(z.object({ days: z.array(WorkedDayWire) })),
      annotations: annotations.readOnly,
      catalogVisibility: 'search',
      async execute(args, _companyId, userId, supabase, actor) {
        return dataOf(await agentListWorkWithoutTime(callerOf(supabase, userId, actor), parse(WorkedRangeSchema, args)))
      },
    },
    {
      name: 'gnubok_log_byra_time',
      keywords: ['tid', 'logga tid', 'rapportera tid', 'tidrapport', 'timmar', 'lägg in tid', 'importera tid', 'log hours', 'time entry'],
      title: 'Log Firm Hours',
      description:
        "Write hours to the accounting firm's time register, all or none, for the key's user (an owner or admin also for others). Saved at once; reaches neither books nor payroll. A locked week refuses. The same external_reference again replaces that entry whole, never adds one.",
      inputSchema: toolInputSchema(LogShape),
      outputSchema: toolOutputSchema(z.object({ entries: z.array(TimeEntryWire.extend({ time_entry_id: TimeEntryWire.shape.time_entry_id.nullable() })), dry_run: z.boolean().optional() })),
      annotations: annotations.write,
      catalogVisibility: 'search',
      async execute(args, _companyId, userId, supabase, actor) {
        const { entries, dry_run } = parse(LogInput, args)
        const data = dataOf(await agentWriteTimeEntries(callerOf(supabase, userId, actor, dry_run === true), entries))
        return dry_run ? { ...data, dry_run: true } : data
      },
    },
    {
      name: 'gnubok_update_byra_time',
      keywords: ['tid', 'ändra tid', 'rätta tid', 'timmar', 'debitera', 'fakturerbar tid'],
      title: 'Change Firm Hours',
      description:
        "Change one entry of the accounting firm's hours: client, activity, day, hours, hours to bill or note. Hours to bill follow the hours worked while the two are the same. Written at once. A locked week refuses. The person never changes.",
      inputSchema: toolInputSchema(UpdateShape),
      outputSchema: toolOutputSchema(TimeEntryWire),
      annotations: annotations.write,
      catalogVisibility: 'search',
      async execute(args, _companyId, userId, supabase, actor) {
        const { time_entry_id, changes } = parse(UpdateInput, args)
        return dataOf(await agentUpdateTimeEntry(callerOf(supabase, userId, actor), time_entry_id, changes))
      },
    },
    {
      name: 'gnubok_remove_byra_time',
      keywords: ['tid', 'ta bort tid', 'radera tid', 'timmar'],
      title: 'Remove Firm Hours',
      description:
        "Remove one entry of the accounting firm's hours for good. Work that is done but not billed keeps its entry with billable_hours 0 instead. A locked week refuses.",
      inputSchema: toolInputSchema(RemoveInput),
      outputSchema: toolOutputSchema(z.object({ time_entry_id: z.string(), deleted: z.literal(true) })),
      annotations: annotations.remove,
      catalogVisibility: 'search',
      async execute(args, _companyId, userId, supabase, actor) {
        return dataOf(await agentDeleteTimeEntry(callerOf(supabase, userId, actor), parse(RemoveInput, args).time_entry_id))
      },
    },
    {
      name: 'gnubok_lock_byra_time_week',
      keywords: ['tid', 'lås vecka', 'lås upp vecka', 'klarmarkera vecka', 'attestera tid', 'veckolås'],
      title: 'Lock Firm Week',
      description:
        "Lock a person's week in the accounting firm's time register, or open it again (locked false). While locked, its hours take no change. One's own weeks; an owner or admin anyone's in the team.",
      inputSchema: toolInputSchema(LockInput),
      outputSchema: toolOutputSchema(TimeWeekLockWire),
      annotations: annotations.write,
      catalogVisibility: 'search',
      async execute(args, _companyId, userId, supabase, actor) {
        const { week, user_id, locked } = parse(LockInput, args)
        return dataOf(await agentLockTimeWeek(callerOf(supabase, userId, actor), { day: week, userId: user_id, locked }))
      },
    },
  ]
}
