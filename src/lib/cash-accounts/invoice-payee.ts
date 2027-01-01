import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  CashAccount,
  CashAccountPayeeFields,
  Currency,
  InvoicePayeeDefault,
  InvoicePaymentAccount,
} from '@/types'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { syncMappedAccounts } from '@/lib/import/account-sync'
import { isInvoicePaymentAccountCurrency } from '@/lib/cash-accounts/invoice-payment-accounts'
import { findFreeLedgerAccount } from '@/lib/cash-accounts/service'
import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'

export const PAYEE_FIELDS: readonly (keyof CashAccountPayeeFields)[] = [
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
]

export interface InvoicePayeeState {
  accounts: CashAccount[]
  defaults: InvoicePayeeDefault[]
}

/**
 * Every bank-type cash account of the company (payee or not: the settings
 * page lets the user promote one) plus the per-currency defaults.
 */
export async function loadInvoicePayeeState(
  supabase: SupabaseClient,
  companyId: string,
): Promise<InvoicePayeeState> {
  const [accountsRes, defaultsRes] = await Promise.all([
    supabase
      .from('cash_accounts')
      .select('*')
      .eq('company_id', companyId)
      .order('is_primary', { ascending: false })
      .order('ledger_account', { ascending: true }),
    supabase
      .from('invoice_payee_defaults')
      .select('*')
      .eq('company_id', companyId),
  ])
  if (accountsRes.error) {
    throw new Error(`invoice payee accounts lookup failed: ${accountsRes.error.message}`)
  }
  if (defaultsRes.error) {
    throw new Error(`invoice payee defaults lookup failed: ${defaultsRes.error.message}`)
  }
  return {
    accounts: ((accountsRes.data ?? []) as CashAccount[]).filter(isBankCashAccount),
    defaults: (defaultsRes.data ?? []) as InvoicePayeeDefault[],
  }
}

export type PayeeUpdate = Partial<CashAccountPayeeFields> & {
  name?: string | null
  invoice_payee?: boolean
}

/**
 * Update payee fields on one of the company's cash accounts. Only supplied
 * keys are written; explicit null clears. The mirror trigger rewrites
 * company_settings from this row when it is a default for some currency.
 */
export async function updateCashAccountPayee(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
  update: PayeeUpdate,
): Promise<CashAccount | null> {
  // Literal payload (the phantom-column guard reads literal keys): a key the
  // caller did not supply stays undefined and is dropped by supabase-js, so
  // only supplied fields are written and explicit null still clears.
  const has = (key: keyof PayeeUpdate) => key in update && update[key] !== undefined
  if (!(Object.keys(update) as (keyof PayeeUpdate)[]).some(has)) {
    const { data } = await supabase
      .from('cash_accounts')
      .select('*')
      .eq('company_id', companyId)
      .eq('id', cashAccountId)
      .maybeSingle()
    return (data as CashAccount | null) ?? null
  }
  const { data, error } = await supabase
    .from('cash_accounts')
    .update({
      bank_name: has('bank_name') ? clean(update.bank_name) : undefined,
      clearing_number: has('clearing_number') ? clean(update.clearing_number) : undefined,
      account_number: has('account_number') ? clean(update.account_number) : undefined,
      bankgiro: has('bankgiro') ? clean(update.bankgiro) : undefined,
      plusgiro: has('plusgiro') ? clean(update.plusgiro) : undefined,
      swish: has('swish') ? clean(update.swish) : undefined,
      payee_iban: has('iban') ? compact(clean(update.iban), true) : undefined,
      bic: has('bic') ? compact(clean(update.bic), true) : undefined,
      bank_code: has('bank_code') ? clean(update.bank_code) : undefined,
      foreign_account_number: has('foreign_account_number') ? clean(update.foreign_account_number) : undefined,
      name: has('name') ? clean(update.name) : undefined,
      invoice_payee: update.invoice_payee,
    })
    .eq('company_id', companyId)
    .eq('id', cashAccountId)
    .select('*')
    .maybeSingle()
  if (error) throw new Error(`cash_accounts payee update failed: ${error.message}`)
  return (data as CashAccount | null) ?? null
}

