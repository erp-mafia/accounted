/**
 * What a user can do to the company's bank and cash accounts (cash_accounts):
 * create one by hand, edit it (verifikationsserie, payee details, name,
 * enabled), make it the primary, remove one that never became bookkeeping,
 * and choose the default payee account per invoice currency. One
 * implementation behind the dashboard routes
 * (/api/cash-accounts/**), the v1 operations and the MCP tools
 * (lib/operations/cash-accounts.ts), so every door applies the same rules:
 *
 *   - owner/admin only for everything that decides where customers pay or
 *     where unrouted bookings land: creating an account, its payee fields,
 *     name and invoice_payee flag, the enabled toggle, the primary and the
 *     per-currency payee defaults. The verifikationsserie alone is any
 *     writer's. Checked here, not only in the dashboard wrapper, because the
 *     v1 and MCP doors run as the service role, where RLS and the RPC's own
 *     auth.uid() admin check do not apply.
 *   - payee details only on giro/bank rows (BAS 1920-1999), never a PSP
 *     clearing account or a till;
 *   - never the same IBAN on two rows (seen on a 1938 account: one physical
 *     account twice means a second ledger for the same money). A disabled
 *     row counts too: a bank connection is matched on its iban whether it is
 *     enabled or not. Clearing or changing the IBAN of a disabled account
 *     typed in by hand moves that bank identity along, so a duplicate added
 *     by mistake can let go of it (crm#1270);
 *   - enabled: never a connection-held row, never disable the primary or an
 *     account with unbooked transactions (setEnabled's UPDATE carries the
 *     first two, so a row that changes in between is still refused);
 *   - the primary moves only through make_cash_account_primary, which locks,
 *     checks eligibility and swaps the flag in one transaction.
 *
 * A dry run reads, checks and answers a preview; it writes nothing (it is
 * also the MCP staging preview).
 */
import type { z } from 'zod'
import type { CashAccount, Currency } from '@/types'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { CreateCardAccountSchema, CreateCashAccountSchema, UpdateCashAccountFieldsSchema } from '@/lib/api/schemas'
import { UUID_RE } from '@/lib/invariants/uuid'
import { hasOpenTransactions, readHeldByBank, setCardNumbers, setEnabled, setVoucherSeries } from '@/lib/cash-accounts/service'
import { isBankCashAccount, isUsableInvoicePayee } from '@/lib/cash-accounts/invoice-payee-rules'
import {
  ensureChartAccount,
  insertManualBankAccount,
  loadInvoicePayeeState,
  planManualBankAccount,
  setInvoicePayeeDefault,
  setTypedAccountIdentity,
  updateCashAccountPayee,
  type InvoicePayeeState,
  type PayeeUpdate,
} from '@/lib/cash-accounts/invoice-payee'
import { makePrimary, primaryIneligibleReason } from '@/lib/cash-accounts/primary'
import { isCardLedgerAccount, suggestCardLedger, type CardLedgerUsage } from '@/lib/cash-accounts/card-ledger'
import { requireCompanyAdmin } from '@/lib/operations/access'
import { cashAccountFetchBank, type FetchBank } from '@/lib/cash-accounts/labels'
import { FETCH_BANKS } from '@/lib/cash-accounts/fetch-banks'

const BANK_ADMIN_MESSAGE = 'Bara företagets ägare eller en administratör kan ändra bankkonton och betaluppgifter.'
const CARD_ADMIN_MESSAGE = 'Bara företagets ägare eller en administratör kan lägga till företagskort.'
const CARD_NUMBERS_ADMIN_MESSAGE = 'Bara företagets ägare eller en administratör kan ändra kortnumren på ett konto.'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

export type CreateCashAccountInput = z.infer<typeof CreateCashAccountSchema>
export type CreateCardAccountInput = z.infer<typeof CreateCardAccountSchema>
export type UpdateCashAccountInput = z.infer<typeof UpdateCashAccountFieldsSchema>

/** The keys of UpdateCashAccountSchema that are payee concerns (owner/admin). */
const PAYEE_KEYS = [
  'name',
  'bank_name',
  'clearing_number',
  'account_number',
  'bankgiro',
  'plusgiro',
  'swish',
  'iban',
  'bic',
  'bank_code',
  'foreign_account_number',
  'invoice_payee',
] as const

const NOT_FOUND: Failure = { ok: false, code: 'CASH_ACCOUNT_NOT_FOUND' }

function failed(error: unknown): Failure {
  return { ok: false, code: 'UNKNOWN_ERROR', error }
}

/**
 * Owner/admin or nothing. Reads the caller's own membership row, which works
 * on the user's client (dashboard) and on the service client (v1, MCP)
 * alike; no membership fails closed.
 */

/** '' from a cleared form field clears the column: the same as null. */
function blankToNull<T extends Record<string, unknown>>(values: T): T {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, value === '' ? null : value]),
  ) as T
}

