import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getReconciliationStatus as getBankReconciliationStatus } from './bank-reconciliation'
import { checkBankBalance, type BankBalanceCheckResult } from './bank-balance-check'
import { readStatementBalance } from './statement-balance'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { getSkattekontoReconciliationStatus, isSkattekontoLedgerAccount } from './skattekonto-reconciliation'
import {
  bankAccountKey,
  isOutsideTruthStale,
  parseAccountKey,
  ReconciliationFailedReadSchema,
  SKATTEKONTO_ACCOUNT_KEY,
  type BridgeLine,
  type ReconciliationAccount,
  type ReconciliationFailedRead,
  type ReconciliationStatus,
} from './schemas'
import { getLatestSignoff, getLatestSignoffs } from './signoff-store'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { supersededTwins } from '@/lib/cash-accounts/twins'
import { readUnbookedMovements, type UnbookedBalanceTarget } from './unbooked-balance'
import { getManualReconciliationStatus, listManualAccounts, loadBalanceSheetSnapshot, type BalanceSheetSnapshot } from './manual-reconciliation'

const log = createLogger('reconciliation/service')

/**
 * The account-keyed reconciliation facade: one engine, three doors.
 *
 * The dashboard routes, the public v1 API and the MCP tools all call these
 * functions; none of them re-implements bank or skattekonto logic. Kind
 * adapters (bank via bank-reconciliation.ts, skattekonto via
 * skattekonto-reconciliation.ts, every other balance account via
 * manual-reconciliation.ts) hang off `account_key`, so adding an account
 * type is one adapter, never a new set of endpoints.
 *
 * Core runs with zero extensions: the skattekonto adapter reads the core
 * `skattekonto_transactions` table and the snapshot row the extension leaves
 * in `extension_data`, and simply reports "not configured" when neither
 * exists.
 */

export interface ListAccountsOptions {
  today?: string
  /** Compute status per account (N reads). Default true; the rail needs it. */
  withStatus?: boolean
  /** Include manually reconciled ledger accounts. Default true. */
  includeManual?: boolean
  /**
   * Add balance_with_unbooked (lib/reconciliation/unbooked-balance.ts) to the accounts that
   * carry a booked balance: Konton's third figure. Off by default (more reads).
   */
  includeUnbooked?: boolean
  /** Window for the bank bridge ("i perioden"). Defaults to the calendar year of `today`. */
  windowFrom?: string
  windowTo?: string
  /**
   * The balances through windowTo when the caller reads them anyway
   * (loadBalanceSheetSnapshot(windowTo)): the manual accounts use them and,
   * through loadSpecificationAmounts, share their specification reads.
   */
  balanceSheet?: Promise<BalanceSheetSnapshot | null>
}

interface CashAccountRow {
  id: string
  name: string | null
  ledger_account: string
  currency: string | null
  iban: string | null
  enabled: boolean | null
  is_primary: boolean
  source: string | null
  bank_connection_id: string | null
  bank_name?: string | null
  balance: number | null
  available_balance: number | null
  balance_updated_at: string | null
  balance_reference: unknown
  created_at: string
}

function defaultWindow(today: string): { from: string; to: string } {
  return { from: `${today.slice(0, 4)}-01-01`, to: today }
}

/**
 * When the account last had contact with the bank: the later of the newest
 * transaction and the connection's `last_synced_at`. The transaction alone
 * reads a quiet account as stale while its connection syncs every hour.
 * `connectionSyncedAt` is the pre-read value for the list path; `undefined`
 * means look it up (the single-account path). Null says there was none.
 * Undefined says it could not be read: with either read missing the later of
 * the two is not known, and it costs only this time, never the status.
 */