/**
 * Put back the name the company has given an account, after a save that
 * wrote the bank's own name on its row (switchBankFeedAccount). The UPDATE
 * carries the condition itself: a row that no longer has the bank's name was
 * renamed in the meantime, and keeps the newer name. A row a renewal has
 * moved to another connection since is that connection's to name.
 */
export async function putBackCashAccountName(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
  names: { own: string; bank: string; connectionId: string },
): Promise<void> {
  const { error } = await supabase
    .from('cash_accounts')
    .update({ name: names.own })
    .eq('company_id', companyId)
    .eq('id', cashAccountId)
    .eq('bank_connection_id', names.connectionId)
    .eq('name', names.bank)
  if (error) throw new Error(`cash_accounts name not put back: ${error.message}`)
}

/**
 * Point the bank identity (iban) of a disabled account typed in by hand at
 * its printed IBAN, or clear it with null (lib/cash-accounts/manage.ts
 * decides when). The UPDATE carries the conditions itself, under the same
 * company lock every bank identity writer takes: a row a bank connection
 * took over, or one turned back on, in the meantime keeps its identity and
 * answers null.
 */
export async function setTypedAccountIdentity(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
  iban: string | null,
): Promise<CashAccount | null> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .update({ iban })
    .eq('company_id', companyId)
    .eq('id', cashAccountId)
    .eq('source', 'manual')
    .eq('enabled', false)
    .is('bank_connection_id', null)
    .select('*')
    .maybeSingle()
  if (error) throw new Error(`cash_accounts identity update failed: ${error.message}`)
  return (data as CashAccount | null) ?? null
}

/**
 * Make `cashAccountId` the default payee for `currency`, or clear the
 * default when null. The account must belong to the company: the composite
 * FK rejects a foreign id and the caller sees the error.
 */
export async function setInvoicePayeeDefault(
  supabase: SupabaseClient,
  companyId: string,
  currency: Currency,
  cashAccountId: string | null,
): Promise<void> {
  if (cashAccountId === null) {
    const { error } = await supabase
      .from('invoice_payee_defaults')
      .delete()
      .eq('company_id', companyId)
      .eq('currency', currency)
    if (error) throw new Error(`invoice_payee_defaults delete failed: ${error.message}`)
    return
  }
  const { error } = await supabase
    .from('invoice_payee_defaults')
    .upsert(
      { company_id: companyId, currency, cash_account_id: cashAccountId },
      { onConflict: 'company_id,currency' },
    )
  if (error) throw new Error(`invoice_payee_defaults upsert failed: ${error.message}`)
}

export interface CreateManualBankAccountInput {
  name: string
  currency: string
  ledger_account?: string | null
  payee?: Partial<CashAccountPayeeFields>
  invoice_payee?: boolean
  /**
   * The bank's own reference for an account without an account number (Northmill's Sparkonto:
   * its OCR). Stored as external_uid `ocr:<digits>`; a hand-added account has no other uid.
   */
  external_reference?: string | null
}

/** Why a typed-in bank account cannot be created as asked. */
export type ManualBankAccountRefusal =
  | { reason: 'ledger_taken'; ledger_account: string }
  | { reason: 'no_free_ledger' }
  | { reason: 'iban_duplicate'; iban: string; cash_account_id: string }

export interface ManualBankAccountPlan {
  ledger_account: string
  currency: string
  /** The IBAN as it will be stored (identity and printed), or null. */
  iban: string | null
}

/**
 * The read-only half of creating a bank account the user types in (no PSD2
 * connection): which 19xx slot the new account gets, and whether anything
 * refuses it. Writes nothing, so it is also the dry run of the API door.
 * lib/cash-accounts/manage.ts answers the refusals as codes.
 *
 * Refuses an IBAN another of the company's rows already carries, as its
 * bank identity (iban) or as its printed payee IBAN: two rows for one
 * physical account is how a company ends up with a second 19xx ledger for
 * the same money (seen on a 1938 account).
 */
