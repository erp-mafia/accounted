import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { ensureManualCashAccount } from '@/lib/cash-accounts/service'
import { ensureChartAccount } from '@/lib/cash-accounts/invoice-payee'
import { currencyKey } from '@/lib/cash-accounts/ledger-slots'
import type { Logger } from '@/lib/logger'
import {
  PROVIDER_BALANCE_ACCOUNT,
  PROVIDER_BALANCE_DEFAULT_LEDGER,
  hasOtherProviderAccountBalance,
  isProviderOwnCurrencyBalance,
  providerBalanceAccount,
  providerBalanceName,
  providerBalanceStartLedger,
  providerCurrencyBalanceAccounts,
  providerCurrencyBalanceSlot,
  type PaymentProvider,
  type ProviderBalanceRow,
} from '@/lib/cash-accounts/provider-balance'

/**
 * The provider-balance rule (lib/cash-accounts/provider-balance.ts) read from
 * the database, and the balance accounts it makes. Server only: the rule
 * itself is browser-safe, this is not.
 *
 * `account` is the provider account (Stripe's acct_ id) whose balance is
 * read; a company may connect several. Without it, the balance that names no
 * account: the one of a company that has connected one.
 */

/**
 * Whether the company has (or had) the provider's feed: an unmarked account
 * on 1686 is its balance only where its feed created it. Stripe is the one
 * provider; its connections are the evidence.
 */
async function hasProviderFeed(supabase: SupabaseClient, companyId: string, provider: PaymentProvider): Promise<boolean> {
  if (provider !== 'stripe') return false
  const { data, error } = await supabase.from('stripe_connections').select('id').eq('company_id', companyId).limit(1)
  if (error) throw new Error(`stripe connections unreadable: ${error.message}`)
  return (data ?? []).length > 0
}

/**
 * The company's first connected provider account, null when it has none: the
 * earliest connection that is active, or whose account has a balance that
 * names it (a disconnected account's history stays on its numbers, 1686
 * included, also when its cash account moved off 1686), so a later account
 * never becomes first by the first one leaving. Its kronor balance is the one
 * that may book on 1686, the balances that name none are its, and the claim
 * names them after it (claimProviderBalanceAccounts). Throws when the read
 * fails.
 */
async function firstProviderAccount(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
): Promise<string | null> {
  if (provider !== 'stripe') return null
  const named = new Set(rows
    .filter((row) => row.payment_provider === provider && row.payment_provider_account)
    .map((row) => row.payment_provider_account as string))
  const { data, error } = await supabase
    .from('stripe_connections')
    .select('stripe_account_id, status')
    .eq('company_id', companyId)
    .order('connected_at', { ascending: true })
  if (error) throw new Error(`stripe connections unreadable: ${error.message}`)
  return ((data ?? []) as Array<{ stripe_account_id: string | null; status: string | null }>)
    .find((row) => !!row.stripe_account_id && (row.status === 'active' || named.has(row.stripe_account_id)))
    ?.stripe_account_id ?? null
}

/**
 * Whether `account` is the company's first connected provider account
 * (firstProviderAccount), or the company has none: its kronor balance may
 * start on 1686 (providerBalanceStartLedger). Throws when the read fails.
 */
async function isFirstProviderAccount(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
  account: string,
): Promise<boolean> {
  const first = await firstProviderAccount(supabase, companyId, rows, provider)
  return !first || first === account
}

/** The company's first connected provider account (firstProviderAccount), read. Throws when a read fails. */
export async function readFirstProviderAccount(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
): Promise<string | null> {
  return firstProviderAccount(supabase, companyId, await readProviderBalanceRows(supabase, companyId), provider)
}

/**
 * Whether a balance may book on 1686: the company's first connected
 * provider account's alone, since 1686 may carry its history and a further
 * account's balance read from it would start from another account's money.
 * The balance is the cash account `id`, else the one `account` would make
 * (without either: the balance that names none, the first's). A cash account
 * that names none is the first's too. Throws when a read fails.
 */
export async function mayBookOnDefaultLedger(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  balance: { id?: string | null; account?: string | null },
): Promise<boolean> {
  const rows = await readProviderBalanceRows(supabase, companyId)
  const owner = balance.id
    ? rows.find((row) => row.id === balance.id)?.payment_provider_account ?? null
    : balance.account ?? null
  return !owner || isFirstProviderAccount(supabase, companyId, rows, provider, owner)
}

