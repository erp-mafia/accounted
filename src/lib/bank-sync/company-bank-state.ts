/**
 * How far a company has come with connecting its bank, as one answer: what
 * Hem's getting-started step, its chips, its empty list and the books act say
 * about the bank, and where each sends the person on. They each asked only
 * whether an active connection exists, so a connection that waits for its
 * accounts, that the bank refused, or that was left half way read as never
 * started, while the transactions page asked for the accounts.
 *
 * The reading is pure: the caller brings the rows (readBankStateRows) and says
 * when it is. A failed read is not an answer: the caller then keeps what it
 * shows without one, never a state from missing rows.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { OPEN_PAYMENTS_AGGREGATOR } from '@/lib/bank-sync/aggregator'
import { chooseAccountsHref } from '@/lib/bank-feed/connection-links'
import { awaitsAccountChoice } from '@/lib/transactions/bank-sync-chip-state'

/**
 * Every connection row of the company, its columns named: the row and its
 * consent_attempt also hold consent ids. The signing's own id is read only for
 * whether there is one, and no state carries it. Written out in the call, where
 * the column guard (tests/schema) reads it. `last_sie_sweep` rides along for
 * what the active connection matched.
 */
export function readBankStateRows(supabase: SupabaseClient, companyId: string) {
  return supabase
    .from('bank_connections')
    .select('id, status, aggregator, bank_name, consent_expires, created_at, last_synced_at, initial_sync_completed_at, superseded_by, authorization_id, last_sie_sweep, attempt_state:consent_attempt->>state, attempt_started_at:consent_attempt->>started_at, attempt_co_signing:consent_attempt->>co_signing, attempt_failure_code:consent_attempt->>failure_code')
    .eq('company_id', companyId)
}

export interface BankStateRow {
  id: string
  status: string | null
  aggregator?: string | null
  bank_name?: string | null
  consent_expires?: string | null
  created_at?: string | null
  last_synced_at?: string | null
  initial_sync_completed_at?: string | null
  superseded_by?: string | null
  /** The signing at the bank; absent when the bank never started one. */
  authorization_id?: string | null
  attempt_state?: string | null
  attempt_started_at?: string | null
  /** 'true' on an attempt that waits for a second signatory, as ->> answers it. */
  attempt_co_signing?: string | null
  attempt_failure_code?: string | null
}

/** The connection a state continues. */
export interface BankStateConnection {
  id: string
  aggregator: string | null
}

export type CompanyBankState =
  /** A live connection: nothing to say. */
  | { kind: 'active' }
  /** The only connections there are have ended or failed: renewed under the bank settings. */
  | { kind: 'attention'; bankName: string | null }
  /** Authorised at the bank, and the account choice was never saved: nothing is fetched. */
  | { kind: 'choose_accounts'; bankName: string | null; connection: BankStateConnection }
  /** A BankID under way, or one that waits for a second signatory. */
  | { kind: 'signing'; bankName: string | null; connection: BankStateConnection }
  /** The bank refused the latest attempt. */
  | { kind: 'refused'; bankName: string | null; failureCode: string | null }
  /** The latest attempt was left before the bank was connected. */
  | { kind: 'abandoned'; bankName: string | null }
  /** Nothing started, or only connections that worked and were removed. */
  | { kind: 'none' }

/** A state with something to say and somewhere to go on to. */
export type UnfinishedBankState = Exclude<CompanyBankState, { kind: 'active' | 'none' }>

/**
 * How long an unsigned attempt reads as under way. The bank feed's cron sweeps
 * it at the same age (lib/bank-feed/cron.ts STALE_ATTEMPT_MS, a server module).
 */
export const SIGNING_FOR_MS = 60 * 60 * 1000

function startedAt(row: BankStateRow): number {
  const at = Date.parse(row.attempt_started_at ?? row.created_at ?? '')
  return Number.isNaN(at) ? 0 : at
}

/** Newest first, so the row a state names is the one the person last worked on. */
function newestFirst(rows: readonly BankStateRow[]): BankStateRow[] {
  return [...rows].sort((a, b) => startedAt(b) - startedAt(a))
}

function connectionOf(row: BankStateRow): BankStateConnection {
  return { id: row.id, aggregator: row.aggregator ?? null }
}

export function companyBankState(rows: readonly BankStateRow[], now: number): CompanyBankState {
  if (rows.some((row) => row.status === 'active')) return { kind: 'active' }
  const sorted = newestFirst(rows)

  const ended = sorted.find((row) => row.status === 'expired' || row.status === 'error')
  if (ended) return { kind: 'attention', bankName: ended.bank_name ?? null }

  const choosing = sorted.find((row) => awaitsAccountChoice(row, now))
  if (choosing) return { kind: 'choose_accounts', bankName: choosing.bank_name ?? null, connection: connectionOf(choosing) }

  // Enable Banking keeps no word of an attempt, and takes no new connections
  // where Open Payments is on: its unsigned and removed rows say nothing here.
  const isAttempt = (row: BankStateRow) => row.aggregator === OPEN_PAYMENTS_AGGREGATOR
  const signing = sorted.find((row) => {
    if (row.status !== 'pending' || !isAttempt(row)) return false
    // A second signatory is waited for however long it takes, and however their own try went.
    if (row.attempt_co_signing === 'true' || row.attempt_state === 'partially_authorised') return true
    // A signing the bank never started has nothing to go on with.
    return row.attempt_state !== 'failed' && !!row.authorization_id && now - startedAt(row) < SIGNING_FOR_MS
  })
  if (signing) return { kind: 'signing', bankName: signing.bank_name ?? null, connection: connectionOf(signing) }

  // The latest thing that happened decides: a connection that worked and was
  // removed, or that another took over, is no attempt left behind, and it ends
  // what an older attempt had to say.
  const latest = sorted.find((row) => row.status === 'pending' || row.status === 'revoked')
  if (!latest || !isAttempt(latest) || latest.superseded_by || latest.initial_sync_completed_at || latest.last_synced_at) return { kind: 'none' }
  if (latest.attempt_state === 'failed') {
    return { kind: 'refused', bankName: latest.bank_name ?? null, failureCode: latest.attempt_failure_code ?? null }
  }
  return { kind: 'abandoned', bankName: latest.bank_name ?? null }
}

/** The state when it has something to say, else null: never started, connected, or not known. */
export function unfinishedBank(state: CompanyBankState | null | undefined): UnfinishedBankState | null {
  return !state || state.kind === 'active' || state.kind === 'none' ? null : state
}

/**
 * Where the person goes on from a state. `connectHref` is where a bank is
 * connected from the start, which a refused or abandoned attempt needs: the
 * bank keeps nothing of it to continue.
 */
export function unfinishedBankHref(state: UnfinishedBankState, connectHref: string): string {
  if (state.kind === 'choose_accounts' || state.kind === 'signing') return chooseAccountsHref(state.connection)
  return state.kind === 'attention' ? '/settings/banking' : connectHref
}

/** Whether a statement file is offered beside another try: where the bank said no, or the person stopped. */
export function offersStatementFile(state: UnfinishedBankState): boolean {
  return state.kind === 'refused' || state.kind === 'abandoned'
}
