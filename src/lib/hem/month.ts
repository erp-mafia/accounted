/**
 * Hem's month (app/(dashboard)/hem-blocks.tsx): what is booked in it, who
 * prepared that, and which bank rows are left. The month shown is the running
 * one once it holds a verifikat, and until then the one before: in the first
 * days of a month that is the month the work is about.
 *
 * The verifikat are those the verifikat list shows for the same days (its
 * default view, where a corrected verifikat counts once), so the figure and
 * the list it leads to agree.
 *
 * Who prepared a verifikat is not who committed it. A proposal a person
 * approves is committed by that person, and only the decision receipt
 * (suggestion_log) names the proposal behind it, with the agent that made it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { applyCorrectionFold, CORRECTION_FOLD_JOINS } from '@/lib/bookkeeping/correction-fold'
import { AGENT_ACTOR_TYPES, voucherActorKind, type VoucherActorColumns } from '@/lib/bookkeeping/voucher-actor'
import { voucherDisplayAmount, type VoucherAmountLine } from '@/lib/bookkeeping/voucher-display-amount'
import { addMonthsIso, previousMonthEndIso } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { countUnbookedBankTransactions } from '@/lib/transactions/unbooked'

/**
 * The verifikat read to say who prepared them. A month that holds more says
 * its number and leaves the shares out: a part is never shown as the whole.
 */
export const MONTH_READ_MAX = 500

/** The newest verifikat listed beside the figure. */
const LATEST = 5

/** Who prepared a verifikat; 'automatic' is a rule or the app itself. */
export type MonthPreparer = 'agent' | 'person' | 'automatic' | 'imported'

/** An agent as its row names it, for lib/attribution/format-actor.ts to put in words. */
export interface MonthAgent {
  actorType: string
  actorLabel: string | null
}

export interface HemMonthDays {
  /** First day, YYYY-MM-DD. */
  from: string
  /** Last day. */
  to: string
}

export interface HemMonthRow {
  id: string
  date: string
  text: string
  amount: number
  voucher_series: string | null
  voucher_number: number | null
  by: MonthPreparer
  /** The agent that prepared it, or null. */
  agent: MonthAgent | null
}

export interface HemMonth extends HemMonthDays {
  /** The verifikat in the month. */
  booked: number
  /** Who prepared them, or null when the month holds more than MONTH_READ_MAX. */
  prepared: Record<MonthPreparer, number> | null
  /** Every agent that prepared one, each once. */
  agents: MonthAgent[]
  latest: HemMonthRow[]
  /** Bank rows dated in the month that are still to be booked. */
  left: number
  /** The bank has rows in the month: without any, none left says nothing. */
  hasBankRows: boolean
  /** The month before the running one, while bank rows are left in it. */
  before: (HemMonthDays & { left: number }) | null
}

interface EntryRow extends VoucherActorColumns {
  id: string
  entry_date: string
  description: string | null
  voucher_series: string | null
  voucher_number: number | null
  committed_actor_label: string | null
}

/** The month a day lies in, and the one before it. */
export function hemMonths(today: string): { running: HemMonthDays; before: HemMonthDays } {
  const from = `${today.slice(0, 7)}-01`
  const beforeTo = previousMonthEndIso(from)
  return {
    running: { from, to: previousMonthEndIso(addMonthsIso(from, 1)) },
    before: { from: `${beforeTo.slice(0, 7)}-01`, to: beforeTo },
  }
}

/** The month's verifikat, newest first, and how many there are. */
async function readEntries(supabase: SupabaseClient, companyId: string, { from, to }: HemMonthDays): Promise<{ rows: EntryRow[]; count: number }> {
  const inMonth = supabase
    .from('journal_entries')
    .select(
      `id, entry_date, description, voucher_series, voucher_number, status, source_type, commit_method, committed_actor_type, committed_actor_label${CORRECTION_FOLD_JOINS}`,
      { count: 'exact' },
    )
    .eq('company_id', companyId)
    .in('status', ['posted', 'reversed'])
    .gte('entry_date', from)
    .lte('entry_date', to)
  const { data, error, count } = await applyCorrectionFold(inMonth, companyId)
    .order('entry_date', { ascending: false })
    .order('voucher_series', { ascending: false })
    .order('voucher_number', { ascending: false })
    .order('id', { ascending: false })
    .limit(MONTH_READ_MAX)
  if (error) throw dbError(error, 'the verifikat of the month could not be read')
  const rows = (data ?? []) as unknown as EntryRow[]
  return { rows, count: count ?? rows.length }
}

/** The agent behind the proposal each verifikat was booked from, for those that had one. */
async function readProposers(supabase: SupabaseClient, companyId: string, entryIds: readonly string[]): Promise<Map<string, MonthAgent>> {
  const receipts = await readInSlices<{ entry_id: string; pending_operation_id: string }>(entryIds, (ids) =>
    supabase
      .from('suggestion_log')
      .select('entry_id:final->>journal_entry_id, pending_operation_id')
      .eq('company_id', companyId)
      .not('pending_operation_id', 'is', null)
      .in('final->>journal_entry_id', ids),
  )
  if (receipts.error) throw dbError(receipts.error, 'the decision receipts of the month could not be read')
  const operations = await readInSlices<{ id: string; actor_type: string; actor_label: string | null }>(
    [...new Set(receipts.data.map((receipt) => receipt.pending_operation_id))],
    (ids) =>
      supabase
        .from('pending_operations')
        .select('id, actor_type, actor_label')
        .eq('company_id', companyId)
        .in('actor_type', [...AGENT_ACTOR_TYPES])
        .in('id', ids),
  )
  if (operations.error) throw dbError(operations.error, 'the proposals behind the month could not be read')
  const agents = new Map(operations.data.map((op) => [op.id, { actorType: op.actor_type, actorLabel: op.actor_label }]))
  const proposers = new Map<string, MonthAgent>()
  for (const receipt of receipts.data) {
    const agent = agents.get(receipt.pending_operation_id)
    if (agent) proposers.set(receipt.entry_id, agent)
  }
  return proposers
}

