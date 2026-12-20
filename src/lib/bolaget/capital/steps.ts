/**
 * A step of a capital event and its verifikat: a dividend's decision or
 * payout, a kapitaländring's payment or registration, an aktieägartillskott.
 *
 * A step is claimed on its row, its verifikat is drafted and named there, in
 * the state the row has when the step is done, and only then posted. So a step
 * that stopped halfway never hides a posted verifikat: one that names none, or
 * a draft, has posted nothing, whichever answer was lost on the way. It is
 * taken back only then: the claim and its draft's name go in one write, which
 * the row's guard trigger refuses unless that draft is cancelled for good.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { postingPort } from '@/lib/posting/port'
import { postedDespiteCommitError } from '@/lib/posting/commit-recovery'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { draftCapitalEntry, type PostCapitalEntryArgs } from './postings'

/** Minutes after which nobody can still be working on a claimed step: above the longest a request may run. */
const STEP_SETTLES_MINUTES = 15

export type Refusal = Extract<OperationOutcome<never>, { ok: false }>

/** The answer to an update that selects the rows it wrote. */
type RowWrite = { data: unknown; error: { message: string } | null }

/** Whether an update found its row. */
export function wroteRow(table: string, result: RowWrite): boolean {
  if (result.error) throw new Error(`${table} update failed: ${result.error.message}`)
  return Array.isArray(result.data) && result.data.length > 0
}

/** Whether nobody can still be working on a step whose row was written last then. A time that cannot be read is no proof. */
function stepIsSettled(updatedAt: string): boolean {
  return Date.now() - Date.parse(updatedAt) >= STEP_SETTLES_MINUTES * 60_000
}

/**
 * A storno, an opening balance (a loss carried forward debits 2091), a
 * year-end entry and one the system books (an asset, leasing or K3 transition
 * entry): none of them is a capital event's own, pays a holder or decides a
 * dividend.
 */
export const NOT_AN_EVENT_SOURCES: readonly string[] = ['storno', 'opening_balance', 'year_end', 'system']

export interface EntryState {
  id: string
  status: string
  reversed_by_id: string | null
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
}

