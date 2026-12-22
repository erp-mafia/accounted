import 'server-only'
import type { OperationContext } from '@/lib/operations/types'
import { decodeBankFile } from '@/lib/import/bank-file/workbook'
import { generateFileHash, parseBankFile, unreadRows } from '@/lib/import/bank-file/parser'
import { archiveBankFileOriginal } from '@/lib/import/bank-file/arrival'
import { chooseBankFileLedgers, importBankFile, type BankFileRefusal } from '@/lib/import/bank-file/import-file'
import { statementClosingBalance } from '@/lib/import/bank-file/closing-balance'
import { bankBalanceDay } from '@/lib/reconciliation/bank-balance-check'
import type { FetchBankId } from './fetch-accounts'
import { ISO_DATE_RE } from '@/lib/invariants'

export interface StatementSync {
  imported: number
  duplicates: number
  unread: number
  /** The whole statement was imported before (same file): nothing new. */
  already_imported: boolean
  /** A file sync: rows dated before the account's newest row (less a day) that were left out. */
  older_skipped?: number
  /** The account's newest bank row before this sync: the older rows are from before it. */
  newest_before?: string
  /** A file sync: the statement's closing balance, stored as the account's balance. */
  balance?: { date: string; amount: number }
}

/**
 * Synka a fetched statement straight into one bank account, like a bank connection's sync: parse
 * it, check that it is that account's statement (its Kontonummer, the account's currency), and
 * import its rows; rows already stored are skipped as duplicates. No review step: the person
 * asked to update this account, and the rows land in Transaktioner to be booked as usual.
 */