/** Who prepared a verifikat: the agent that proposed it, else whoever booked it. */
export function monthPreparer(entry: VoucherActorColumns & { committed_actor_label: string | null }, proposer: MonthAgent | undefined): { by: MonthPreparer; agent: MonthAgent | null } {
  const kind = voucherActorKind(entry)
  if (kind === 'import') return { by: 'imported', agent: null }
  if (proposer) return { by: 'agent', agent: proposer }
  if (kind === 'agent') return { by: 'agent', agent: { actorType: entry.committed_actor_type ?? 'api_key', actorLabel: entry.committed_actor_label } }
  return { by: kind === 'rule' || kind === 'system' ? 'automatic' : 'person', agent: null }
}

/** The amount each verifikat shows in the verifikat list (voucherDisplayAmount). */
async function readAmounts(supabase: SupabaseClient, companyId: string, rows: readonly EntryRow[]): Promise<Map<string, number>> {
  if (rows.length === 0) return new Map()
  const [lines, accounts] = await Promise.all([
    supabase
      .from('journal_entry_lines')
      .select('journal_entry_id, account_number, debit_amount, credit_amount')
      .in('journal_entry_id', rows.map((row) => row.id)),
    supabase.from('cash_accounts').select('ledger_account').eq('company_id', companyId),
  ])
  if (lines.error) throw dbError(lines.error, 'the lines of the newest verifikat could not be read')
  if (accounts.error) throw dbError(accounts.error, 'the cash accounts could not be read')
  const byEntry = new Map<string, VoucherAmountLine[]>()
  for (const line of (lines.data ?? []) as Array<VoucherAmountLine & { journal_entry_id: string }>) {
    byEntry.set(line.journal_entry_id, [...(byEntry.get(line.journal_entry_id) ?? []), line])
  }
  const moneyAccounts = new Set(((accounts.data ?? []) as Array<{ ledger_account: string | null }>).flatMap(({ ledger_account }) => ledger_account ?? []))
  return new Map(rows.map((row) => [row.id, voucherDisplayAmount({ source_type: row.source_type, lines: byEntry.get(row.id) ?? [] }, moneyAccounts).amount]))
}

async function hasBankRows(supabase: SupabaseClient, companyId: string, { from, to }: HemMonthDays): Promise<boolean> {
  const { data, error } = await supabase.from('transactions').select('id').eq('company_id', companyId).gte('date', from).lte('date', to).limit(1)
  if (error) throw dbError(error, 'the bank rows of the month could not be read')
  return (data ?? []).length > 0
}

const leftIn = async (supabase: SupabaseClient, companyId: string, { from, to }: HemMonthDays): Promise<number> =>
  (await countUnbookedBankTransactions(supabase, companyId, { fromDate: from, toDate: to })).total

/** Throws on a failed read: the block says so instead of a smaller number. */
export async function readHemMonth(supabase: SupabaseClient, companyId: string, today: string): Promise<HemMonth> {
  const { running, before } = hemMonths(today)
  const [inRunning, leftBefore] = await Promise.all([readEntries(supabase, companyId, running), leftIn(supabase, companyId, before)])
  const inBefore = inRunning.count === 0 ? await readEntries(supabase, companyId, before) : null
  // A month before with nothing booked either says nothing the running one does not.
  const shown = inBefore && inBefore.count > 0 ? before : running
  const { rows, count } = shown === before && inBefore ? inBefore : inRunning

  const whole = rows.length === count
  const newest = rows.slice(0, LATEST)
  const [proposers, amounts, left, bankRows] = await Promise.all([
    readProposers(supabase, companyId, (whole ? rows : newest).map((row) => row.id)),
    readAmounts(supabase, companyId, newest),
    shown === before ? leftBefore : leftIn(supabase, companyId, running),
    hasBankRows(supabase, companyId, shown),
  ])

  const prepared: Record<MonthPreparer, number> = { agent: 0, person: 0, automatic: 0, imported: 0 }
  const agents = new Map<string, MonthAgent>()
  if (whole) {
    for (const row of rows) {
      const { by, agent } = monthPreparer(row, proposers.get(row.id))
      prepared[by] += 1
      if (agent) agents.set(`${agent.actorType}:${agent.actorLabel ?? ''}`, agent)
    }
  }
  return {
    ...shown,
    booked: count,
    prepared: whole ? prepared : null,
    agents: [...agents.values()],
    latest: newest.map((row) => ({
      id: row.id,
      date: row.entry_date,
      text: row.description ?? '',
      amount: amounts.get(row.id) ?? 0,
      voucher_series: row.voucher_series,
      voucher_number: row.voucher_number,
      ...monthPreparer(row, proposers.get(row.id)),
    })),
    left,
    hasBankRows: bankRows,
    before: shown === running && leftBefore > 0 ? { ...before, left: leftBefore } : null,
  }
}
