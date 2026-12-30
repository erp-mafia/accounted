/**
 * What a machine door does to a company's recurring invoice schedules: list
 * them, create one, change one. One implementation behind the v1 endpoints,
 * the generated MCP tools and the approval of a staged proposal
 * (lib/operations/recurring-invoice-schedules.ts), so a proposal is checked
 * at staging by exactly the rules its approval runs:
 *
 *   - the customer is the company's, and has an email address while the
 *     schedule sends by itself (auto_send);
 *   - every linked article is the company's (findForeignRecurringArticleIds);
 *   - a start_date or next_run_date sits on the schedule's grid (day_of_month,
 *     clamped in shorter months); a next_run_date is after today in
 *     Stockholm, and a start_date is not in the past. At the approval of a
 *     proposal a date that went stale while it waited is no refusal: a
 *     start_date is kept (the cron rolls a missed date forward on the grid)
 *     and a next_run_date rolls forward on its own grid, so the phase the
 *     person approved survives a slow approval;
 *   - period placeholders in the texts in effect, and lines in effect with
 *     accrue_to_period, need a period_start in effect
 *     (periodPlaceholderProblem, accrualPeriodProblem);
 *   - a reactivation or a new day_of_month moves next_run_date to the next
 *     strictly future run, never today, so no edit sends an invoice the same
 *     hour; any other edit leaves it alone;
 *   - an end_date (the last day a run may create an invoice) is not before
 *     the first run, and an active schedule's next run is not after it
 *     (runDateAfterEnd): the hourly run pauses a schedule at its end, so an
 *     active schedule past it would only pause at its next run date;
 *   - one-off lines go on the schedule's next invoice and no other, checked
 *     like its template lines, and change through `one_off_items` alone. A
 *     change read or proposed before the schedule created another invoice is
 *     refused (expected_generated_count): it would bill their lines again. So
 *     is one made from other one-off lines than wait now, or from another
 *     currency (expected_one_off_revision): it would take them off, or bill
 *     its lines as the same numbers in the new one.
 *
 * The dashboard routes (app/api/invoices/recurring) keep their own envelope
 * and enforce the same rules with the same helpers (recurring-run-date,
 * recurring-schedule-items, apply-recurring-schedule-update). A dry run reads
 * and checks; it writes nothing.
 */
import { createHash } from 'node:crypto'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { z } from 'zod'
import type { UpdateRecurringScheduleObjectSchema } from '@/lib/api/schemas'
import { dbError } from '@/lib/errors/db-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { roundOre } from '@/lib/money'
import { invoiceDesignName } from './invoice-designs'
import { applyRecurringScheduleUpdate } from './apply-recurring-schedule-update'
import { periodPlaceholderProblem } from './recurring-placeholders'
import { accrualPeriodProblem } from './recurring-accrual'
import { runDateAfterEnd, runDateMatchesDayOfMonth } from './recurring-run-date'
import {
  computeInitialRunDate,
  computeNextRunDate,
  getStockholmDateHour,
  rollNextRunDateForward,
} from './recurring-schedule-service'
import {
  DRAFT_LINE_NEEDS_PERIOD_MESSAGE,
  RECURRING_ARTICLE_INVALID_MESSAGE,
  draftLineNeedsPeriod,
  oneOffPricesKeepCurrency,
  oneOffPricesNotBilled,
  findForeignRecurringArticleIds,
  insertRecurringScheduleItems,
  splitScheduleLines,
  toRecurringScheduleItemRow,
  toRecurringScheduleRow,
  type RecurringScheduleCreateInput,
  type RecurringScheduleItemInput,
} from './recurring-schedule-items'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

export type CreateRecurringScheduleInput = RecurringScheduleCreateInput
export type RecurringScheduleChanges = z.output<typeof UpdateRecurringScheduleObjectSchema>
export type UpdateRecurringScheduleInput = RecurringScheduleChanges & {
  schedule_id: string
  /** The lines for the next invoice only; replaces the ones waiting. */
  one_off_items?: RecurringScheduleItemInput[]
  /** The generated_count the change was made from. */
  expected_generated_count?: number
  /** The one_off_revision the change was made from. */
  expected_one_off_revision?: string
}

/** A database failure, its SQLSTATE kept (a statement timeout is still answered as retryable). */
function failed(error: unknown): Failure {
  return { ok: false, code: 'UNKNOWN_ERROR', error: error instanceof Error ? error : dbError(error) }
}

