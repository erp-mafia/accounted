/**
 * Skuldspecifikation: what stands on each owner account, verifikat by
 * verifikat, from the ingående saldo of a span to its end. A document for a
 * repayment or a booking that moves something onto the debt. Read-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso } from '@/lib/dates/iso'
import { accountBalancesThrough } from '@/lib/bookkeeping/account-balances'
import { roundOre } from '@/lib/money'
import { loadOwnerDebtEntries, voidedEntryIds, type LedgerEntry } from './ledger'

export interface StatementRow {
  date: string
  voucher: string
  text: string
  /** Credit on the account: the company owes more. */
  increase: number
  /** Debit on the account: paid or settled. */
  decrease: number
  balance: number
}

export interface StatementAccount {
  account: string
  name: string | null
  opening: number
  rows: StatementRow[]
  closing: number
}

export type StatementOutcome = { ok: true; accounts: StatementAccount[] } | { ok: false; reason: string }

/** The rows of one account. An ingående balans verifikat restates the opening saldo and is no movement. */
export function statementRows(entries: readonly LedgerEntry[], account: string, opening: number, from: string): StatementRow[] {
  const voided = voidedEntryIds(entries)
  let balance = opening
  return entries
    .filter((e) => !voided.has(e.id) && e.entryDate >= from && e.sourceType !== 'opening_balance')
    .sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.voucher.localeCompare(b.voucher, 'sv', { numeric: true }))
    .flatMap((e) => {
      const lines = e.lines.filter((l) => l.account === account)
      const increase = roundOre(lines.reduce((n, l) => n + l.credit, 0))
      const decrease = roundOre(lines.reduce((n, l) => n + l.debit, 0))
      if (increase === 0 && decrease === 0) return []
      balance = roundOre(balance + increase - decrease)
      return [{ date: e.entryDate, voucher: e.voucher, text: e.description, increase, decrease, balance }]
    })
}

export async function loadOwnerDebtStatement(
  supabase: SupabaseClient,
  companyId: string,
  accounts: readonly string[],
  from: string,
  through: string,
): Promise<StatementOutcome> {
  const [entries, before, after, names] = await Promise.all([
    loadOwnerDebtEntries(supabase, companyId, accounts, through),
    accountBalancesThrough(supabase, companyId, accounts, addDaysIso(from, -1)),
    accountBalancesThrough(supabase, companyId, accounts, through),
    supabase.from('chart_of_accounts').select('account_number, account_name').eq('company_id', companyId).in('account_number', [...accounts]),
  ])
  if (names.error) throw new Error(`Kunde inte läsa kontoplanen: ${names.error.message}`)
  const nameOf = new Map(((names.data ?? []) as Array<{ account_number: string; account_name: string | null }>).map((r) => [r.account_number, r.account_name]))

  const out: StatementAccount[] = []
  for (const account of accounts) {
    const openingRead = before.get(account)
    const closingRead = after.get(account)
    if (openingRead === null || openingRead === undefined || closingRead === null || closingRead === undefined) {
      return { ok: false, reason: `Saldot för ${account} kunde inte läsas.` }
    }
    // The balances are debit minus credit; a debt is a credit balance.
    const opening = roundOre(-openingRead) || 0
    const closing = roundOre(-closingRead) || 0
    const rows = statementRows(entries, account, opening, from)
    const summed = rows.length > 0 ? rows[rows.length - 1]!.balance : opening
    // A specification that does not add up to the ledger is worse than none.
    if (summed !== closing) return { ok: false, reason: `Raderna på ${account} summerar till ${summed}, huvudboken visar ${closing}.` }
    if (rows.length === 0 && closing === 0) continue
    out.push({ account, name: nameOf.get(account) ?? null, opening, rows, closing })
  }
  return { ok: true, accounts: out }
}