function ibanKey(value: string | null | undefined): string | null {
  if (!value) return null
  const stripped = value.replace(/\s/g, '').toUpperCase()
  return stripped || null
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * A bank account typed in by hand (no bank connection). Gets the next free
 * 19xx slot for its currency unless one is given, and the chart row that
 * number needs. Owner/admin: it becomes a printable payee.
 */
export async function createCashAccount(
  ctx: OperationContext,
  input: CreateCashAccountInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<CashAccount>> {
  const { supabase, companyId, userId, log } = ctx
  const denied = await requireCompanyAdmin(ctx, BANK_ADMIN_MESSAGE)
  if (denied) return denied

  const payee = blankToNull((input.payee ?? {}) as Record<string, string | null | undefined>)
  const request = {
    name: input.name,
    currency: input.currency,
    ledger_account: input.ledger_account ?? null,
    invoice_payee: input.invoice_payee,
    payee,
    external_reference: input.external_reference ?? null,
  }

  let planned: Awaited<ReturnType<typeof planManualBankAccount>>
  try {
    planned = await planManualBankAccount(supabase, companyId, request)
  } catch (err) {
    log.error('cash account create plan failed', err as Error)
    return failed(err)
  }
  if (!planned.ok) {
    if (planned.reason === 'ledger_taken') {
      return { ok: false, code: 'CASH_ACCOUNT_LEDGER_TAKEN', details: { ledger_account: planned.ledger_account } }
    }
    if (planned.reason === 'iban_duplicate') {
      return { ok: false, code: 'CASH_ACCOUNT_IBAN_DUPLICATE', details: { existing_cash_account_id: planned.cash_account_id } }
    }
    return { ok: false, code: 'CASH_ACCOUNT_NO_FREE_LEDGER', details: { currency: input.currency } }
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        name: input.name.trim(),
        currency: planned.plan.currency,
        ledger_account: planned.plan.ledger_account,
        ledger_auto_picked: !input.ledger_account,
        invoice_payee: input.invoice_payee ?? true,
        source: 'manual',
        iban: planned.plan.iban,
      },
    }
  }

  try {
    const account = await insertManualBankAccount(supabase, companyId, userId, request, planned.plan)
    return { ok: true, data: account, created: true }
  } catch (err) {
    log.error('cash_accounts create failed', err as Error)
    return failed(err)
  }
}

/**
 * A company card (företagskort): a cash account of kind 'card' whose
 * statement rows book against a liability account (lib/cash-accounts/
 * card-ledger.ts). Owner/admin, like a bank account: it decides where card
 * purchases settle. The ledger is the one asked for, or the suggestion: the
 * first card ledger no cash account holds and no verifikat uses, so the card
 * stays reconcilable against its statement (2890 only when unused). Adds the
 * chart row the ledger needs, as the bank path does. No verifikat is
 * created, so nothing here touches the books.
 */
export async function createCardAccount(
  ctx: OperationContext,
  input: CreateCardAccountInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<CashAccount>> {
  const { supabase, companyId, userId, log } = ctx
  const denied = await requireCompanyAdmin(ctx, CARD_ADMIN_MESSAGE)
  if (denied) return denied

  const requested = input.ledger_account?.trim() || null
  // The schema holds the allowlist; checked again here because the database
  // CHECK would otherwise be the first to say so, as a 500.
  if (requested !== null && !isCardLedgerAccount(requested)) {
    return { ok: false, code: 'CARD_ACCOUNT_LEDGER_INVALID', details: { ledger_account: requested } }
  }

  const { data: existing, error: existingError } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account')
    .eq('company_id', companyId)
  if (existingError) return failed(existingError)
  const taken = new Set(((existing ?? []) as { ledger_account: string }[]).map((row) => row.ledger_account))

  let ledger = requested
  let autoPicked = false
  if (ledger !== null) {
    if (taken.has(ledger)) {
      return { ok: false, code: 'CASH_ACCOUNT_LEDGER_TAKEN', details: { ledger_account: ledger } }
    }
  } else {
    let usage: Record<string, CardLedgerUsage>
    try {
      usage = await loadCardLedgerUsage(ctx)
    } catch (err) {
      log.error('card ledger usage lookup failed', err as Error)
      return failed(err)
    }
    ledger = suggestCardLedger({ taken, usage }).ledger
    if (ledger === null) return { ok: false, code: 'CARD_ACCOUNT_NO_FREE_LEDGER' }
    autoPicked = true
  }

  const name = input.name.trim()
  const currency = input.currency.toUpperCase()
  const cardLast4 = input.card_last4 && input.card_last4.length > 0 ? input.card_last4 : null
  const voucherSeries = input.voucher_series ?? null

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        name,
        kind: 'card',
        currency,
        ledger_account: ledger,
        ledger_auto_picked: autoPicked,
        card_issuer: input.card_issuer,
        card_last4: cardLast4,
        voucher_series: voucherSeries,
        source: 'manual',
      },
    }
  }

  try {
    await ensureChartAccount(supabase, companyId, userId, ledger, name)

    const { data, error } = await supabase
      .from('cash_accounts')
      .insert({
        company_id: companyId,
        ledger_account: ledger,
        currency,
        name,
        kind: 'card',
        card_issuer: input.card_issuer,
        card_last4: cardLast4,
        voucher_series: voucherSeries,
        enabled: true,
        is_primary: false,
        invoice_payee: false,
        source: 'manual',
      })
      .select('*')
      .single()
    if (error) {
      // Another card or account took the ledger between the read and the write.
      if ((error as { code?: string }).code === '23505') {
        return { ok: false, code: 'CASH_ACCOUNT_LEDGER_TAKEN', details: { ledger_account: ledger } }
      }
      throw new Error(`cash_accounts insert failed: ${error.message}`)
    }
    return { ok: true, data: data as CashAccount, created: true }
  } catch (err) {
    log.error('card account create failed', err as Error)
    return failed(err)
  }
}

