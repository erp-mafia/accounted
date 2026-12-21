/**
 * Importing a bank file as one service: every door gets the same effects.
 * Behind the dashboard's /api/import/bank-file/execute route, which sends the
 * rows it parsed and previewed, and the v1 POST /imports/bank, which receives
 * the file itself. What differs is the door's own: parsing, the answer, and
 * that a person chooses a ledger where an API caller names at most each
 * currency's account (chooseBankFileLedgers checks either).
 *
 *   - The rows bind to the ledger decided for them, or to the cash account the
 *     file names (crm#1204): elsewhere the dedup account guard rightly sees
 *     another account, and every row the bank feed already holds comes in again.
 *   - A file covering a period a completed SIE import booked is matched
 *     against the imported verifikat, never auto-booked: CSV is the only way a
 *     migrator gets deep history (PSD2 windows stop at about 90 days), so this
 *     is the primary path of the Fortnox/SIE migrator journey. The sweep after
 *     it links what it can and leaves the rest as suggestions.
 *   - An import where every row failed reads failed, with the reason on the
 *     record, and gets no arrival. Rows the parser could not read stay on the
 *     record too: a lost bank row is a hole in the books.
 *   - transaction.synced fires for the rows that entered.
 *
 * Nothing here books anything by itself: rows land in `transactions`, the
 * underlag for a verifikation.
 */
