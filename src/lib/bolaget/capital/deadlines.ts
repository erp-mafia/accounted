/**
 * The deadlines a capital event raises, as rows in `deadlines` keyed by
 * source_key (the pattern of lib/arkiv/agreements/store.ts): one row per
 * key, inserted once, its date kept in step while nobody has completed or
 * dismissed it, and completed when the event is done.
 *
 *   bolaget:ku31:<year>                  KU31 by 31 January (SFL 24:1), on
 *                                        the next banking day when that is a
 *                                        weekend (getKontrolluppgifterLastDay), only
 *                                        when the company has not turned on
 *                                        the kontrolluppgifter deadline the
 *                                        generator already raises
 *                                        (lib/tax/deadline-config.ts), so
 *                                        the two never duplicate. Raised by
 *                                        a dividend in the register, and
 *                                        daily for a payout only in the
 *                                        ledger (raiseLedgerKu31Deadlines).
 *   bolaget:capital:<id>:registration    nyemission 6 months (ABL 13:27),
 *                                        fondemission genast (12:10),
 *                                        minskning 4 months (20:19).
 *   bolaget:capital:<id>:notice          minskning: notice by post to the
 *                                        holders whose shares go (20:18).
 *   bolaget:dividend:<id>:registration   dividend decided at an extra
 *                                        stämma, filed genast (18:10).
 *
 * A reminder is a help, never the record: a failed write is logged and the
 * capital event stands.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClient } from '@/lib/supabase/server'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { swedishMonthName } from '@/lib/dates/swedish-months'
import { getKontrolluppgifterLastDay } from '@/lib/tax/deadline-config'
import { keepsShareRegister, parseEntityType } from '@/lib/company/entity-type'
import { isBolagetEnabled } from '@/lib/env/bolaget-switch'
import type { OperationContext } from '@/lib/operations/types'
import { ID_READ_CHUNK, readInSlices } from '@/lib/supabase/read-in-slices'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { mapWithConcurrency } from '@/lib/concurrency'
import { toError } from '@/lib/errors/to-error'
import { chunk } from '@/lib/utils'
import { DATED_DEADLINE_STATUSES, initialDeadlineStatus, writeSystemDeadline, type SystemDeadlineDraft, type SystemDeadlineRow } from '../system-deadlines'
import { DECIDED_FROM_ACCOUNTS, EQUITY_PAYOUT_ACCOUNTS, ku31YearHasDividend } from './dividends'
import { NOT_AN_EVENT_SOURCES } from './steps'
import { incomeYearToFile, ku31IncomeYear } from './filing-year'
import { KU31_INCOME_YEAR } from './ku31-xml'

export type CapitalDeadlineDraft = SystemDeadlineDraft

/** When a reminder was closed, in ms: the later of its tick and its removal, 0 for a tick without a time. */
function closedAt(row: { completed_at: string | null; dismissed_at: string | null }): number {
  return Math.max(Date.parse(row.completed_at ?? '') || 0, Date.parse(row.dismissed_at ?? '') || 0)
}

type Closure = { completed_at: string | null; dismissed_at: string | null }

/**
 * A reminder somebody completed or dismissed, opened again with the draft's
 * title and date. Its note is left as it is: it may hold a person's own words.
 * With `seen`, only while it is still closed as it was read: a tick or a
 * removal made since stands. Whether it was opened.
 */
async function reopenDeadline(service: SupabaseClient, companyId: string, id: string, draft: CapitalDeadlineDraft, today: string, now: string, seen?: Closure): Promise<boolean> {
  let query = service
    .from('deadlines')
    .update({
      title: draft.title,
      due_date: draft.dueOn,
      is_completed: false,
      completed_at: null,
      dismissed_at: null,
      status: initialDeadlineStatus(draft.dueOn, today),
      status_changed_at: now,
    })
    .eq('company_id', companyId)
    .eq('id', id)
  if (seen) {
    query = seen.completed_at === null ? query.is('completed_at', null) : query.eq('completed_at', seen.completed_at)
    query = seen.dismissed_at === null ? query.is('dismissed_at', null) : query.eq('dismissed_at', seen.dismissed_at)
  }
  const { data, error } = await query.select('id')
  if (error) throw new Error(error.message)
  return ((data ?? []) as unknown[]).length > 0
}