/**
 * How many journal lines each card ledger candidate already carries in this
 * company (any status, the kontoplan's own usage aggregate). A ledger absent
 * from the answer is unused.
 */
async function loadCardLedgerUsage(ctx: OperationContext): Promise<Record<string, CardLedgerUsage>> {
  const { data, error } = await ctx.supabase.rpc('get_account_usage_counts', { p_company_id: ctx.companyId })
  if (error) throw new Error(`get_account_usage_counts failed: ${error.message}`)
  const usage: Record<string, CardLedgerUsage> = {}
  for (const row of (data ?? []) as { account_number: string; usage_count: number }[]) {
    if (isCardLedgerAccount(row.account_number)) usage[row.account_number] = { lines: Number(row.usage_count) || 0 }
  }
  return usage
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

/**
 * Four independent concerns on one of the company's accounts: the
 * verifikationsserie override (any writer), the payee fields + name +
 * invoice_payee (owner/admin, bank-type rows only), enabled (owner/admin,
 * never a connection-held row, never disabling the primary or an account
 * with unbooked transactions) and card_last4, the cards that pay from it
 * (owner/admin, bank accounts and company cards: a receipt that shows one of
 * them is offered to be booked against this account). Ledger account and
 * primary have their own guarded flows.
 */
export async function updateCashAccount(
  ctx: OperationContext,
  cashAccountId: string,
  input: UpdateCashAccountInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<CashAccount>> {
  const { supabase, companyId, log } = ctx
  // A non-UUID id can never match a row; answer 404 instead of letting the
  // uuid cast surface as a 500 from Postgres.
  if (!UUID_RE.test(cashAccountId)) return NOT_FOUND

  const payeeUpdate: PayeeUpdate = {}
  for (const key of PAYEE_KEYS) {
    if (input[key] !== undefined) {
      ;(payeeUpdate as Record<string, unknown>)[key] = input[key] === '' ? null : input[key]
    }
  }
  const touchesPayee = Object.keys(payeeUpdate).length > 0

  // enabled rides the payee gate: it is one of the three conditions for an
  // account to print on invoices (isUsableInvoicePayee), so a member flipping
  // it would decide whether an approved payee shows.
  if (touchesPayee || input.enabled !== undefined) {
    const denied = await requireCompanyAdmin(ctx, BANK_ADMIN_MESSAGE)
    if (denied) return denied
  }
  if (input.card_last4 !== undefined) {
    const denied = await requireCompanyAdmin(ctx, CARD_NUMBERS_ADMIN_MESSAGE)
    if (denied) return denied
  }

  let verified = false
  // The bank identity (iban) a disabled, hand-typed account takes along with
  // its printed IBAN; undefined leaves the column alone.
  let identityIban: string | null | undefined
  if (touchesPayee) {
    // Only giro/bank accounts (1920-1999) can be printed as payee. Stripe,
    // Woo and Shopify clearing rows live in the same table and must stay out.
    const { data: existing, error: existingError } = await supabase
      .from('cash_accounts')
      .select('id, ledger_account, iban, payee_iban, enabled, source, bank_connection_id')
      .eq('company_id', companyId)
      .eq('id', cashAccountId)
      .maybeSingle()
    if (existingError) return failed(existingError)
    if (!existing) return NOT_FOUND
    const row = existing as {
      ledger_account: string
      iban?: string | null
      payee_iban?: string | null
      enabled?: boolean
      source?: string
      bank_connection_id?: string | null
    }
    if (!isBankCashAccount(row)) {
      return {
        ok: false,
        code: 'INVOICE_PAYEE_ACCOUNT_INVALID',
        details: { cash_account_id: cashAccountId, reason: 'not_bank_account' },
      }
    }
    verified = true

    // A new printed IBAN must not be another row's account. Only checked when
    // the IBAN actually changes: a healed twin may still carry this row's own
    // IBAN, and re-saving the form must not trip over it.
    const newIban = ibanKey(payeeUpdate.iban)
    const checksTwin = newIban !== null && newIban !== ibanKey(row.iban) && newIban !== ibanKey(row.payee_iban)

    // An account typed in by hand got the typed IBAN as its bank identity
    // too (insertManualBankAccount), and nothing else ever showed or edited
    // that column. While the account is in use the identity stays: a later
    // bank connection with that IBAN takes the row over in place, and
    // printing no IBAN does not make it another account. Once it is turned
    // off (here or in the same request), writing its printed IBAN takes the
    // identity along, or a duplicate added by mistake keeps the IBAN from
    // the real account for good (crm#1270). Never a row a bank holds or
    // held (source), and never an identity another row shares: that is the
    // twin of a bank-fed account and stays the bank's word.
    const typedIdentity = ibanKey(row.iban)
    const followsIdentity = payeeUpdate.iban !== undefined
      && typedIdentity !== null
      && newIban !== typedIdentity
      && row.source === 'manual'
      && (row.bank_connection_id ?? null) === null
      && (input.enabled ?? row.enabled) === false

    if (checksTwin || followsIdentity) {
      const { data: others, error: othersError } = await supabase
        .from('cash_accounts')
        .select('id, iban, payee_iban')
        .eq('company_id', companyId)
        .neq('id', cashAccountId)
      if (othersError) return failed(othersError)
      const rows = (others ?? []) as { id: string; iban: string | null; payee_iban: string | null }[]
      const twin = checksTwin
        ? rows.find((other) => ibanKey(other.iban) === newIban || ibanKey(other.payee_iban) === newIban)
        : undefined
      if (twin) {
        return { ok: false, code: 'CASH_ACCOUNT_IBAN_DUPLICATE', details: { existing_cash_account_id: twin.id } }
      }
      const carried = (iban: string | null) =>
        iban !== null && rows.some((other) => ibanKey(other.iban) === iban || ibanKey(other.payee_iban) === iban)
      if (followsIdentity && !rows.some((other) => ibanKey(other.iban) === typedIdentity) && !carried(newIban)) {
        identityIban = newIban
      }
    }
  }

  if (input.card_last4 !== undefined) {
    const { data: existing, error: existingError } = await supabase
      .from('cash_accounts')
      .select('id, ledger_account')
      .eq('company_id', companyId)
      .eq('id', cashAccountId)
      .maybeSingle()
    if (existingError) return failed(existingError)
    if (!existing) return NOT_FOUND
    const row = existing as Pick<CashAccount, 'ledger_account'>
    // A till or a payment provider's clearing account has no card of its own.
    // Numbers left on one that was a bank account before can be taken away.
    if (input.card_last4 !== null && !isBankCashAccount(row) && !isCardLedgerAccount(row.ledger_account)) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: 'Kortnummer kan bara anges på ett bankkonto (1920-1999) eller ett företagskort.',
        messageEn: 'Card numbers can only be set on a bank account (1920-1999) or a company card.',
        details: { field: 'card_last4', reason: 'no_card_account', cash_account_id: cashAccountId },
      }
    }
    verified = true
  }

  // Why setEnabled() would refuse this row; null when it would not. The rules
  // themselves live in setEnabled()'s UPDATE predicate: this read only turns
  // a refusal into the right code, so it runs up front and again if the
  // guarded UPDATE matched nothing (a bank connection claimed the row). It also
  // notes a revoked connection left on the row: that one holds nothing.
  let endedConnectionId: string | null = null
  const explainEnabledRefusal = async (): Promise<Failure | null> => {
    const { data: existing, error: existingError } = await supabase
      .from('cash_accounts')
      .select('id, is_primary, bank_connection_id')
      .eq('company_id', companyId)
      .eq('id', cashAccountId)
      .maybeSingle()
    if (existingError) return failed(existingError)
    if (!existing) return NOT_FOUND
    const row = existing as { is_primary: boolean; bank_connection_id: string | null }
    try {
      if (await readHeldByBank(supabase, companyId, row.bank_connection_id)) {
        return { ok: false, code: 'CASH_ACCOUNT_ENABLED_BANK_MANAGED', details: { cash_account_id: cashAccountId } }
      }
    } catch (err) {
      return failed(err)
    }
    endedConnectionId = row.bank_connection_id
    if (input.enabled === false && row.is_primary) {
      return { ok: false, code: 'CASH_ACCOUNT_DISABLE_PRIMARY', details: { cash_account_id: cashAccountId } }
    }
    return null
  }

  if (input.enabled !== undefined) {
    const refusal = await explainEnabledRefusal()
    if (refusal) return refusal
    verified = true
    try {
      if (input.enabled === false && (await hasOpenTransactions(supabase, companyId, cashAccountId))) {
        return { ok: false, code: 'CASH_ACCOUNT_DISABLE_UNRESOLVED', details: { cash_account_id: cashAccountId } }
      }
    } catch (err) {
      return failed(err)
    }
  }

  if (options.dryRun) {
    if (!verified) {
      const { data: existing, error: existingError } = await supabase
        .from('cash_accounts')
        .select('id')
        .eq('company_id', companyId)
        .eq('id', cashAccountId)
        .maybeSingle()
      if (existingError) return failed(existingError)
      if (!existing) return NOT_FOUND
    }
    const changes: Record<string, unknown> = { ...payeeUpdate }
    if (input.voucher_series !== undefined) changes.voucher_series = input.voucher_series
    if (input.enabled !== undefined) changes.enabled = input.enabled
    if (input.card_last4 !== undefined) changes.card_last4 = input.card_last4
    if (identityIban !== undefined) changes.bank_identity_iban = identityIban
    return { ok: true, dryRun: true, preview: { cash_account_id: cashAccountId, changes } }
  }

  let updated: CashAccount | null = null
  try {
    if (input.voucher_series !== undefined) {
      updated = await setVoucherSeries(supabase, companyId, cashAccountId, input.voucher_series)
      if (!updated) return NOT_FOUND
    }
    if (input.card_last4 !== undefined) {
      updated = await setCardNumbers(supabase, companyId, cashAccountId, input.card_last4)
      if (!updated) return NOT_FOUND
    }
    if (touchesPayee) {
      updated = await updateCashAccountPayee(supabase, companyId, cashAccountId, payeeUpdate)
    }
    if (input.enabled !== undefined) {
      updated = await setEnabled(supabase, companyId, cashAccountId, input.enabled, endedConnectionId)
      if (!updated) return (await explainEnabledRefusal()) ?? NOT_FOUND
    }
    // Last, so a request that also turns the account off has done so. The
    // UPDATE re-checks the row: one a bank took over or someone turned back
    // on in between keeps its identity.
    if (identityIban !== undefined) {
      const moved = await setTypedAccountIdentity(supabase, companyId, cashAccountId, identityIban)
      if (moved) {
        updated = moved
        log.info('cash account bank identity follows its typed IBAN', { companyId, cashAccountId, cleared: identityIban === null })
      }
    }
  } catch (err) {
    log.error('cash_accounts update failed', err as Error)
    return failed(err)
  }

  if (!updated) return NOT_FOUND
  return { ok: true, data: updated }
}

