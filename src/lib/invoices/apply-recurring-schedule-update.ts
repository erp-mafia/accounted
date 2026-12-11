import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js'
import { insertRecurringScheduleItems, toRecurringScheduleItemRow } from '@/lib/invoices/recurring-schedule-items'
import type { z } from 'zod'
import type { RecurringScheduleItemSchema } from '@/lib/api/schemas'
import { createLogger } from '@/lib/logger'

/**
 * Apply an edit to a recurring invoice schedule: the header fields first, then
 * a full replace of its items (delete everything, reinsert the new set with
 * `schedule_id` stamped on). The template lines and the one-off lines are two
 * sets, each replaced only when the edit names it.
 *
 * Neither write is atomic over PostgREST, and a combined edit touches two
 * tables, so BOTH writes are compensated on failure:
 *   - the rows the delete removed are reinserted, best effort, when the
 *     insert fails (without that, a rejected insert leaves the schedule with
 *     ZERO items and every cron run throws "schedule has no items", silently
 *     skipping billing dates). The DELETE itself returns them: rows read
 *     before it could name a line an invoice has billed since, and putting
 *     that one back would bill it again, and
 *   - the header fields are snapshotted before the update and rolled back to
 *     their previous values, so an item failure cannot leave a half-applied
 *     edit (a new day_of_month kept while the line edit was undone).
 *
 * `itemsRestored` / `headerRestored` on the failure shapes say whether the
 * schedule is back in its prior state; when either is false the caller must
 * tell the user the schedule may be partially saved instead of reporting a
 * clean failure.
 *
 * An unreadable header snapshot fails before the header UPDATE: no write
 * happens once it is known that it could not be undone.
 *
 * One-off lines are replaced only from the lines the caller read
 * (`oneOff.replaces`). A DELETE that removed any other set (an invoice took
 * one, or another edit changed them, in between), or an INSERT that landed
 * beside another edit's, is undone and answered as 'one_off_changed': saved
 * anyway, lines could be billed twice.
 *
 * Tenancy: `recurring_invoice_schedule_items` has no company_id, so the item
 * DELETE/INSERT can only be scoped by `schedule_id`, and the commit executor
 * runs this on a service-role client with RLS off. The helper therefore proves
 * ownership itself: whenever `items` is provided it first reads the header row
 * filtered by BOTH id and company_id, and a miss aborts before anything is
 * written. Callers should still 404 on their own beforehand (they own the
 * user-facing not-found shape), but a caller that forgets cannot reach another
 * tenant's rows through here.
 *
 * Shared by the cookie PATCH route (app/api/invoices/recurring/[id]) and the
 * update_recurring_schedule commit executor so the two surfaces cannot drift.
 */

const moduleLog = createLogger('invoices/recurring-schedule-update')

export type RecurringScheduleItemInput = z.infer<typeof RecurringScheduleItemSchema>

/** Server-generated recurring_invoice_schedule_items columns, never re-inserted. */
const SERVER_GENERATED_ITEM_COLUMNS = ['id', 'created_at'] as const

/** Minimal logger surface, so callers can pass their own module logger. */
type Log = { error: (message: string, ...args: unknown[]) => void }

export type ApplyRecurringScheduleUpdateResult =
  | { ok: true }
  /**
   * Nothing was written at all: either the pre-write header read (ownership
   * proof + rollback snapshot) failed, or the header update itself did.
   */
  | { ok: false; stage: 'header'; error: PostgrestError }
  | {
      ok: false
      /** one_off_changed: other one-off lines waited than the edit was made from. */
      stage: 'items_delete' | 'items_insert' | 'one_off_changed'
      error: PostgrestError
      /** Whether the pre-delete item rows are back (or never went away). */
      itemsRestored: boolean
      /** Whether the header fields are back at their pre-edit values. */
      headerRestored: boolean
    }