/**
 * Whether `account` may read a balance that names no account as its own
 * (provider-balance.ts stampsOf): only the company's first connected account
 * (isFirstProviderAccount), whose balances those are, also while two accounts
 * connected at once wait for the claim to name them
 * (claimProviderBalanceAccounts). Undefined where it decides nothing: no
 * `account`, or no balance that names none. Throws when the read fails.
 */
async function readsUnnamed(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
  account: string | null | undefined,
): Promise<boolean | undefined> {
  if (!account) return undefined
  const unnamed = rows.some((row) => !row.bank_connection_id && (row.payment_provider === provider
    ? !row.payment_provider_account
    : !row.payment_provider && row.ledger_account === PROVIDER_BALANCE_DEFAULT_LEDGER))
  return unnamed ? isFirstProviderAccount(supabase, companyId, rows, provider, account) : undefined
}

/**
 * Where `account`'s balance in `currency` with no cash account yet starts
 * (providerBalanceStartLedger): the connections are read only when 1686 is
 * still free for it.
 */
async function startLedgerFor(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
  currency: string,
  account: string,
): Promise<string | null> {
  if (!providerBalanceStartLedger(rows, provider, currency, true)) return null
  return providerBalanceStartLedger(rows, provider, currency, await isFirstProviderAccount(supabase, companyId, rows, provider, account))
}

/** Every cash account of the company as the rule reads it. Throws when the read fails. */
export async function readProviderBalanceRows(
  supabase: SupabaseClient,
  companyId: string,
): Promise<ProviderBalanceRow[]> {
  // payment_provider (20261204141500) and payment_provider_account
  // (20261207160000) may apply after the code that reads them deploys: until
  // then no account is marked, or none names a provider account.
  let result: { data: unknown; error: { code?: string; message: string } | null } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account, bank_connection_id, payment_provider, payment_provider_account, currency')
    .eq('company_id', companyId)
  if (isMissingColumnError(result.error)) {
    result = await supabase
      .from('cash_accounts')
      .select('id, ledger_account, bank_connection_id, payment_provider, currency')
      .eq('company_id', companyId)
  }
  if (isMissingColumnError(result.error)) {
    result = await supabase
      .from('cash_accounts')
      .select('id, ledger_account, bank_connection_id, currency')
      .eq('company_id', companyId)
  }
  if (result.error) throw new Error(`cash accounts unreadable: ${result.error.message}`)
  return (result.data ?? []) as ProviderBalanceRow[]
}

/**
 * The balance account of the provider account in the provider's own currency
 * (SEK), read; null when it has none yet. Throws when the read fails.
 */
export async function readProviderBalanceAccount(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  account?: string | null,
): Promise<ProviderBalanceRow | null> {
  return ownBalanceOf(supabase, companyId, provider, await readProviderBalanceRows(supabase, companyId), account)
}

/**
 * The rule's answer for the provider's own currency, confirmed against its
 * feed when unmarked. `first` as readsUnnamed answers it, read here when not
 * given.
 */
async function ownBalanceOf(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  rows: readonly ProviderBalanceRow[],
  account?: string | null,
  first?: boolean,
): Promise<ProviderBalanceRow | null> {
  const found = providerBalanceAccount(
    rows, provider, undefined, account, first ?? (await readsUnnamed(supabase, companyId, rows, provider, account)),
  )
  if (!found || found.payment_provider === provider) return found
  return (await hasProviderFeed(supabase, companyId, provider)) ? found : null
}

/**
 * Whether the cash account `id` is a balance of the provider in its own
 * currency, of any of the company's provider accounts (marked, or the
 * unmarked one on 1686 where the company has the feed): it moves between
 * 1686 and the bank accounts. Throws when a read fails.
 */
export async function isProviderOwnBalanceAccount(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  id: string,
): Promise<boolean> {
  const rows = await readProviderBalanceRows(supabase, companyId)
  if (!isProviderOwnCurrencyBalance(rows, provider, id)) return false
  if (rows.find((row) => row.id === id)?.payment_provider === provider) return true
  return (await ownBalanceOf(supabase, companyId, provider, rows))?.id === id
}