export async function planManualBankAccount(
  supabase: SupabaseClient,
  companyId: string,
  input: Pick<CreateManualBankAccountInput, 'currency' | 'ledger_account' | 'payee'>,
): Promise<{ ok: true; plan: ManualBankAccountPlan } | ({ ok: false } & ManualBankAccountRefusal)> {
  const currency = input.currency.toUpperCase()
  // findFreeLedgerAccount treats a slot held by a manual row it may promote
  // as free (the PSD2 path promotes that row in place); this path INSERTS,
  // so every slot any row holds is taken.
  const { data: existing, error: existingError } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account, iban, payee_iban')
    .eq('company_id', companyId)
  if (existingError) throw new Error(`cash_accounts lookup failed: ${existingError.message}`)
  const rows = (existing ?? []) as { id: string; ledger_account: string; iban?: string | null; payee_iban?: string | null }[]

  const iban = compact(clean(input.payee?.iban), true)
  if (iban) {
    // Same normalization as the stored value (no spaces, upper case), so
    // "SE45 5000 ..." and "se4550000..." are one account.
    const twin = rows.find((r) => compact(clean(r.iban), true) === iban || compact(clean(r.payee_iban), true) === iban)
    if (twin) return { ok: false, reason: 'iban_duplicate', iban, cash_account_id: twin.id }
  }

  const taken = new Set(rows.map((r) => r.ledger_account))
  const requested = input.ledger_account?.trim()
  if (requested && taken.has(requested)) return { ok: false, reason: 'ledger_taken', ledger_account: requested }
  const ledger = requested || (await findFreeLedgerAccount(supabase, companyId, currency, taken))
  if (!ledger) return { ok: false, reason: 'no_free_ledger' }
  return { ok: true, plan: { ledger_account: ledger, currency, iban } }
}

/**
 * Make sure a cash account's ledger exists in the company's chart, named by
 * BAS (or the fallback name for a number BAS does not name), so bookings and
 * pickers can see it. Shared by the bank and the company-card create paths.
 */
export async function ensureChartAccount(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  ledger: string,
  fallbackName: string,
): Promise<void> {
  const chartName = getBASReference(ledger)?.account_name ?? fallbackName
  const sync = await syncMappedAccounts(
    supabase,
    companyId,
    userId,
    [{
      sourceAccount: ledger,
      sourceName: chartName,
      targetAccount: ledger,
      targetName: chartName,
      confidence: 1,
      matchType: 'exact',
      isOverride: false,
    }],
    false,
  )
  if (sync.error) {
    throw new Error(`chart sync failed for ${ledger}: ${sync.error}`)
  }
}

/**
 * The writing half: make sure the planned number exists in the chart so
 * bookings and pickers can see it, then insert the manual row.
 */
export async function insertManualBankAccount(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: CreateManualBankAccountInput,
  plan: ManualBankAccountPlan,
): Promise<CashAccount> {
  const ledger = plan.ledger_account
  const currency = plan.currency
  await ensureChartAccount(supabase, companyId, userId, ledger, `Bankkonto ${currency}`)

  const payee = input.payee ?? {}
  const { data, error } = await supabase
    .from('cash_accounts')
    .insert({
      company_id: companyId,
      ledger_account: ledger,
      currency,
      name: input.name.trim(),
      enabled: true,
      is_primary: false,
      source: 'manual',
      invoice_payee: input.invoice_payee ?? true,
      bank_name: clean(payee.bank_name),
      clearing_number: clean(payee.clearing_number),
      account_number: clean(payee.account_number),
      bankgiro: clean(payee.bankgiro),
      plusgiro: clean(payee.plusgiro),
      swish: clean(payee.swish),
      // A typed account: the printed IBAN is also the account's identity, so
      // a later bank connection with the same IBAN promotes this row in place.
      iban: plan.iban,
      payee_iban: plan.iban,
      bic: compact(clean(payee.bic), true),
      bank_code: clean(payee.bank_code),
      foreign_account_number: clean(payee.foreign_account_number),
      external_uid: input.external_reference ? `ocr:${input.external_reference}` : null,
    })
    .select('*')
    .single()
  if (error) throw new Error(`cash_accounts insert failed: ${error.message}`)
  return data as CashAccount
}

