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
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { DATED_DEADLINE_STATUSES, initialDeadlineStatus, writeSystemDeadline, type SystemDeadlineDraft, type SystemDeadlineRow } from '../system-deadlines'
import { ku31YearHasDividend } from './dividends'
import { incomeYearToFile } from './filing-year'
import { KU31_INCOME_YEAR } from './ku31-xml'

export type CapitalDeadlineDraft = SystemDeadlineDraft

/** When a reminder was closed, in ms: the later of its tick and its removal, 0 for a tick without a time. */
function closedAt(row: { completed_at: string | null; dismissed_at: string | null }): number {
  return Math.max(Date.parse(row.completed_at ?? '') || 0, Date.parse(row.dismissed_at ?? '') || 0)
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
      const { error: reopenError } = await service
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
        .eq('company_id', ctx.companyId)
        .eq('id', row.id)
      if (reopenError) throw new Error(reopenError.message)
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
 * before `year` that names its payout. Only such a one can account for a
 * payout of `year` (dividendsOfOtherYears), so only their books are read:
 * for every other company the daily run stays one read per slice.
 */
async function companiesWithEarlierDividendsPaid(service: SupabaseClient, companyIds: readonly string[], year: number): Promise<Set<string>> {
  const { data, error } = await readInSlices<{ company_id: string }>(companyIds, async (slice) => ({
    data: await fetchAllRows<{ company_id: string }>(({ from, to }) =>
      service
        .from('dividends')
        .select('company_id')
        .in('company_id', slice)
        .lt('payment_date', `${year}-01-01`)
        .not('payout_entry_id', 'is', null)
        .order('id')
        .range(from, to),
    ),
    error: null,
  }))
  if (error) throw new Error(`dividends read failed: ${error.message}`)
  return new Set(data.map((d) => d.company_id))
}

/**
 * The KU31 reminder for every company whose ledger pays a dividend in the
 * inkomstår to file (incomeYearToFile): a posted verifikat debiting 2898
 * that is not a storno (companies_with_dividend_payouts), in the register or
 * not yet. The daily deadline run calls it, so a dividend paid before the
 * aktiebok existed gets the reminder too. Inserted where the company has
 * none for the year; one that exists, open, completed or dismissed, is not
 * inserted again. Left out: a company whose payouts of the year all belong to
 * dividends of earlier years (ku31YearHasDividend), one with the
 * kontrolluppgifter deadline turned on (as in syncKu31Deadline), an archived
 * one, and one outside the Bolaget rollout or of a legal form without an
 * aktiebok.
 *
 * First every open reminder of the year is kept in step with the draft
 * (its date moved to the banking day, say) through writeSystemDeadline,
 * whether the ledger pays yet or not: a dividend booked in the register
 * raises its reminder before the payout (syncKu31Deadline), so the payout
 * list does not hold it. A completed or dismissed one is left as it is, and
 * so is one outside the Bolaget rollout. A failed write is counted and the
 * run goes on.
 */
export async function raiseLedgerKu31Deadlines(
  service: SupabaseClient,
  today: string,
): Promise<{ year: number; raised: number; moved: number; failed: number }> {
  const year = incomeYearToFile(today)
  const key = ku31DeadlineKey(year)
  const draft = ku31DeadlineDraft(year)
  const now = new Date().toISOString()
  let moved = 0
  let failed = 0

  const open = await fetchAllRows<SystemDeadlineRow & { company_id: string }>(({ from, to }) =>
    service
      .from('deadlines')
      .select('id, company_id, due_date, title, is_completed, dismissed_at, status')
      .eq('source_key', key)
      .eq('is_completed', false)
      .is('dismissed_at', null)
      .order('id')
      .range(from, to),
  )
  for (const { company_id: companyId, ...row } of open) {
    if (!isBolagetEnabled(companyId)) continue
    if (row.due_date === draft.dueOn && row.title === draft.title) continue
    try {
      await writeSystemDeadline(service, companyId, draft, row, today, now)
      moved += 1
    } catch {
      failed += 1
    }
  }

  const { data, error } = await service.rpc('companies_with_dividend_payouts', { p_from: `${year}-01-01`, p_to: `${year}-12-31` })
  if (error) throw new Error(`companies_with_dividend_payouts failed: ${error.message}`)
  const paying = [...new Set(((data ?? []) as Array<{ company_id: string }>).map((r) => r.company_id))].filter((id) => isBolagetEnabled(id))
  if (paying.length === 0) return { year, raised: 0, moved, failed }

  const [companies, settings, existing, paidLate] = await Promise.all([
    readIn<{ id: string; entity_type: string | null; archived_at: string | null }>(service, 'companies', 'id, entity_type, archived_at', 'id', paying),
    readIn<{ company_id: string; kontrolluppgifter_enabled: boolean | null }>(service, 'company_settings', 'company_id, kontrolluppgifter_enabled', 'company_id', paying),
    readIn<{ company_id: string }>(service, 'deadlines', 'company_id', 'company_id', paying, { column: 'source_key', value: key }),
    companiesWithEarlierDividendsPaid(service, paying, year),
  ])
  const keepsRegister = new Set(companies.filter((c) => !c.archived_at && keepsShareRegister(parseEntityType(c.entity_type))).map((c) => c.id))
  const ownKuDeadline = new Set(settings.filter((s) => s.kontrolluppgifter_enabled).map((s) => s.company_id))
  const reminded = new Set(existing.map((d) => d.company_id))

  let raised = 0
  for (const companyId of paying) {
    if (!keepsRegister.has(companyId) || ownKuDeadline.has(companyId) || reminded.has(companyId)) continue
    try {
      if (paidLate.has(companyId) && !(await ku31YearHasDividend(service, companyId, year))) continue
      await writeSystemDeadline(service, companyId, draft, null, today, now)
      raised += 1
    } catch {
      failed += 1
    }
  }
  return { year, raised, moved, failed }
}