/**
 * The ledger account an own-currency balance with no cash account yet books
 * on: 1686 for the company's first connected provider account (and without
 * `account`), null where the feed makes it on a free number the books have
 * never used (startLedgerFor).
 */
async function startLedgerOf(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly ProviderBalanceRow[],
  provider: PaymentProvider,
  account?: string | null,
): Promise<string | null> {
  if (!account) return PROVIDER_BALANCE_DEFAULT_LEDGER
  return startLedgerFor(supabase, companyId, rows, provider, PROVIDER_BALANCE_ACCOUNT[provider].currency, account)
}

/**
 * The provider account's balance account and the ledger account the balance
 * books on: the account's, else 1686, where the feed creates the company's
 * first one. A null `ledger` is a balance with no account yet that the feed
 * makes on a free number, which carries nothing. Throws when the read fails:
 * a caller that guessed 1686 would bind rows to a second account.
 */
export async function readProviderBalance(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  account?: string | null,
): Promise<{ account: ProviderBalanceRow | null; ledger: string | null }> {
  const rows = await readProviderBalanceRows(supabase, companyId)
  const found = await ownBalanceOf(supabase, companyId, provider, rows, account)
  return { account: found, ledger: found?.ledger_account ?? (await startLedgerOf(supabase, companyId, rows, provider, account)) }
}

/** The ledger account the provider account's balance books on (readProviderBalance). */
export async function providerBalanceLedger(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  account?: string | null,
): Promise<string | null> {
  return (await readProviderBalance(supabase, companyId, provider, account)).ledger
}

/**
 * Every ledger account the provider account's balances book on: its own
 * currency's (providerBalanceLedger) first, then each other currency's. The
 * backfill's "the books already hold this day" reads them all. Throws when
 * the read fails.
 */
export async function providerBalanceLedgers(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  account?: string | null,
): Promise<string[]> {
  const rows = await readProviderBalanceRows(supabase, companyId)
  const first = await readsUnnamed(supabase, companyId, rows, provider, account)
  const own = (await ownBalanceOf(supabase, companyId, provider, rows, account, first))?.ledger_account
    ?? (await startLedgerOf(supabase, companyId, rows, provider, account))
  const others = providerCurrencyBalanceAccounts(rows, provider, account, first).map((row) => row.ledger_account)
  return [...(own ? [own] : []), ...others.filter((ledger) => ledger !== own)]
}

/** Every free-use bank account (1931-1959) is taken: a balance that needs one cannot be had. */
export class NoFreeProviderBalanceNumberError extends Error {}

/** The cash account found on a balance's number is another provider account's balance. */
export class ProviderBalanceOwnedElsewhereError extends Error {
  readonly code = 'CASH_ACCOUNT_LEDGER_TAKEN'
}

/**
 * Throws ProviderBalanceOwnedElsewhereError when the cash account `id`, found
 * by its number, names another provider account than `account` (without
 * `account`: names any): a balance that moved onto the number after it was
 * read as free is that account's, and rows bound to it would mix two
 * accounts' money. Throws when the read fails.
 */
export async function assertProviderBalanceOwner(
  supabase: SupabaseClient,
  companyId: string,
  id: string,
  account: string | null,
): Promise<void> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('payment_provider_account')
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  // Before migration 20261207160000 no balance names an account.
  if (isMissingColumnError(error)) return
  if (error) throw new Error(`cash account unreadable: ${error.message}`)
  const named = (data as { payment_provider_account?: string | null } | null)?.payment_provider_account ?? null
  if (named !== null && named !== account) {
    throw new ProviderBalanceOwnedElsewhereError(`cash account ${id} is the balance of another provider account`)
  }
}

/** The provider account whose balance is made. */
export interface ProviderBalanceOwner {
  provider: PaymentProvider
  /** The provider account (Stripe's acct_ id). */
  account: string
  /** Its name (Stripe's display name): names the balance when the company has another account's too. */
  label: string | null
  /** The member the chart rows are made in the name of. */
  userId: string
}

/** Where a balance with no account yet is made, and under which name. */
interface BalancePlacement {
  /** Null when every free-use bank account is taken. */
  ledger: string | null
  /** The chart already names the number after the balance: no chart row to make. */
  named: boolean
  name: string
}

