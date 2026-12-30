/**
 * Hem's month (app/(dashboard)/hem-blocks.tsx): what is booked in it, who
 * prepared that, and how many bank rows are left to book. The month shown is
 * the running one once it holds a verifikat, and until then the one before: in
 * the first days of a month that is the month the work is about. What is left
 * is every open bank row, whatever its date: work left from an older month is
 * still work left.
 *
 * The verifikat are those the verifikat list shows for the same days (its
 * default view, where a corrected verifikat counts once), so the figure and
 * the list it leads to agree.
 *
 * Who prepared a verifikat is not who committed it. A proposal a person
 * approves is committed by that person, and only the decision receipt
 * (suggestion_log) names the proposal behind it, with who made it. A receipt
 * is also written when a proposal only ties a bank row to a verifikat that was
 * there already: that one was made after the booking, and prepared nothing.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { applyCorrectionFold, CORRECTION_FOLD_JOINS } from '@/lib/bookkeeping/correction-fold'
import { AGENT_ACTOR_TYPES, committedActorKind, voucherActorKind, type VoucherActorColumns } from '@/lib/bookkeeping/voucher-actor'
import { voucherDisplayAmount, type VoucherAmountLine } from '@/lib/bookkeeping/voucher-display-amount'
import { addMonthsIso, previousMonthEndIso } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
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

/** Who made or booked something, as its row names it, for lib/attribution/format-actor.ts to put in words. */
export interface MonthActor {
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
  agent: MonthActor | null
}

export interface HemMonth extends HemMonthDays {
  /** The verifikat in the month. */
  booked: number
  /** Who prepared them, or null when the month holds more than MONTH_READ_MAX. */
  prepared: Record<MonthPreparer, number> | null
  /** Every agent that prepared one, each once, the one that prepared most first. */
  agents: MonthActor[]
  latest: HemMonthRow[]
  /** The company's bank rows still to be booked, whatever month they are dated in. */
  left: number
  /** The bank has rows in the month: without any, none left says nothing. */
  hasBankRows: boolean
}