// ---------------------------------------------------------------------------
// Primary
// ---------------------------------------------------------------------------

/**
 * Make one of the company's accounts its primary: the skattekonto
 * __PRIMARY_SEK__ counter leg and the owner of transactions with no
 * cash_account_id. Only through make_cash_account_primary (never
 * set_cash_account_primary, which carries the flag for system merges and has
 * no eligibility rule). Only bookings made after the call follow the new
 * primary; nothing posted is read or written.
 */
export async function setPrimaryCashAccount(
  ctx: OperationContext,
  cashAccountId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<CashAccount>> {
  const { supabase, companyId, log } = ctx
  if (!UUID_RE.test(cashAccountId)) return NOT_FOUND
  const denied = await requireCompanyAdmin(ctx, BANK_ADMIN_MESSAGE)
  if (denied) return denied

  if (options.dryRun) {
    // The same rule the RPC enforces (primaryIneligibleReason mirrors it;
    // tests/pg/cash-accounts-routing-audit.pg.test.ts keeps them together).
    const { data: existing, error: existingError } = await supabase
      .from('cash_accounts')
      .select('id, ledger_account, currency, enabled, is_primary')
      .eq('company_id', companyId)
      .eq('id', cashAccountId)
      .maybeSingle()
    if (existingError) return failed(existingError)
    if (!existing) return NOT_FOUND
    const row = existing as Pick<CashAccount, 'ledger_account' | 'currency' | 'enabled' | 'is_primary'>
    const reason = primaryIneligibleReason(row)
    if (reason) {
      return { ok: false, code: 'CASH_ACCOUNT_PRIMARY_INELIGIBLE', details: { cash_account_id: cashAccountId, reason } }
    }
    return {
      ok: true,
      dryRun: true,
      preview: { cash_account_id: cashAccountId, ledger_account: row.ledger_account, already_primary: row.is_primary },
    }
  }

  try {
    const result = await makePrimary(supabase, companyId, cashAccountId)
    if (result.ok) return { ok: true, data: result.account }
    if (result.reason === 'not_found') return NOT_FOUND
    // The database's own owner/admin check: the membership changed between
    // the read above and the call.
    if (result.reason === 'forbidden') {
      return { ok: false, code: 'FORBIDDEN', details: { required_roles: ['owner', 'admin'] } }
    }
    return {
      ok: false,
      code: 'CASH_ACCOUNT_PRIMARY_INELIGIBLE',
      details: { cash_account_id: cashAccountId, reason: result.reason },
    }
  } catch (err) {
    log.error('cash_accounts make primary failed', err as Error)
    return failed(err)
  }
}

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

/** Why remove_cash_account refused, as the RPC names it. */
export type CashAccountRemovalRefusal =
  | 'bank_connected'
  | 'primary'
  | 'booked'
  | 'ignored'
  | 'match_history'
  | 'in_use'
  /** Refused by remove_cash_account before 20261204100000; kept for its error code. */
  | 'ledger_history'

/** One registered error per refusal: its message carries the way out. */
export const CASH_ACCOUNT_REMOVAL_CODES: Record<CashAccountRemovalRefusal, string> = {
  bank_connected: 'CASH_ACCOUNT_REMOVE_BANK_CONNECTED',
  primary: 'CASH_ACCOUNT_REMOVE_PRIMARY',
  booked: 'CASH_ACCOUNT_REMOVE_BOOKED',
  ignored: 'CASH_ACCOUNT_REMOVE_IGNORED',
  match_history: 'CASH_ACCOUNT_REMOVE_MATCH_HISTORY',
  in_use: 'CASH_ACCOUNT_REMOVE_IN_USE',
  ledger_history: 'CASH_ACCOUNT_REMOVE_LEDGER_HISTORY',
}

export interface RemovedCashAccount {
  cash_account_id: string
  ledger_account: string
  /** Unbooked transactions that went with the account. */
  deleted_transactions: number
  /** Rows whose underlag stays in Arkiv, now paired with nothing. */
  released_underlag: number
  /** Agreement obligations the removed rows had matched, back to expected. */
  released_obligations: number
}

type RemovalResult =
  | ({ ok: false; reason: CashAccountRemovalRefusal | 'not_found' } & Record<string, unknown>)
  | {
      ok: true
      dry_run: true
      cash_account_id: string
      ledger_account: string
      transactions: number
      underlag: number
      ledger_entries?: number
      primary?: boolean
      invoice_payee?: boolean
    }
  | ({ ok: true; dry_run: false } & RemovedCashAccount)

/**
 * Remove a bank account that never became bookkeeping, with its
 * transactions, in one transaction (#3130). What qualifies is decided inside
 * remove_cash_account (migration 20260927212000), not here: not held by a
 * live bank connection, not the primary, no transaction booked, linked,
 * ignored or with match history, nothing on invoices or in a reconciliation,
 * no posted lines on its ledger. A refusal names the reason and changes
 * nothing. Underlag is never deleted, only unpaired from the removed rows.
 *
 * Owner/admin, like every other bank-account write here; the RPC checks the
 * same role itself. A dry run answers the same checks and what would go
 * (the settings dialog shows it before the confirmation), without locking
 * or writing.
 */
export async function removeCashAccount(
  ctx: OperationContext,
  cashAccountId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<RemovedCashAccount>> {
  const { supabase, companyId, userId, log } = ctx
  if (!UUID_RE.test(cashAccountId)) return NOT_FOUND
  const denied = await requireCompanyAdmin(ctx, BANK_ADMIN_MESSAGE)
  if (denied) return denied

  const { data, error } = await supabase.rpc('remove_cash_account', {
    p_company_id: companyId,
    p_cash_account_id: cashAccountId,
    p_user_id: userId,
    p_dry_run: options.dryRun === true,
  })
  if (error) {
    // The database's own owner/admin check: the membership changed between
    // the read above and the call.
    if (error.code === '42501') {
      return { ok: false, code: 'FORBIDDEN', messageSv: BANK_ADMIN_MESSAGE, details: { required_roles: ['owner', 'admin'] } }
    }
    log.error('cash_accounts remove failed', error)
    // Passed through as is: a PT409 CASH_ACCOUNT_OPERATION_BUSY maps to its
    // own retryable code.
    return failed(error)
  }

  const result = data as RemovalResult | null
  if (!result) return failed(new Error('remove_cash_account returned no result'))
  if (!result.ok) {
    if (result.reason === 'not_found') return NOT_FOUND
    const { ok: _ok, reason, ...rest } = result
    return {
      ok: false,
      code: CASH_ACCOUNT_REMOVAL_CODES[reason] ?? 'UNKNOWN_ERROR',
      details: { cash_account_id: cashAccountId, reason, ...rest },
    }
  }
  if (result.dry_run) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        cash_account_id: result.cash_account_id,
        ledger_account: result.ledger_account,
        transactions: result.transactions,
        underlag: result.underlag,
        // What the books keep and what changes, for the confirmation.
        ledger_entries: result.ledger_entries ?? 0,
        primary: result.primary === true,
        invoice_payee: result.invoice_payee === true,
      },
    }
  }
  log.info('cash account removed', {
    companyId,
    cashAccountId,
    deletedTransactions: result.deleted_transactions,
  })
  return {
    ok: true,
    data: {
      cash_account_id: result.cash_account_id,
      ledger_account: result.ledger_account,
      deleted_transactions: result.deleted_transactions,
      released_underlag: result.released_underlag,
      released_obligations: result.released_obligations,
    },
  }
}