/** A rule a field breaks: the Swedish for the person, the English for the agent and the API client. */
function refused(field: string, messageSv: string, messageEn: string, extra: Record<string, unknown> = {}): Failure {
  return { ok: false, code: 'VALIDATION_ERROR', messageSv, messageEn, details: { field, message: messageEn, ...extra } }
}

const CUSTOMER_NOT_FOUND: Failure = { ok: false, code: 'CUSTOMER_NOT_FOUND', details: { field: 'customer_id' } }
const SCHEDULE_NOT_FOUND: Failure = { ok: false, code: 'RECURRING_SCHEDULE_NOT_FOUND', details: { field: 'schedule_id' } }

const NO_EMAIL = (field: string) =>
  refused(
    field,
    'Kunden saknar e-postadress: ett schema som skickar fakturorna själv behöver en. Lägg till en e-postadress på kunden, eller skapa fakturorna som utkast (auto_send false).',
    'The customer has no email address: auto_send requires one. Add an email to the customer first, or keep auto_send false.',
  )

const today = () => getStockholmDateHour(new Date()).date

async function foreignArticles(
  ctx: OperationContext,
  items: ReadonlyArray<{ line_type?: string | null; article_id?: string | null }>,
): Promise<Failure | null> {
  const { invalidArticleIds, error } = await findForeignRecurringArticleIds(ctx.supabase, ctx.companyId, items)
  if (error) return failed(error)
  if (invalidArticleIds.length === 0) return null
  return refused(
    'items',
    'Artikeln finns inte i företaget: välj en ur artikelregistret, eller ta bort article_id.',
    RECURRING_ARTICLE_INVALID_MESSAGE,
    { article_ids: invalidArticleIds },
  )
}

/** The names of the articles the lines are linked to, by id: what a person approving a line can read. */
async function articleNames(
  ctx: OperationContext,
  lines: ReadonlyArray<{ article_id?: string | null }>,
): Promise<{ names: Map<string, string>; error: unknown }> {
  const ids = [...new Set(lines.flatMap((line) => line.article_id ?? []))]
  if (ids.length === 0) return { names: new Map(), error: null }
  const { data, error } = await ctx.supabase.from('articles').select('id, name').eq('company_id', ctx.companyId).in('id', ids)
  return { names: new Map(((data ?? []) as Array<{ id: string; name: string }>).map((row) => [row.id, row.name])), error }
}

/** Price per run excl. VAT: the template lines, text rows aside (they carry no amounts). */
function totalExclVat(items: ReadonlyArray<{ line_type?: string | null; quantity: unknown; unit_price: unknown }>): number {
  return roundOre(
    items.filter((item) => item.line_type !== 'text').reduce((sum, item) => sum + Number(item.quantity) * Number(item.unit_price), 0),
  )
}

// ── List ─────────────────────────────────────────────────────────────────────

export interface ListRecurringSchedulesFilters {
  status?: 'active' | 'paused'
  limit?: number
  offset?: number
}

/** The schedule as a machine door lists it: qualified ids, its lines in their order. */
export interface RecurringScheduleListed {
  recurring_schedule_id: string
  name: string
  status: string
  customer_id: string
  customer_name: string | null
  day_of_month: number
  interval_months: number
  send_hour: number
  payment_terms_days: number
  currency: string
  auto_send: boolean
  invoice_design_id: string | null
  next_run_date: string
  end_date: string | null
  period_start: string | null
  last_run_at: string | null
  last_invoice_id: string | null
  last_run_warning: string | null
  generated_count: number
  monthly_total_excl_vat: number
  default_dimensions: Record<string, string>
  items: RecurringScheduleLineListed[]
  one_off_items: RecurringScheduleLineListed[]
  one_off_revision: string
}

interface RecurringScheduleLineListed {
  line_type: string
  description: string
  quantity: number
  unit: string
  unit_price: number
  vat_rate: number | null
  dimensions: Record<string, string>
  article_id: string | null
  accrue_to_period: boolean
}

export interface RecurringSchedulePage {
  schedules: RecurringScheduleListed[]
  count: number
  total_count: number
  has_more: boolean
  next_offset?: number
}

type ScheduleRow = Record<string, unknown> & { items?: Array<Record<string, unknown>> | null }