export async function applyRecurringScheduleUpdate(
  supabase: SupabaseClient,
  opts: {
    scheduleId: string
    companyId: string
    /** Header columns to write. Empty object = no header write at all. */
    fields: Record<string, unknown>
    /** Provided = replace all items; omitted = keep the existing ones. */
    items?: RecurringScheduleItemInput[]
    /**
     * Provided = the one-off lines waiting for the next invoice ([] = none) in
     * place of the waiting rows named in `replaces`; omitted = keep them.
     * `billed` names the rows an invoice had billed when the caller read them.
     */
    oneOff?: { items: RecurringScheduleItemInput[]; replaces: string[]; billed: string[] }
    log?: Log
  },
): Promise<ApplyRecurringScheduleUpdateResult> {
  const { scheduleId, companyId, fields, items, oneOff, log = moduleLog } = opts
  const hasFields = Object.keys(fields).length > 0
  const replacesLines = items !== undefined || oneOff !== undefined
  if (!hasFields && !replacesLines) return { ok: true }

  // Read the header row up front whenever the items are replaced. It does two
  // jobs at once:
  //   - it is the only proof that the schedule belongs to `companyId` before
  //     the schedule_id-scoped item DELETE/INSERT below, and
  //   - it is the snapshot a later item failure rolls the header fields back
  //     to on a combined edit.
  // A header-only edit needs neither (its single UPDATE is company-scoped and
  // nothing after it can fail), so that path keeps its one round trip.
  let headerSnapshot: Record<string, unknown> | null = null
  if (replacesLines) {
    // select('*') on purpose: the restore must be able to put back every
    // column named in `fields`, including ones added to the update schema after
    // this function was written, so an explicit list here would silently fail
    // to restore new fields.
    const { data, error } = await supabase
      .from('recurring_invoice_schedules')
      .select('*')
      .eq('id', scheduleId)
      .eq('company_id', companyId)
      .maybeSingle()

    // No row read means no ownership proof and no rollback source. Writing the
    // header anyway would be committing a change we already know we could
    // never undo, which is exactly the half-applied state this function
    // exists to prevent: stop before touching anything.
    if (error || !data) {
      log.error(
        'recurring schedule header snapshot unavailable: nothing was written',
        error ?? undefined,
        { scheduleId, companyId, fields: Object.keys(fields) },
      )
      return {
        ok: false,
        stage: 'header',
        error: error ?? asPostgrestError('Recurring schedule not found for this company', 'PGRST116'),
      }
    }
    headerSnapshot = data as Record<string, unknown>
  }

  let headerStamp: string | null = null
  if (hasFields) {
    const { data: updated, error: updateError } = await supabase
      .from('recurring_invoice_schedules')
      .update(fields)
      .eq('id', scheduleId)
      .eq('company_id', companyId)
      .select('updated_at')
      .maybeSingle()

    if (updateError) return { ok: false, stage: 'header', error: updateError }
    // Used to guard the rollback below. Null (no representation returned, or a
    // mock) deliberately falls back to an unguarded restore: putting the user's
    // own prior values back matters more than the race window.
    headerStamp = (updated as { updated_at?: string } | null)?.updated_at ?? null
  }

  if (!replacesLines) return { ok: true }

  // The rows this edit replaces, by the sets it names. A one-off line an
  // invoice has billed is not among the ones waiting, so no edit removes it:
  // it waits again if that invoice is removed as a draft.
  const removeLines = (marked: boolean) => {
    let removal = supabase.from('recurring_invoice_schedule_items').delete().eq('schedule_id', scheduleId)
    if (marked) removal = removal.is('one_off_invoice_id', null)
    if (marked && !(items && oneOff)) removal = removal.eq('one_off', !items)
    return removal.select('*')
  }
  let removal = await removeLines(true)
  // Until migration 20261211010217 has run there is no such column (42703),
  // and every line is a template line.
  if (removal.error?.code === '42703' && items && !oneOff) removal = await removeLines(false)
  const { error: deleteError } = removal
  const removedRows = (removal.data ?? []) as Array<Record<string, unknown>>

  if (deleteError) {
    // Refused by the database (a SQLSTATE), nothing was removed and the items
    // are intact. Any other answer (a reset connection) may hide a DELETE that
    // landed. The header write has to be undone either way.
    const headerRestored = await restoreHeaderFields(supabase, {
      scheduleId,
      companyId,
      fields,
      snapshot: headerSnapshot,
      headerStamp,
      log,
    })
    return {
      ok: false,
      stage: 'items_delete',
      error: deleteError,
      itemsRestored: /^[0-9A-Z]{5}$/.test(deleteError.code ?? ''),
      headerRestored,
    }
  }

  // Both sets in one INSERT name one_off on every row: a column only some
  // rows name is written as NULL on the others. The ids are made here, so
  // that the rows can be taken back.
  const itemRows = [
    ...(items ?? []).map((item, idx) => ({
      ...toRecurringScheduleItemRow(scheduleId, item, idx),
      ...(oneOff ? { one_off: false } : {}),
    })),
    ...(oneOff?.items ?? []).map((item, idx) => ({ ...toRecurringScheduleItemRow(scheduleId, item, idx), one_off: true })),
  ].map((row) => ({ ...row, id: crypto.randomUUID() }))
  const newIds = itemRows.map((row) => row.id)

  const removedOneOffIds = removedRows.filter((row) => row.one_off).map((row) => String(row.id))
  const oneOffChanged =
    oneOff !== undefined &&
    (removedOneOffIds.length !== oneOff.replaces.length || removedOneOffIds.some((id) => !oneOff.replaces.includes(id)))

  const changedFailure = {
    stage: 'one_off_changed' as const,
    error: asPostgrestError('The one-off lines changed while the edit was saved', 'RECURRING_ONE_OFF_LINES_CHANGED'),
  }
  let failure: { stage: 'one_off_changed' | 'items_insert'; error: PostgrestError } | null = null
  let itemsRestored = true
  if (oneOffChanged) {
    failure = changedFailure
  } else if (itemRows.length > 0) {
    const { error } = await insertRecurringScheduleItems(supabase, itemRows)
    if (error) {
      failure = { stage: 'items_insert', error }
    } else if (oneOff && oneOff.items.length > 0) {
      // Two edits that both found no line waiting removed nothing, so only the
      // lines they each inserted can tell: the last of them sees the other's,
      // waiting or billed by a run in between.
      const { data: stored, error: readError } = await supabase
        .from('recurring_invoice_schedule_items')
        .select('id, one_off_invoice_id')
        .eq('schedule_id', scheduleId)
        .eq('one_off', true)
      const expected = (row: { id: string; one_off_invoice_id: string | null }) =>
        newIds.includes(row.id) || (row.one_off_invoice_id !== null && oneOff.billed.includes(row.id))
      if (readError) failure = { stage: 'items_insert', error: readError }
      else if (!(stored ?? []).every(expected)) failure = changedFailure
    }
    if (failure) {
      // An INSERT that answered an error may have landed (a lost connection),
      // and the previous lines beside it would bill both.
      const { error: takeBackError } = await supabase
        .from('recurring_invoice_schedule_items')
        .delete()
        .eq('schedule_id', scheduleId)
        .in('id', newIds)
      if (takeBackError) itemsRestored = false
    }
  }

  if (failure) {
    // Best-effort restore of the previous lines so the schedule stays valid for
    // the cron. A failed restore is reported, never swallowed.
    if (removedRows.length > 0) {
      const restoreRows = removedRows.map((row) => {
        const copy: Record<string, unknown> = { ...row }
        for (const column of SERVER_GENERATED_ITEM_COLUMNS) delete copy[column]
        copy.schedule_id = scheduleId
        return copy
      })
      const { error: restoreError } = await supabase
        .from('recurring_invoice_schedule_items')
        .insert(restoreRows)
      if (restoreError) {
        itemsRestored = false
        // The rows are gone from the table and the reinsert was rejected, so
        // this log line is the only remaining copy: it is logged deliberately
        // so support can rebuild the schedule by hand. It is customer content
        // (line descriptions and prices), which is why it appears on this
        // branch only, never on a successful edit. lib/logger.ts redacts known
        // PII keys before the record leaves the process.
        log.error(
          'recurring schedule items restore failed: schedule may be left with no items',
          restoreError,
          { scheduleId, companyId, previousItems: restoreRows },
        )
      }
    }

    const headerRestored = await restoreHeaderFields(supabase, {
      scheduleId,
      companyId,
      fields,
      snapshot: headerSnapshot,
      headerStamp,
      log,
    })

    return {
      ok: false,
      ...failure,
      itemsRestored,
      headerRestored,
    }
  }

  return { ok: true }
}