import type { IngestOptions, IngestResult } from '@/types'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { cashAccountCurrencyMismatch, ensureManualCashAccount } from '@/lib/cash-accounts/service'
import { findCardCashAccount } from '@/lib/cash-accounts/load-card-ledgers'
import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { currencyKey } from '@/lib/cash-accounts/ledger-slots'
import { loadFileAccountMatch, type FileAccountMatch } from '@/lib/cash-accounts/file-account'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import type { ArrivalActor, ArrivalOriginalRef } from '@/lib/intake/arrivals'
import type { OperationContext } from '@/lib/operations/types'
import { runUnattendedReconciliationSweep, toSweepSummary } from '@/lib/reconciliation/unattended-sweep'
import { announceSyncedTransactions } from '@/lib/transactions/announce-synced'
import { ingestTransactions } from '@/lib/transactions/ingest'
import { recordBankFileArrival } from './arrival'
import { dominantCurrency } from './currency-summary'
import { toRawTransaction } from './parser'
import type { BankFileAccountIdentity, BankFileFormatId, BankFileParseIssue, ParsedBankTransaction } from './types'
import { whereMigrationImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { reopenSIEBankSweep } from '@/lib/bookkeeping/sie-bank-sweep-pending'
import { mailedFileSyncOverlap } from '@/lib/bookkeeping/imported-entries'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { BankFileCurrencyAccounts } from './currency-accounts'

/**
 * The currency of the cash account on `ledger`, or null when the ledger has
 * none yet. Throws on a failed read.
 */
export async function loadLedgerCurrency(supabase: SupabaseClient, companyId: string, ledger: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('currency')
    .eq('company_id', companyId)
    .eq('ledger_account', ledger)
    .maybeSingle()
  if (error) throw new Error(`cash account currency lookup failed: ${error.message}`)
  return (data as { currency: string | null } | null)?.currency ?? null
}

/**
 * The currency a row enters in: the one its file states, else the currency of
 * the account it is imported to (SEK when that account has none yet, as a new
 * cash account is created). The one place that decides it; parsers only say
 * what the file says (ParsedBankTransaction.currency). A row that states a
 * currency keeps it, and the account check refuses one the account is not in.
 */
export function importCurrency(stated: string | null | undefined, accountCurrency: string | null | undefined): string {
  return stated ? stated.toUpperCase() : currencyKey(accountCurrency)
}

/** The rows of a file that go to one ledger, with their places in the file. */
export interface BankFileLedgerGroup {
  /** Undefined: the rows the file's own account decides, unbound when it names none. */
  ledger: string | undefined
  rows: ParsedBankTransaction[]
  /** Each row's index in the file: its external id is made of it. */
  indexes: number[]
}

/**
 * The file's rows grouped by the ledger each goes to: its currency's own
 * ledger when `currencyAccounts` names one, else `settlementAccount`. Rows of
 * two currencies sent to one ledger are one group: chooseBankFileLedgers
 * refuses it on a ledger `currencyAccounts` names, and checks the settlement
 * account's as a file of one account always was. In the order the ledgers
 * first appear.
 */
export function groupRowsByLedger(
  transactions: ParsedBankTransaction[],
  settlementAccount: string | undefined,
  currencyAccounts: BankFileCurrencyAccounts | undefined,
): BankFileLedgerGroup[] {
  const groups = new Map<string | undefined, BankFileLedgerGroup>()
  transactions.forEach((tx, index) => {
    const ledger = (tx.currency ? currencyAccounts?.[tx.currency.toUpperCase()] : undefined) ?? settlementAccount
    let group = groups.get(ledger)
    if (!group) {
      group = { ledger, rows: [], indexes: [] }
      groups.set(ledger, group)
    }
    group.rows.push(tx)
    group.indexes.push(index)
  })
  return [...groups.values()]
}

/** Several ingests of one file, one per ledger its rows go to, as one result. */
function mergeIngestResults(parts: IngestResult[], rowIndexOf: Map<string, number>): IngestResult {
  if (parts.length === 1) return parts[0]
  const sum = (pick: (part: IngestResult) => number | undefined) =>
    parts.reduce((total, part) => total + (pick(part) ?? 0), 0)
  const merged: IngestResult = {
    imported: sum((part) => part.imported),
    duplicates: sum((part) => part.duplicates),
    reconciled: sum((part) => part.reconciled),
    auto_categorized: sum((part) => part.auto_categorized),
    auto_matched_invoices: sum((part) => part.auto_matched_invoices),
    errors: sum((part) => part.errors),
    transaction_ids: parts.flatMap((part) => part.transaction_ids),
  }
  if (parts.some((part) => part.duplicates_by_reason)) {
    merged.duplicates_by_reason = {
      external_id_match: sum((part) => part.duplicates_by_reason?.external_id_match),
      content_match_booked: sum((part) => part.duplicates_by_reason?.content_match_booked),
      content_match_unbooked: sum((part) => part.duplicates_by_reason?.content_match_unbooked),
    }
  }
  if (parts.some((part) => part.skipped)) {
    // In the file's order, as one ingest of the whole file lists them.
    merged.skipped = parts
      .flatMap((part) => part.skipped ?? [])
      .sort((a, b) => (rowIndexOf.get(a.external_id) ?? 0) - (rowIndexOf.get(b.external_id) ?? 0))
  }
  if (parts.some((part) => part.enriched_updated !== undefined)) merged.enriched_updated = sum((part) => part.enriched_updated)
  if (parts.some((part) => part.auto_booked_payments !== undefined)) {
    merged.auto_booked_payments = sum((part) => part.auto_booked_payments)
  }
  for (const part of parts) {
    for (const [currency, count] of Object.entries(part.other_currency ?? {})) {
      merged.other_currency = { ...merged.other_currency, [currency]: (merged.other_currency?.[currency] ?? 0) + count }
    }
  }
  const firstError = parts.find((part) => part.first_error)?.first_error
  if (firstError) merged.first_error = firstError
  return merged
}

export interface BankFileRefusal {
  ok: false
  code: string
  details?: Record<string, unknown>
  messageSv?: string
  messageEn?: string
}

/** A ledger checked for an import, and the cash account to find or create on it. */
interface BankFileLedgerPlan {
  ok: true
  ledger: string | undefined
  /** The manual cash account the ledger needs, in this currency; null for a card or no ledger. */
  cashAccount: { ledger: string; currency: string } | null
}

/**
 * The ledger a person's import settles on, checked before anything is written
 * so a refusal leaves nothing behind. It is the one they picked, or the one
 * the file's own account already sits on when they picked none. `ledger`
 * undefined: a file naming no known account, with no pick, imports unbound.
 *
 * The wizard offers any active 19xx chart account, but a row only binds to a
 * cash_accounts row (ingestTransactions looks the ledger up and tolerates a
 * miss), so a picked ledger with no cash account was silently dropped: every
 * row stayed unbound and the booking dialog fell back to 1930. The manual
 * cash account is found or created after every ledger of the file is checked
 * (chooseBankFileLedgers). A company card is imported to its own liability
 * ledger: the card already exists (the import never creates one), so it is
 * checked and skips the bank path. Its rows arrive with the stored sign: the
 * wizard flips a statement that prints purchases as plus before the preview,
 * so what was shown is what lands.
 *
 * `checkCurrency`: read the ledger's cash account now and refuse one in
 * another currency than the rows state, for a file whose later ledgers must
 * not see an earlier one's account created first. Otherwise creating it
 * refuses that (ensureManualCashAccount).
 */
async function planBankFileLedger(
  ctx: OperationContext,
  input: {
    transactions: ParsedBankTransaction[]
    /** The statement's own account, as the file states it. */
    account?: BankFileAccountIdentity | null
    /** The ledger the person picked. */
    settlementAccount?: string
  },
  options: { checkCurrency: boolean },
): Promise<BankFileLedgerPlan | BankFileRefusal> {
  const { supabase, companyId, log } = ctx
  // Null: the file states no currency, so its rows take the account's.
  const stated = dominantCurrency(input.transactions)
  let ledger = input.settlementAccount

  if (input.account) {
    let match: FileAccountMatch | null
    try {
      match = await loadFileAccountMatch(supabase, companyId, input.account, stated)
    } catch (err) {
      log.error('bank file account match failed', err as Error)
      return {
        ok: false,
        code: 'BANK_FILE_EXECUTE_FAILED',
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      }
    }
    if (match && ledger === undefined) {
      ledger = match.ledger_account
    } else if (match && typeof ledger === 'string' && !match.ledger_accounts.includes(ledger)) {
      return {
        ok: false,
        code: 'BANK_FILE_ACCOUNT_MISMATCH',
        details: { account: match.ledger_account, selected: ledger },
        messageSv:
          `Filen gäller bankkontot som finns på ${match.ledger_account}, inte ${ledger}. ` +
          `Importera den till ${match.ledger_account}, så känns rader som redan hämtats från banken igen. ` +
          'Ska bankkontot bokföras på ett annat konto? Byt under Inställningar > Kopplingar > Bank > Välj konton. Inget importerades.',
        messageEn:
          `This file is for the bank account set up on ${match.ledger_account}, not ${ledger}. ` +
          `Import it to ${match.ledger_account} so rows already fetched from the bank are recognized. ` +
          'To book the bank account on another ledger account, change it under Settings > Connections > Bank > Choose accounts. Nothing was imported.',
      }
    }
  }

  if (ledger === undefined) return { ok: true, ledger, cashAccount: null }

  if (typeof ledger === 'string' && isCardLedgerAccount(ledger)) {
    let card: Awaited<ReturnType<typeof findCardCashAccount>>
    try {
      card = await findCardCashAccount(supabase, companyId, ledger)
    } catch (err) {
      log.error('card settlement account lookup failed', err as Error, { settlementAccount: ledger })
      return { ok: false, code: 'BANK_FILE_EXECUTE_FAILED', details: { reason: getUserErrorMessage(err) } }
    }
    // A card-shaped ledger that is no card of the company (2890 as a
    // catch-all debt) is never a place to import a statement to.
    if (!card) return { ok: false, code: 'BANK_FILE_INVALID_SETTLEMENT_ACCOUNT', details: { account: ledger } }
    if (!card.enabled || (stated !== null && card.currency.toUpperCase() !== stated)) {
      return {
        ok: false,
        code: 'BANK_FILE_SETTLEMENT_ACCOUNT_UNAVAILABLE',
        details: { account: ledger, reason: card.enabled ? 'currency_mismatch' : 'disabled' },
      }
    }
    return { ok: true, ledger, cashAccount: null }
  }

  if (!isCashLedger(ledger)) return { ok: false, code: 'BANK_FILE_INVALID_SETTLEMENT_ACCOUNT' }
  // The ledger must be an active class 19 account in this company's own
  // chart, the same set the wizard offers: a cash account on a ledger the
  // chart does not know would strand every row at booking time.
  const { data: chartRow, error: chartError } = await supabase
    .from('chart_of_accounts')
    .select('account_number')
    .eq('company_id', companyId)
    .eq('account_number', ledger)
    .eq('is_active', true)
    .maybeSingle()
  if (chartError) {
    log.error('settlement account chart lookup failed', chartError, { settlementAccount: ledger })
    return { ok: false, code: 'BANK_FILE_EXECUTE_FAILED', details: { reason: getUserErrorMessage(chartError) } }
  }
  if (!chartRow) return { ok: false, code: 'BANK_FILE_INVALID_SETTLEMENT_ACCOUNT', details: { account: ledger } }

  // One file is one physical account, so its rows share that account's
  // currency. Wise and camt.053 files can still carry a few rows in another
  // currency; the account is denominated in the one most rows use, exactly as
  // ingest binds every row of a batch to one account. A file that states no
  // currency is in the account's own (importCurrency), so only a ledger with
  // no cash account yet gets one, in SEK.
  try {
    let currency = stated
    if (currency === null) {
      currency = importCurrency(null, await loadLedgerCurrency(supabase, companyId, ledger))
    } else if (options.checkCurrency) {
      const mismatch = cashAccountCurrencyMismatch(ledger, await loadLedgerCurrency(supabase, companyId, ledger), currency)
      if (mismatch) throw mismatch
    }
    return { ok: true, ledger, cashAccount: { ledger, currency } }
  } catch (err) {
    log.error('settlement cash account unavailable', err as Error, { settlementAccount: ledger })
    return settlementAccountUnavailable(ledger, err)
  }
}

function settlementAccountUnavailable(ledger: string, err: unknown): BankFileRefusal {
  return {
    ok: false,
    code: 'BANK_FILE_SETTLEMENT_ACCOUNT_UNAVAILABLE',
    details: { account: ledger, reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
  }
}

/**
 * Two currencies of the file on a ledger `currencyAccounts` names, as the
 * first two its rows state, or null. A ledger holds one cash account and so
 * one currency (cashAccountCurrencyMismatch), and its group is checked in the
 * currency most of its rows state: the rows of the other would land on an
 * account in another currency, or the same pick be refused in a month with
 * more of them.
 */
function twoCurrenciesOnNamedLedger(
  groups: BankFileLedgerGroup[],
  currencyAccounts: BankFileCurrencyAccounts | undefined,
): BankFileRefusal | null {
  const named = new Set(Object.values(currencyAccounts ?? {}))
  for (const { ledger, rows } of groups) {
    if (ledger === undefined || !named.has(ledger)) continue
    const [first, second] = [...new Set(rows.flatMap((tx) => (tx.currency ? [tx.currency.toUpperCase()] : [])))]
    if (second === undefined) continue
    return {
      ...settlementAccountUnavailable(ledger, cashAccountCurrencyMismatch(ledger, first, second)),
      messageSv: `${first} och ${second} har samma konto ${ledger}, men ett konto har bara en valuta. Välj ett eget konto för varje valuta. Inget importerades.`,
      messageEn: `${first} and ${second} have the same account ${ledger}, but an account holds one currency. Choose an account of its own for each currency. Nothing was imported.`,
    }
  }
  return null
}

/**
 * The ledgers a file's rows go to, each checked as planBankFileLedger does:
 * the settlement account for its rows, and each currency's own account for a
 * file holding several. Every ledger is checked before any cash account is
 * created, so a refusal of one leaves nothing behind for another. Each group
 * is checked as its own account, so a USD group is never denominated by the
 * file's SEK rows. Answers the settlement account as decided (the file's own
 * account when none was picked), for importBankFile.
 */
export async function chooseBankFileLedgers(
  ctx: OperationContext,
  input: {
    transactions: ParsedBankTransaction[]
    account?: BankFileAccountIdentity | null
    settlementAccount?: string
    currencyAccounts?: BankFileCurrencyAccounts
  },
): Promise<{ ok: true; settlementAccount: string | undefined } | BankFileRefusal> {
  const { supabase, companyId, log } = ctx
  const groups = groupRowsByLedger(input.transactions, input.settlementAccount, input.currencyAccounts)
  const shared = twoCurrenciesOnNamedLedger(groups, input.currencyAccounts)
  if (shared) return shared
  const plans: Array<{ group: BankFileLedgerGroup; plan: BankFileLedgerPlan }> = []
  for (const group of groups) {
    const plan = await planBankFileLedger(
      ctx,
      { transactions: group.rows, account: input.account, settlementAccount: group.ledger },
      { checkCurrency: groups.length > 1 },
    )
    if (!plan.ok) return plan
    plans.push({ group, plan })
  }
  for (const { plan } of plans) {
    if (!plan.cashAccount) continue
    const { ledger, currency } = plan.cashAccount
    try {
      // Named after the ledger, not the currency: two manual accounts in the
      // same currency must stay distinguishable in the account pickers.
      await ensureManualCashAccount(supabase, companyId, ledger, currency, `Bankkonto ${ledger}`)
    } catch (err) {
      log.error('settlement cash account unavailable', err as Error, { settlementAccount: ledger, currency })
      return settlementAccountUnavailable(ledger, err)
    }
  }
  const settled = plans.find(({ group }) => group.ledger === input.settlementAccount)
  return { ok: true, settlementAccount: settled ? settled.plan.ledger : input.settlementAccount }
}

export interface ImportBankFileInput {
  transactions: ParsedBankTransaction[]
  format: BankFileFormatId
  filename: string
  fileHash: string
  /**
   * The ledger the rows settle on, already decided by the door. Absent: the
   * cash account `account` names, and unbound when it names none. A match
   * just binds: an API caller chose nothing that could be refused.
   */
  settlementAccount?: string
  /**
   * Each currency's own ledger, for a file holding several (a PayPal or Wise
   * download), already decided by the door. Its rows are ingested per ledger.
   */
  currencyAccounts?: BankFileCurrencyAccounts
  /** The statement's own account, as the file states it. */
  account?: BankFileAccountIdentity | null
  /** A viewer's rows land raw: no matching, no categorizing, no sweep. */
  rawInsertOnly?: boolean
  /**
   * The session's own client writes (the dashboard door): a switch of the
   * active company in another tab stops the import where the database first
   * refuses a row, and it answers ACTIVE_COMPANY_CHANGED with how far it got
   * (IngestOptions.stopAtCompanySwitch). Unset for an API key, which has no
   * active company to switch.
   */
  stopAtCompanySwitch?: boolean
  /** Rows of this file the parser could not read, for a door whose caller saw no preview. */
  unreadRows?: BankFileParseIssue[]
  /** How the file came in, for its arrival. */
  arrival: {
    fetchedBy: ArrivalActor
    via: 'app' | 'partner_api'
    /** Keep the file as it came, for a door that holds it now; else the object stored at parse is read back. */
    keepOriginal?: () => Promise<ArrivalOriginalRef | null>
  }
}

export interface BankFileImportResult {
  importId: string
  ingest: IngestResult
}

export async function importBankFile(
  ctx: OperationContext,
  input: ImportBankFileInput,
): Promise<{ ok: true; data: BankFileImportResult } | BankFileRefusal> {
  const { supabase, companyId, userId, log } = ctx
  const { transactions, format, filename, fileHash } = input
  const dates = transactions.map((t) => t.date).sort()
  const dateFrom = dates[0] || undefined
  const dateTo = dates[dates.length - 1] || undefined

  try {
    // The rows no currency account takes go to the settlement account, else
    // to the cash account the file names.
    const toSettlement = groupRowsByLedger(transactions, undefined, input.currencyAccounts)
      .find((group) => group.ledger === undefined)?.rows ?? []
    const settlementAccount = input.settlementAccount ?? (toSettlement.length > 0
      ? (await loadFileAccountMatch(supabase, companyId, input.account, dominantCurrency(toSettlement)))?.ledger_account
      : undefined)
    const groups = groupRowsByLedger(transactions, settlementAccount, input.currencyAccounts)
    // A row whose file states no currency enters in its account's.
    const accountCurrencies = new Map<string, string | null>()
    for (const group of groups) {
      if (group.ledger && group.rows.some((tx) => !tx.currency)) {
        accountCurrencies.set(group.ledger, await loadLedgerCurrency(supabase, companyId, group.ledger))
      }
    }

    const { data: importRecord, error: importError } = await supabase
      .from('bank_file_imports')
      .upsert({
        user_id: userId,
        company_id: companyId,
        filename,
        file_hash: fileHash,
        file_format: format,
        transaction_count: transactions.length,
        status: 'processing',
        date_from: dateFrom ?? null,
        date_to: dateTo ?? null,
      }, { onConflict: 'company_id,file_hash' })
      .select('id')
      .single()

    if (importError || !importRecord) {
      log.error('failed to create bank_file_imports record', importError ?? new Error('no record returned'))
      return {
        ok: false,
        code: 'BANK_FILE_IMPORT_RECORD_FAILED',
        details: { reason: importError ? getUserErrorMessage(importError) : 'unknown' },
      }
    }
    const importId = importRecord.id as string

    let sieOverlap = false
    let sieImportId: string | null = null
    if (dateFrom) {
      const { data, error: sieError } = await whereMigrationImportInPlace(
        supabase
          .from('sie_imports')
          .select('id')
          .eq('company_id', companyId),
      )
        .gte('fiscal_year_end', dateFrom)
        // The newest first: its sweep retries a bank sweep that did not finish.
        .order('imported_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      // The import record is written by now, so a failed read does not stop
      // the import: it counts as an overlap, as the mailed-file check does,
      // so no row is auto-categorized beside a verifikat that may book it.
      if (sieError) log.warn('sie_imports overlap read failed: treating the window as covered', { importId, error: sieError.message })
      sieImportId = (data as { id: string } | null)?.id ?? null
      // A mailed SIE file is no migration, but its verifikat on the file's
      // accounts in its dates may book these rows (imported-entries.ts).
      sieOverlap = Boolean(data) || Boolean(sieError) || (dateTo !== undefined && await mailedFileSyncOverlap(
        supabase, companyId, groups.map((group) => group.ledger), { fromDate: dateFrom, toDate: dateTo }, log))
    }

    // One ingest per ledger: ingest binds a batch to one account. Each row
    // keeps its index in the file, which its external id is made of.
    const parts: IngestResult[] = []
    const rowIndexOf = new Map<string, number>()
    let rowsLeftAtSwitch: number | undefined
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g]
      const ingestOptions: IngestOptions = {
        // Stamp every inserted row with this batch so the owner/admin
        // "undo this import" action can scope its bulk delete exactly.
        bankFileImportId: importId,
      }
      if (group.ledger) ingestOptions.settlementAccount = group.ledger
      if (input.rawInsertOnly) ingestOptions.rawInsertOnly = true
      if (sieOverlap) ingestOptions.skipAutoCategorization = true
      if (input.stopAtCompanySwitch) ingestOptions.stopAtCompanySwitch = true
      const accountCurrency = group.ledger ? accountCurrencies.get(group.ledger) : null
      const raws = group.rows.map((tx, k) => toRawTransaction(
        { ...tx, currency: importCurrency(tx.currency, accountCurrency) }, format, group.indexes[k],
      ))
      raws.forEach((raw, k) => rowIndexOf.set(raw.external_id, group.indexes[k]))
      const part = await ingestTransactions(supabase, companyId, userId, raws, ingestOptions)
      parts.push(part)
      if (part.rows_left_at_company_switch !== undefined) {
        // Stopped: the groups not tried are rows left too.
        rowsLeftAtSwitch = part.rows_left_at_company_switch
          + groups.slice(g + 1).reduce((total, rest) => total + rest.rows.length, 0)
        break
      }
    }
    const ingest = mergeIngestResults(parts, rowIndexOf)
    if (rowsLeftAtSwitch !== undefined) ingest.rows_left_at_company_switch = rowsLeftAtSwitch

    if (ingest.errors > 0 && ingest.first_error) {
      log.error('bank file ingest reported insert errors', new Error(ingest.first_error.message), {
        errorCount: ingest.errors,
        code: ingest.first_error.code,
        details: ingest.first_error.details,
        hint: ingest.first_error.hint,
      })
    }

    // transaction.synced for the rows that entered. Best effort: the rows are in.
    const announceEntered = async () => {
      if (ingest.imported === 0 || ingest.transaction_ids.length === 0) return
      try {
        await announceSyncedTransactions(supabase, {
          companyId, userId, transactionIds: ingest.transaction_ids, log, context: { importId },
        })
      } catch (err) {
        log.warn('transaction.synced event emission failed', err as Error)
      }
    }

    // Stopped where the session could no longer write in this company: its
    // active company was switched in another tab. The record, the sweep and
    // the arrival are writes it cannot make there either, so the record stays
    // `processing`, which lets the same file through again (the parse step
    // refuses only a completed one): imported in the right company, it skips
    // the rows that went in and takes the rest. Those rows are announced now,
    // as that run will skip them.
    if (ingest.rows_left_at_company_switch !== undefined) {
      const left = ingest.rows_left_at_company_switch
      const total = transactions.length
      log.warn('bank file import stopped: the session may no longer write in this company', {
        importId,
        imported: ingest.imported,
        duplicates: ingest.duplicates,
        rowsLeft: left,
      })
      await announceEntered()
      return {
        ok: false,
        code: 'ACTIVE_COMPANY_CHANGED',
        details: { import_id: importId, imported: ingest.imported, rows_left: left, rows: total },
        messageSv:
          `Det aktiva företaget byttes i en annan flik, så importen stoppades. ${left} av ${total} rader importerades inte. ` +
          'Importera samma fil igen i rätt företag: raderna som redan finns hoppas över.',
        messageEn:
          `The active company was switched in another tab, so the import stopped. ${left} of ${total} rows were not imported. ` +
          'Import the same file again in the right company: the rows already there are skipped.',
      }
    }

    const everyRowFailed = ingest.errors > 0 && ingest.imported === 0
    const ingestProblem = ingest.errors > 0
      ? ingest.first_error
        ? `${ingest.errors} fel: ${ingest.first_error.message}${ingest.first_error.details ? ` (${ingest.first_error.details})` : ''}`
        : `${ingest.errors} transactions failed to import`
      : null
    const unread = input.unreadRows ?? []
    const unreadProblem = unread.length > 0
      ? `${unread.length} rader kunde inte läsas och importerades inte: rad ${unread.map((issue) => issue.row).join(', ')}`
      : null
    const errorMessage = [ingestProblem, unreadProblem].filter(Boolean).join('. ') || null

    const { data: completedRows, error: completionError } = await supabase
      .from('bank_file_imports')
      .update({
        imported_count: ingest.imported,
        duplicate_count: ingest.duplicates,
        matched_count: ingest.auto_matched_invoices,
        status: everyRowFailed ? 'failed' : 'completed',
        error_message: errorMessage,
      })
      .eq('id', importId)
      .eq('company_id', companyId)
      .select('id')
    // The rows are in, so a failed status write fails nothing. It must not be
    // silent either: an unchecked error here once hid a phantom column, and
    // the row stayed `processing` with zeroed counters for ever. No row
    // matched means the session no longer writes in this company (a switch in
    // another tab after the last row): the record stays `processing`, and
    // importing the same file again in the right company completes it.
    if (completionError) log.warn('failed to finalize bank_file_imports record', { importId, error: completionError.message })
    else if (!completedRows?.length) log.warn('bank_file_imports record not finalized: no row matched', { importId })

    // No sweep for a raw insert: it updates transactions, which a viewer cannot.
    if (sieOverlap && ingest.imported > 0 && !input.rawInsertOnly) {
      await sweepOverlap(ctx, importId, sieImportId, dateFrom, dateTo)
    }

    await announceEntered()

    if (!everyRowFailed) {
      await recordBankFileArrival(supabase, {
        companyId,
        importId,
        fileHash,
        filename,
        format,
        transactionCount: transactions.length,
        importedCount: ingest.imported,
        dateFrom: dateFrom ?? null,
        dateTo: dateTo ?? null,
        fetchedBy: input.arrival.fetchedBy,
        via: input.arrival.via,
        original: await input.arrival.keepOriginal?.(),
      })
    }

    return { ok: true, data: { importId, ingest } }
  } catch (err) {
    log.error('bank file execute failed', err as Error)
    return {
      ok: false,
      code: 'BANK_FILE_EXECUTE_FAILED',
      details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
    }
  }
}

/**
 * The reconciliation sweep after a file that overlaps a SIE import: one scoped
 * run per enabled cash account. At 0.9 and above it links, the 0.75-0.89 band
 * persists as reviewable suggestions. Non-critical: rows stay in "Att bokföra"
 * for manual matching, and the import is done. A sweep that did not finish is
 * handed to the retry of the covering SIE import's own sweep
 * (reopenSIEBankSweep): nothing else sweeps these rows again.
 */
async function sweepOverlap(ctx: OperationContext, importId: string, sieImportId: string | null, dateFrom?: string, dateTo?: string): Promise<void> {
  const { supabase, companyId, userId, log } = ctx
  try {
    const sweep = await runUnattendedReconciliationSweep(supabase, companyId, userId, { dateFrom, dateTo })
    const { error: stampError } = await supabase
      .from('bank_file_imports')
      .update({ sie_sweep: toSweepSummary(sweep, { dateFrom, dateTo }) })
      .eq('id', importId)
      .eq('company_id', companyId)
    // The links and suggestions are already written; only the UI summary is
    // missing. Say so instead of letting the sweep look unrun.
    if (stampError) log.warn('failed to stamp sie_sweep summary on bank_file_imports', stampError)
    if (sweep.applied > 0 || sweep.suggested > 0) {
      log.info('post-import SIE reconciliation sweep', {
        applied: sweep.applied, suggested: sweep.suggested, unmatched: sweep.unmatched,
      })
    }
    if (sweep.errors > 0) {
      log.warn('post-import SIE reconciliation sweep did not finish', {
        importId, errors: sweep.errors, retried: await reopenSIEBankSweep(companyId, sieImportId),
      })
    }
  } catch (err) {
    log.warn('post-import SIE reconciliation sweep failed', {
      importId, message: err instanceof Error ? err.message : String(err), retried: await reopenSIEBankSweep(companyId, sieImportId),
    })
  }
}