/**
 * Where the owner's balance in `currency` is made (see
 * ensureProviderBalanceAccount): 1686 for the company's first connected
 * account's own currency, else, in another currency, a 19xx number the chart
 * names after it, else the first free-use bank account no cash account holds
 * and the chart does not name. A further account's kronor balance never
 * takes a number the chart already has: the feed reads such a balance as
 * starting from nothing (startLedgerOf), and a named number may carry
 * another account's history (one whose balance moved on).
 */
async function placeProviderBalance(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly ProviderBalanceRow[],
  owner: Pick<ProviderBalanceOwner, 'provider' | 'account' | 'label'>,
  currency: string,
): Promise<BalancePlacement> {
  const { provider, account } = owner
  const label = hasOtherProviderAccountBalance(rows, provider, account) ? owner.label?.trim() || account : null
  const name = providerBalanceName(provider, currency, label)
  const start = await startLedgerFor(supabase, companyId, rows, provider, currency, account)
  if (start) return { ledger: start, named: false, name }
  const { data: chartRows, error: chartError } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name')
    .eq('company_id', companyId)
    .like('account_number', '19%')
  if (chartError) throw new Error(`chart of accounts unreadable: ${chartError.message}`)
  const chart = (chartRows ?? []) as Array<{ account_number: string; account_name: string | null }>
  const taken = new Set(rows.map((row) => row.ledger_account))
  const own = currencyKey(currency) === PROVIDER_BALANCE_ACCOUNT[provider].currency
  const named = own
    ? undefined
    : chart.find((row) => row.account_name === name && !taken.has(row.account_number))?.account_number
  return {
    ledger: named ?? providerCurrencyBalanceSlot(taken, chart.map((row) => row.account_number)),
    named: !!named,
    name,
  }
}

/**
 * The owner's balance account in the provider's own currency, or, when it
 * has none yet, the number and name it would be made on (null `ledger` when
 * every free-use bank account is taken). Read only: the Stripe panel shows
 * it, and a change of number starts from it. Throws when a read fails.
 */
export async function readOrPlanProviderBalance(
  supabase: SupabaseClient,
  companyId: string,
  owner: Pick<ProviderBalanceOwner, 'provider' | 'account' | 'label'>,
): Promise<{ account: ProviderBalanceRow | null; ledger: string | null; name: string | null }> {
  const rows = await readProviderBalanceRows(supabase, companyId)
  const found = await ownBalanceOf(supabase, companyId, owner.provider, rows, owner.account)
  if (found) return { account: found, ledger: found.ledger_account, name: null }
  const placed = await placeProviderBalance(supabase, companyId, rows, owner, PROVIDER_BALANCE_ACCOUNT[owner.provider].currency)
  return { account: null, ledger: placed.ledger, name: placed.name }
}

/**
 * The balance account of the provider account in `currency`, its id and its
 * number, made now when it has none, naming the provider account
 * (payment_provider_account) so no other account reads it as its own. The
 * company's first account's balance in its own currency goes on 1686
 * (providerBalanceStartLedger), made the way every manual account on a
 * number is, and refused when the account found there names another provider
 * account; one in another currency on a 19xx number the chart already names
 * after it ("Stripe-saldo USD") and no cash account holds; every other on the
 * first free-use bank account (1931-1959) that no cash account holds and the
 * chart does not name (placeProviderBalance). Never an invoice payee and never primary. The
 * cash account is written before its chart row, so a refused write leaves
 * nothing behind; a failed chart write is logged and the account stands. Two
 * runs that make it at once meet on the unique indexes: the loser reads the
 * winner's account. Throws NoFreeProviderBalanceNumberError when every
 * number is taken, and on any failed read or write.
 */