// ---------------------------------------------------------------------------
// Disconnect from a BankID fetch (Avanza, Northmill)
// ---------------------------------------------------------------------------

export interface FetchDisconnectPreview {
  /** The fetch the account is tied to; null when it is not a fetch account (nothing to do). */
  fetch_bank: FetchBank | null
  /** Bank rows on the account: with any, "Ta bort" only disconnects; without, it removes. */
  transactions: number
}

/**
 * "Ta bort" on an Avanza/Northmill account that holds bank rows: only its tie to the fetch
 * goes. The bank name (what makes it a fetch account), the bank's reference (a savings
 * account's OCR) and the balance the bank reported are cleared; the account, its ledger
 * account, every row and its payee details stay, as for a bank account whose rows came from
 * a bank file. The company can then connect the same ledger to another bank. Booked rows and
 * their verifikat are untouched (they could not leave the account anyway). Owner/admin.
 */
export async function disconnectFetchAccount(
  ctx: OperationContext,
  cashAccountId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<FetchDisconnectPreview & { disconnected: boolean }>> {
  const { supabase, companyId, log } = ctx
  if (!UUID_RE.test(cashAccountId)) return NOT_FOUND
  const denied = await requireCompanyAdmin(ctx, BANK_ADMIN_MESSAGE)
  if (denied) return denied

  const { data: account, error } = await supabase.from('cash_accounts')
    .select('id, name, bank_name, kind, bank_connection_id')
    .eq('company_id', companyId).eq('id', cashAccountId).maybeSingle()
  if (error) return failed(error)
  if (!account) return NOT_FOUND
  const fetchBank = cashAccountFetchBank(account as Parameters<typeof cashAccountFetchBank>[0])
  const { count, error: countError } = await supabase.from('transactions')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId).eq('cash_account_id', cashAccountId)
  if (countError) return failed(countError)
  const preview = { fetch_bank: fetchBank, transactions: count ?? 0 }
  if (options.dryRun) return { ok: true, dryRun: true, preview }
  if (!fetchBank) return { ok: true, data: { ...preview, disconnected: false } }

  const { error: updateError } = await supabase.from('cash_accounts')
    .update({ bank_name: null, external_uid: null, balance: null, available_balance: null, balance_updated_at: null, balance_reference: null })
    .eq('company_id', companyId).eq('id', cashAccountId).is('bank_connection_id', null)
  if (updateError) {
    log.error('cash account fetch disconnect failed', updateError)
    return failed(updateError)
  }
  log.info('cash account disconnected from its fetch', { companyId, cashAccountId, bank: fetchBank, transactions: preview.transactions })
  return { ok: true, data: { ...preview, disconnected: true } }
}

