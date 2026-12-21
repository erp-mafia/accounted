'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine, ATTN_ACTION_CLASS } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { saveInvoicePayee } from '@/lib/invoices/choose-foreign-payee'
import { cashAccountPayee, invoicePayeeAccountLabel } from '@/lib/cash-accounts/invoice-payee-rules'
import { bankCodeLabelKey } from '@/lib/cash-accounts/invoice-payment-accounts'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import {
  invoicePayeeFormBody,
  invoicePayeeFormFields,
  invoicePayeePrinted,
  proposeInvoicePayeeFix,
  type InvoicePayeeFormField,
  type InvoicePayeeQuickFix,
} from '@/lib/invoices/payment-details-fix'
import type { InvoicePayeeState } from '@/lib/cash-accounts/invoice-payee'
import type { CashAccount, Currency, InvoicePaymentAccount } from '@/types'
import { cn } from '@/lib/utils'

interface InvoicePaymentDetailsPanelProps {
  /** The invoice's currency: which details it needs. */
  currency: Currency
  /** Owner/admin with write access: may change where customers pay. Others are asked to get them added. */
  canEditCompany: boolean
  /**
   * After a save, once the company settings are refetched: the caller
   * retries what the person did (the send, the download) or lets them. The
   * payee state the save answered, null when the route answered none.
   */
  onSaved: (state: InvoicePayeeState | null) => void | Promise<void>
  /** The bank accounts and defaults when the caller holds them already; else the panel reads them. */
  initialState?: InvoicePayeeState | null
  /** Show the typed fields at once instead of behind "Fyll i själv" (the person already pressed send). */
  formOpen?: boolean
  /**
   * A typed form of the caller's own in place of the panel's fields (the
   * editor keeps its first-invoice form). It is shown at once, as before the
   * panel existed; the one-click options sit above it, and the sentence only
   * when there is one.
   */
  typedForm?: ReactNode
  /** A button on the saved toast, for a retry that needs a click of its own (a preview opens a tab). */
  savedAction?: { label: string; onClick: () => void }
  /** Closes the panel's own typed fields (the editor's inline form can be put away). */
  onCancel?: () => void
  /**
   * The typed fields wait behind "Fyll i själv" even with no one-click
   * option: on a page the panel is one sentence until the person asks.
   */
  collapsed?: boolean
  /**
   * No amber glyph: the page's one attention sentence is elsewhere (the
   * editor's status line says the same), so the sentence reads muted.
   */
  quiet?: boolean
  className?: string
}

/** The settings page's label key for each field (settings_invoice_payment_accounts). */
function fieldLabelKey(field: InvoicePayeeFormField, currency: Currency): string {
  switch (field) {
    case 'clearing_number': return 'clearing_label'
    case 'account_number': return 'account_number_label'
    case 'bank_code': return bankCodeLabelKey(currency)
    case 'foreign_account_number': return 'foreign_account_number_label'
    default: return `${field}_label`
  }
}

/** What the account already has, so a half-filled account is completed rather than retyped. */
function formFromAccount(account: CashAccount | null, fields: readonly InvoicePayeeFormField[]): Partial<Record<InvoicePayeeFormField, string>> {
  if (!account) return {}
  const payee = cashAccountPayee(account)
  return Object.fromEntries(fields.map((field) => [field, payee[field] ?? '']))
}

/** Keep what each field can hold as the person types, as the settings form does. */
function typedValue(field: InvoicePayeeFormField, value: string): string {
  if (field === 'clearing_number' || field === 'account_number') return value.replace(/\D/g, '')
  if (field === 'iban' || field === 'bic') return value.toUpperCase()
  return value
}

/**
 * Where an invoice with nothing to pay to (INVOICE_SEND_PAYMENT_ACCOUNT_MISSING)
 * gets its payment details, in the flow that met the gap instead of a detour
 * to Inställningar: the send dialog, the invoice page and the editor. One
 * attention sentence, then the one click the company's own bank accounts
 * allow (an account typed but not chosen for the currency, or the IBAN a
 * bank connection knows), then the same fields the settings page has for
 * the currency. Everything saves through the settings page's routes
 * (saveInvoicePayee); the send guard is unchanged and reads the result.
 */