async function latestBankSyncAt(
  supabase: SupabaseClient,
  companyId: string,
  account: Pick<CashAccountRow, 'id' | 'bank_connection_id'>,
  connectionSyncedAt?: string | null,
): Promise<string | null | undefined> {
  const unread = (error: { message: string }): undefined => {
    log.warn('bank sync time read failed', { companyId, cashAccountId: account.id, error: error.message })
  }
  const { data, error } = await supabase
    .from('transactions')
    .select('created_at')
    .eq('company_id', companyId)
    .eq('cash_account_id', account.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) return unread(error)
  const lastTransactionAt = (data?.created_at as string | undefined) ?? null

  let lastSyncedAt = connectionSyncedAt ?? null
  if (connectionSyncedAt === undefined && account.bank_connection_id) {
    const { data: connection, error: connectionError } = await supabase
      .from('bank_connections')
      .select('last_synced_at')
      .eq('id', account.bank_connection_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (connectionError) return unread(connectionError)
    lastSyncedAt = (connection?.last_synced_at as string | undefined) ?? null
  }

  if (!lastSyncedAt) return lastTransactionAt
  if (!lastTransactionAt) return lastSyncedAt
  return lastSyncedAt > lastTransactionAt ? lastSyncedAt : lastTransactionAt
}

/** Whether what latestBankSyncAt answered is too old to go by. A time that could not be read is not called old. */
function isSyncStale(syncedAt: string | null | undefined, today: string): boolean {
  return syncedAt !== undefined && isOutsideTruthStale(syncedAt, today)
}

/** Bridge lines for the bank kind, mirroring the #1737 status card. */
function bankBridge(status: Awaited<ReturnType<typeof getBankReconciliationStatus>>, accountNumber: string): BridgeLine[] {
  const lines: BridgeLine[] = [
    {
      key: 'bank_transactions',
      label_sv: 'Rörelse på banken i perioden',
      label_en: 'Movement on the bank in the period',
      amount: status.bank_transaction_total,
      count: null,
      items_bucket: null,
    },
    {
      key: 'unmatched_external',
      label_sv: 'Omatchade banktransaktioner',
      label_en: 'Unmatched bank transactions',
      amount: roundOre(-status.unmatched_transaction_total),
      count: status.unmatched_transaction_count,
      items_bucket: 'unmatched_external',
    },
  ]
  if (status.unmatched_gl_line_total !== null) {
    lines.push({
      key: 'unmatched_ledger',
      label_sv: `Verifikationer på ${accountNumber} utan banktransaktion`,
      label_en: `Vouchers on ${accountNumber} without a bank transaction`,
      amount: status.unmatched_gl_line_total,
      count: status.unmatched_gl_line_count,
      items_bucket: 'unmatched_ledger',
    })
  }
  // Verifikat settled against a verifikat dated outside the window (a wrong
  // booking corrected the month after): explained, so not in the line above,
  // but their amounts are still part of this period's difference.
  if (status.settled_gl_entry_count > 0) {
    lines.push({
      key: 'settled_ledger',
      label_sv: `Verifikationer på ${accountNumber} kopplade mot verifikat utanför perioden`,
      label_en: `Vouchers on ${accountNumber} settled against vouchers outside the period`,
      amount: status.settled_gl_line_total,
      count: status.settled_gl_entry_count,
      items_bucket: 'matched',
    })
  }
  if (status.ignored_transaction_count > 0) {
    lines.push({
      key: 'ignored',
      label_sv: 'Ignorerade transaktioner',
      label_en: 'Ignored transactions',
      amount: status.ignored_transaction_total,
      count: status.ignored_transaction_count,
      items_bucket: 'ignored',
    })
  }
  // Verifikat dated before the bank's history are outside the comparison
  // (crm#1221): the ledger side then starts where the bank's does. They are
  // no bridge line; the bank block carries their count and total.
  const from = status.before_history_count > 0 ? status.history_start : null
  lines.push({
    key: 'ledger_balance',
    label_sv: from ? `Bokfört på ${accountNumber} från ${from}` : `Bokfört på ${accountNumber} i perioden`,
    label_en: from ? `Booked on ${accountNumber} from ${from}` : `Booked on ${accountNumber} in the period`,
    amount: status.gl_1930_period_movement,
    count: null,
    items_bucket: null,
  })
  return lines
}

async function bankStatus(
  supabase: SupabaseClient,
  companyId: string,
  account: CashAccountRow,
  window: { from: string; to: string },
  today: string,
  /** The account's sync time, which the list reads for its row anyway. */
  syncedAtRead: Promise<string | null | undefined> = latestBankSyncAt(supabase, companyId, account),
): Promise<ReconciliationStatus> {
  const currency = account.currency ?? 'SEK'
  const [raw, syncedAt] = await Promise.all([
    getBankReconciliationStatus(
      supabase,
      companyId,
      window.from,
      window.to,
      account.ledger_account,
      currency,
      account.id,
      Boolean(account.is_primary),
    ),
    syncedAtRead,
  ])
  const stale = isSyncStale(syncedAt, today)
  // The bank-reported (booked) balance, mirrored from the last PSD2 balance
  // refresh. Point-in-time and dated by balance_updated_at, NOT by any
  // through-date a caller asks for. It therefore lives ONLY in the bank block
  // below, never in external_balance: sign-off persists external_balance into
  // account_reconciliations and bokslutsbilagor computes closing - external
  // from that row, so a today-balance stored on a balansdag sign-off would
  // print a phantom differens in the year-end appendix (skeptic finding,
  // PR #2118). difference/unexplained stay transaction-based for the same
  // reason. A balance without its timestamp is unusable (age unknown), so
  // both fields are exposed only as a pair.
  const reportedBalance =
    account.balance == null || account.balance_updated_at == null
      ? null
      : Number(account.balance)
  const reportedAvailable =
    reportedBalance == null || account.available_balance == null
      ? null
      : Number(account.available_balance)
  // No bank row at all on the account, from any source (the feed, a bank
  // file, the API): there is no outside side to compare with, so nothing is
  // avstämt, however equal two zeros are. A connected account the bank has
  // delivered nothing for read "Banken och bokföringen stämmer" (PH 195).
  const noBankRows =
    raw.history_start === null && raw.bank_transaction_count === 0 && raw.ignored_transaction_count === 0
  return {
    account_key: bankAccountKey(account.id),
    kind: 'bank',
    account_number: account.ledger_account,
    currency,
    window: { from: window.from, to: window.to },
    as_of: new Date().toISOString(),
    stale,
    ...(syncedAt === undefined ? { synced_at_unread: true as const } : {}),
    external_balance: null,
    ledger_balance: raw.gl_1930_period_movement,
    difference: raw.difference,
    unexplained_difference: raw.unexplained_difference,
    is_reconciled: raw.is_reconciled && !noBankRows,
    bridge: bankBridge(raw, account.ledger_account),
    counts: {
      proposed: 0,
      unmatched_external: raw.unmatched_transaction_count,
      unmatched_ledger: raw.unmatched_gl_line_count,
      matched: raw.matched_count,
      ignored: raw.ignored_transaction_count,
    },
    skattekonto: null,
    bank: {
      ...(raw as unknown as Record<string, unknown>),
      // What the bank itself reports for the account (F7): booked +
      // available + when it was fetched. Distinct from the movement fields.
      bank_reported_balance: reportedBalance,
      bank_reported_available_balance: reportedAvailable,
      bank_balance_updated_at: reportedBalance == null ? null : account.balance_updated_at,
      // True when the account holds no bank row at all: the page says that
      // instead of a verdict, and the status is never avstämt (PH 195).
      no_bank_rows: noBankRows,
    },
  }
}

function stateOf(status: ReconciliationStatus | null): ReconciliationAccount['status'] {
  if (!status) return null
  const state = status.is_reconciled
    ? 'reconciled'
    : status.stale
      ? 'stale'
      : 'open'
  return {
    state,
    as_of: status.as_of,
    unexplained_difference: status.unexplained_difference,
    open_counts: {
      proposed: status.counts.proposed,
      unmatched_external: status.counts.unmatched_external,
      unmatched_ledger: status.counts.unmatched_ledger,
    },
  }
}

export interface ReconciliationAccountsRead {
  accounts: ReconciliationAccount[]
  /** What could not be read, so what the list does not hold; empty when it is whole. */
  failed_reads: ReconciliationFailedRead[]
}

/**
 * Every account with an outside truth, as the side list shows them: enabled
 * cash accounts (deduplicated per IBAN + currency, the reconnect-duplicate
 * case) plus the skattekonto when the
 * company has a saldo snapshot or rows.
 *
 * A failed read costs only its own part of the list, never the rest, and is
 * named in failed_reads: a caller that shows the list says so.
 */
export async function readReconciliationAccounts(
  supabase: SupabaseClient,
  companyId: string,
  options: ListAccountsOptions = {},
): Promise<ReconciliationAccountsRead> {
  const { accounts, failures } = await readAccounts(supabase, companyId, options)
  return { accounts, failed_reads: ReconciliationFailedReadSchema.options.filter((read) => failures.has(read)) }
}

/**
 * The same list for a caller that says something about every account in it
 * ("alla balanskonton är signerade", a checklist step that does not apply).
 * An account left out because its read failed would count as one the company
 * does not have, so that failure is thrown. An account whose status alone
 * could not be read is in the list, with status null.
 */
export async function listReconciliationAccounts(
  supabase: SupabaseClient,
  companyId: string,
  options: ListAccountsOptions = {},
): Promise<ReconciliationAccount[]> {
  const { accounts, failures } = await readAccounts(supabase, companyId, options)
  for (const [read, error] of failures) {
    if (read !== 'account_status') throw error
  }
  return accounts
}

async function readAccounts(
  supabase: SupabaseClient,
  companyId: string,
  options: ListAccountsOptions,
): Promise<{ accounts: ReconciliationAccount[]; failures: Map<ReconciliationFailedRead, unknown> }> {
  const failures = new Map<ReconciliationFailedRead, unknown>()
  const today = options.today ?? todayIsoStockholm()
  const withStatus = options.withStatus ?? true
  const window = {
    from: options.windowFrom ?? defaultWindow(today).from,
    to: options.windowTo ?? defaultWindow(today).to,
  }

  const cashAccountsRead = supabase
    .from('cash_accounts')
    .select('id, name, ledger_account, currency, iban, enabled, is_primary, source, bank_connection_id, bank_name, balance, available_balance, balance_updated_at, balance_reference, created_at')
    .eq('company_id', companyId)
    .eq('enabled', true)
    .order('is_primary', { ascending: false })
    .order('ledger_account', { ascending: true })
  // Latest active sign-off per account, one query, read alongside the cash
  // accounts; the rail shows "avstämt t.o.m." next to the live status. A
  // failed read must not hide the accounts.
  const signoffsRead = getLatestSignoffs(supabase, companyId).catch((err) => {
    failures.set('signoffs', err)
    log.warn('sign-off read failed', { companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  })
  const { data, error } = await cashAccountsRead
  if (error) throw new Error(`Kunde inte hämta kassakonton: ${error.message}`)
  const cashAccounts = (data ?? []) as CashAccountRow[]

  // Reconnect duplicates: a rail folds the superseded row away, never drops it
  // silently, it may still hold unlinked rows.
  const twins = await supersededTwins(supabase, companyId, cashAccounts)
  const supersededBy = new Map([...twins].map(([id, keeper]) => [id, bankAccountKey(keeper)]))

  const signoffs = await signoffsRead

  // One read per company for the connections: bank_name resolves the logo,
  // last_synced_at dates the account. A failed read costs the logos and the
  // dates, never the list.
  const bankNameByConnection = new Map<string, string>()
  const syncedAtByConnection = new Map<string, string | null>()
  const connectionIds = [...new Set(cashAccounts.map((a) => a.bank_connection_id).filter((x): x is string => !!x))]
  let connectionsUnread = false
  if (connectionIds.length > 0) {
    const { data: connRows, error: connError } = await supabase
      .from('bank_connections')
      .select('id, bank_name, last_synced_at')
      .in('id', connectionIds)
    if (connError) {
      connectionsUnread = true
      log.warn('bank_connections read failed; monograms instead of logos', { companyId, error: connError.message })
    }
    for (const r of (connRows ?? []) as Array<{ id: string; bank_name: string | null; last_synced_at: string | null }>) {
      if (r.bank_name) bankNameByConnection.set(r.id, r.bank_name)
      syncedAtByConnection.set(r.id, r.last_synced_at)
    }
  }

  // The three groups read independently: the bank accounts, the skattekonto
  // and the rest of the balance sheet.
  const bankAccountsRead = Promise.all(
    cashAccounts.map(async (a): Promise<ReconciliationAccount> => {
      let status: ReconciliationStatus | null = null
      // One read of the sync time serves both the status and the row. Without
      // the connection's half it is not known, and is not asked for again.
      const syncedAtRead =
        a.bank_connection_id && connectionsUnread
          ? Promise.resolve(undefined)
          : latestBankSyncAt(supabase, companyId, a, (a.bank_connection_id && syncedAtByConnection.get(a.bank_connection_id)) || null)
      if (withStatus) {
        try {
          status = await bankStatus(supabase, companyId, a, window, today, syncedAtRead)
        } catch (err) {
          log.warn('bank status failed for account', {
            companyId,
            cashAccountId: a.id,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      const syncedAt = await syncedAtRead
      // No balance from a bank connection: the saldo the imported rows themselves carry
      // (statement files with a saldo column), dated by its day. Never stored, so a later PSD2 balance wins.
      const statement = a.balance == null && !a.bank_connection_id
        ? await readStatementBalance(supabase, companyId, a.id).catch((err) => {
          // No statement saldo is shown as no balance; the account still lists.
          log.warn('statement balance failed for account', {
            companyId,
            cashAccountId: a.id,
            error: err instanceof Error ? err.message : String(err),
          })
          return null
        })
        : null
      return {
        account_key: bankAccountKey(a.id),
        kind: 'bank',
        account_number: a.ledger_account,
        name: a.name ?? `Bankkonto ${a.ledger_account}`,
        currency: a.currency ?? 'SEK',
        logo_url: bankLogoUrl(a.bank_connection_id ? bankNameByConnection.get(a.bank_connection_id) : null, a.bank_name, a.name),
        source: {
          type: a.bank_connection_id ? 'psd2' : a.source === 'file' ? 'bank_file' : 'manual',
          synced_at: syncedAt ?? null,
          ...(syncedAt === undefined ? { synced_at_unread: true as const } : {}),
          stale: isSyncStale(syncedAt, today),
        },
        status: stateOf(status),
        superseded_by: supersededBy.get(a.id) ?? null,
        signed_off_through: signoffs?.get(bankAccountKey(a.id))?.through_date ?? null,
        balance: a.balance ?? statement?.balance ?? null,
        balance_at: a.balance != null ? (a.balance_updated_at ?? null) : (statement?.date ?? null),
      }
    }),
  )

  const skattekontoRead = (async (): Promise<ReconciliationAccount | null> => {
    const s = await getSkattekontoReconciliationStatus(supabase, companyId, { today })
    if (s) {
      return {
        account_key: SKATTEKONTO_ACCOUNT_KEY,
        kind: 'skattekonto',
        account_number: s.account_number,
        name: 'Skattekonto',
        currency: 'SEK',
        logo_url: '/logos/skatteverket_color.svg',
        source: {
          type: 'skatteverket_api',
          synced_at: s.skattekonto?.fetched_at ?? null,
          stale: s.stale,
        },
        status: s.skattekonto?.fetched_at ? stateOf(s) : { ...stateOf(s)!, state: 'not_configured' },
        superseded_by: null,
        signed_off_through: signoffs?.get(SKATTEKONTO_ACCOUNT_KEY)?.through_date ?? null,
        // Skatteverket's saldo: the skattekonto has no cash account to read it from.
        balance: s.external_balance,
        balance_at: s.skattekonto?.fetched_at ?? null,
      } satisfies ReconciliationAccount
    }
    return null
  })().catch((err) => {
    failures.set('skattekonto', err)
    log.warn('skattekonto status failed', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  })

  // The rest of the balance sheet: every account the two feeds above do not
  // own, reconciled against a system specification or the signer's underlag.
  // A failed read costs only this group, never the bank or skattekonto rows.
  // The skattekonto's own account leaves the list once that read answers (it
  // carries no specification, so nothing else about the list depends on it).
  // The books through today, once: the booked balance beside each bank and skattekonto row, and
  // the manual accounts' balances when they are read through today as well.
  const booksToday: Promise<BalanceSheetSnapshot | null> = (window.to === today && options.balanceSheet
    ? options.balanceSheet
    : loadBalanceSheetSnapshot(supabase, companyId, today)
  ).catch((err) => {
    log.warn('booked balances failed', { companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  })
  const manualRead = options.includeManual === false ? Promise.resolve([]) : listManualAccounts(supabase, companyId, {
    asOf: window.to,
    balanceSheet: options.balanceSheet ?? (window.to === today ? booksToday : undefined),
    exclude: new Set<string>(cashAccounts.map((a) => a.ledger_account)),
    signoffs,
    withStatus,
  }).catch((err): ReconciliationAccount[] => {
    failures.set('manual', err)
    log.warn('manual accounts failed', { companyId, error: err instanceof Error ? err.message : String(err) })
    return []
  })

  const [bankAccounts, skattekonto, manual, books] = await Promise.all([bankAccountsRead, skattekontoRead, manualRead, booksToday])
  // Which account the skattekonto is on is not known when its read failed, so
  // neither of the two it can be on is listed as one nobody else keeps.
  const manualAccounts = manual.filter((a) =>
    failures.has('skattekonto') ? !isSkattekontoLedgerAccount(a.account_number) : a.account_number !== skattekonto?.account_number,
  )

  // An account without lines this year has booked 0 (its IB carried in or none at all). The books
  // are in the ledger currency: an account in another currency gets no booked balance (its own currency's figure
  // beside a SEK one would compare 100 EUR with 1 100 kr).
  const booked = (a: ReconciliationAccount): ReconciliationAccount =>
    books && isLedgerCurrency(a.currency) ? { ...a, booked_balance: books.rows.get(a.account_number)?.closing_balance ?? 0 } : a
  const listed = [...bankAccounts.map(booked), ...(skattekonto ? [booked(skattekonto)] : [])]
  const primaryCashAccountId = cashAccounts.find((a) => a.is_primary)?.id ?? null
  const withUnbooked = options.includeUnbooked && books ? await addUnbooked(supabase, companyId, listed, today, primaryCashAccountId) : listed
  const accounts = [...withUnbooked, ...manualAccounts]
  // One rule for every kind: a status that was asked for and is not there could not be read.
  if (withStatus && accounts.some((account) => account.status === null)) failures.set('account_status', null)
  // Null says an account was never signed off, which is not known here.
  if (failures.has('signoffs')) for (const account of accounts) delete account.signed_off_through
  return { accounts, failures }
}

/**
 * Each listed account's booked balance plus what is open on it (lib/reconciliation/unbooked-balance.ts),
 * as balance_with_unbooked. A failed read leaves the field out: the page then shows two balances, never
 * a third that misses rows.
 */
async function addUnbooked(
  supabase: SupabaseClient,
  companyId: string,
  accounts: ReconciliationAccount[],
  today: string,
  /** The primary cash account: its reconciliation holds the unassigned bank rows, so its balance does too. */
  primaryCashAccountId: string | null = null,
): Promise<ReconciliationAccount[]> {
  const targets = accounts.flatMap((a): UnbookedBalanceTarget[] => {
    if (a.booked_balance == null) return []
    if (a.account_key === SKATTEKONTO_ACCOUNT_KEY) return [{ cashAccountId: null, ledgerAccount: a.account_number, currency: a.currency }]
    const key = parseAccountKey(a.account_key)
    return key?.kind === 'bank'
      ? [{ cashAccountId: key.cashAccountId, ledgerAccount: a.account_number, currency: a.currency, ...(key.cashAccountId === primaryCashAccountId ? { isPrimary: true } : {}) }]
      : []
  })
  if (targets.length === 0) return accounts
  try {
    const moved = await readUnbookedMovements(supabase, companyId, targets, today)
    return accounts.map((a) => {
      if (a.booked_balance == null) return a
      const key = parseAccountKey(a.account_key)
      const delta =
        a.account_key === SKATTEKONTO_ACCOUNT_KEY
          ? moved.skattekonto
          : key?.kind === 'bank'
            ? (moved.byCashAccount.get(key.cashAccountId) ?? 0) + (moved.byCashAccount.get(`ledger:${a.account_number}`) ?? 0)
            : null
      return delta == null ? a : { ...a, balance_with_unbooked: roundOre(a.booked_balance + delta) }
    })
  } catch (err) {
    log.warn('unbooked balances failed', { companyId, error: err instanceof Error ? err.message : String(err) })
    return accounts
  }
}

export interface GetAccountStatusOptions {
  today?: string
  windowFrom?: string | null
  windowTo?: string | null
  /**
   * Bank accounts: read bank.balance_check at the end of this day instead of
   * the bank's own day for its last balance (a sign-off's through_date).
   */
  balanceCheckOn?: string | null
}

/**
 * The bridge for one account. Returns null when the key does not resolve to
 * an account of this company (callers map that to 404).
 */
export async function getAccountStatus(
  supabase: SupabaseClient,
  companyId: string,
  accountKey: string,
  options: GetAccountStatusOptions = {},
): Promise<ReconciliationStatus | null> {
  const parsed = parseAccountKey(accountKey)
  if (!parsed) return null
  const today = options.today ?? todayIsoStockholm()

  let status: ReconciliationStatus | null = null
  if (parsed.kind === 'skattekonto') {
    status = await getSkattekontoReconciliationStatus(supabase, companyId, {
      today,
      windowFrom: options.windowFrom ?? null,
      windowTo: options.windowTo ?? null,
    })
  }

  if (parsed.kind === 'bank') {
    const { data, error } = await supabase
      .from('cash_accounts')
      .select('id, name, ledger_account, currency, iban, enabled, is_primary, source, bank_connection_id, balance, available_balance, balance_updated_at, balance_reference, created_at')
      .eq('company_id', companyId)
      .eq('id', parsed.cashAccountId)
      .maybeSingle()
    if (error) throw new Error(`Kunde inte hämta kassakonto: ${error.message}`)
    if (!data) return null
    const window = {
      from: options.windowFrom ?? defaultWindow(today).from,
      to: options.windowTo ?? defaultWindow(today).to,
    }
    const account = data as CashAccountRow
    // The bank's balance against the books on the bank's own day (or on
    // balanceCheckOn), beside the movement bridge (lib/reconciliation/bank-balance-check.ts). Read for one
    // account only: the rail stays one status read per account. A failed read
    // costs this block, never the status, and says so (READ_FAILED).
    const [bank, balanceCheck] = await Promise.all([
      bankStatus(supabase, companyId, account, window, today),
      (options.balanceCheckOn
        ? checkBankBalance(supabase, companyId, account, { on: options.balanceCheckOn })
        : checkBankBalance(supabase, companyId, account)
      ).catch((err): BankBalanceCheckResult => {
        log.warn('bank balance check failed', {
          companyId,
          cashAccountId: account.id,
          error: err instanceof Error ? err.message : String(err),
        })
        return { check: null, refusal: 'READ_FAILED' }
      }),
    ])
    status = bank
    status.bank = {
      ...status.bank,
      balance_check: balanceCheck.check,
      balance_check_refusal: balanceCheck.refusal,
    }
  }
  if (parsed.kind === 'manual') {
    status = await getManualReconciliationStatus(supabase, companyId, parsed.accountNumber, {
      today,
      asOf: options.windowTo ?? today,
    })
  }
  if (!status) return null

  // The latest active sign-off rides along on every status read (page, v1,
  // MCP) so "avstämt t.o.m." never needs a second call. Left out when it
  // could not be read: null says there is none.
  try {
    status.signoff = await getLatestSignoff(supabase, companyId, accountKey)
  } catch (err) {
    log.warn('sign-off read failed', { companyId, accountKey, error: err instanceof Error ? err.message : String(err) })
  }

  // A manual account without a system specification has no live outside
  // balance; the one the signer stated for this very balansdag is the
  // attested truth, so the status shows it instead of "okänt".
  if (
    status.kind === 'manual' &&
    status.external_balance == null &&
    status.signoff &&
    status.signoff.external_balance != null &&
    status.signoff.through_date === status.as_of.slice(0, 10)
  ) {
    const external = status.signoff.external_balance
    const difference = status.ledger_balance == null ? null : roundOre(status.ledger_balance - external)
    status.external_balance = external
    status.difference = difference
    status.unexplained_difference = difference
    status.is_reconciled = difference != null && Math.abs(difference) < 0.005
  }
  return status
}