/**
 * The event's reminder, raised or kept in step. One a person completed or
 * dismissed stands, but for one closed before `reopenIfClosedBefore` (ms):
 * that one is opened again, its note left as it is: it may hold a person's own
 * words. False after a failed read or write, which is logged.
 */
export async function upsertCapitalDeadline(ctx: OperationContext, draft: CapitalDeadlineDraft, reopenIfClosedBefore = 0): Promise<boolean> {
  try {
    const service = createServiceClient()
    const { data, error } = await service
      .from('deadlines')
      .select('id, due_date, title, is_completed, completed_at, dismissed_at, status')
      .eq('company_id', ctx.companyId)
      .eq('source_key', draft.sourceKey)
      .maybeSingle()
    if (error) throw new Error(error.message)
    const row = data as (SystemDeadlineRow & { completed_at: string | null }) | null
    const today = todayIsoStockholm()
    const now = new Date().toISOString()
    if (row && (row.is_completed || row.dismissed_at) && closedAt(row) < reopenIfClosedBefore) {
      await reopenDeadline(service, ctx.companyId, row.id, draft, today, now)
    } else {
      await writeSystemDeadline(service, ctx.companyId, draft, row, today, now)
    }
    return true
  } catch (error) {
    ctx.log.warn('[bolaget] capital deadline write failed', {
      companyId: ctx.companyId,
      sourceKey: draft.sourceKey,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/**
 * Complete the open deadlines under a key prefix (the event they reminded of
 * is done). 'submitted' for a filing only a person says was made: 'confirmed'
 * is the authority's word, and a machine door never puts such a one back
 * (setDeadlineCompletion).
 */
export async function completeCapitalDeadlines(ctx: OperationContext, sourceKeyPrefix: string, status: 'submitted' | 'confirmed' = 'confirmed'): Promise<void> {
  try {
    const { error } = await createServiceClient()
      .from('deadlines')
      .update({ is_completed: true, completed_at: new Date().toISOString(), status, status_changed_at: new Date().toISOString() })
      .eq('company_id', ctx.companyId)
      .like('source_key', `${sourceKeyPrefix}%`)
      .eq('is_completed', false)
    if (error) throw new Error(error.message)
  } catch (error) {
    ctx.log.warn('[bolaget] capital deadline completion failed', {
      companyId: ctx.companyId,
      sourceKeyPrefix,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export function ku31DeadlineKey(year: number): string {
  return `bolaget:ku31:${year}`
}

/**
 * The KU31 reminder for an inkomstår in which a dividend could be drawn, or
 * was paid out with nobody having said when it was decided: 31 January the
 * year after (SFL 24:1), moved to the next banking day like the
 * kontrolluppgifter row (getKontrolluppgifterLastDay).
 */
export function ku31DeadlineDraft(year: number): CapitalDeadlineDraft {
  const dueOn = getKontrolluppgifterLastDay(year)
  const [dueYear, dueMonth, dueDay] = dueOn.split('-').map(Number)
  return {
    sourceKey: ku31DeadlineKey(year),
    title: `Kontrolluppgift KU31 (utdelning) för inkomstår ${year}`,
    dueOn,
    priority: 'important',
    notes:
      `Utdelning har betalats ut eller kunnat lyftas under ${year}. Kontrolluppgift KU31 för varje fysisk person och dödsbo som fått utdelning ` +
      `ska lämnas till Skatteverket senast den ${dueDay} ${swedishMonthName(dueMonth)} ${dueYear} (24 kap. 1 § skatteförfarandelagen` +
      (dueDay === 31 ? '). ' : '; den 31 januari infaller på en helg, så sista dagen är nästa vardag enligt lagen (1930:173) om beräkning av lagstadgad tid). ') +
      // The file exists for one inkomstår only (buildKu31Xml); a dividend recorded late has an earlier one.
      (year === KU31_INCOME_YEAR
        ? 'Filen skapas under Företaget, Kapital, och lämnas i Skatteverkets e-tjänst Lämna kontrolluppgifter.'
        : 'Den lämnas i Skatteverkets e-tjänst Lämna kontrolluppgifter.') +
      ' Beslutades utdelningen ett tidigare år hör den normalt till KU31 för det året: ange beslutsdagen under Företaget, Kapital.',
  }
}

/**
 * The KU31 reminder for a dividend in the register. Left to the existing
 * kontrolluppgifter deadline when the company has turned it on, but for an
 * inkomstår before the one to file, which that deadline never covers.
 *
 * A reminder somebody completed or dismissed answers for the dividends the
 * register had then. `dividendSince` (ms) is when it got this one, Infinity
 * for one it gets now: a reminder closed before that is opened again. False
 * when the reminder could not be written.
 */
export async function syncKu31Deadline(ctx: OperationContext, year: number, dividendSince = 0): Promise<boolean> {
  const { data, error } = await ctx.supabase
    .from('company_settings')
    .select('kontrolluppgifter_enabled')
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  // Called after the dividend is written, so a failed read does not stop it:
  // the reminder is written, as when the setting is off (a second reminder
  // beside the kontrolluppgifter one is better than none).
  if (error) ctx.log.warn('KU31 reminder: kontrolluppgifter setting unread, the reminder is written', { message: error.message })
  const ownDeadline = !error && (data as { kontrolluppgifter_enabled: boolean | null } | null)?.kontrolluppgifter_enabled
  if (ownDeadline && year >= incomeYearToFile(todayIsoStockholm())) return true
  return upsertCapitalDeadline(ctx, ku31DeadlineDraft(year), dividendSince)
}

/**
 * An inkomstår's KU31 reminder once one of its dividends has left it. While
 * the year has another (ku31YearHasDividend) it has a reminder, raised here if
 * nobody had; else the open one is removed. Only a person's own step calls it:
 * one that says a payout belongs to an earlier year, or that cancels a
 * dividend. The daily job never removes a reminder.
 *
 * Removed, not completed, so a dividend the year gets later raises it again
 * (syncKu31Deadline, raiseLedgerKu31Deadlines). Left as it is when a KU31 file
 * was ever made for the year, since the next file may owe Skatteverket a
 * borttag of what it carried (ku-file-identifiers.ts), and when a person
 * completed or dismissed it or is working on it. A failure is logged.
 */
export async function settleKu31Deadline(ctx: OperationContext, year: number): Promise<void> {
  try {
    const service = createServiceClient()
    if (await ku31YearHasDividend(service, ctx.companyId, year)) {
      await syncKu31Deadline(ctx, year)
      return
    }
    const { data, error } = await service
      .from('ku31_filings')
      .select('last_generated_at')
      .eq('company_id', ctx.companyId)
      .eq('income_year', year)
      .maybeSingle()
    if (error) throw new Error(`ku31_filings read failed: ${error.message}`)
    if ((data as { last_generated_at: string | null } | null)?.last_generated_at) return
    const { data: gone, error: deleteError } = await service
      .from('deadlines')
      .delete()
      .eq('company_id', ctx.companyId)
      .eq('source_key', ku31DeadlineKey(year))
      .eq('is_completed', false)
      .is('dismissed_at', null)
      .in('status', [...DATED_DEADLINE_STATUSES])
      .select('id')
    if (deleteError) throw new Error(`deadline delete failed: ${deleteError.message}`)
    // A dividend booked between the check and the delete found its reminder in place and raised none: put it back.
    if ((gone ?? []).length > 0 && (await ku31YearHasDividend(service, ctx.companyId, year))) await upsertCapitalDeadline(ctx, ku31DeadlineDraft(year))
  } catch (error) {
    ctx.log.warn('[bolaget] KU31 reminder check failed', {
      companyId: ctx.companyId,
      year,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** The rows whose `column` is one of the ids (and `eq` holds), read slice by slice. */
async function readIn<T>(
  service: SupabaseClient,
  table: string,
  columns: string,
  column: string,
  ids: readonly string[],
  eq?: { column: string; value: string },
): Promise<T[]> {
  const { data, error } = await readInSlices<T>(ids, (slice) => {
    const base = service.from(table).select(columns).in(column, slice)
    return eq ? base.eq(eq.column, eq.value) : base
  })
  if (error) throw new Error(`${table} read failed: ${error.message}`)
  return data
}

/**
 * Of these companies, the ones whose register has a dividend of an inkomstår
 * other than `year` that names a verifikat it may account for there: an
 * earlier one its payout or its decision, a later one its decision. Only such
 * a one can account for a payout or a decision of `year`
 * (dividendsOfOtherYears), so only their books are read: for every other
 * company the daily run stays one read per slice.
 */
async function companiesWithOtherYearDividends(service: SupabaseClient, companyIds: readonly string[], year: number): Promise<Set<string>> {
  type Named = { company_id: string; payment_date: string; payout_entry_id: string | null; decision_entry_id: string | null }
  const { data, error } = await readInSlices<Named>(companyIds, async (slice) => ({
    data: await fetchAllRows<Named>(({ from, to }) =>
      service
        .from('dividends')
        .select('company_id, payment_date, payout_entry_id, decision_entry_id')
        .in('company_id', slice)
        .or('payout_entry_id.not.is.null,decision_entry_id.not.is.null')
        .order('id')
        .range(from, to),
    ),
    error: null,
  }))
  if (error) throw new Error(`dividends read failed: ${error.message}`)
  // An earlier year's names its payout or its decision, a later year's (drawn next year) only its decision.
  const mayAccount = (d: Named) => (ku31IncomeYear(d.payment_date) < year ? true : ku31IncomeYear(d.payment_date) > year && d.decision_entry_id !== null)
  return new Set(data.filter(mayAccount).map((d) => d.company_id))
}

type LedgerRead = 'companies_with_dividend_payouts' | 'companies_with_dividend_decisions' | 'companies_with_equity_payouts_among'

/**
 * The companies a read of the ledger names, every page of its answer: a
 * company's verifikat can be past the first 1,000 rows.
 */
async function companiesNamedBy(service: SupabaseClient, fn: LedgerRead, args: Record<string, unknown>): Promise<string[]> {
  const rows = await fetchAllRows<{ company_id: string }>(({ from, to }) => service.rpc(fn, args).order('company_id').range(from, to))
  return rows.map((r) => r.company_id)
}

/**
 * Slices of companies asked about at once: more than one, so that a night when
 * every slice runs into the statement timeout still ends well inside the job's
 * own limit, and few, since each is a read of its own.
 */
const SLICES_IN_FLIGHT = 4

/**
 * Companies whose year is checked at once: more than one, so that a night with
 * many to check stays far from the job's limit, and few, since each check may
 * read a whole year of the books.
 */
const COMPANIES_IN_FLIGHT = 4

/** What a run of raiseLedgerKu31Deadlines did. */
export interface LedgerKu31Run {
  year: number
  raised: number
  reopened: number
  moved: number
  /** The reads, year checks and writes that failed: somebody may lack a reminder. */
  failed: number
  /** Why they failed, each reason once. */
  reasons: string[]
  /** The companies whose own year check or write failed. */
  companies: string[]
}

/**
 * The KU31 reminder for every company whose ledger pays or decides a dividend
 * in the inkomstår to file (incomeYearToFile): a posted verifikat debiting
 * 2898 that is not a storno (companies_with_dividend_payouts), one of an
 * event that moves fritt eget kapital to 2898
 * (companies_with_dividend_decisions), or one of an event that pays from
 * 2091 or 2098 to an account outside fritt eget kapital and 2898, such as the
 * bank or the owner's loan account (companies_with_equity_payouts_among), in the
 * register or not yet. The last read also names what only moves eget kapital
 * to something other than fritt eget kapital (a fondemission, say), so a
 * company it alone names gets the reminder only when the year check
 * (ku31YearHasDividend) finds a payout there. Whether a payout from eget kapital is a vinstutdelning only the
 * person knows (KU31_EQUITY_PAYOUT warns of it on the KU31 page), so it is
 * reminded of: a reminder too many is ticked off, a KU31 left out is not. A
 * dividend is income the year it can be drawn (IL 42 kap. 12 §), normally
 * the day of the stämma, so a December decision paid out in January, or
 * never, belongs to its own year. The daily deadline run calls it, so a
 * dividend booked before the aktiebok existed gets the reminder too.
 * Inserted where the company has none for the year. One a person completed or
 * dismissed is opened again when the year got a dividend booked after that
 * (ku31YearHasDividend with `since`), as a dividend the register gets does
 * (syncKu31Deadline); an open one is left to the step above. Left out: a
 * company whose payouts and decisions of the year all belong to dividends of
 * other years (ku31YearHasDividend), one with the kontrolluppgifter deadline
 * turned on (as in syncKu31Deadline), an archived one, and one outside the
 * Bolaget rollout or of a legal form without an aktiebok.
 *
 * First every open reminder of the year is kept in step with the draft
 * (its date moved to the banking day, say) through writeSystemDeadline,
 * whether the ledger pays yet or not: a dividend booked in the register
 * raises its reminder before the payout (syncKu31Deadline), so the payout
 * list does not hold it. A completed or dismissed one is left as it is, and
 * so is one outside the Bolaget rollout.
 *
 * Every company has lines on eget kapital, so that read is asked for a slice
 * of the companies at a time; lines on 2898 are few, and the two reads of them
 * answer for everyone at once. Each read stands alone: one that fails names
 * nobody, and what the others name still gets its reminder. When what decides
 * who may get one (the settings, the reminders there are, the register) cannot
 * be read, nobody does until the next run. Every read, year check and write
 * that failed is counted with its reason (LedgerKu31Run) for the caller to
 * report.
 */
export async function raiseLedgerKu31Deadlines(service: SupabaseClient, today: string): Promise<LedgerKu31Run> {
  const year = incomeYearToFile(today)
  const key = ku31DeadlineKey(year)
  const draft = ku31DeadlineDraft(year)
  const now = new Date().toISOString()
  const run: LedgerKu31Run = { year, raised: 0, reopened: 0, moved: 0, failed: 0, reasons: [], companies: [] }
  const fail = (what: string, error: unknown, companyId?: string) => {
    const reason = `${what}: ${toError(error).message}`
    run.failed += 1
    if (!run.reasons.includes(reason)) run.reasons.push(reason)
    if (companyId) run.companies.push(companyId)
  }
  /** What a read answers; null when it fails, which is counted. */
  const attempt = async <T>(what: string, read: Promise<T>): Promise<T | null> => {
    try {
      return await read
    } catch (error) {
      fail(what, error)
      return null
    }
  }

  const open = await attempt(
    'open reminders',
    fetchAllRows<SystemDeadlineRow & { company_id: string }>(({ from, to }) =>
      service
        .from('deadlines')
        .select('id, company_id, due_date, title, is_completed, dismissed_at, status')
        .eq('source_key', key)
        .eq('is_completed', false)
        .is('dismissed_at', null)
        .order('id')
        .range(from, to),
    ),
  )
  for (const { company_id: companyId, ...row } of open ?? []) {
    if (!isBolagetEnabled(companyId)) continue
    if (row.due_date === draft.dueOn && row.title === draft.title) continue
    try {
      await writeSystemDeadline(service, companyId, draft, row, today, now)
      run.moved += 1
    } catch (error) {
      fail('reminder not moved', error, companyId)
    }
  }

  const live = await attempt(
    'companies',
    fetchAllRows<{ id: string; entity_type: string | null }>(({ from, to }) =>
      service.from('companies').select('id, entity_type').is('archived_at', null).order('id').range(from, to),
    ),
  )
  const keepsRegister = (live ?? []).filter((c) => isBolagetEnabled(c.id) && keepsShareRegister(parseEntityType(c.entity_type))).map((c) => c.id)

  const days = { p_from: `${year}-01-01`, p_to: `${year}-12-31` }
  const namedBy = async (fn: LedgerRead, args: Record<string, unknown> = {}) => (await attempt(fn, companiesNamedBy(service, fn, { ...days, ...args }))) ?? []
  const [paying, deciding, fromEquity] = await Promise.all([
    namedBy('companies_with_dividend_payouts'),
    namedBy('companies_with_dividend_decisions', { p_decided_from: DECIDED_FROM_ACCOUNTS, p_not_events: NOT_AN_EVENT_SOURCES }),
    mapWithConcurrency(chunk(keepsRegister, ID_READ_CHUNK), SLICES_IN_FLIGHT, (ids) =>
      namedBy('companies_with_equity_payouts_among', { p_company_ids: ids, p_paid_from: EQUITY_PAYOUT_ACCOUNTS, p_decided_from: DECIDED_FROM_ACCOUNTS, p_not_events: NOT_AN_EVENT_SOURCES }),
    ),
  ])
  const onLiability = new Set([...paying, ...deciding])
  const inLedger = new Set([...onLiability, ...fromEquity.flat()])
  const named = keepsRegister.filter((id) => inLedger.has(id))

  const [settings, existing, otherYears] = await Promise.all([
    attempt('settings', readIn<{ company_id: string; kontrolluppgifter_enabled: boolean | null }>(service, 'company_settings', 'company_id, kontrolluppgifter_enabled', 'company_id', named)),
    attempt('reminders there are', readIn<{ id: string; company_id: string; is_completed: boolean | null; completed_at: string | null; dismissed_at: string | null }>(service, 'deadlines', 'id, company_id, is_completed, completed_at, dismissed_at', 'company_id', named, { column: 'source_key', value: key })),
    attempt('register', companiesWithOtherYearDividends(service, named, year)),
  ])
  if (!settings || !existing || !otherYears) return run
  const ownKuDeadline = new Set(settings.filter((s) => s.kontrolluppgifter_enabled).map((s) => s.company_id))
  const reminders = new Map(existing.map((d) => [d.company_id, d]))

  await mapWithConcurrency(named, COMPANIES_IN_FLIGHT, async (companyId) => {
    if (ownKuDeadline.has(companyId)) return
    const reminder = reminders.get(companyId)
    try {
      if (reminder) {
        // Open, or closed at a time nobody kept: what came after it cannot be told.
        const since = closedAt(reminder)
        if ((!reminder.is_completed && !reminder.dismissed_at) || since === 0) return
        if (!(await ku31YearHasDividend(service, companyId, year, since))) return
        if (await reopenDeadline(service, companyId, reminder.id, draft, today, now, reminder)) run.reopened += 1
        return
      }
      // Named only from eget kapital: the read names a fondemission too, the year check tells.
      if ((otherYears.has(companyId) || !onLiability.has(companyId)) && !(await ku31YearHasDividend(service, companyId, year))) return
      await writeSystemDeadline(service, companyId, draft, null, today, now)
      run.raised += 1
    } catch (error) {
      // Refused as a duplicate (idx_deadlines_source_key): a person's registration raised it after the read above, so it is there.
      if ((error as { cause?: { code?: string } } | null)?.cause?.code === '23505') return
      fail('reminder not raised', error, companyId)
    }
  })
  return run
}