/** A schedule's lines in their order, as every door shows them: its template, and the one-off lines waiting. */
function listedLines(
  row: { items?: Array<Record<string, unknown>> | null },
): Pick<RecurringScheduleListed, 'items' | 'one_off_items'> {
  const listed = (it: Record<string, unknown>): RecurringScheduleLineListed => ({
    line_type: (it.line_type as string | undefined) ?? 'product',
    description: it.description as string,
    quantity: it.quantity as number,
    unit: it.unit as string,
    unit_price: it.unit_price as number,
    vat_rate: (it.vat_rate as number | null | undefined) ?? null,
    dimensions: (it.dimensions as Record<string, string> | null | undefined) ?? {},
    // '*' on the line join: article_id is absent until migration 20261101003800.
    article_id: (it.article_id as string | null | undefined) ?? null,
    accrue_to_period: it.accrue_to_period === true,
  })
  const { template, oneOff } = splitScheduleLines(row.items)
  return { items: template.map(listed), one_off_items: oneOff.map(listed) }
}

/** The stored rows of the one-off lines waiting, by id. */
function waitingOneOffIds(row: { items?: Array<Record<string, unknown>> | null }): string[] {
  return splitScheduleLines(row.items).oneOff.map((line) => String(line.id))
}

/** The stored rows of the one-off lines an invoice has billed, by id. */
function billedOneOffIds(row: { items?: Array<Record<string, unknown>> | null }): string[] {
  return (row.items ?? []).filter((line) => line.one_off_invoice_id).map((line) => String(line.id))
}

/**
 * Which one-off lines wait, which are billed, and the currency a price is in:
 * another value as soon as a line is added, replaced, billed or freed, or the
 * currency is changed. The billed ones count, or a line added and billed since
 * would give back the value from before it.
 */
function oneOffRevision(row: { currency?: unknown; items?: Array<Record<string, unknown>> | null }): string {
  const lines = [waitingOneOffIds(row), billedOneOffIds(row)].map((ids) => ids.sort().join(',')).join('|')
  return `${createHash('sha256').update(lines).digest('hex').slice(0, 16)}-${row.currency}`
}

/** Whether a change was made from this revision. A proposal staged before the currency counted has the lines' part alone. */
const madeFrom = (expected: string, revision: string) => expected === revision || revision.startsWith(`${expected}-`)

/** The refusal of a change made before a run, or from other one-off lines or another currency than now. */
function oneOffLinesChanged(): Failure {
  return refused(
    'expected_one_off_revision',
    'En körning av schemat har startat, eller så har dess engångsrader eller valuta ändrats, sedan förslaget gjordes. En rad som lagts till kan då försvinna, eller en rad få fel pris eller hamna på fel faktura. Inget ändrades. Gör ett nytt förslag.',
    'A run of the schedule has started, or its one-off lines or currency have changed, since it was read, so the change could remove a line added since, or bill one in the wrong currency or on the wrong invoice. Nothing was changed: read the schedule again and send every line its next invoice should have.',
  )
}

/**
 * One page of the company's schedules, newest first, `limit` at a time from
 * `offset`. One row past the page is read so has_more holds even when the
 * count is missing.
 */
export async function listRecurringSchedules(
  ctx: OperationContext,
  filters: ListRecurringSchedulesFilters,
): Promise<OperationOutcome<RecurringSchedulePage>> {
  const limit = filters.limit ?? 50
  const offset = filters.offset ?? 0
  let query = ctx.supabase
    .from('recurring_invoice_schedules')
    .select(
      'id, name, status, customer_id, day_of_month, interval_months, send_hour, payment_terms_days, currency, auto_send, invoice_design_id, default_dimensions, next_run_date, end_date, period_start, last_run_at, last_invoice_id, last_run_warning, generated_count, customer:customers(name), items:recurring_invoice_schedule_items(*)',
      { count: 'exact' },
    )
    .eq('company_id', ctx.companyId)
  if (filters.status) query = query.eq('status', filters.status)
  const { data, error, count } = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(offset, offset + limit)
  if (error) return failed(error)

  const rows = (data ?? []) as ScheduleRow[]
  const schedules = rows.slice(0, limit).map((row): RecurringScheduleListed => {
    const lines = listedLines(row)
    return {
      recurring_schedule_id: row.id as string,
      name: row.name as string,
      status: row.status as string,
      customer_id: row.customer_id as string,
      customer_name: ((row.customer as { name?: string } | null)?.name as string | undefined) ?? null,
      day_of_month: row.day_of_month as number,
      interval_months: (row.interval_months as number | undefined) ?? 1,
      send_hour: row.send_hour as number,
      payment_terms_days: row.payment_terms_days as number,
      currency: row.currency as string,
      auto_send: row.auto_send as boolean,
      invoice_design_id: (row.invoice_design_id as string | null | undefined) ?? null,
      next_run_date: row.next_run_date as string,
      end_date: (row.end_date as string | null | undefined) ?? null,
      period_start: (row.period_start as string | null | undefined) ?? null,
      last_run_at: (row.last_run_at as string | null | undefined) ?? null,
      last_invoice_id: (row.last_invoice_id as string | null | undefined) ?? null,
      last_run_warning: (row.last_run_warning as string | null | undefined) ?? null,
      generated_count: (row.generated_count as number | undefined) ?? 0,
      monthly_total_excl_vat: totalExclVat(lines.items),
      default_dimensions: (row.default_dimensions as Record<string, string> | null | undefined) ?? {},
      ...lines,
      one_off_revision: oneOffRevision(row),
    }
  })
  const hasMore = count == null ? rows.length > limit : offset + schedules.length < count
  return {
    ok: true,
    data: {
      schedules,
      count: schedules.length,
      total_count: count ?? offset + schedules.length + (hasMore ? 1 : 0),
      has_more: hasMore,
      ...(hasMore ? { next_offset: offset + schedules.length } : {}),
    },
  }
}