export async function ensureProviderBalanceAccount(
  supabase: SupabaseClient,
  companyId: string,
  owner: ProviderBalanceOwner,
  currency: string,
  log: Logger,
): Promise<{ id: string; ledger: string }> {
  const { provider, account } = owner
  const rows = await readProviderBalanceRows(supabase, companyId)
  const own = currencyKey(currency) === PROVIDER_BALANCE_ACCOUNT[provider].currency
  const first = await readsUnnamed(supabase, companyId, rows, provider, account)
  const existing = own
    ? await ownBalanceOf(supabase, companyId, provider, rows, account, first)
    : providerBalanceAccount(rows, provider, currency, account, first)
  if (existing) return { id: existing.id, ledger: existing.ledger_account }

  const { ledger, named, name } = await placeProviderBalance(supabase, companyId, rows, owner, currency)
  const marks = { payment_provider: provider, payment_provider_account: account }
  if (ledger === PROVIDER_BALANCE_DEFAULT_LEDGER) {
    // One found on the number instead of made: another account's balance may
    // have moved onto it since the read.
    const id = await ensureManualCashAccount(
      supabase, companyId, ledger, currencyKey(currency), name, marks,
      (found) => assertProviderBalanceOwner(supabase, companyId, found, account),
    )
    return { id, ledger }
  }
  if (!ledger) {
    throw new NoFreeProviderBalanceNumberError(
      own
        ? 'Stripe-saldot behöver ett eget konto, men alla konton 1931-1959 används redan.'
        : `Stripe-saldot i ${currencyKey(currency)} behöver ett eget konto, men alla konton 1931-1959 används redan.`,
    )
  }

  const { data: created, error: insertError } = await supabase
    .from('cash_accounts')
    .insert({
      company_id: companyId,
      ledger_account: ledger,
      currency: currencyKey(currency),
      name,
      enabled: true,
      is_primary: false,
      invoice_payee: false,
      source: 'manual',
      payment_provider: provider,
      payment_provider_account: account,
    })
    .select('id')
    .single()
  if (insertError || !created) {
    if (insertError?.code === '23505') {
      // Another run made it first, or took the number: the account is read again.
      const winner = providerBalanceAccount(await readProviderBalanceRows(supabase, companyId), provider, currency, account, first)
      if (winner) return { id: winner.id, ledger: winner.ledger_account }
    }
    throw new Error(`${provider} balance account in ${currencyKey(currency)} not created: ${insertError?.message ?? 'no row'}`)
  }
  log.info('provider balance account created', { companyId, provider, currency: currencyKey(currency), ledger })
  if (!named) {
    try {
      await ensureChartAccount(supabase, companyId, owner.userId, ledger, name)
    } catch (chartWriteError) {
      // Rows still import and bind to the cash account; only the chart
      // listing is affected (the number can be added by hand).
      log.warn('chart sync for a provider balance failed', {
        companyId,
        ledger,
        error: chartWriteError instanceof Error ? chartWriteError.message : String(chartWriteError),
      })
    }
  }
  return { id: (created as { id: string }).id, ledger }
}

/**
 * Names the provider balances that name no account (made while the company
 * could connect one) after `account`, the company's one connected account,
 * before a second account becomes active beside it: from then on each
 * account reads only its own, and the second never takes the first's. The
 * unmarked 1686 account that is the balance (providerBalanceAccount) is
 * marked in the same write. Answers how many it named. Throws when a read or
 * the write fails: the second account is then not activated.
 */
export async function claimProviderBalanceAccounts(
  supabase: SupabaseClient,
  companyId: string,
  provider: PaymentProvider,
  account: string,
): Promise<number> {
  const rows = await readProviderBalanceRows(supabase, companyId)
  const unmarkedBalance = await ownBalanceOf(supabase, companyId, provider, rows)
  // A currency the account already has a balance in that names it keeps that
  // one: a second would break the one-balance-per-currency index, and the one
  // that names none is then no account's (provider-balance.ts stampsOf).
  const named = new Set(rows
    .filter((row) => row.payment_provider === provider && row.payment_provider_account === account)
    .map((row) => currencyKey(row.currency)))
  const ids = rows
    .filter((row) => !row.bank_connection_id && !row.payment_provider_account
      && (row.payment_provider === provider || row.id === unmarkedBalance?.id)
      && !named.has(currencyKey(row.currency)))
    .map((row) => row.id)
  if (ids.length === 0) return 0
  const { error } = await supabase
    .from('cash_accounts')
    .update({ payment_provider: provider, payment_provider_account: account })
    .eq('company_id', companyId)
    .in('id', ids)
    .is('payment_provider_account', null)
    .is('bank_connection_id', null)
  if (error) throw new Error(`${provider} balance accounts not claimed: ${error.message}`)
  return ids.length
}