/**
 * Build the PostgrestError shape callers already handle for a failure that did
 * not come from PostgREST itself (a missing row, or lines that changed).
 */
function asPostgrestError(message: string, code: string): PostgrestError {
  return { name: 'PostgrestError', message, details: '', hint: '', code } as PostgrestError
}

/**
 * Put the header columns named in `fields` back at their snapshot values.
 * Returns whether the schedule's header is known to be in its pre-edit state.
 */
async function restoreHeaderFields(
  supabase: SupabaseClient,
  opts: {
    scheduleId: string
    companyId: string
    fields: Record<string, unknown>
    snapshot: Record<string, unknown> | null
    headerStamp: string | null
    log: Log
  },
): Promise<boolean> {
  const { scheduleId, companyId, fields, snapshot, headerStamp, log } = opts
  const keys = Object.keys(fields)
  if (keys.length === 0) return true // No header write happened.

  // Defensive only: a restore is reached exclusively after the pre-write read
  // succeeded, which aborts the whole update when the row is missing. The
  // branch stays so a future path that skips that read fails loudly instead of
  // silently reporting a rollback it never performed.
  if (!snapshot) {
    log.error(
      'recurring schedule header snapshot missing: the field update cannot be rolled back',
      undefined,
      { scheduleId, companyId, fields },
    )
    return false
  }

  const restoreRow: Record<string, unknown> = {}
  for (const key of keys) {
    if (key in snapshot) restoreRow[key] = snapshot[key]
  }
  if (Object.keys(restoreRow).length !== keys.length) {
    // A partial restore could null out a column that was never read back, so
    // report the half-saved state instead of writing a guess.
    log.error(
      'recurring schedule header snapshot incomplete: fields may be left half-saved',
      undefined,
      { scheduleId, companyId, fields, snapshotKeys: Object.keys(snapshot) },
    )
    return false
  }

  // Guard the rollback on the stamp our own update produced. The table has an
  // updated_at trigger (migration 20260518150000,
  // recurring_invoice_schedules_updated_at), so a non-matching stamp means a
  // concurrent writer (the hourly cron, a second edit) landed in between; its
  // value must win rather than be clobbered from a stale snapshot. That is the
  // exact failure documented as audit finding C2 in
  // lib/invoices/voucher-matching.ts.
  let query = supabase
    .from('recurring_invoice_schedules')
    .update(restoreRow)
    .eq('id', scheduleId)
    .eq('company_id', companyId)
  if (headerStamp) query = query.eq('updated_at', headerStamp)
  const { data, error } = await query.select('id')

  if (error || !data || (data as unknown[]).length === 0) {
    log.error(
      'recurring schedule header rollback did not apply: fields may be left half-saved',
      error ?? undefined,
      { scheduleId, companyId, restoreRow, headerStamp },
    )
    return false
  }
  return true
}