// ---------------------------------------------------------------------------
// Connect an existing bank account to a BankID fetch (Avanza, Northmill)
// ---------------------------------------------------------------------------

export interface FetchConnectInput {
  bank: FetchBank
  /** The bank's account number (digits; Avanza's depå, Northmill's business account). */
  account_number?: string
  clearing_number?: string
  /** A savings account without an account number: its OCR, and its Bankgiro. */
  external_reference?: string
  bankgiro?: string
}

/**
 * "Koppla": an existing bank account (a plain one, or one disconnected from a fetch) gets its
 * tie to Avanza/Northmill back: the bank name and the account's number at the bank (or a
 * savings account's OCR). New accounts are added through the add dialog instead. An account
 * that already carries another account number refuses: it is another account at the bank.
 * Owner/admin.
 */
export async function connectFetchAccount(
  ctx: OperationContext,
  cashAccountId: string,
  input: FetchConnectInput,
): Promise<OperationOutcome<{ cash_account_id: string; bank: FetchBank }>> {
  const { supabase, companyId, log } = ctx
  if (!UUID_RE.test(cashAccountId)) return NOT_FOUND
  const denied = await requireCompanyAdmin(ctx, BANK_ADMIN_MESSAGE)
  if (denied) return denied
  const info = FETCH_BANKS[input.bank]
  const { data: account, error } = await supabase.from('cash_accounts')
    .select('id, name, bank_name, kind, bank_connection_id, account_number, clearing_number, bankgiro, external_uid')
    .eq('company_id', companyId).eq('id', cashAccountId).maybeSingle()
  if (error) return failed(error)
  if (!account) return NOT_FOUND
  const row = account as { bank_name: string | null; kind: string | null; bank_connection_id: string | null; account_number: string | null; bankgiro: string | null; external_uid: string | null }
  if (row.kind === 'card' || row.bank_connection_id || cashAccountFetchBank(account as Parameters<typeof cashAccountFetchBank>[0])) {
    return { ok: false, code: 'CASH_ACCOUNT_NOT_FOUND', messageSv: 'Kontot är redan kopplat till en bank.', messageEn: 'The account is already connected to a bank.' }
  }
  const digits = (value: string | null | undefined) => String(value ?? '').replace(/\D/g, '')
  const number = digits(input.account_number)
  const ocr = digits(input.external_reference)
  if (!number && !ocr) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Kontonumret hos banken saknas.', messageEn: 'The account number at the bank is missing.' }
  if (number && digits(row.account_number) && !digits(row.account_number).endsWith(number) && !number.endsWith(digits(row.account_number))) {
    return {
      ok: false, code: 'VALIDATION_ERROR',
      messageSv: `Kontot har kontonummer ${row.account_number}, men kontot hos ${info.name} har ${number}. Lägg till det som ett nytt konto i stället.`,
      messageEn: `The account has account number ${row.account_number}, but the account at ${info.name} has ${number}. Add it as a new account instead.`,
    }
  }
  // Undefined fields are left out of the request, so only what the bank named is written.
  const clearing = number && input.clearing_number ? digits(input.clearing_number) || undefined : undefined
  const { error: updateError } = await supabase.from('cash_accounts').update({
    bank_name: info.bankName,
    account_number: number || undefined,
    clearing_number: clearing,
    external_uid: ocr ? `ocr:${ocr}` : undefined,
    bankgiro: ocr && input.bankgiro && !row.bankgiro ? input.bankgiro : undefined,
  })
    .eq('company_id', companyId).eq('id', cashAccountId).is('bank_connection_id', null)
  if (updateError) {
    log.error('cash account fetch connect failed', updateError)
    return failed(updateError)
  }
  log.info('cash account connected to a fetch', { companyId, cashAccountId, bank: input.bank })
  return { ok: true, data: { cash_account_id: cashAccountId, bank: input.bank } }
}

