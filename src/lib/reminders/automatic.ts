import type { SupabaseClient } from '@supabase/supabase-js'
import { REMINDER_BATCH_ITEM_KIND, REMINDER_BATCH_TYPE } from './batch'
import { REMINDER_LEVELS, type ReminderLevel } from './policy'

/**
 * Automatic reminders (accounted#104, phase 4), in three steps:
 *
 *   off    every reminder waits in Att göra for a person.
 *   first  the first, friendly reminder goes out by itself; the second and
 *          the final one wait for a person. Chosen when reminders are turned
 *          on (preselected there) and later in the same sheet.
 *   all    every level goes out by itself. Offered once the last
 *          CLEAN_BATCHES_FOR_AUTOMATIC batches since reminders went on were
 *          approved without changes (cleanBatchStreak).
 *
 * Whatever the step, only a reminder whose bank check passed, for an invoice
 * issued and delivered from Accounted, goes out by itself; anything else (a
 * bank not synced in 24 hours or none connected, an imported invoice) waits
 * for a person. Turned off in the same places, and whenever reminders are
 * turned off (guard_reminders_automatic).
 */

export const AUTOMATIC_REMINDER_SCOPES = ['off', 'first', 'all'] as const
export type AutomaticReminderScope = (typeof AUTOMATIC_REMINDER_SCOPES)[number]

/** company_settings.reminders_automatic_max_level per step that is on. */
const MAX_LEVEL: Record<Exclude<AutomaticReminderScope, 'off'>, ReminderLevel> = { first: 1, all: REMINDER_LEVELS[2] }

export interface AutomaticReminderColumns {
  reminders_automatic_at?: string | null
  reminders_automatic_max_level?: number | null
}

/** The step a company's settings row is on. Without a level the mode means every level, as before the column. */
export function automaticReminderScope(row: AutomaticReminderColumns | null | undefined): AutomaticReminderScope {
  if (!row?.reminders_automatic_at) return 'off'
  return row.reminders_automatic_max_level === MAX_LEVEL.first ? 'first' : 'all'
}

/** Whether a reminder of this level may go out without a person. */
export function levelSendsAutomatically(scope: AutomaticReminderScope, level: ReminderLevel): boolean {
  return scope !== 'off' && level <= MAX_LEVEL[scope]
}

/** Approved batches in a row, without changes, before sending every level automatically is offered (decided 2026-10-26). */
export const CLEAN_BATCHES_FOR_AUTOMATIC = 3

export interface AutomaticReminderState {
  scope: AutomaticReminderScope
  /** When the step was chosen; null while off. */
  since: string | null
  /** The last CLEAN_BATCHES_FOR_AUTOMATIC batches were approved without changes. */
  eligible: boolean
  /** Clean batches in a row, newest first, up to CLEAN_BATCHES_FOR_AUTOMATIC. */
  cleanStreak: number
}

/**
 * The next step a company may be offered: every level once the batches were
 * clean, else the first reminder while nothing goes by itself. Null when it
 * is on the last step, or on the first and not yet eligible for the next.
 */
export function automaticReminderOffer(state: Pick<AutomaticReminderState, 'scope' | 'eligible'>): 'first' | 'all' | null {
  if (state.scope === 'all') return null
  if (state.eligible) return 'all'
  return state.scope === 'off' ? 'first' : null
}

type Db = Pick<SupabaseClient, 'from'>

/**
 * Decided batches read when counting the streak. More than the streak: a
 * batch that only listed invoices (nothing staged to send) is passed over.
 */
const STREAK_LOOKBACK = CLEAN_BATCHES_FOR_AUTOMATIC * 5

interface DecidedBatch {
  id: string
  status: string
  /** preview_data.item_count: the reminders staged to send. */
  item_count: unknown
  /** result_data.sent_count and .skipped, written by the commit (batch-commit.ts). */
  sent_count: unknown
  skipped: unknown
}

/**
 * How many of the company's latest decided reminder batches in a row were
 * approved without changes, counting only batches staged since reminders
 * were last turned on (company_settings.reminders_enabled_at). Clean:
 * committed, at least one reminder sent, nothing taken out, and nothing
 * found changed at the send (batch_skip_changed). A rejected batch, or one
 * that sent nothing, ends the streak. A batch that only listed invoices
 * counts neither way.
 */