export function InvoicePaymentDetailsPanel({
  currency,
  canEditCompany,
  onSaved,
  initialState = null,
  formOpen = false,
  typedForm,
  savedAction,
  onCancel,
  collapsed = false,
  quiet = false,
  className,
}: InvoicePaymentDetailsPanelProps) {
  const t = useTranslations('invoice_payment_details')
  const tFields = useTranslations('settings_invoice_payment_accounts')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()

  const [state, setState] = useState<InvoicePayeeState | null>(initialState)
  const [loadFailed, setLoadFailed] = useState(false)
  const [typing, setTyping] = useState(formOpen)
  const [form, setForm] = useState<Partial<Record<InvoicePayeeFormField, string>>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (formOpen) setTyping(true)
  }, [formOpen])

  // The same read as the settings page: the bank accounts and the defaults.
  const hasState = state !== null
  useEffect(() => {
    if (!canEditCompany || hasState) return
    let cancelled = false
    fetch('/api/cash-accounts/payee-defaults')
      .then(async (res) => {
        const json = await res.json().catch(() => null)
        if (!res.ok || !json?.data) throw new Error('payee state')
        if (!cancelled) setState(json.data as InvoicePayeeState)
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [canEditCompany, hasState])

  const fix = useMemo(
    () => (state ? proposeInvoicePayeeFix({ accounts: state.accounts, defaults: state.defaults, currency }) : null),
    [state, currency],
  )
  const fields = useMemo(() => invoicePayeeFormFields(currency), [currency])
  const formAccountId = fix?.formAccount?.id ?? null
  // Seed the fields from the account they land on, once it is known.
  useEffect(() => {
    setForm(formFromAccount(fix?.formAccount ?? null, fields))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formAccountId, fields])

  const sentence = t(isLedgerCurrency(currency) ? 'title_sek' : 'title_foreign', { currency })

  // The sentence and what follows it: an attention line, or the same words
  // muted where the page's attention sentence already says it.
  const line = (children: ReactNode, lineClassName?: string) =>
    quiet ? (
      <div className={cn('text-[13px] leading-5 text-muted-foreground', lineClassName)}>{children}</div>
    ) : (
      <AttnLine className={lineClassName}>{children}</AttnLine>
    )

  if (!canEditCompany) {
    return line(<>{sentence} {t('ask_admin')}</>, className)
  }

  const quick = fix?.quick ?? []
  const formAccount = fix?.formAccount ?? null
  const canType = typedForm ? true : formAccount !== null
  // Nothing to offer or type into (the accounts could not be read, or the
  // company has no bank account): the settings page is the way on.
  const settingsOnly = loadFailed ? !typedForm : fix !== null && quick.length === 0 && !canType
  const ready = fix !== null || loadFailed
  const showTyped = typedForm
    ? true
    : ready && canType && !settingsOnly && (typing || (quick.length === 0 && !collapsed))
  // With the caller's own form and nothing to click, the form is all there is.
  const showLine = !typedForm || quick.length > 0 || !!error

  async function save(account: CashAccount, payee: Partial<Record<keyof InvoicePaymentAccount, string | null>> | null, printed: string) {
    setBusy(true)
    setError(null)
    try {
      const fresh = await saveInvoicePayee({ currency, cashAccountId: account.id, payee, locale })
      // The send guard reads company_settings, which the mirror trigger just
      // rewrote: refetch it (and the bank accounts) everywhere before the
      // caller retries.
      await invalidateReferenceData(['ref:cash-accounts', 'company_settings'])
      if (fresh) setState(fresh)
      setTyping(false)
      toast({
        title: t('saved_title'),
        description: t('saved_description', { currency, printed }),
        ...(savedAction
          ? {
              action: (
                <ToastAction altText={savedAction.label} onClick={savedAction.onClick}>
                  {savedAction.label}
                </ToastAction>
              ),
            }
          : {}),
      })
      await onSaved(fresh)
    } catch (err) {
      setError(getErrorMessage(err, { locale }))
    } finally {
      setBusy(false)
    }
  }

  function applyQuick(option: InvoicePayeeQuickFix) {
    void save(option.account, option.kind === 'bank_iban' ? { iban: option.iban } : null, option.printed)
  }

  function saveTyped() {
    const account = formAccount
    if (!account) return
    const outcome = invoicePayeeFormBody({ account, form, currency })
    if (!outcome.ok) {
      setError(tFields(outcome.problem.key, outcome.problem.values))
      return
    }
    const printed = invoicePayeePrinted({ ...cashAccountPayee(account), ...outcome.payee }, currency)
    void save(account, outcome.payee, printed)
  }

  return (
    <div className={cn('space-y-3', className)}>
      {showLine && line(<>
        <p>{sentence}</p>
        {settingsOnly ? (
          <Link href="/settings/invoicing" className={cn(ATTN_ACTION_CLASS, 'mt-1 inline-block')}>
            {t('open_settings')}
          </Link>
        ) : ready && (quick.length > 0 || !showTyped) ? (
          <div className="mt-1 flex flex-col items-start gap-1">
            {quick.map((option) => (
              <button
                key={`${option.kind}-${option.account.id}`}
                type="button"
                disabled={busy}
                onClick={() => applyQuick(option)}
                className={cn(ATTN_ACTION_CLASS, 'text-left disabled:opacity-50')}
                data-ph-mask=""
              >
                {t(option.kind === 'bank_iban' ? 'use_bank_iban' : 'choose_account', {
                  account: invoicePayeeAccountLabel(option.account),
                  printed: option.printed,
                  currency,
                })}
              </button>
            ))}
            {!showTyped && canType && (
              <button
                type="button"
                onClick={() => setTyping(true)}
                className="text-muted-foreground underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground"
              >
                {t('type_yourself')}
              </button>
            )}
          </div>
        ) : null}
        {error && (!showTyped || !!typedForm) && (
          <p role="alert" className="mt-1 text-destructive">
            {t('save_failed')} {error}
          </p>
        )}
      </>)}

      {showTyped && (typedForm ?? (formAccount && (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            {fields.map((field) => (
              <div key={field} className="space-y-1.5">
                <Label htmlFor={`invoice-payee-${field}`}>{tFields(fieldLabelKey(field, currency))}</Label>
                <Input
                  id={`invoice-payee-${field}`}
                  value={form[field] ?? ''}
                  onChange={(event) => {
                    const value = typedValue(field, event.target.value)
                    setForm((current) => ({ ...current, [field]: value }))
                  }}
                  onKeyDown={(event) => {
                    // Never the enclosing form's submit: Enter saves the details.
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      saveTyped()
                    }
                  }}
                  inputMode={field === 'clearing_number' || field === 'account_number' ? 'numeric' : undefined}
                  autoComplete="off"
                  className="tabular-nums"
                  data-ph-mask=""
                />
              </div>
            ))}
          </div>
          {error && (
            <p role="alert" className="text-[13px] text-destructive">
              {t('save_failed')} {error}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 text-xs text-muted-foreground" data-ph-mask="">
              {t('saved_on', { account: invoicePayeeAccountLabel(formAccount), currency })}
            </p>
            <div className="flex gap-2">
              {(onCancel || quick.length > 0 || collapsed) && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setError(null)
                    if (quick.length > 0 || collapsed) setTyping(false)
                    else onCancel?.()
                  }}
                >
                  {t('cancel')}
                </Button>
              )}
              <Button type="button" variant="outline" loading={busy} onClick={saveTyped}>
                {t('save')}
              </Button>
            </div>
          </div>
        </div>
      )))}
    </div>
  )
}