// ---------------------------------------------------------------------------
// Archive
// ---------------------------------------------------------------------------

/** Why archive_cash_account refused, as the RPC names it. */
export type CashAccountArchiveRefusal =
  | 'already_archived'
  | 'bank_connected'
  | 'primary'
  | 'invoice_payee'
  | 'removable'

/** Connection and primary keep removal's codes: the same way out applies. */
export const CASH_ACCOUNT_ARCHIVE_CODES: Record<CashAccountArchiveRefusal, string> = {
  already_archived: 'CASH_ACCOUNT_ARCHIVE_ALREADY',
  bank_connected: 'CASH_ACCOUNT_REMOVE_BANK_CONNECTED',
  primary: 'CASH_ACCOUNT_REMOVE_PRIMARY',
  invoice_payee: 'CASH_ACCOUNT_ARCHIVE_INVOICE_PAYEE',
  removable: 'CASH_ACCOUNT_ARCHIVE_REMOVABLE',
}

export type ArchivedCashAccount = {
  cash_account_id: string
  ledger_account: string
  /** The removal refusal that keeps the rows. */
  kept_because: string
  /** Unbooked, not ignored rows kept with the account. */
  open_transactions: number
}

type ArchiveResult =
  | ({ ok: false; reason: CashAccountArchiveRefusal | 'not_found' } & Record<string, unknown>)
  | ({ ok: true; dry_run: boolean } & ArchivedCashAccount)