export async function entryStates(supabase: SupabaseClient, companyId: string, ids: readonly string[]): Promise<Map<string, EntryState>> {
  const states = new Map<string, EntryState>()
  for (const slice of chunk(ids, ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, status, reversed_by_id, voucher_series, voucher_number, entry_date')
      .eq('company_id', companyId)
      .in('id', slice)
    if (error) throw new Error(`journal_entries read failed: ${error.message}`)
    for (const e of (data ?? []) as EntryState[]) states.set(e.id, e)
  }
  return states
}

/** Of the verifikat rows name, the ones that were never posted. One that cannot be read is taken to stand. */
export async function unpostedEntries(supabase: SupabaseClient, companyId: string, ids: ReadonlyArray<string | null>): Promise<Set<string>> {
  const states = await entryStates(supabase, companyId, [...new Set(ids.filter((id): id is string => Boolean(id)))])
  return new Set([...states.values()].filter((e) => e.status === 'draft' || e.status === 'cancelled').map((e) => e.id))
}

/** Cancels a draft; a verifikat posted meanwhile is left as it is. */
function cancelDraft(ctx: OperationContext, draftId: string) {
  return ctx.supabase.from('journal_entries').update({ status: 'cancelled' }).eq('company_id', ctx.companyId).eq('id', draftId).eq('status', 'draft')
}

export interface ClaimedStep {
  /** The row's table and id, for the log. */
  table: string
  id: string
  entry: Pick<PostCapitalEntryArgs, 'entryDate' | 'description' | 'lines' | 'category'>
  /** Names the draft on the row, only while the claim still stands as it was made; selects the row. */
  name: (draftId: string) => PromiseLike<RowWrite>
  /** Moves the step back, only when it names the draft given (null: none yet); selects the row. */
  takeBack: (draftId: string | null) => PromiseLike<RowWrite>
}

/**
 * Posts the verifikat of a step this call has claimed: drafted, named on the
 * row, then posted. Null when the claim is somebody else's by now, with
 * nothing posted. When the engine refuses, the step is taken back and the
 * refusal thrown. An error to the posting is no refusal when the verifikat
 * stands: its answer was lost.
 */
export async function postStep(ctx: OperationContext, step: ClaimedStep): Promise<{ id: string } | null> {
  const where = { companyId: ctx.companyId, table: step.table, rowId: step.id }
  /** Takes the claim back; false only when it is sure that no row stood as asked. */
  const undo = async (draftId: string | null, named: boolean): Promise<boolean> => {
    const cancelled = draftId === null ? null : await cancelDraft(ctx, draftId)
    const back = await step.takeBack(named ? draftId : null)
    const error = cancelled?.error ?? back.error
    if (error) ctx.log.error('[bolaget] the claim of a capital step was not released', new Error(error.message), where)
    return back.error !== null || wroteRow(step.table, back)
  }
  let draft: { id: string }
  try {
    draft = await draftCapitalEntry({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, ...step.entry, pendingOperationId: ctx.pendingOperationId ?? null })
  } catch (error) {
    await undo(null, false)
    throw error
  }
  const named = await step.name(draft.id)
  if (named.error) {
    // The name may be written all the same: taken back by the name first. Only when the row did not have it is the
    // claim still one without a name; taken back already, a claim without a name is somebody else's.
    if (!(await undo(draft.id, true))) await undo(null, false)
    throw new Error(`${step.table} update failed: ${named.error.message}`)
  }
  if (!wroteRow(step.table, named)) {
    const { error } = await cancelDraft(ctx, draft.id)
    if (error) ctx.log.error('[bolaget] the draft of a capital step was not cancelled', new Error(error.message), { ...where, entryId: draft.id })
    return null
  }
  try {
    return await postNamedDraft(ctx, draft.id, { table: step.table, rowId: step.id })
  } catch (error) {
    await undo(draft.id, true)
    throw error
  }
}

/**
 * Posts a draft that a row names as its verifikat. Posted once, whoever posts
 * it first: an error to the posting is no refusal when the verifikat stands,
 * its answer was lost or another call posted it meanwhile.
 */
export async function postNamedDraft(ctx: OperationContext, draftId: string, row: { table: string; rowId: string }): Promise<{ id: string }> {
  try {
    return await postingPort.commitJournalEntry({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, entryId: draftId })
  } catch (error) {
    const posted = await postedDespiteCommitError(ctx.supabase, draftId)
    if (!posted) throw error
    ctx.log.warn('[bolaget] the posting answered an error but the verifikat stands', { companyId: ctx.companyId, ...row, entryId: draftId })
    return posted
  }
}

/** Whether a draft lies in a locked or closed year, where the database lets nobody cancel it (enforce_period_lock). */
async function isDraftInLockedYear(ctx: OperationContext, draftId: string): Promise<boolean> {
  const { data, error } = await ctx.supabase
    .from('journal_entries')
    .select('status, fiscal_periods!journal_entries_fiscal_period_id_fkey(is_closed, locked_at)')
    .eq('company_id', ctx.companyId)
    .eq('id', draftId)
    .maybeSingle()
  if (error) throw new Error(`journal_entries read failed: ${error.message}`)
  const draft = data as { status: string; fiscal_periods: { is_closed: boolean | null; locked_at: string | null } | null } | null
  return draft?.status === 'draft' && (draft.fiscal_periods?.is_closed === true || !!draft.fiscal_periods?.locked_at)
}

export interface UnpostedStep {
  table: string
  id: string
  /** The draft the row names; null when the claim names none. */
  draftId: string | null
  /** The row's updated_at as it was read. */
  updatedAt: string
  /** Posted verifikat that may be the step's own, though the row does not name them (unnamedVouchers). */
  vouchers: () => Promise<string[]>
  /** Moves the step back as ClaimedStep.takeBack does, only while the row is as it was read: a claim made since is somebody else's. */
  takeBack: () => PromiseLike<RowWrite>
}

/** Why an unposted step was not taken back: still under way, maybe in the ledger already, its draft in a locked year, or somebody else's by now. */
export type StepHeld = { held: 'in_progress' | 'period_locked' | 'lost' } | { held: 'vouchers'; vouchers: string[] }

/**
 * Takes back a step that never got its verifikat, or says why not. Null when
 * it is taken back; a dry run answers the same and writes nothing.
 */
export async function releaseUnpostedStep(ctx: OperationContext, step: UnpostedStep, dryRun: boolean): Promise<StepHeld | null> {
  if (!stepIsSettled(step.updatedAt)) return { held: 'in_progress' }
  const vouchers = await step.vouchers()
  if (vouchers.length > 0) return { held: 'vouchers', vouchers }
  if (step.draftId !== null && (await isDraftInLockedYear(ctx, step.draftId))) return { held: 'period_locked' }
  if (dryRun) return null
  if (step.draftId !== null) {
    const { error } = await cancelDraft(ctx, step.draftId)
    if (error) throw new Error(`journal_entries update failed: ${error.message}`)
  }
  if (!wroteRow(step.table, await step.takeBack())) return { held: 'lost' }
  ctx.log.warn('[bolaget] a capital step without a verifikat was taken back', { companyId: ctx.companyId, table: step.table, rowId: step.id, entryId: step.draftId })
  return null
}

/**
 * Posted verifikat that may be a step's own although no row names them, by
 * their voucher and date. Until the verifikat was named before it was posted,
 * one could be left behind like that.
 */
export async function unnamedVouchers(
  ctx: OperationContext,
  look: {
    account: string
    side: 'debit' | 'credit'
    /** Recorded since then. */
    since?: string
    /** Booked on that day. */
    on?: string
    isLike: (voucher: { description: string | null; amount: number }) => boolean
    /** The verifikat that rows of the same kind name already. */
    named: () => Promise<ReadonlySet<string>>
  },
): Promise<string[]> {
  type Line = {
    journal_entry_id: string
    debit_amount: number | string
    credit_amount: number | string
    journal_entries: Pick<EntryState, 'voucher_series' | 'voucher_number' | 'entry_date'> & { description: string | null }
  }
  const column = look.side === 'debit' ? 'debit_amount' : 'credit_amount'
  const lines = await fetchEntryLines<Line>({
    supabase: ctx.supabase,
    entryColumns: 'id, voucher_series, voucher_number, entry_date, description',
    lineColumns: 'journal_entry_id, debit_amount, credit_amount',
    filterEntries: (q) => {
      const posted = q.eq('company_id', ctx.companyId).eq('status', 'posted').not('source_type', 'in', `(${NOT_AN_EVENT_SOURCES.join(',')})`)
      const since = look.since === undefined ? posted : posted.gte('created_at', look.since)
      return look.on === undefined ? since : since.eq('entry_date', look.on)
    },
    filterLines: (q) => q.eq('account_number', look.account).gt(column, 0),
  })
  const like = lines.filter((l) => look.isLike({ description: l.journal_entries.description, amount: Number(l[column]) }))
  if (like.length === 0) return []
  const named = await look.named()
  return [...new Set(like.filter((l) => !named.has(l.journal_entry_id)).map((l) => `${formatVoucher(l.journal_entries)} (${l.journal_entries.entry_date})`))]
}

/** What a step is called in a refusal: a kapitaländring's and a tillskott's share their texts. */
export interface StepName {
  sv: string
  en: string
}

/** The refusal when a step seems to be in the ledger already, in verifikat no row names. */
export const stepInLedger = (what: StepName, vouchers: string[]): Refusal => ({
  ok: false,
  code: 'CAPITAL_VOUCHER_UNLINKED',
  details: { vouchers },
  messageSv: `${what.sv} ser ut att redan finnas i bokföringen, i ${vouchers.join(', ')}, men utan koppling hit. Inget bokförs en gång till. Kontrollera verifikatet, återför det under Verifikationer och bokför sedan här igen.`,
  messageEn: `${what.en} seems to be in the ledger already, in ${vouchers.join(', ')}, but with no link to it here. Nothing is booked a second time. Check the voucher, reverse it under Vouchers and then book it here again.`,
})

/** The refusal for a kapitaländring's or a tillskott's step that was not taken back. */
export function stepRefusal(what: StepName, why: StepHeld): Refusal {
  if (why.held === 'vouchers') return stepInLedger(what, why.vouchers)
  return { ok: false, code: why.held === 'period_locked' ? 'CAPITAL_STEP_PERIOD_LOCKED' : 'CAPITAL_STEP_IN_PROGRESS' }
}
