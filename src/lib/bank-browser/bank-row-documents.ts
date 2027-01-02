import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { attachDocumentToTransaction } from '@/lib/transactions/document-attach'

/**
 * The bank's own document for a bank row (Northmill's transaction receipt, Avanza's nota), found
 * by the row's account, date and amount, and archived as its underlag. A row that already has a
 * document keeps it: this only fills rows the statement brought in with none.
 */

export interface BankRow {
  id: string
  date: string
  amount: number
  description: string | null
  document_id: string | null
  merchant_name: string | null
  counterparty_account: string | null
  counterparty_iban: string | null
  journal_entry_id: string | null
}

/** One thing the bank says about one row: its date, amount in öre and the text it shows. */
export interface BankItem {
  date: string
  amountOre: number
  text: string | null
}

export const toOre = (amount: number) => Math.round(amount * 100)
const normalized = (text: string | null | undefined) => (text ?? '').trim().toLocaleLowerCase('sv-SE').replace(/\s+/g, ' ')

/**
 * Pairs bank items with the company's rows on the same date and amount. One of each on a day and
 * amount pair up; several pair by the text the bank shows, and only where that text is unique on
 * both sides. Anything still ambiguous is left alone rather than guessed.
 */
export function matchBankItems<T extends BankItem>(rows: readonly BankRow[], items: readonly T[]): Map<string, T> {
  const key = (date: string, ore: number) => `${date}|${ore}`
  const rowsBy = new Map<string, BankRow[]>(), itemsBy = new Map<string, T[]>()
  for (const row of rows) {
    const k = key(row.date, toOre(Number(row.amount)))
    rowsBy.set(k, [...(rowsBy.get(k) ?? []), row])
  }
  for (const item of items) {
    const k = key(item.date, item.amountOre)
    itemsBy.set(k, [...(itemsBy.get(k) ?? []), item])
  }
  const matched = new Map<string, T>()
  for (const [k, group] of itemsBy) {
    const candidates = rowsBy.get(k) ?? []
    if (candidates.length === 1 && group.length === 1) { matched.set(candidates[0].id, group[0]); continue }
    for (const item of group) {
      const text = normalized(item.text)
      if (!text || group.filter((other) => normalized(other.text) === text).length !== 1) continue
      const same = candidates.filter((row) => normalized(row.description) === text)
      if (same.length === 1) matched.set(same[0].id, item)
    }
  }
  return matched
}

/** The account's rows from a date: what the matching and the filling need. */
export async function bankRowsSince(supabase: SupabaseClient, companyId: string, cashAccountId: string, from: string): Promise<BankRow[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select('id, date, amount, description, document_id, merchant_name, counterparty_account, counterparty_iban, journal_entry_id')
    .eq('company_id', companyId)
    .eq('cash_account_id', cashAccountId)
    .gte('date', from)
    .order('date', { ascending: false })
    // A sync looks back weeks, not years: a page of rows is the whole window.
    .limit(1000)
  if (error) throw error
  return (data ?? []) as BankRow[]
}

/**
 * The rows among these that are booked: a verifikat pointer or a link to a verifikat. A sync
 * brings underlag for what is still to be reviewed and booked; a booked row's underlag is the
 * person's (and once on a verifikat it can no longer be taken away).
 */
export async function bookedRowIds(supabase: SupabaseClient, rows: readonly BankRow[]): Promise<Set<string>> {
  const booked = new Set(rows.filter((row) => row.journal_entry_id).map((row) => row.id))
  const open = rows.filter((row) => !row.journal_entry_id).map((row) => row.id)
  if (open.length === 0) return booked
  const { data, error } = await supabase
    .from('transaction_voucher_links')
    .select('transaction_id')
    .in('transaction_id', open)
  if (error) throw error
  for (const link of (data ?? []) as Array<{ transaction_id: string }>) booked.add(link.transaction_id)
  return booked
}

export interface ArchiveContext {
  supabase: SupabaseClient
  companyId: string
  userId: string
  log: Logger
}

/**
 * Archive one bank PDF (or a screenshot of the bank's own page, PNG) as the row's underlag. `key` names the bank's document (one row id per
 * bank document), so a second sync stores no copy. Never throws: a document that cannot be
 * archived leaves the row as it was.
 */
export async function archiveBankDocument(
  ctx: ArchiveContext,
  row: BankRow,
  document: { key: string; name: string; pdf: Buffer } | { key: string; name: string; png: Buffer },
): Promise<boolean> {
  try {
    const bytes = 'png' in document ? document.png : document.pdf
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    const archived = await uploadDocument(ctx.supabase, ctx.userId, ctx.companyId,
      { name: document.name, buffer, type: 'png' in document ? 'image/png' : 'application/pdf' },
      // The bank's own receipt: nothing to read or book from it, so no extraction.
      { upload_source: 'system', idempotency_key: document.key, extractionOwner: 'none' })
    const attached = await attachDocumentToTransaction(ctx, row.id, archived.id)
    if (!attached.ok) ctx.log.warn('bank document not attached', { code: attached.code })
    return attached.ok
  } catch (error) {
    ctx.log.warn('bank document not archived', { error: error instanceof Error ? error.name : 'unknown' })
    return false
  }
}

/** A file name a person recognises: the bank, the kind, the day and the row's text, no path characters. */
export function bankDocumentName(bank: string, kind: string, date: string, text: string | null, extension: 'pdf' | 'png' = 'pdf'): string {
  const clean = (text ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  return `${bank} ${kind} ${date}${clean ? ` ${clean}` : ''}.${extension}`
}