/**
 * Archive a bank account that removal must keep (PH 222): a mistaken
 * connection whose ledger already holds history, or with a row booked,
 * ignored or matched. The account is turned off (enabled = false), so it
 * leaves Konton and the booking flows; every row stays and nothing posted is
 * touched. Decided inside archive_cash_account (migration 20261027051317),
 * which asks remove_cash_account's dry run, so the two never disagree. A
 * refusal names the reason and changes nothing.
 */
export async function archiveCashAccount(
  ctx: OperationContext,
  cashAccountId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<ArchivedCashAccount>> {
  const { supabase, companyId, userId, log } = ctx
  if (!UUID_RE.test(cashAccountId)) return NOT_FOUND
  const denied = await requireCompanyAdmin(ctx, BANK_ADMIN_MESSAGE)
  if (denied) return denied

  const { data, error } = await supabase.rpc('archive_cash_account', {
    p_company_id: companyId,
    p_cash_account_id: cashAccountId,
    p_user_id: userId,
    p_dry_run: options.dryRun === true,
  })
  if (error) {
    if (error.code === '42501') {
      return { ok: false, code: 'FORBIDDEN', messageSv: BANK_ADMIN_MESSAGE, details: { required_roles: ['owner', 'admin'] } }
    }
    log.error('cash_accounts archive failed', error)
    return failed(error)
  }

  const result = data as ArchiveResult | null
  if (!result) return failed(new Error('archive_cash_account returned no result'))
  if (!result.ok) {
    if (result.reason === 'not_found') return NOT_FOUND
    const { ok: _ok, reason, ...rest } = result
    return {
      ok: false,
      code: CASH_ACCOUNT_ARCHIVE_CODES[reason] ?? 'UNKNOWN_ERROR',
      details: { cash_account_id: cashAccountId, reason, ...rest },
    }
  }
  const archived: ArchivedCashAccount = {
    cash_account_id: result.cash_account_id,
    ledger_account: result.ledger_account,
    kept_because: result.kept_because,
    open_transactions: result.open_transactions,
  }
  if (result.dry_run) return { ok: true, dryRun: true, preview: archived }
  log.info('cash account archived', { companyId, cashAccountId, keptBecause: result.kept_because })
  return { ok: true, data: archived }
}

// ---------------------------------------------------------------------------
// Per-currency payee default
// ---------------------------------------------------------------------------

/**
 * Set (or clear with null) which account an invoice in `currency` prints as
 * payee when the invoice does not choose. The account must be printable for
 * the currency: bank-type, enabled, flagged as payee, with the identifiers
 * the currency needs. The mirror trigger rewrites the legacy company_settings
 * map from the chosen account.
 */
export async function setCashAccountPayeeDefault(
  ctx: OperationContext,
  input: { currency: Currency; cash_account_id: string | null },
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<InvoicePayeeState>> {
  const { supabase, companyId, log } = ctx
  const { currency, cash_account_id } = input
  const denied = await requireCompanyAdmin(ctx, BANK_ADMIN_MESSAGE)
  if (denied) return denied

  if (cash_account_id) {
    const { data: account, error } = await supabase
      .from('cash_accounts')
      .select('*')
      .eq('company_id', companyId)
      .eq('id', cash_account_id)
      .maybeSingle()
    if (error) {
      log.error('invoice payee default account lookup failed', error)
      return failed(error)
    }
    if (!account) return NOT_FOUND
    const typed = account as CashAccount
    if (!isBankCashAccount(typed) || !isUsableInvoicePayee(typed, currency)) {
      return {
        ok: false,
        code: 'INVOICE_PAYEE_ACCOUNT_INVALID',
        details: {
          cash_account_id,
          currency,
          reason: !isBankCashAccount(typed)
            ? 'not_bank_account'
            : !typed.enabled
              ? 'disabled'
              : !typed.invoice_payee
                ? 'not_payee'
                : 'unusable_for_currency',
        },
      }
    }
  }

  if (options.dryRun) {
    return { ok: true, dryRun: true, preview: { currency, cash_account_id, action: cash_account_id ? 'set' : 'clear' } }
  }

  try {
    await setInvoicePayeeDefault(supabase, companyId, currency, cash_account_id)
    const state = await loadInvoicePayeeState(supabase, companyId)
    return { ok: true, data: state }
  } catch (err) {
    log.error('invoice payee default set failed', err as Error)
    return failed(err)
  }
}
