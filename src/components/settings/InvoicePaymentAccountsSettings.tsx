'use client'

import { ACCOUNT_NUMBER_RE } from '@/lib/invariants'
import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { PlusIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { BankNameCombobox } from '@/components/settings/BankNameCombobox'
import {
  SettingsGroup,
  SettingsInput,
  SettingsReveal,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
  SettingsSelect,
} from '@/components/settings/SettingsRows'
import { AttnLine } from '@/components/ui/attn-line'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { LoadError } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import { useCompany } from '@/contexts/CompanyContext'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { createClient } from '@/lib/supabase/client'
import { formatIbanGroups } from '@/lib/company/connection-iban'
import { bankgiroFromTicSnapshot } from '@/lib/company/snapshot-bank'
import { formatBankgiroNumber, formatPlusgiroNumber } from '@/lib/bankgiro/luhn'
import { fetchCompanyGiroNumbers, type RegisteredGiroNumber } from '@/components/payments/payments-client'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import {
  INVOICE_PAYMENT_ACCOUNT_CURRENCIES,
  bankCodeExample,
  bankCodeLabelKey,
  isInvoicePaymentAccountCurrency,
  isNonIbanCurrency,
  normalizeInvoicePaymentAccount,
  printedLegacySekAccount,
  summarizeInvoicePaymentAccount,
} from '@/lib/cash-accounts/invoice-payment-accounts'
import { payeeFieldProblem } from '@/lib/invoices/payment-details-fix'
import {
  accountsPrintingOtherAccountIban,
  accountsPrintingOtherAccountNumber,
  blankPrimaryPayeeAccount,
  cashAccountPayee,
  isUsableInvoicePayee,
  type PrintedIbanOfOtherAccount,
  type PrintedNumberOfOtherAccount,
} from '@/lib/cash-accounts/invoice-payee-rules'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { BANK_ACCOUNTS_HOME_HREF } from '@/lib/cash-accounts/home'
import { foreignInvoicePayeeCandidates } from '@/lib/cash-accounts/invoice-payee-rules'
import { SettingsListSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import type {
  CashAccount,
  CashAccountPayeeFields,
  CompanySettings,
  Currency,
  InvoicePayeeDefault,
  InvoicePaymentAccount,
} from '@/types'

interface InvoicePaymentAccountsSettingsProps {
  settings: CompanySettings
  onUpdate: (updates: Partial<CompanySettings>) => void
  /** The accounts are read (or could not be): how long the list is, is now known. */
  onRead?: () => void
}

type PayeeForm = Record<keyof CashAccountPayeeFields, string> & { name: string }

const NONE = '__none__'

/** One account whose invoices print another account's IBAN or domestic number. */
type PrintedElsewhere =
  | (PrintedIbanOfOtherAccount & { kind: 'iban' })
  | (PrintedNumberOfOtherAccount & { kind: 'account_number' })

function formFromAccount(account: CashAccount): PayeeForm {
  return {
    name: account.name ?? '',
    bank_name: account.bank_name ?? '',
    clearing_number: account.clearing_number ?? '',
    account_number: account.account_number ?? '',
    bankgiro: account.bankgiro ?? '',
    plusgiro: account.plusgiro ?? '',
    swish: account.swish ?? '',
    iban: account.payee_iban ?? '',
    bic: account.bic ?? '',
    bank_code: account.bank_code ?? '',
    foreign_account_number: account.foreign_account_number ?? '',
  }
}

const EMPTY_FORM: PayeeForm = {
  name: '',
  bank_name: '',
  clearing_number: '',
  account_number: '',
  bankgiro: '',
  plusgiro: '',
  swish: '',
  iban: '',
  bic: '',
  bank_code: '',
  foreign_account_number: '',
}

/** "Företagskonto (1930)" or the bare ledger account when the row has no name. */
function accountLabel(account: CashAccount): string {
  const name = account.name?.trim()
  return name ? `${name} (${account.ledger_account})` : account.ledger_account
}

/** One-line summary of what the account prints: "BG 5050-1234 · IBAN SE12 ...". */
function payeeSummary(account: CashAccount): string {
  return summarizeInvoicePaymentAccount(cashAccountPayee(account))
}

/**
 * Same field rules as InvoicePaymentAccountSchema, so the form rejects what
 * the route would reject (payeeFieldProblem, shared with the invoice flow's
 * payment-details panel). `currency` is the account's own currency: a SEK
 * account may carry an IBAN and serve as the EUR default, and the
 * currency-specific "IBAN required" rule is enforced where the default is
 * picked (only usable accounts are offered), not here.
 */
function validateForm(form: PayeeForm, currency: string, t: (key: string, values?: Record<string, string>) => string): string | null {
  const problem = payeeFieldProblem(form, currency)
  return problem ? t(problem.key, problem.values) : null
}

function payeeBody(form: PayeeForm): Record<string, string | null> {
  const body: Record<string, string | null> = {}
  for (const key of Object.keys(form) as (keyof PayeeForm)[]) {
    const value = form[key].trim()
    body[key] = value ? value : null
  }
  return body
}

/** RowFailure keys for the places that are not an account's own form. */
const NEW_FORM = 'new-account'
const PRINTED_FIX = 'printed-fix'
const defaultKey = (currency: string) => `default:${currency}`

/**
 * Bank accounts customers pay to. Each of the company's bank accounts can
 * carry its own bankgiro, plusgiro, clearing + account number, IBAN and
 * Swish; per currency one of them is the default an invoice prints, and the
 * invoice editor lets the user pick another. Backed by cash_accounts and
 * invoice_payee_defaults (migration 20260903150000); the legacy per-currency
 * map on company_settings is mirrored from here by a trigger. The account
 * itself (its name, ledger account, primary, on/off, removal) changes under
 * Pengar → Konton och saldo (BANK_ACCOUNTS_HOME_HREF), linked from here;
 * this group edits what each account prints, whether it shows on invoices
 * and the default per currency, and keeps adding an account for invoices
 * with what it prints.
 */
export function InvoicePaymentAccountsSettings({
  settings,
  onUpdate,
  onRead,
}: InvoicePaymentAccountsSettingsProps) {
  const t = useTranslations('settings_invoice_payment_accounts')
  const tAccounts = useTranslations('accounts_v2')
  const { toast } = useToast()
  const { role, company } = useCompany()
  const hasBankingExtension = ENABLED_EXTENSION_IDS.has('enable-banking')

  const [accounts, setAccounts] = useState<CashAccount[]>([])
  const [defaults, setDefaults] = useState<InvoicePayeeDefault[]>([])
  const [isLoading, setIsLoading] = useState(true)
  // The accounts could not be read: the list is unknown, not empty, so it
  // says so instead of inviting a second payee account. Bumping the attempt
  // re-runs the load.
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<PayeeForm>(EMPTY_FORM)
  const [isSaving, setIsSaving] = useState(false)
  // A failed save says so where it was pressed (RowFailure): beside the form's
  // Save, under the currency's default, or under the printed-details line.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [isAdding, setIsAdding] = useState(false)
  // "Lägg till bankkonto" opened the blank primary instead of a new account.
  const [addingToPrimary, setAddingToPrimary] = useState(false)
  const [newCurrency, setNewCurrency] = useState<Currency>('SEK')
  // Blank: the next free bank ledger is picked, as before.
  const [newLedger, setNewLedger] = useState('')
  const [currencyToAdd, setCurrencyToAdd] = useState<Currency | ''>('')
  const [extraCurrencies, setExtraCurrencies] = useState<Currency[]>([])
  const [snapshotBankgiro, setSnapshotBankgiro] = useState<string | null>(null)
  // Bankgirot's own register (premium, behind OPENPAYMENTS_BANKGIRO_LOOKUP on
  // the server): the giro numbers registered to the company, offered as picks
  // while no account carries a bankgiro yet. Null until asked; asked only when
  // a form is open, since every answer may cost the provider's fee.
  const [registeredGiros, setRegisteredGiros] = useState<RegisteredGiroNumber[] | null>(null)

  const load = useCallback(async () => {
    const res = await fetch('/api/cash-accounts/payee-defaults')
    const json = await res.json().catch(() => null)
    if (!res.ok) throw new Error(getUserErrorMessage(json, { context: 'settings', statusCode: res.status }))
    const data = json.data as { accounts: CashAccount[]; defaults: InvoicePayeeDefault[] }
    setAccounts(data.accounts)
    setDefaults(data.defaults)
    return data
  }, [])

  useEffect(() => {
    let cancelled = false
    setIsLoading(true)
    load()
      .then(() => {
        if (!cancelled) setLoadError(null)
      })
      .catch((err) => {
        if (!cancelled) setLoadError(getUserErrorMessage(err))
      })
      .finally(() => {
        if (cancelled) return
        setIsLoading(false)
        onRead?.()
      })
    return () => {
      cancelled = true
    }
  }, [load, loadAttempt, onRead])

  // Bolagsverket knows most companies' bankgiro (companies.tic_snapshot).
  // Offer it as a one-click prefill on a SEK account with no bankgiro; the
  // user still saves. Only when the snapshot's orgNumber matches this company.
  useEffect(() => {
    if (!company?.id) return
    const supabase = createClient()
    let cancelled = false
    supabase
      .from('companies')
      .select('tic_snapshot, org_number')
      .eq('id', company.id)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled) return
        setSnapshotBankgiro(bankgiroFromTicSnapshot(data?.tic_snapshot, data?.org_number))
      })
    return () => {
      cancelled = true
    }
  }, [company?.id])

  const noAccountHasBankgiro = accounts.every((a) => !a.bankgiro)
  const formOpen = editingId !== null || isAdding
  useEffect(() => {
    if (!formOpen || !noAccountHasBankgiro || registeredGiros !== null) return
    let cancelled = false
    fetchCompanyGiroNumbers()
      .then((answer) => {
        if (!cancelled) setRegisteredGiros(answer.enabled && answer.available ? answer.giro_numbers : [])
      })
      .catch(() => {
        // Quiet: the picks are a convenience, the fields still take a typed number.
        if (!cancelled) setRegisteredGiros([])
      })
    return () => {
      cancelled = true
    }
  }, [formOpen, noAccountHasBankgiro, registeredGiros])

  const defaultByCurrency = useMemo(
    () => new Map(defaults.map((d) => [d.currency, d.cash_account_id] as const)),
    [defaults],
  )
  const editingAccount = useMemo(
    () => accounts.find((a) => a.id === editingId) ?? null,
    [accounts, editingId],
  )
  const blankPrimary = useMemo(() => blankPrimaryPayeeAccount(accounts), [accounts])
  // Accounts whose invoices print another account's bank IBAN (crm#1483) or
  // clearing and account number: one attention line for the first, the rest
  // counted; each fix brings up the next.
  const printedElsewhere = useMemo<PrintedElsewhere[]>(
    () => [
      ...accountsPrintingOtherAccountIban(accounts).map((hit) => ({ ...hit, kind: 'iban' as const })),
      ...accountsPrintingOtherAccountNumber(accounts).map((hit) => ({ ...hit, kind: 'account_number' as const })),
    ],
    [accounts],
  )
  // Legacy entries: payment instructions saved per currency before accounts
  // existed, with no account to land on. They still print (the resolver
  // falls back to them) until the user attaches them to an account.
  const unlinkedCurrencies = useMemo(
    () =>
      INVOICE_PAYMENT_ACCOUNT_CURRENCIES.filter(
        (currency) => settings.invoice_payment_accounts?.[currency] && !defaultByCurrency.has(currency),
      ),
    [settings.invoice_payment_accounts, defaultByCurrency],
  )
  // Bank details typed on the company profile (Inställningar, Företag) while
  // no SEK payee account is chosen: the resolver still prints them on SEK
  // invoices, so this page must say so instead of "Inget", or it contradicts
  // the invoice and the user concludes nothing was saved.
  const legacySek = useMemo(
    () => (defaultByCurrency.has('SEK') ? null : printedLegacySekAccount(settings)),
    [settings, defaultByCurrency],
  )
  const shownCurrencies = useMemo(() => {
    const set = new Set<Currency>(['SEK', ...defaultByCurrency.keys() as Iterable<Currency>, ...unlinkedCurrencies, ...extraCurrencies])
    return INVOICE_PAYMENT_ACCOUNT_CURRENCIES.filter((c) => set.has(c))
  }, [defaultByCurrency, unlinkedCurrencies, extraCurrencies])
  const addableCurrencies = INVOICE_PAYMENT_ACCOUNT_CURRENCIES.filter((c) => !shownCurrencies.includes(c))

  if (role !== 'owner' && role !== 'admin') return null

  function startEdit(account: CashAccount) {
    setIsAdding(false)
    setAddingToPrimary(false)
    setEditingId(account.id)
    setForm(formFromAccount(account))
  }

  /**
   * While the primary account prints nothing, adding a bank account fills
   * in that one: a second row would be a second ledger for the same money
   * (crm#1270). The form offers a new account for when it really is another.
   */
  function startAdd(options: { newAccount?: boolean } = {}) {
    if (blankPrimary && !options.newAccount) {
      startEdit(blankPrimary)
      setAddingToPrimary(true)
      return
    }
    setEditingId(null)
    setAddingToPrimary(false)
    setIsAdding(true)
    setNewCurrency('SEK')
    setNewLedger('')
    setForm(EMPTY_FORM)
  }

  function cancelEdit() {
    setEditingId(null)
    setIsAdding(false)
    setAddingToPrimary(false)
    setNewLedger('')
    setForm(EMPTY_FORM)
  }

  function updateField(field: keyof PayeeForm, value: string) {
    setForm((current) => ({ ...current, [field]: value }))
  }

  /** The write went through and is said to have: a list that cannot be read again says that itself, not that the save failed. */
  async function afterWrite(description: string) {
    toast({ title: t('saved_title'), description })
    let fresh: Awaited<ReturnType<typeof load>>
    try {
      fresh = await load()
    } catch (err) {
      setLoadError(getUserErrorMessage(err))
      return
    }
    await invalidateReferenceData(['ref:cash-accounts', 'company_settings'])
    // The mirror trigger rewrote the legacy map from the default accounts;
    // derive the same values here so sibling forms (the invoice editor's
    // bank-details check) see the payee without another settings round trip.
    const map: Partial<Record<Currency, InvoicePaymentAccount>> = { ...(settings.invoice_payment_accounts ?? {}) }
    // A default the database dropped (hiding an account does that) leaves
    // the map too; entries that never had a default stay as legacy values.
    for (const prev of defaults) {
      if (!fresh.defaults.some((row) => row.currency === prev.currency)) delete map[prev.currency]
    }
    for (const row of fresh.defaults) {
      const account = fresh.accounts.find((a) => a.id === row.cash_account_id)
      if (account) map[row.currency] = cashAccountPayee(account)
    }
    const sek = map.SEK
    onUpdate({
      invoice_payment_accounts: map,
      bank_name: sek?.bank_name ?? null,
      clearing_number: sek?.clearing_number ?? null,
      account_number: sek?.account_number ?? null,
      bankgiro: sek?.bankgiro ?? null,
      plusgiro: sek?.plusgiro ?? null,
      swish: sek?.swish ?? null,
      iban: sek?.iban ?? null,
      bic: sek?.bic ?? null,
    })
  }

  async function saveEdit() {
    if (!editingAccount) return
    clearRowFailure()
    const error = validateForm(form, editingAccount.currency, t)
    if (error) {
      failRow(editingAccount.id, error)
      return
    }
    setIsSaving(true)
    try {
      // The name is not sent: it changes in the account's home.
      const { name: _name, ...payee } = payeeBody(form)
      const res = await fetch(`/api/cash-accounts/${editingAccount.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payee, invoice_payee: true }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(getUserErrorMessage(json, { context: 'settings', statusCode: res.status }))
      // Same rule as saveNew: the first usable account for a currency with no
      // default becomes the default, so typing details into an existing
      // account is enough for invoices to pick them up. Without this the
      // page kept saying "Inget" after a save and invoices fell back to the
      // company profile, which reads as "nothing was saved".
      const saved = (json?.data ?? null) as CashAccount | null
      const currency = editingAccount.currency
      if (
        saved
        && isInvoicePaymentAccountCurrency(currency)
        && !defaultByCurrency.has(currency)
        && isUsableInvoicePayee(saved, currency)
      ) {
        try {
          await setDefault(currency, saved.id, { silent: true })
        } catch (err) {
          failRow(defaultKey(currency), `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
        }
      }
      cancelEdit()
      await afterWrite(t('saved_account', { account: accountLabel(editingAccount) }))
    } catch (err) {
      failRow(editingAccount.id, `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
    } finally {
      setIsSaving(false)
    }
  }

  async function saveNew() {
    clearRowFailure()
    if (!form.name.trim()) {
      failRow(NEW_FORM, t('validation_name'))
      return
    }
    const error = validateForm(form, newCurrency, t)
    if (error) {
      failRow(NEW_FORM, error)
      return
    }
    const ledger = newLedger.trim()
    // Four digits here; the server owns which accounts a bank account may take.
    if (ledger && !ACCOUNT_NUMBER_RE.test(ledger)) {
      failRow(NEW_FORM, t('validation_ledger'))
      return
    }
    setIsSaving(true)
    try {
      const { name, ...payee } = payeeBody(form)
      const res = await fetch('/api/cash-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          currency: newCurrency,
          ...(ledger ? { ledger_account: ledger } : {}),
          invoice_payee: true,
          payee,
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(getUserErrorMessage(json, { context: 'settings', statusCode: res.status }))
      const created = json.data as CashAccount
      // First usable account for its currency becomes the default so the
      // user does not have to find the selector below.
      if (!defaultByCurrency.has(newCurrency) && isUsableInvoicePayee(created, newCurrency)) {
        try {
          await setDefault(newCurrency, created.id, { silent: true })
        } catch (err) {
          // The account exists; only the default failed. Report that alone
          // so the list still refreshes and the user does not create a twin,
          // under that currency's default row like any failed default.
          failRow(defaultKey(newCurrency), `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
        }
      }
      cancelEdit()
      await afterWrite(t('saved_account', { account: accountLabel(created) }))
    } catch (err) {
      failRow(NEW_FORM, `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
    } finally {
      setIsSaving(false)
    }
  }

  async function setDefault(currency: Currency, cashAccountId: string | null, opts: { silent?: boolean } = {}) {
    const res = await fetch('/api/cash-accounts/payee-defaults', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currency, cash_account_id: cashAccountId }),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok) throw new Error(getUserErrorMessage(json, { context: 'settings', statusCode: res.status }))
    if (!opts.silent) {
      const account = accounts.find((a) => a.id === cashAccountId)
      await afterWrite(
        account
          ? t('saved_default', { currency, account: accountLabel(account) })
          : t('cleared_default', { currency }),
      )
    }
  }

  /**
   * Show or hide one account in the invoice picker. Hiding is the reversible
   * alternative to deleting a cash account that may carry bookkeeping. The
   * database drops the account's currency defaults in the same update
   * (trg_mirror_invoice_payee_defaults), so one PATCH is the whole change.
   */
  async function setVisibleOnInvoices(account: CashAccount, visible: boolean) {
    clearRowFailure()
    setIsSaving(true)
    try {
      const res = await fetch(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice_payee: visible }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(getUserErrorMessage(json, { context: 'settings', statusCode: res.status }))
      cancelEdit()
      await afterWrite(
        visible
          ? t('shown_account', { account: accountLabel(account) })
          : t('hidden_account', { account: accountLabel(account) }),
      )
    } catch (err) {
      failRow(account.id, `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
    } finally {
      setIsSaving(false)
    }
  }

  async function handleDefaultChange(currency: Currency, value: string) {
    clearRowFailure()
    setIsSaving(true)
    try {
      await setDefault(currency, value === NONE ? null : value)
    } catch (err) {
      failRow(defaultKey(currency), `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
    } finally {
      setIsSaving(false)
    }
  }

  /**
   * Make a bank-connected account whose IBAN only the connection knows the
   * default for a foreign currency: print that IBAN on it first, then
   * choose it (crm#1273). The same two writes as typing the IBAN into the
   * account's form and picking it here.
   */
  async function chooseBankIbanAsDefault(currency: Currency, cashAccountId: string, bankIban: string) {
    clearRowFailure()
    setIsSaving(true)
    try {
      const res = await fetch(`/api/cash-accounts/${cashAccountId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ iban: bankIban, invoice_payee: true }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(getUserErrorMessage(json, { context: 'settings', statusCode: res.status }))
      await setDefault(currency, cashAccountId)
    } catch (err) {
      failRow(defaultKey(currency), `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
    } finally {
      setIsSaving(false)
    }
  }

  /**
   * Print the account's own bank IBAN (crm#1483) or account number instead
   * of another account's. The same PATCH as typing it into the account's
   * form; the route's twin check lets an IBAN through because it is the
   * row's own.
   */
  async function printOwnDetails(account: CashAccount, own: { iban: string } | { account_number: string }) {
    if (isSaving) return
    clearRowFailure()
    setIsSaving(true)
    try {
      const res = await fetch(`/api/cash-accounts/${account.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(own),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(getUserErrorMessage(json, { context: 'settings', statusCode: res.status }))
      cancelEdit()
      await afterWrite(t('saved_account', { account: accountLabel(account) }))
    } catch (err) {
      failRow(PRINTED_FIX, `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
    } finally {
      setIsSaving(false)
    }
  }

  /** Attach a legacy per-currency entry to an account: copy its fields, then make it the default. */
  async function attachUnlinked(currency: Currency, cashAccountId: string) {
    const entry = settings.invoice_payment_accounts?.[currency]
    if (!entry) return
    clearRowFailure()
    setIsSaving(true)
    try {
      const account = accounts.find((a) => a.id === cashAccountId)
      const payee: Partial<InvoicePaymentAccount> = normalizeInvoicePaymentAccount(entry)
      const body: Record<string, unknown> = { invoice_payee: true }
      for (const [key, value] of Object.entries(payee)) {
        // Keep what the account already has (a connected IBAN is the bank's word).
        if (value && !(account as unknown as Record<string, unknown> | undefined)?.[key]) body[key] = value
      }
      const res = await fetch(`/api/cash-accounts/${cashAccountId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(getUserErrorMessage(json, { context: 'settings', statusCode: res.status }))
      await setDefault(currency, cashAccountId)
    } catch (err) {
      failRow(defaultKey(currency), `${t('save_failed_title')}: ${getUserErrorMessage(err)}`)
    } finally {
      setIsSaving(false)
    }
  }

  /** One pick per registered giro of a type, while the field is empty: "Registrerat hos Bankgirot: 5050-1055 (Acme AB)". */
  function registeredGiroPicks(type: 'bankgiro' | 'plusgiro', currency: string, current: string, skipDigits: string | null) {
    if (currency !== 'SEK' || current || !registeredGiros) return null
    const picks = registeredGiros.filter((g) => g.type === type && g.number.replace(/\D/g, '') !== skipDigits)
    if (picks.length === 0) return null
    return picks.map((g) => {
      const value = type === 'bankgiro' ? formatBankgiroNumber(g.number) : formatPlusgiroNumber(g.number)
      return (
        <button
          key={g.number}
          type="button"
          onClick={() => updateField(type, value)}
          className="text-xs text-muted-foreground underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground"
        >
          {g.name ? t('giro_registered_pick_named', { value, name: g.name }) : t('giro_registered_pick', { value })}
        </button>
      )
    })
  }

  function renderPayeeFields(currency: string, idPrefix: string, bankIban: string | null = null) {
    const showBankgiroPrefill = currency === 'SEK' && !form.bankgiro && !!snapshotBankgiro
    return (
      <>
        <SettingsRow label={t('bank_label')}>
          <div className="min-w-0 flex-1 sm:max-w-64">
            <BankNameCombobox
              aria-label={t('bank_label')}
              value={form.bank_name}
              onChange={(next) => updateField('bank_name', next)}
              enableBankingEnabled={hasBankingExtension}
            />
          </div>
        </SettingsRow>
        <SettingsRow label={t('clearing_label')} htmlFor={`${idPrefix}-clearing`} align="baseline">
          <SettingsInput
            id={`${idPrefix}-clearing`}
            inputMode="numeric"
            maxLength={5}
            value={form.clearing_number}
            onChange={(event) => updateField('clearing_number', event.target.value.replace(/\D/g, ''))}
            className="max-w-24 flex-none tabular-nums"
          />
        </SettingsRow>
        <SettingsRow label={t('account_number_label')} htmlFor={`${idPrefix}-account`} align="baseline">
          <SettingsInput
            id={`${idPrefix}-account`}
            inputMode="numeric"
            maxLength={12}
            value={form.account_number}
            onChange={(event) => updateField('account_number', event.target.value.replace(/\D/g, ''))}
            className="max-w-40 flex-none tabular-nums"
          />
        </SettingsRow>
        <SettingsRow label={t('bankgiro_label')} htmlFor={`${idPrefix}-bankgiro`} align="baseline">
          <SettingsInput
            id={`${idPrefix}-bankgiro`}
            value={form.bankgiro}
            onChange={(event) => updateField('bankgiro', event.target.value)}
            className="max-w-40 flex-none tabular-nums"
          />
          {showBankgiroPrefill && snapshotBankgiro && (
            <button
              type="button"
              onClick={() => updateField('bankgiro', formatBankgiroNumber(snapshotBankgiro))}
              className="text-xs text-muted-foreground underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground"
            >
              {t('bankgiro_prefill', { value: formatBankgiroNumber(snapshotBankgiro) })}
            </button>
          )}
          {registeredGiroPicks('bankgiro', currency, form.bankgiro, showBankgiroPrefill && snapshotBankgiro ? snapshotBankgiro.replace(/\D/g, '') : null)}
        </SettingsRow>
        <SettingsRow label={t('plusgiro_label')} htmlFor={`${idPrefix}-plusgiro`} align="baseline">
          <SettingsInput
            id={`${idPrefix}-plusgiro`}
            value={form.plusgiro}
            onChange={(event) => updateField('plusgiro', event.target.value)}
            className="max-w-40 flex-none tabular-nums"
          />
          {registeredGiroPicks('plusgiro', currency, form.plusgiro, null)}
        </SettingsRow>
        <SettingsRow label={t('swish_label')} htmlFor={`${idPrefix}-swish`} align="baseline">
          <SettingsInput
            id={`${idPrefix}-swish`}
            value={form.swish}
            onChange={(event) => updateField('swish', event.target.value)}
            className="max-w-40 flex-none tabular-nums"
          />
        </SettingsRow>
        {isNonIbanCurrency(currency as Currency) && (
          <>
            <SettingsRow label={t(bankCodeLabelKey(currency as Currency))} htmlFor={`${idPrefix}-bank-code`} align="baseline">
              <SettingsInput
                id={`${idPrefix}-bank-code`}
                inputMode="numeric"
                maxLength={11}
                value={form.bank_code}
                onChange={(event) => updateField('bank_code', event.target.value.replace(/[^\d-]/g, ''))}
                placeholder={bankCodeExample(currency as Currency)}
                className="max-w-40 flex-none tabular-nums"
              />
            </SettingsRow>
            <SettingsRow label={t('foreign_account_number_label')} htmlFor={`${idPrefix}-foreign-account`} align="baseline">
              <SettingsInput
                id={`${idPrefix}-foreign-account`}
                maxLength={34}
                value={form.foreign_account_number}
                onChange={(event) => updateField('foreign_account_number', event.target.value.replace(/\s/g, ''))}
                className="max-w-56 flex-none tabular-nums"
              />
            </SettingsRow>
            <SettingsRowNote>{t('non_iban_hint', { currency })}</SettingsRowNote>
          </>
        )}
        <SettingsRow label={t('iban_label')} htmlFor={`${idPrefix}-iban`} align="baseline">
          <SettingsInput
            id={`${idPrefix}-iban`}
            value={form.iban}
            onChange={(event) => updateField('iban', event.target.value.toUpperCase())}
            placeholder="SE00 0000 0000 0000 0000 0000"
            className="tabular-nums"
          />
          {!form.iban && bankIban && (
            <button
              type="button"
              onClick={() => updateField('iban', bankIban)}
              className="text-xs text-muted-foreground underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground"
            >
              {t('iban_prefill', { value: formatIbanGroups(bankIban) })}
            </button>
          )}
        </SettingsRow>
        <SettingsRow label={t('bic_label')} htmlFor={`${idPrefix}-bic`} align="baseline" borderless>
          <SettingsInput
            id={`${idPrefix}-bic`}
            maxLength={11}
            value={form.bic}
            onChange={(event) => updateField('bic', event.target.value.toUpperCase())}
            className="max-w-32 flex-none tabular-nums"
          />
        </SettingsRow>
      </>
    )
  }

  /** The one action the attention line offers: print the account's own IBAN or number, or open the account to fix it by hand. */
  function printedElsewhereAction(hit: PrintedElsewhere) {
    const { account } = hit
    if (hit.kind === 'iban' && hit.ownIban) {
      const iban = hit.ownIban
      return { label: t('printed_iban_use_own'), onClick: () => void printOwnDetails(account, { iban }) }
    }
    if (hit.kind === 'account_number' && hit.ownAccountNumber) {
      const accountNumber = hit.ownAccountNumber
      return { label: t('printed_account_number_use_own'), onClick: () => void printOwnDetails(account, { account_number: accountNumber }) }
    }
    return { label: t('printed_iban_edit'), onClick: () => startEdit(account) }
  }

  const printedFix = printedElsewhere[0] ?? null

  return (
    <SettingsGroup label={t('heading')} help={t('description')}>
      {isLoading ? (
        <div role="status" aria-label={t('loading')}>
          <SettingsListSkeleton lineClassName="h-7" />
        </div>
      ) : loadError !== null ? (
        <LoadError title={t('load_failed')} description={loadError} onRetry={() => setLoadAttempt((n) => n + 1)} />
      ) : (
        <>
          {printedFix && (
            <AttnLine
              className="px-1 py-3"
              action={printedElsewhereAction(printedFix)}
              trailing={
                printedElsewhere.length > 1 ? (
                  <span className="text-muted-foreground">
                    {' · '}
                    {t('printed_iban_more', { count: printedElsewhere.length - 1 })}
                  </span>
                ) : undefined
              }
            >
              {t(printedFix.kind === 'iban' ? 'printed_iban_other_account' : 'printed_account_number_other_account', {
                last4: (printedFix.kind === 'iban' ? printedFix.printedIban : printedFix.printedAccountNumber).slice(-4),
                account: accountLabel(printedFix.account),
                other: printedFix.other.ledger_account,
              })}
            </AttnLine>
          )}
          {printedFix && (
            <RowFailure className="px-1 pb-3">{failureFor(PRINTED_FIX)}</RowFailure>
          )}
          {accounts.length === 0 && !isAdding && (
            <p className="px-1 py-3 text-sm text-muted-foreground">{t('empty')}</p>
          )}
          {accounts.map((account) => {
            const defaultFor = shownCurrencies.filter((c) => defaultByCurrency.get(c) === account.id)
            const summary = payeeSummary(account)
            const isEditing = editingId === account.id
            return (
              <div key={account.id}>
                <SettingsRow label={accountLabel(account)} borderless={isEditing}>
                  <span className="min-w-0 truncate tabular-nums" data-ph-mask="">
                    {summary || <span className="text-muted-foreground">{t('no_payee_details')}</span>}
                  </span>
                  {defaultFor.length > 0 && (
                    <SettingsRowNote>{t('default_for', { currencies: defaultFor.join(', ') })}</SettingsRowNote>
                  )}
                  {!account.invoice_payee && summary && (
                    <SettingsRowNote>{t('hidden_on_invoices')}</SettingsRowNote>
                  )}
                  <SettingsRowEnd>
                    <button
                      type="button"
                      onClick={() => (isEditing ? cancelEdit() : startEdit(account))}
                      className="text-xs text-muted-foreground underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground"
                    >
                      {isEditing ? t('cancel') : t('edit')}
                    </button>
                  </SettingsRowEnd>
                </SettingsRow>
                <SettingsReveal open={isEditing}>
                  {isEditing && (
                    <>
                      {addingToPrimary && (
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-1 py-2 text-xs text-muted-foreground">
                          <span>{t('add_to_primary_hint', { account: accountLabel(account) })}</span>
                          <button
                            type="button"
                            onClick={() => startAdd({ newAccount: true })}
                            className="underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground"
                          >
                            {t('add_other_account')}
                          </button>
                        </div>
                      )}
                      {renderPayeeFields(account.currency, `payee-${account.id}`, account.iban ? account.iban.replace(/\s/g, '').toUpperCase() : null)}
                      <div className="flex items-center justify-between gap-2 px-1 py-3">
                        <button
                          type="button"
                          onClick={() => setVisibleOnInvoices(account, !account.invoice_payee)}
                          disabled={isSaving}
                          className="text-xs text-muted-foreground underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground disabled:opacity-50"
                        >
                          {account.invoice_payee ? t('hide_on_invoices') : t('show_on_invoices')}
                        </button>
                        <div className="flex gap-2">
                          <Button type="button" variant="ghost" onClick={cancelEdit} disabled={isSaving}>
                            {t('cancel')}
                          </Button>
                          <Button loading={isSaving} type="button" onClick={saveEdit} disabled={isSaving}>
                            {isSaving ? t('saving') : t('save_account')}
                          </Button>
                        </div>
                      </div>
                      <RowFailure className="px-1 pb-3 text-right">{failureFor(account.id)}</RowFailure>
                    </>
                  )}
                </SettingsReveal>
              </div>
            )
          })}

          {!isAdding ? (
            <div className="flex items-center justify-between gap-3 px-1 py-3">
              {/* Name, ledger account, primary and on/off: the account's one home. */}
              <Link href={BANK_ACCOUNTS_HOME_HREF} className={QUIET_LINK_CLASS}>
                {tAccounts('manage_link')}
              </Link>
              <Button type="button" variant="outline" onClick={() => startAdd()} disabled={isSaving}>
                <PlusIcon className="h-4 w-4" />
                {t('add_account')}
              </Button>
            </div>
          ) : (
            <div className="mt-2 border-t-hairline">
              <SettingsRow label={t('name_label')} htmlFor="payee-new-name" align="baseline">
                <SettingsInput
                  id="payee-new-name"
                  value={form.name}
                  onChange={(event) => updateField('name', event.target.value)}
                  placeholder={t('name_placeholder')}
                  className="max-w-64"
                />
              </SettingsRow>
              <SettingsRow label={t('currency_label')} htmlFor="payee-new-currency">
                <SettingsSelect
                  id="payee-new-currency"
                  value={newCurrency}
                  onChange={(event) => setNewCurrency(event.target.value as Currency)}
                  aria-label={t('currency_label')}
                >
                  {INVOICE_PAYMENT_ACCOUNT_CURRENCIES.map((currency) => (
                    <option key={currency} value={currency}>{currency}</option>
                  ))}
                </SettingsSelect>
              </SettingsRow>
              <SettingsRow label={t('ledger_label')} htmlFor="payee-new-ledger" align="baseline">
                <SettingsInput
                  id="payee-new-ledger"
                  value={newLedger}
                  onChange={(event) => setNewLedger(event.target.value)}
                  placeholder={t('ledger_placeholder')}
                  inputMode="numeric"
                  maxLength={4}
                  className="max-w-32 tabular-nums"
                />
                <SettingsRowNote fill>{t('ledger_hint')}</SettingsRowNote>
              </SettingsRow>
              {renderPayeeFields(newCurrency, 'payee-new')}
              <div className="flex justify-end gap-2 px-1 py-3">
                <Button type="button" variant="ghost" onClick={cancelEdit} disabled={isSaving}>
                  {t('cancel')}
                </Button>
                <Button loading={isSaving} type="button" onClick={saveNew} disabled={isSaving}>
                  {isSaving ? t('saving') : t('create_account')}
                </Button>
              </div>
              <RowFailure className="px-1 pb-3 text-right">{failureFor(NEW_FORM)}</RowFailure>
            </div>
          )}

          <p className="mt-6 px-1 text-xs font-medium text-muted-foreground">
            {t('defaults_heading')}
          </p>
          {shownCurrencies.map((currency, i) => {
            const usable = accounts.filter((a) => isUsableInvoicePayee(a, currency))
            // A foreign currency can also go to an account whose IBAN only
            // its bank connection knows: choosing it prints that IBAN (crm#1273).
            const withBankIban = foreignInvoicePayeeCandidates(accounts, currency).filter(
              (candidate): candidate is { account: CashAccount; bankIban: string } => candidate.bankIban !== null,
            )
            const current = defaultByCurrency.get(currency) ?? NONE
            const unlinked = unlinkedCurrencies.includes(currency)
            const legacy = currency === 'SEK' && !unlinked && current === NONE ? legacySek : null
            return (
              <SettingsRow
                key={currency}
                label={t('default_label', { currency })}
                htmlFor={`payee-default-${currency}`}
                borderless={i === shownCurrencies.length - 1 && addableCurrencies.length === 0}
              >
                <SettingsSelect
                  id={`payee-default-${currency}`}
                  value={current}
                  onChange={(event) => {
                    const value = event.target.value
                    const viaBank = withBankIban.find((candidate) => candidate.account.id === value)
                    if (unlinked && value !== NONE) void attachUnlinked(currency, value)
                    else if (viaBank) void chooseBankIbanAsDefault(currency, value, viaBank.bankIban)
                    else void handleDefaultChange(currency, value)
                  }}
                  disabled={isSaving}
                  aria-label={t('default_label', { currency })}
                >
                  <option value={NONE}>
                    {unlinked ? t('default_unlinked_option') : legacy ? t('default_legacy_option') : t('default_none')}
                  </option>
                  {usable.map((account) => (
                    <option key={account.id} value={account.id}>{accountLabel(account)}</option>
                  ))}
                  {withBankIban.map(({ account, bankIban }) => (
                    <option key={account.id} value={account.id}>
                      {t('default_bank_iban_option', { account: accountLabel(account), iban: formatIbanGroups(bankIban) })}
                    </option>
                  ))}
                </SettingsSelect>
                {unlinked && <SettingsRowNote>{t('unlinked_hint', { currency })}</SettingsRowNote>}
                {legacy && (
                  <SettingsRowNote>{t('legacy_hint', { summary: summarizeInvoicePaymentAccount(legacy) })}</SettingsRowNote>
                )}
                {!unlinked && usable.length === 0 && withBankIban.length === 0 && (
                  <SettingsRowNote>{t(currency === 'SEK' ? 'no_usable_sek' : 'no_usable_foreign', { currency })}</SettingsRowNote>
                )}
                <RowFailure className="basis-full">{failureFor(defaultKey(currency))}</RowFailure>
              </SettingsRow>
            )
          })}
          {addableCurrencies.length > 0 && (
            <SettingsRow label={t('add_currency_label')} borderless>
              <SettingsSelect
                value={currencyToAdd}
                onChange={(event) => setCurrencyToAdd(event.target.value as Currency | '')}
                aria-label={t('add_currency_label')}
              >
                <option value="">{t('add_currency_placeholder')}</option>
                {addableCurrencies.map((currency) => (
                  <option key={currency} value={currency}>{currency}</option>
                ))}
              </SettingsSelect>
              <Button
                type="button"
                variant="outline"
                disabled={!currencyToAdd}
                onClick={() => {
                  if (!currencyToAdd) return
                  setExtraCurrencies((current) => [...current, currencyToAdd])
                  setCurrencyToAdd('')
                }}
              >
                {t('add_currency')}
              </Button>
            </SettingsRow>
          )}
        </>
      )}
    </SettingsGroup>
  )
}