/**
 * Legacy writers (PUT /api/settings, v1 settings, MCP update_company_settings)
 * still send payment instructions as company_settings columns or as the
 * per-currency map. Write them through to the default cash account for each
 * currency so the account stays the truth; the mirror trigger then rewrites
 * the map and legacy columns from the account, which is what the caller
 * asked for. Currencies with no default account are left to the caller's
 * own company_settings write (the resolver's fallback).
 *
 * Returns the currencies that were written through, so callers can decide
 * whether their own company_settings write still needs those keys.
 */
export async function propagateLegacyPayeeWrite(
  supabase: SupabaseClient,
  companyId: string,
  changes: {
    invoice_payment_accounts?: Partial<Record<string, Partial<InvoicePaymentAccount> | null | undefined>>
  } & Partial<Record<keyof InvoicePaymentAccount, string | null | undefined>>,
): Promise<Currency[]> {
  const entries = new Map<Currency, Partial<InvoicePaymentAccount>>()
  const map = changes.invoice_payment_accounts
  if (map) {
    for (const [currency, account] of Object.entries(map)) {
      if (!isInvoicePaymentAccountCurrency(currency) || !account) continue
      entries.set(currency, account)
    }
  }
  const legacyKeys: (keyof InvoicePaymentAccount)[] = [
    'bank_name', 'clearing_number', 'account_number', 'bankgiro', 'plusgiro', 'swish', 'iban', 'bic',
  ]
  if (!entries.has('SEK') && legacyKeys.some((key) => changes[key] !== undefined)) {
    const partial: Partial<InvoicePaymentAccount> = {}
    for (const key of legacyKeys) {
      if (changes[key] !== undefined) partial[key] = changes[key] ?? null
    }
    entries.set('SEK', partial)
  }
  if (entries.size === 0) return []

  const { data: defaultsData, error: defaultsError } = await supabase
    .from('invoice_payee_defaults')
    .select('currency, cash_account_id')
    .eq('company_id', companyId)
  if (defaultsError) {
    throw new Error(`invoice_payee_defaults lookup failed: ${defaultsError.message}`)
  }
  const defaults = new Map(
    ((defaultsData ?? []) as { currency: string; cash_account_id: string }[])
      .map((row) => [row.currency, row.cash_account_id] as const),
  )

  const written: Currency[] = []
  for (const [currency, account] of entries) {
    let target = defaults.get(currency) ?? null
    let adopt = false
    if (!target && currency === 'SEK') {
      // Every company is seeded with a primary SEK account: adopt it as the
      // SEK payee so a first-time bank-details save lands on an account.
      const { data: primary } = await supabase
        .from('cash_accounts')
        .select('id, ledger_account')
        .eq('company_id', companyId)
        .eq('currency', 'SEK')
        .eq('enabled', true)
        .eq('is_primary', true)
        .maybeSingle()
      const row = primary as { id: string; ledger_account: string } | null
      if (row && isBankCashAccount(row)) {
        target = row.id
        adopt = true
      }
    }
    if (!target) continue
    // A full map entry replaces the account's payee (the settings form sends
    // every field); a partial legacy write only touches the supplied keys.
    const update: PayeeUpdate = { invoice_payee: true }
    const full = map?.[currency] !== undefined
    for (const field of PAYEE_FIELDS) {
      if (full || field in account) update[field] = account[field] ?? null
    }
    // Fields first, default second: the default insert fires the mirror, and
    // it must see the filled account, never an empty one.
    await updateCashAccountPayee(supabase, companyId, target, update)
    if (adopt) await setInvoicePayeeDefault(supabase, companyId, 'SEK', target)
    written.push(currency)
  }
  return written
}

function clean(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** Strip inner whitespace (IBAN, BIC), optionally upper-casing. */
function compact(value: string | null, upper = false): string | null {
  if (value === null) return null
  const stripped = value.replace(/\s/g, '')
  return upper ? stripped.toUpperCase() : stripped
}