export async function cleanBatchStreak(db: Db, companyId: string): Promise<number> {
  const { data: settings, error: settingsError } = await db
    .from('company_settings')
    .select('reminders_enabled_at')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) throw new Error(`company_settings lookup failed: ${settingsError.message}`)
  const enabledAt = (settings as { reminders_enabled_at?: string | null } | null)?.reminders_enabled_at ?? null
  // Reminders off: no streak, and turning them on again starts a new one.
  if (!enabledAt) return 0

  const { data: batches, error } = await db
    .from('pending_operations')
    .select('id, status, item_count:preview_data->item_count, sent_count:result_data->sent_count, skipped:result_data->skipped')
    .eq('company_id', companyId)
    .eq('operation_type', REMINDER_BATCH_TYPE)
    .in('status', ['committed', 'rejected'])
    .gt('created_at', enabledAt)
    .order('created_at', { ascending: false })
    .limit(STREAK_LOOKBACK)
  if (error) throw new Error(`reminder batch lookup failed: ${error.message}`)
  const committed: string[] = []
  for (const batch of (batches ?? []) as DecidedBatch[]) {
    if (batch.item_count === 0) continue
    const sent = typeof batch.sent_count === 'number' ? batch.sent_count : 0
    const changed = Array.isArray(batch.skipped) && batch.skipped.some((s) => (s as { reason?: unknown } | null)?.reason === 'changed')
    if (batch.status !== 'committed' || sent < 1 || changed) break
    committed.push(batch.id)
    if (committed.length === CLEAN_BATCHES_FOR_AUTOMATIC) break
  }
  if (committed.length === 0) return 0

  const { data: removals, error: removalsError } = await db
    .from('collection_batch_removals')
    .select('pending_operation_id')
    .eq('company_id', companyId)
    .eq('kind', REMINDER_BATCH_ITEM_KIND)
    .in('pending_operation_id', committed)
  if (removalsError) throw new Error(`collection_batch_removals lookup failed: ${removalsError.message}`)
  const changed = new Set(((removals ?? []) as Array<{ pending_operation_id: string }>).map((r) => r.pending_operation_id))
  const firstChanged = committed.findIndex((id) => changed.has(id))
  return firstChanged === -1 ? committed.length : firstChanged
}

export async function loadAutomaticReminderState(db: Db, companyId: string): Promise<AutomaticReminderState> {
  const [{ data: settings, error }, streak] = await Promise.all([
    db.from('company_settings').select('reminders_automatic_at, reminders_automatic_max_level').eq('company_id', companyId).maybeSingle(),
    cleanBatchStreak(db, companyId),
  ])
  if (error) throw new Error(`company_settings lookup failed: ${error.message}`)
  const row = settings as AutomaticReminderColumns | null
  return {
    scope: automaticReminderScope(row),
    since: row?.reminders_automatic_at ?? null,
    eligible: streak >= CLEAN_BATCHES_FOR_AUTOMATIC,
    cleanStreak: streak,
  }
}

export type SetAutomaticOutcome = { ok: true; state: AutomaticReminderState } | { ok: false; code: 'REMINDERS_OFF' | 'REMINDERS_AUTOMATIC_NOT_YET' }

/**
 * Set how far automatic sending goes for a company. Either step needs
 * reminders on, and `all` the clean batches too; off always works. Writes
 * with the service role (the columns are Accounted's to set,
 * guard_reminders_automatic); the caller has checked that the person is an
 * owner or administrator.
 */
export async function setAutomaticReminders(
  serviceDb: SupabaseClient,
  input: { companyId: string; scope: AutomaticReminderScope; userId: string; now: Date },
): Promise<SetAutomaticOutcome> {
  if (input.scope !== 'off') {
    const { data, error } = await serviceDb.from('company_settings').select('send_invoice_reminders').eq('company_id', input.companyId).maybeSingle()
    if (error) throw new Error(`company_settings lookup failed: ${error.message}`)
    if ((data as { send_invoice_reminders?: boolean | null } | null)?.send_invoice_reminders !== true) return { ok: false, code: 'REMINDERS_OFF' }
    if (input.scope === 'all' && (await cleanBatchStreak(serviceDb, input.companyId)) < CLEAN_BATCHES_FOR_AUTOMATIC) return { ok: false, code: 'REMINDERS_AUTOMATIC_NOT_YET' }
  }
  const { error: updateError } = input.scope !== 'off'
    ? await serviceDb
        .from('company_settings')
        .update({
          reminders_automatic_at: input.now.toISOString(),
          reminders_automatic_by: input.userId,
          reminders_automatic_max_level: MAX_LEVEL[input.scope],
        })
        .eq('company_id', input.companyId)
    : await serviceDb
        .from('company_settings')
        .update({ reminders_automatic_at: null, reminders_automatic_by: null, reminders_automatic_max_level: null })
        .eq('company_id', input.companyId)
  if (updateError) throw new Error(`automatic reminders not saved: ${updateError.message}`)
  return { ok: true, state: await loadAutomaticReminderState(serviceDb, input.companyId) }
}
