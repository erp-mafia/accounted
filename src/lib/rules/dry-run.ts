import type { SupabaseClient } from '@supabase/supabase-js'
import type { CategorizationTemplate } from '@/types'
import { findRuleHits, type CounterpartyMatchRow } from '@/lib/bookkeeping/counterparty-templates'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { addDaysIso, addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'
import { businessAccountsOfLines } from '@/lib/suggestion-log/business-account'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { ruleCategoryAccount } from './model'

/**
 * A rule's dry run: the rule run over the company's bank rows of the last
 * twelve months by the matcher every bank row is matched by (findRuleHits),
 * and each row it would have taken held against what became of it. Read
 * only: nothing is booked, proposed or changed.
 *
 * A row a live verifikat books (bank_row_anchors) was "booked the same" when
 * that verifikat books on the account the rule categorises to
 * (ruleCategoryAccount, the account the rule's page shows), among its
 * business accounts as the decision log reads them (businessAccountsOfLines:
 * neither a cash ledger, moms nor the row's own settlement ledger). Moms is
 * not compared; the track record compares it on a booking read from its
 * lines only for a reverse charge. A transfer between own accounts has no business account,
 * so for it the verifikat's other money ledgers count. A row no verifikat books
 * that is still open work (open_bank_rows) waits to be booked; a private or
 * ignored row is left out.
 */

/** How far back the dry run reads bank rows. */
export const DRY_RUN_MONTHS = 12

/** At most this many differing rows are listed; the rest are counted. */
export const DRY_RUN_LISTED = 10

export interface DryRunWindow {
  from: string
  to: string
}

/** The bank row as the dry run shows it. */
export interface DryRunRow {
  id: string
  date: string
  description: string
  amount: number
  currency: string
}

/** What became of a bank row the rule would have taken. */
export type DryRunOutcome =
  | {
      kind: 'booked'
      journal_entry_id: string
      voucher: string | null
      lines: ReadonlyArray<{ account: string }>
      /** The ledger of the row's own bank or card account, when the row names one. */
      settlement_ledger: string | null
    }
  | { kind: 'waiting' }
  | { kind: 'left_out' }

export interface DryRunHit {
  row: DryRunRow
  outcome: DryRunOutcome
}

/** A booked row its verifikat booked on another account than the rule's. */
export interface DryRunDifference {
  transaction_id: string
  date: string
  description: string
  amount: number
  currency: string
  journal_entry_id: string
  voucher: string | null
  /** The accounts the verifikat booked the row on, sorted; empty when it carries none. */
  booked_accounts: string[]
}

export interface RuleDryRun {
  from_date: string
  to_date: string
  /** The account the rule categorises to. */
  rule_account: string
  /** Rows it would have taken that were booked or wait to be booked. */
  hits: number
  same: number
  different: number
  waiting: number
  /** Newest first, at most DRY_RUN_LISTED. */
  differences: DryRunDifference[]
  /** Differing rows not listed. */
  more_differences: number
}

/** The last DRY_RUN_MONTHS months up to and including today. */
export function dryRunWindow(today: string): DryRunWindow {
  return { from: addDaysIso(addMonthsIso(today, -DRY_RUN_MONTHS), 1), to: today }
}

/**
 * The accounts a verifikat booked a bank row on, as the rule's account is
 * held against them: its business accounts, or for a transfer between own
 * accounts, which has none, the money ledgers other than the row's own.
 */
export function bookedAccounts(lines: ReadonlyArray<{ account: string }>, settlementLedger: string | null): string[] {
  const settlement = settlementLedger ? [settlementLedger] : []
  const business = businessAccountsOfLines(lines, settlement)
  if (business.length > 0) return business
  return [...new Set(lines.map((l) => l.account).filter((a) => isCashLedger(a) && !settlement.includes(a)))].sort()
}

/** The dry run's answer from the rows the rule would have taken and what became of each. Pure. */
export function ruleDryRunFrom(input: {
  ruleAccount: string
  window: DryRunWindow
  hits: readonly DryRunHit[]
  listed?: number
}): RuleDryRun {
  const listed = input.listed ?? DRY_RUN_LISTED
  let same = 0
  let waiting = 0
  const differences: DryRunDifference[] = []
  for (const { row, outcome } of input.hits) {
    if (outcome.kind === 'waiting') {
      waiting += 1
      continue
    }
    if (outcome.kind !== 'booked') continue
    const accounts = bookedAccounts(outcome.lines, outcome.settlement_ledger)
    if (accounts.includes(input.ruleAccount)) {
      same += 1
      continue
    }
    differences.push({
      transaction_id: row.id,
      date: row.date,
      description: row.description,
      amount: row.amount,
      currency: row.currency,
      journal_entry_id: outcome.journal_entry_id,
      voucher: outcome.voucher,
      booked_accounts: accounts,
    })
  }
  differences.sort((a, b) =>
    a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.transaction_id < b.transaction_id ? -1 : a.transaction_id > b.transaction_id ? 1 : 0,
  )
  return {
    from_date: input.window.from,
    to_date: input.window.to,
    rule_account: input.ruleAccount,
    hits: same + differences.length + waiting,
    same,
    different: differences.length,
    waiting,
    differences: differences.slice(0, listed),
    more_differences: Math.max(0, differences.length - listed),
  }
}

/** A bank row as the dry run reads it: what the matcher reads, and what is shown. */
type BankRowRead = CounterpartyMatchRow & DryRunRow & { cash_account_id: string | null }

interface EntryRead {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  lines: Array<{ account_number: string }> | null
}

/**
 * The dry run of one rule of the company over its bank rows of the last
 * DRY_RUN_MONTHS months; null when the rule is not the company's. Throws when
 * a read fails.
 */
export async function readRuleDryRun(
  supabase: SupabaseClient,
  companyId: string,
  ruleId: string,
  today: string = todayIsoStockholm(),
): Promise<RuleDryRun | null> {
  const { data: ruleRow, error: ruleError } = await supabase
    .from('categorization_templates')
    .select('*')
    .eq('company_id', companyId)
    .eq('id', ruleId)
    .maybeSingle()
  if (ruleError) throw ruleError
  if (!ruleRow) return null
  const rule = ruleRow as CategorizationTemplate

  const window = dryRunWindow(today)
  const rows = await fetchAllRows<BankRowRead>(({ from, to }) =>
    supabase
      .from('transactions')
      .select('id, date, description, original_description, merchant_name, amount, currency, counterparty_account, cash_account_id')
      .eq('company_id', companyId)
      .gte('date', window.from)
      .lte('date', window.to)
      .order('date', { ascending: false })
      .order('id')
      .range(from, to),
  )
  const matched = await findRuleHits(supabase, companyId, rule, rows)
  const hitRows = rows.filter((row) => matched.has(row.id))
  const outcomes = await readOutcomes(supabase, companyId, hitRows)
  return ruleDryRunFrom({
    ruleAccount: ruleCategoryAccount(rule),
    window,
    hits: hitRows.map((row) => ({
      row: { id: row.id, date: row.date, description: row.description, amount: Number(row.amount), currency: row.currency },
      outcome: outcomes.get(row.id) ?? { kind: 'left_out' },
    })),
  })
}

/** What became of each row: the live verifikat that books it, open work, or neither. */
async function readOutcomes(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly BankRowRead[],
): Promise<Map<string, DryRunOutcome>> {
  const outcomes = new Map<string, DryRunOutcome>()
  if (rows.length === 0) return outcomes
  const ids = rows.map((row) => row.id)

  const anchors = await readInSlices<{ transaction_id: string; journal_entry_id: string }>(ids, (slice) =>
    supabase
      .from('bank_row_anchors')
      .select('transaction_id, journal_entry_id')
      .eq('company_id', companyId)
      .in('transaction_id', slice),
  )
  if (anchors.error) throw new Error(`bank row anchors read failed: ${anchors.error.message}`)
  const entriesOf = new Map<string, string[]>()
  for (const anchor of anchors.data) {
    const entries = entriesOf.get(anchor.transaction_id) ?? []
    if (!entries.includes(anchor.journal_entry_id)) entries.push(anchor.journal_entry_id)
    entriesOf.set(anchor.transaction_id, entries)
  }

  const unanchored = ids.filter((id) => !entriesOf.has(id))
  if (unanchored.length > 0) {
    const open = await readInSlices<{ id: string }>(unanchored, (slice) =>
      supabase.from('open_bank_rows').select('id').eq('company_id', companyId).in('id', slice),
    )
    if (open.error) throw new Error(`open bank rows read failed: ${open.error.message}`)
    for (const row of open.data) outcomes.set(row.id, { kind: 'waiting' })
  }
  if (entriesOf.size === 0) return outcomes

  const entryIds = [...new Set([...entriesOf.values()].flat())]
  const entries = await readInSlices<EntryRead>(entryIds, (slice) =>
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, lines:journal_entry_lines(account_number)')
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (entries.error) throw new Error(`journal entries read failed: ${entries.error.message}`)
  const entryById = new Map(entries.data.map((entry) => [entry.id, entry]))

  const cashAccounts = await fetchAllRows<{ id: string; ledger_account: string | null }>(({ from, to }) =>
    supabase.from('cash_accounts').select('id, ledger_account').eq('company_id', companyId).order('id').range(from, to),
  )
  const ledgerOf = new Map(cashAccounts.map((account) => [account.id, account.ledger_account]))

  for (const row of rows) {
    const entryIdsOfRow = entriesOf.get(row.id)
    if (!entryIdsOfRow) continue
    const read = entryIdsOfRow.map((id) => entryById.get(id)).filter((entry): entry is EntryRead => entry !== undefined)
    const first = read[0]
    if (!first) continue
    const voucher = formatVoucher(first)
    outcomes.set(row.id, {
      kind: 'booked',
      journal_entry_id: first.id,
      voucher: voucher === '-' ? null : voucher,
      lines: read.flatMap((entry) => (entry.lines ?? []).map((line) => ({ account: line.account_number }))),
      settlement_ledger: (row.cash_account_id && ledgerOf.get(row.cash_account_id)) || null,
    })
  }
  return outcomes
}