/** The design's name for the preview (null: the standard look), or the refusal of one that is not the company's. */
async function designName(ctx: OperationContext, designId: string | null | undefined): Promise<Failure | { ok: true; name: string | null }> {
  try {
    const name = await invoiceDesignName(ctx.supabase, ctx.companyId, designId)
    return name === undefined ? { ok: false, code: 'INVOICE_DESIGN_NOT_FOUND' } : { ok: true, name }
  } catch (error) {
    return failed(error)
  }
}

// ── Create ───────────────────────────────────────────────────────────────────

export interface RecurringScheduleCreated {
  recurring_schedule_id: string
  name: string
  customer_id: string
  day_of_month: number
  interval_months: number
  send_hour: number
  currency: string
  auto_send: boolean
  status: 'active'
  next_run_date: string
  end_date: string | null
  item_count: number
}

/**
 * Create a schedule with its lines. The lines go in after the schedule row;
 * when they fail, the row is deleted again, since a schedule without lines
 * makes every cron run throw "schedule has no items" and skip its dates.
 */
export async function createRecurringSchedule(
  ctx: OperationContext,
  input: CreateRecurringScheduleInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<RecurringScheduleCreated>> {
  const { supabase, companyId } = ctx
  const { data: customer, error: customerError } = await supabase
    .from('customers')
    .select('id, name, email')
    .eq('id', input.customer_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (customerError) return failed(customerError)
  if (!customer) return CUSTOMER_NOT_FOUND
  const articles = await foreignArticles(ctx, input.items)
  if (articles) return articles
  const design = await designName(ctx, input.invoice_design_id)
  if (!design.ok) return design
  // An auto-sending schedule without an email would degrade every run to a draft and a warning.
  if (input.auto_send && !customer.email) return NO_EMAIL('auto_send')

  if (input.start_date !== undefined) {
    if (!runDateMatchesDayOfMonth(input.start_date, input.day_of_month)) {
      return refused(
        'start_date',
        `Startdatumet ${input.start_date} infaller inte på dag ${input.day_of_month} i månaden (som flyttas till månadens sista dag i kortare månader). Välj ett datum på den dagen, eller ändra day_of_month.`,
        `start_date ${input.start_date} does not fall on day_of_month ${input.day_of_month} (clamped to the last day in shorter months). Pick a date on that day or change day_of_month.`,
      )
    }
    // A proposal approved after its start_date passed keeps it: the cron
    // rolls a missed run forward on the grid, so the phase still holds.
    const todayStockholm = today()
    if (!ctx.pendingOperationId && input.start_date < todayStockholm) {
      return refused(
        'start_date',
        `Startdatumet ${input.start_date} har redan passerat (i dag är det ${todayStockholm}).`,
        `start_date ${input.start_date} is in the past (today in Europe/Stockholm is ${todayStockholm}).`,
      )
    }
  }

  const nextRunDate = computeInitialRunDate(new Date(), input.day_of_month, input.start_date)
  // A schedule that ends before its first run would never create an invoice.
  if (runDateAfterEnd(nextRunDate, input.end_date)) {
    return refused(
      'end_date',
      `Slutdatumet ${input.end_date} ligger före första körningen ${nextRunDate}: schemat skulle aldrig skapa någon faktura. Välj ett senare slutdatum, eller ta bort det.`,
      `end_date ${input.end_date} is before the first run ${nextRunDate}: the schedule would never create an invoice. Pick a later end_date or leave it out.`,
    )
  }
  if (dryRun) {
    // auto_send stands in the preview: a schedule that sends by itself is
    // outbound customer email that never sees an approval again.
    return {
      ok: true,
      dryRun: true,
      preview: {
        name: input.name,
        customer_id: customer.id,
        customer_name: customer.name,
        day_of_month: input.day_of_month,
        interval_months: input.interval_months,
        send_hour: input.send_hour,
        payment_terms_days: input.payment_terms_days,
        currency: input.currency,
        auto_send: input.auto_send,
        ...(input.invoice_design_id ? { invoice_design_id: input.invoice_design_id, invoice_design_name: design.name } : {}),
        projected_first_run_date: nextRunDate,
        end_date: input.end_date ?? null,
        monthly_total_excl_vat: totalExclVat(input.items),
        items: input.items,
        ...(input.default_dimensions && Object.keys(input.default_dimensions).length > 0
          ? { default_dimensions: input.default_dimensions }
          : {}),
      },
    }
  }

  const { data: schedule, error: insertError } = await supabase
    .from('recurring_invoice_schedules')
    .insert(toRecurringScheduleRow(companyId, ctx.userId, input, nextRunDate))
    .select()
    .single()
  if (insertError || !schedule) return failed(insertError ?? new Error('Failed to insert recurring schedule'))

  const scheduleId = (schedule as { id: string }).id
  const itemRows = input.items.map((item, idx) => toRecurringScheduleItemRow(scheduleId, item, idx))
  const { error: itemsError } = await insertRecurringScheduleItems(supabase, itemRows)
  if (itemsError) {
    const { error: rollbackError } = await supabase
      .from('recurring_invoice_schedules')
      .delete()
      .eq('id', scheduleId)
      .eq('company_id', companyId)
    if (rollbackError) {
      ctx.log.error('recurring schedule without lines left after a failed line insert', rollbackError, { scheduleId })
    }
    return failed(itemsError)
  }

  return {
    ok: true,
    created: true,
    data: {
      recurring_schedule_id: scheduleId,
      name: input.name,
      customer_id: input.customer_id,
      day_of_month: input.day_of_month,
      interval_months: input.interval_months,
      send_hour: input.send_hour,
      currency: input.currency,
      auto_send: input.auto_send,
      status: 'active',
      next_run_date: nextRunDate,
      end_date: input.end_date ?? null,
      item_count: itemRows.length,
    },
  }
}

// ── Update ───────────────────────────────────────────────────────────────────

export interface RecurringScheduleUpdated {
  recurring_schedule_id: string
  status: string
  updated_fields: string[]
  items_replaced: boolean
  item_count?: number
  one_off_item_count?: number
  next_run_date?: string
}

/** The fields a change may name, in the order the schedule shows them. */
const CHANGE_FIELDS = [
  'customer_id',
  'name',
  'day_of_month',
  'interval_months',
  'send_hour',
  'payment_terms_days',
  'currency',
  'your_reference',
  'our_reference',
  'notes',
  'period_start',
  'auto_send',
  'status',
  'next_run_date',
  'end_date',
  'default_dimensions',
  'invoice_design_id',
  'items',
] as const

/** The changes an update names: every field given, nothing else (the one-off lines stand beside them). */
export function scheduleChanges(input: UpdateRecurringScheduleInput): RecurringScheduleChanges {
  const changes: Record<string, unknown> = {}
  for (const field of CHANGE_FIELDS) {
    if (input[field] !== undefined) changes[field] = input[field]
  }
  return changes as RecurringScheduleChanges
}

interface CurrentSchedule {
  id: string
  name: string
  status: string
  customer_id: string
  day_of_month: number
  interval_months: number | null
  send_hour: number
  payment_terms_days: number
  currency: string
  your_reference: string | null
  our_reference: string | null
  notes: string | null
  period_start: string | null
  auto_send: boolean
  invoice_design_id: string | null
  default_dimensions: Record<string, string> | null
  next_run_date: string
  end_date: string | null
  last_run_at: string | null
  generated_count: number
  customer: { name?: string | null; email?: string | null } | null
  items: Array<Record<string, unknown>> | null
}

/**
 * Change a schedule: the header fields, and the lines replaced as a whole
 * when `items` is given (apply-recurring-schedule-update.ts compensates both
 * writes on failure, or saves them as one with the one-off lines). The dry run previews the schedule as it stands, the
 * changes and the schedule as it would be.
 */
export async function updateRecurringSchedule(
  ctx: OperationContext,
  input: UpdateRecurringScheduleInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<RecurringScheduleUpdated>> {
  const { supabase, companyId } = ctx
  const scheduleId = input.schedule_id
  const changes = scheduleChanges(input)
  const { items, ...fieldChanges } = changes
  const oneOffItems = input.one_off_items

  const { data, error } = await supabase
    .from('recurring_invoice_schedules')
    .select(
      'id, name, status, customer_id, day_of_month, interval_months, send_hour, payment_terms_days, currency, your_reference, our_reference, notes, period_start, auto_send, invoice_design_id, default_dimensions, next_run_date, end_date, last_run_at, generated_count, customer:customers(name, email), items:recurring_invoice_schedule_items(*)',
    )
    .eq('id', scheduleId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return failed(error)
  if (!data) return SCHEDULE_NOT_FOUND
  const current = data as unknown as CurrentSchedule

  if (input.expected_generated_count !== undefined && input.expected_generated_count !== current.generated_count) {
    return refused(
      'expected_generated_count',
      'Schemat har skapat en faktura sedan förslaget gjordes, så raderna för nästa faktura kan redan vara fakturerade. Inget ändrades. Gör ett nytt förslag.',
      `The schedule has created an invoice since (generated_count is ${current.generated_count}), so its one-off lines may already be billed. Nothing was changed: read the schedule again and send the lines its next invoice should have.`,
    )
  }

  const currentLines = listedLines(current)
  const revision = oneOffRevision(current)
  if (input.expected_one_off_revision !== undefined && !madeFrom(input.expected_one_off_revision, revision)) {
    return oneOffLinesChanged()
  }

  if (items || oneOffItems) {
    const articles = await foreignArticles(ctx, [...(items ?? []), ...(oneOffItems ?? [])])
    if (articles) return articles
  }

  // Period placeholders in the texts that will be in effect, and lines that
  // will periodisera, need a period_start in effect: a change may touch the
  // notes only.
  const effectiveItems = [...(items ?? currentLines.items), ...(oneOffItems ?? currentLines.one_off_items)]
  const periodStart = fieldChanges.period_start !== undefined ? fieldChanges.period_start : current.period_start
  const periodProblem = periodPlaceholderProblem({
    notes: fieldChanges.notes !== undefined ? fieldChanges.notes : current.notes,
    itemDescriptions: effectiveItems.map((item) => item.description),
    periodStart,
  })
  if (periodProblem) {
    return refused(
      'period_start',
      periodProblem,
      'The texts use {periodstart}, {periodslut} or {nästa periodstart} but no period_start is in effect: set period_start, or drop the placeholders.',
    )
  }
  const accrualProblem = accrualPeriodProblem({ items: effectiveItems, periodStart })
  if (accrualProblem) {
    return refused(
      'period_start',
      accrualProblem,
      'A line has accrue_to_period but no period_start is in effect: set period_start, or drop accrue_to_period.',
    )
  }
  if (fieldChanges.period_start === null && current.period_start) {
    const draftLine = await draftLineNeedsPeriod(supabase, companyId, current.items)
    if (draftLine.error) return failed(draftLine.error)
    if (draftLine.needed) {
      return refused(
        'period_start',
        DRAFT_LINE_NEEDS_PERIOD_MESSAGE,
        'A draft invoice of the schedule has a one-off line that needs period_start, and would leave it waiting without one if it is removed. First send the draft, or remove both the draft and the line (one_off_items).',
      )
    }
  }

  if (fieldChanges.currency !== undefined && fieldChanges.currency !== current.currency) {
    const notBilled = await oneOffPricesNotBilled(supabase, companyId, current.items, { replaced: Boolean(oneOffItems) })
    if (notBilled.error) return failed(notBilled.error)
    if (notBilled.descriptions.length > 0) {
      const { messageSv, messageEn } = oneOffPricesKeepCurrency(notBilled.descriptions, current.currency)
      return refused(
        'currency',
        messageSv,
        `${messageEn} Or send one_off_items in the same change: it gives the lines that wait their new prices, or removes them ([]), but not a line on a draft invoice.`,
      )
    }
  }

  const design = await designName(ctx, fieldChanges.invoice_design_id)
  if (!design.ok) return design

  // A schedule that sends by itself needs the email of the customer it bills;
  // a new customer must be this company's whatever auto_send says.
  const effectiveAutoSend = fieldChanges.auto_send ?? current.auto_send
  // The name of the customer a change moves the schedule to, for the preview.
  let targetCustomerName: string | null | undefined
  if (fieldChanges.customer_id !== undefined) {
    const { data: target, error: targetError } = await supabase
      .from('customers')
      .select('id, email, name')
      .eq('id', fieldChanges.customer_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (targetError) return failed(targetError)
    if (!target) return CUSTOMER_NOT_FOUND
    if (effectiveAutoSend && !(target as { email?: string | null }).email) return NO_EMAIL('auto_send')
    targetCustomerName = (target as { name?: string | null }).name ?? null
  } else if (fieldChanges.auto_send === true && !current.customer?.email) {
    return NO_EMAIL('auto_send')
  }

  const todayStockholm = today()
  const updateRow: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(fieldChanges)) {
    if (value !== undefined) updateRow[field] = value
  }

  if (fieldChanges.status === 'active' || fieldChanges.day_of_month !== undefined || fieldChanges.next_run_date !== undefined) {
    const reactivating = fieldChanges.status === 'active'
    const dayChanged = fieldChanges.day_of_month !== undefined && fieldChanges.day_of_month !== current.day_of_month
    const effectiveDay = fieldChanges.day_of_month ?? current.day_of_month
    const effectiveInterval = fieldChanges.interval_months ?? current.interval_months ?? 1
    const stockholmToday = new Date(`${todayStockholm}T00:00:00Z`)

    // An explicit next_run_date re-phases the schedule and wins over the
    // recompute. Off the grid it is refused; one in the past or today is
    // refused too, except at the approval of a proposal that waited past it,
    // where it rolls forward on its own grid (strictly future).
    if (fieldChanges.next_run_date !== undefined) {
      const date = fieldChanges.next_run_date
      if (!runDateMatchesDayOfMonth(date, effectiveDay)) {
        return refused(
          'next_run_date',
          `Nästa körning ${date} infaller inte på dag ${effectiveDay} i månaden (som flyttas till månadens sista dag i kortare månader). Välj ett datum på den dagen, eller ändra day_of_month i samma ändring.`,
          `next_run_date ${date} does not fall on day_of_month ${effectiveDay} (clamped to the last day in shorter months). Pick a date on that day or change day_of_month in the same call.`,
        )
      }
      if (date <= todayStockholm) {
        if (!ctx.pendingOperationId) {
          return refused(
            'next_run_date',
            `Nästa körning måste ligga efter i dag (${todayStockholm}).`,
            `next_run_date must be after today in Europe/Stockholm (${todayStockholm}).`,
          )
        }
        updateRow.next_run_date = rollNextRunDateForward(date, stockholmToday, effectiveDay, effectiveInterval)
      }
    }

    const staleOnReactivate = reactivating && current.next_run_date <= todayStockholm
    if (fieldChanges.next_run_date === undefined && (staleOnReactivate || dayChanged)) {
      if (effectiveInterval === 1) {
        // Monthly keeps its today-anchored rule.
        const rolled = computeInitialRunDate(stockholmToday, effectiveDay)
        updateRow.next_run_date = rolled === todayStockholm ? computeNextRunDate(stockholmToday, effectiveDay) : rolled
      } else {
        // A schedule of several months rolls on its own month grid, so an edit
        // cannot move a quarterly schedule off its phase.
        updateRow.next_run_date = rollNextRunDateForward(current.next_run_date, stockholmToday, effectiveDay, effectiveInterval)
      }
    }

    // A conscious reactivation clears any lingering warning.
    if (reactivating) updateRow.last_run_warning = null
  }

  // An active schedule runs up to its end date and no further: one whose next
  // run would already be past it would create nothing more, so the change is
  // refused instead of leaving the run to pause it on that date.
  const effectiveStatus = fieldChanges.status ?? current.status
  const effectiveNextRun = (updateRow.next_run_date as string | undefined) ?? current.next_run_date
  const effectiveEndDate = fieldChanges.end_date !== undefined ? fieldChanges.end_date : (current.end_date ?? null)
  if (effectiveStatus === 'active' && runDateAfterEnd(effectiveNextRun, effectiveEndDate)) {
    return refused(
      'end_date',
      `Slutdatumet ${effectiveEndDate} ligger före nästa körning ${effectiveNextRun}: ett aktivt schema skulle inte skapa fler fakturor. Välj ett senare slutdatum, ta bort det, eller pausa schemat.`,
      `end_date ${effectiveEndDate} is before the next run ${effectiveNextRun}: an active schedule would create no more invoices. Pick a later end_date, set it to null, or pause the schedule.`,
    )
  }

  if (dryRun) {
    const currentDesign = await designName(ctx, current.invoice_design_id)
    if (!currentDesign.ok) return currentDesign
    const currentPreview = {
      recurring_schedule_id: current.id,
      name: current.name,
      status: current.status,
      customer_id: current.customer_id,
      customer_name: current.customer?.name ?? null,
      day_of_month: current.day_of_month,
      interval_months: current.interval_months,
      send_hour: current.send_hour,
      payment_terms_days: current.payment_terms_days,
      currency: current.currency,
      your_reference: current.your_reference ?? null,
      our_reference: current.our_reference ?? null,
      notes: current.notes ?? null,
      auto_send: current.auto_send,
      invoice_design_id: current.invoice_design_id ?? null,
      invoice_design_name: currentDesign.name,
      default_dimensions: current.default_dimensions ?? {},
      next_run_date: current.next_run_date,
      end_date: current.end_date ?? null,
      generated_count: current.generated_count,
      ...currentLines,
    }
    const articles = await articleNames(ctx, oneOffItems ? [...oneOffItems, ...currentLines.one_off_items] : [])
    if (articles.error) return failed(articles.error)
    const named = <T extends { article_id?: string | null }>(lines: T[]) =>
      lines.map((line) => {
        const name = articles.names.get(line.article_id ?? '')
        return name ? { ...line, article_name: name } : line
      })
    return {
      ok: true,
      dryRun: true,
      preview: {
        current: { ...currentPreview, one_off_items: named(currentLines.one_off_items), one_off_revision: revision },
        changes: { ...changes, ...(oneOffItems ? { one_off_items: named(oneOffItems) } : {}) },
        proposed: {
          ...currentPreview,
          ...fieldChanges,
          ...(targetCustomerName !== undefined ? { customer_name: targetCustomerName } : {}),
          ...(fieldChanges.invoice_design_id !== undefined ? { invoice_design_name: design.name } : {}),
          ...(updateRow.next_run_date !== undefined ? { next_run_date: updateRow.next_run_date } : {}),
          ...(items ? { items } : {}),
          ...(oneOffItems ? { one_off_items: oneOffItems } : {}),
        },
      },
    }
  }

  const result = await applyRecurringScheduleUpdate(supabase, {
    scheduleId,
    companyId,
    fields: updateRow,
    items,
    ...(oneOffItems
      ? {
          oneOff: {
            items: oneOffItems,
            replaces: waitingOneOffIds(current),
            billed: billedOneOffIds(current),
            lastRunAt: current.last_run_at ?? null,
          },
        }
      : {}),
    log: ctx.log,
  })
  if (!result.ok) {
    if (result.stage !== 'header' && (!result.itemsRestored || !result.headerRestored)) {
      // The compensation did not apply in full: say the schedule may be half
      // saved, in the registry's words, as the dashboard route does.
      ctx.log.error('recurring schedule update left a partial state', result.error, {
        scheduleId,
        stage: result.stage,
        itemsRestored: result.itemsRestored,
        headerRestored: result.headerRestored,
      })
      const partial = getErrorEntry('INVOICE_RECURRING_UPDATE_PARTIAL')
      return {
        ok: false,
        code: 'INVOICE_RECURRING_UPDATE_PARTIAL',
        messageSv: partial?.message_sv ?? 'Ändringen kunde inte slutföras.',
        details: { stage: result.stage, items_restored: result.itemsRestored, header_restored: result.headerRestored },
      }
    }
    return result.stage === 'one_off_changed' ? oneOffLinesChanged() : failed(result.error)
  }

  return {
    ok: true,
    data: {
      recurring_schedule_id: scheduleId,
      status: fieldChanges.status ?? current.status,
      updated_fields: Object.keys(updateRow),
      items_replaced: Boolean(items),
      ...(items ? { item_count: items.length } : {}),
      ...(oneOffItems ? { one_off_item_count: oneOffItems.length } : {}),
      ...(updateRow.next_run_date !== undefined ? { next_run_date: updateRow.next_run_date as string } : {}),
    },
  }
}