interface EntryRow extends VoucherActorColumns {
  id: string
  entry_date: string
  description: string | null
  voucher_series: string | null
  voucher_number: number | null
  committed_at: string | null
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
      `id, entry_date, description, voucher_series, voucher_number, status, source_type, commit_method, committed_at, committed_actor_type, committed_actor_label${CORRECTION_FOLD_JOINS}`,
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

/** Everyone but a person who can make a proposal: the agents, a scheduled run and the app itself. */
const PROPOSER_TYPES = [...AGENT_ACTOR_TYPES, 'cron', 'system']

/** Who made the proposal each verifikat was booked from, for those not booked by hand. */
async function readProposers(supabase: SupabaseClient, companyId: string, entries: readonly Pick<EntryRow, 'id' | 'committed_at'>[]): Promise<Map<string, MonthActor>> {
  // A samlingsverifikat has one receipt per bank row, so a slice can hold more than one answer does.
  const receipts = await readInSlices<{ entry_id: string; pending_operation_id: string }>(
    entries.map((entry) => entry.id),
    async (ids) => ({
      data: await fetchAllRows(({ from, to }) =>
        supabase
          .from('suggestion_log')
          .select('entry_id:final->>journal_entry_id, pending_operation_id')
          .eq('company_id', companyId)
          .not('pending_operation_id', 'is', null)
          .in('final->>journal_entry_id', ids)
          .order('id')
          .range(from, to),
      ),
      error: null,
    }),
  )
  if (receipts.error) throw dbError(receipts.error, 'the decision receipts of the month could not be read')
  const operations = await readInSlices<{ id: string; actor_type: string; actor_label: string | null; created_at: string }>(
    [...new Set(receipts.data.map((receipt) => receipt.pending_operation_id))],
    (ids) =>
      supabase
        .from('pending_operations')
        .select('id, actor_type, actor_label, created_at')
        .eq('company_id', companyId)
        .in('actor_type', PROPOSER_TYPES)
        .in('id', ids),
  )
  if (operations.error) throw dbError(operations.error, 'the proposals behind the month could not be read')
  const byId = new Map(operations.data.map((op) => [op.id, op]))
  const bookedAt = new Map(entries.map((entry) => [entry.id, entry.committed_at]))
  const proposers = new Map<string, MonthActor>()
  for (const receipt of receipts.data) {
    const op = byId.get(receipt.pending_operation_id)
    const booked = bookedAt.get(receipt.entry_id)
    // Made after the booking: it only tied something to the verifikat.
    if (!op || (booked && Date.parse(op.created_at) > Date.parse(booked))) continue
    proposers.set(receipt.entry_id, { actorType: op.actor_type, actorLabel: op.actor_label })
  }
  return proposers
}

/** Who prepared a verifikat: whoever proposed it, else whoever booked it. */
export function monthPreparer(entry: VoucherActorColumns & { committed_actor_label: string | null }, proposer: MonthActor | undefined): { by: MonthPreparer; agent: MonthActor | null } {
  const booked = voucherActorKind(entry)
  if (booked === 'import') return { by: 'imported', agent: null }
  const kind = proposer ? committedActorKind(proposer.actorType) : booked
  if (kind === 'agent') {
    return { by: 'agent', agent: proposer ?? { actorType: entry.committed_actor_type ?? 'api_key', actorLabel: entry.committed_actor_label } }
  }
  return { by: kind === 'rule' || kind === 'system' ? 'automatic' : 'person', agent: null }
}

/** The amount each verifikat shows in the verifikat list (voucherDisplayAmount). */
async function readAmounts(supabase: SupabaseClient, companyId: string, rows: readonly EntryRow[]): Promise<Map<string, number>> {
  if (rows.length === 0) return new Map()
  const ids = rows.map((row) => row.id)
  const [lines, accounts] = await Promise.all([
    fetchAllRows<VoucherAmountLine & { journal_entry_id: string }>(({ from, to }) =>
      supabase
        .from('journal_entry_lines')
        .select('journal_entry_id, account_number, debit_amount, credit_amount')
        .in('journal_entry_id', ids)
        .order('id')
        .range(from, to),
    ),
    supabase.from('cash_accounts').select('ledger_account').eq('company_id', companyId),
  ])
  if (accounts.error) throw dbError(accounts.error, 'the cash accounts could not be read')
  const byEntry = new Map<string, VoucherAmountLine[]>()
  for (const line of lines) {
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

/** Throws on a failed read: the block says so instead of a smaller number. */
export async function readHemMonth(supabase: SupabaseClient, companyId: string, today: string): Promise<HemMonth> {
  const { running, before } = hemMonths(today)
  const [inRunning, { total: left }] = await Promise.all([readEntries(supabase, companyId, running), countUnbookedBankTransactions(supabase, companyId)])
  const inBefore = inRunning.count === 0 ? await readEntries(supabase, companyId, before) : null
  // A month before with nothing booked either says nothing the running one does not.
  const [shown, { rows, count }] = inBefore && inBefore.count > 0 ? [before, inBefore] : [running, inRunning]

  const whole = rows.length === count
  const newest = rows.slice(0, LATEST)
  const [proposers, amounts, bankRows] = await Promise.all([
    readProposers(supabase, companyId, whole ? rows : newest),
    readAmounts(supabase, companyId, newest),
    hasBankRows(supabase, companyId, shown),
  ])

  const prepared: Record<MonthPreparer, number> = { agent: 0, person: 0, automatic: 0, imported: 0 }
  const agents = new Map<string, { agent: MonthActor; count: number }>()
  if (whole) {
    for (const row of rows) {
      const { by, agent } = monthPreparer(row, proposers.get(row.id))
      prepared[by] += 1
      if (!agent) continue
      const key = `${agent.actorType}:${agent.actorLabel ?? ''}`
      agents.set(key, { agent, count: (agents.get(key)?.count ?? 0) + 1 })
    }
  }
  return {
    ...shown,
    booked: count,
    prepared: whole ? prepared : null,
    agents: [...agents.values()].sort((a, b) => b.count - a.count).map(({ agent }) => agent),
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
  }
}