export async function syncFetchedStatement(
  ctx: OperationContext & { role?: string },
  // `bank`: a fetched statement in that bank's format. Without it (a file the person chose for
  // an account without a connection) the format is recognised from the file, as on Import.
  input: { bank?: FetchBankId; file: ArrayBuffer; cashAccountId: string; filename?: string },
): Promise<{ ok: true; data: StatementSync } | BankFileRefusal> {
  const { supabase, companyId, userId } = ctx
  const { data: account, error } = await supabase.from('cash_accounts')
    .select('id, ledger_account, enabled, balance, balance_updated_at, balance_reference')
    .eq('company_id', companyId).eq('id', input.cashAccountId).maybeSingle()
  if (error) return { ok: false, code: 'ACCOUNT_LOOKUP_FAILED' }
  if (!account || !(account as { enabled: boolean }).enabled) return { ok: false, code: 'ACCOUNT_NOT_FOUND' }
  const ledger = (account as { ledger_account: string }).ledger_account

  const filename = input.filename ?? `${input.bank ?? 'kontoutdrag'}.csv`
  const { content } = await decodeBankFile(input.file, filename)
  const fileHash = generateFileHash(content)
  const { data: earlier } = await supabase.from('bank_file_imports').select('id, status')
    .eq('company_id', companyId).eq('file_hash', fileHash).maybeSingle()
  // Imported before only while that import's rows are still here: an account removed with its
  // rows (a test account, a fresh start) leaves the import record behind, and the same statement
  // synced onto a new account would otherwise read as "nothing new" and import nothing.
  let alreadyImported = (earlier as { status?: string } | null)?.status === 'completed'
  if (alreadyImported) {
    const { count, error: countError } = await supabase.from('transactions').select('id', { count: 'exact', head: true })
      .eq('company_id', companyId).eq('bank_file_import_id', (earlier as { id: string }).id)
    if (!countError && (count ?? 0) === 0) alreadyImported = false
  }
  if (alreadyImported && input.bank) {
    return { ok: true, data: { imported: 0, duplicates: 0, unread: 0, already_imported: true } }
  }

  const parsed = parseBankFile(content, filename, input.bank)
  if (alreadyImported) {
    // The same file again: nothing to import, but its closing balance still goes onto the
    // account when the file's rows are this account's (the earlier import checked its number).
    const closingAgain = statementClosingBalance(parsed.transactions)
    const { count } = await supabase.from('transactions').select('id', { count: 'exact', head: true })
      .eq('company_id', companyId).eq('bank_file_import_id', (earlier as { id: string }).id).eq('cash_account_id', input.cashAccountId)
    const balance = closingAgain && (count ?? 0) > 0 ? await storeStatementBalance(ctx, account as StoredBalance, closingAgain) : null
    return { ok: true, data: { imported: 0, duplicates: 0, unread: 0, already_imported: true, ...(balance ? { balance } : {}) } }
  }
  if (parsed.transactions.length === 0 && parsed.unrecognized_columns) {
    return { ok: false, code: 'BANK_FILE_UNREADABLE', details: { format: parsed.format } }
  }
  if (parsed.issues.some((issue) => issue.severity === 'error')) {
    return { ok: false, code: 'BANK_FILE_UNREADABLE', details: { issues: parsed.issues.filter((i) => i.severity === 'error').slice(0, 5) } }
  }
  // The statement's closing balance, read before the rows are narrowed to the new ones.
  const closing = input.bank ? null : statementClosingBalance(parsed.transactions)
  // A chosen file syncs like a fetch: only what may be new, from the day before the account's
  // newest row on (the overlap is skipped as duplicates). A whole bank history is imported
  // under Import instead. An account without rows takes the whole file.
  let olderSkipped = 0
  let newestBefore: string | undefined
  if (!input.bank) {
    const { data: newest } = await supabase.from('transactions').select('date')
      .eq('company_id', companyId).eq('cash_account_id', input.cashAccountId)
      .order('date', { ascending: false }).limit(1).maybeSingle()
    const newestDate = (newest as { date?: string } | null)?.date
    if (newestDate && ISO_DATE_RE.test(newestDate)) {
      const from = new Date(`${newestDate}T00:00:00Z`)
      from.setUTCDate(from.getUTCDate() - 1)
      const fromDate = from.toISOString().slice(0, 10)
      newestBefore = newestDate
      const kept = parsed.transactions.filter((t) => t.date >= fromDate)
      olderSkipped = parsed.transactions.length - kept.length
      parsed.transactions = kept
    }
  }
  if (parsed.transactions.length === 0) return { ok: true, data: { imported: 0, duplicates: 0, unread: 0, already_imported: false, older_skipped: olderSkipped, newest_before: newestBefore } }

  // The account the person synced, checked against the statement's own account number.
  const chosen = await chooseBankFileLedgers(ctx, { transactions: parsed.transactions, account: parsed.account, settlementAccount: ledger })
  if (!chosen.ok) return chosen

  const unread = unreadRows(parsed)
  const bytes = new Uint8Array(input.file)
  const outcome = await importBankFile(ctx, {
    transactions: parsed.transactions,
    format: parsed.format,
    filename,
    fileHash,
    settlementAccount: chosen.settlementAccount,
    account: parsed.account,
    rawInsertOnly: ctx.role === 'viewer',
    unreadRows: unread,
    arrival: {
      fetchedBy: { type: 'user', user_id: userId },
      via: 'app',
      keepOriginal: () => archiveBankFileOriginal(supabase, { companyId, fileHash, filename, bytes, mime: input.bank ? 'text/csv' : null }),
    },
  })
  if (!outcome.ok) return outcome
  const balance = closing ? await storeStatementBalance(ctx, account as StoredBalance, closing) : null
  return { ok: true, data: {
    imported: outcome.data.ingest.imported, duplicates: outcome.data.ingest.duplicates, unread: unread.length, already_imported: false,
    older_skipped: olderSkipped, newest_before: newestBefore, ...(balance ? { balance } : {}),
  } }
}

type StoredBalance = { id: string; balance: number | null; balance_updated_at: string | null; balance_reference: unknown }

/**
 * A file sync: the statement's closing balance becomes the account's balance, as a bank's sync
 * or a fetch sets it, unless the account holds a balance from a later day (a bank connection's,
 * or a newer statement). Dated by the statement's last day, not the upload. Best effort: the
 * rows are in either way.
 */
async function storeStatementBalance(
  ctx: OperationContext,
  account: StoredBalance,
  closing: { date: string; balance: number },
): Promise<{ date: string; amount: number } | null> {
  if (account.balance !== null && account.balance_updated_at) {
    const held = bankBalanceDay(account.balance_updated_at, account.balance_reference)
    if (held.date > closing.date) return null
  }
  const now = new Date().toISOString()
  const { error } = await ctx.supabase.from('cash_accounts')
    .update({
      balance: closing.balance,
      available_balance: null,
      balance_updated_at: now,
      balance_reference: { date: closing.date, type: 'statement', fetched_at: now },
    })
    .eq('company_id', ctx.companyId).eq('id', account.id)
  if (error) {
    ctx.log.warn('statement balance not stored', { cashAccountId: account.id, error: error.message })
    return null
  }
  return { date: closing.date, amount: closing.balance }
}
