'use client'

import { useEffect, useReducer, useRef, useState, type RefObject } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useFailure } from '@/components/ui/lost-failure'
import { useToast } from '@/components/ui/use-toast'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import { answerOf, type Answer } from '@/lib/browser/answer'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { invoiceMonthOnlyAccrualRows } from '@/lib/bookkeeping/accruals/compute'
import { findIllegalVatRateRow } from '@/lib/vat/supplier-invoice-line-checks'
import {
  rateToPctString,
  reverseChargeKindMissing,
  supplierInvoiceCreateUrl,
  type SupplierInvoiceFormData,
} from '@/lib/supplier-invoices/form-payload'
import { isPersonPayer } from '@/lib/expenses/payer'
import { registrationPassesReview } from '@/lib/supplier-invoices/duplicate-lookup-query'
import { pendingRegistrationReducer } from '@/lib/supplier-invoices/pending-registration'
import type { InvoiceExtractionResult } from '@/types'

// The existing invoice surfaced on a duplicate-number conflict, used to drive
// the resolution dialog (open it / uncredit-and-retry).
export interface ExistingSupplierInvoice {
  id: string
  supplier_invoice_number: string
  status: string
  credit_note_id: string | null
}

// Canonical create/convert response. On failure `error` is the structured
// envelope's inner object ({ code, message, details }); a few legacy convert
// paths still return a flat string, so accept both.
export interface CreateResult {
  data?: {
    id: string
    arrival_number: number
    /** Set when the invoice was booked as an utlägg (a person paid). */
    expense_claim?: { id: string; claimant_name: string; liability_account: string } | null
  }
  /** What the server warned about beside the registration: said with it, every one (outcomeToast). */
  warnings?: AnswerWarning[]
  error?:
    | string
    | {
        code?: string
        message?: string
        message_en?: string
        details?: { existing?: ExistingSupplierInvoice | null }
      }
}

/** What POST /api/inkorg/items/:id/register-and-settle answers. */
interface RegisterAndSettleResult extends Omit<CreateResult, 'data'> {
  data?: {
    supplier_invoice_id: string
    arrival_number: number
    settled: boolean
    settlement_error: { code: string; message: string; message_en?: string } | null
  }
}

interface UseSupplierInvoiceSubmitParams {
  t: ReturnType<typeof useTranslations>
  ta: ReturnType<typeof useTranslations>
  toast: ReturnType<typeof useToast>['toast']
  isEF: boolean
  /** Inbox item to convert (route chooser + best-effort field sync-back). */
  inboxItemId: string | null
  originalExtracted: InvoiceExtractionResult | null
  buildPayload: (data: SupplierInvoiceFormData) => unknown
  reset: (data: SupplierInvoiceFormData) => void
  finishCreate: (invoiceId?: string) => void
  /** The host goes on to the registered invoice's page, so it is told which one on every path. */
  opensCreated?: boolean
  documentUploadInProgress: boolean
  documentUploadFailed: boolean
  showNoPeriodWarning: boolean
  canUseAccrual: boolean
  invoiceNumberInputRef: RefObject<HTMLInputElement | null>
  /** After an utlägg booked: the host refreshes server data (the Utlägg nav gate). */
  onExpenseRegistered?: () => void
  /**
   * The bank row this inbox invoice was paid by, when the Inkorg already
   * knows it (match on arrival). "Företaget" then needs no picker: the
   * invoice is registered and settled against that row in one request.
   */
  settleTransactionId?: string | null
  /** The supplier is in another EU country: its reverse charge must say goods or services. */
  euSupplier: boolean
  /**
   * The invoice is under a VAT registration in another country that would
   * refuse it as it stands (the form says why beside the choice).
   */
  registrationRefused?: boolean
  /**
   * Whether this registration has something to acknowledge in the review
   * dialog first: a payment reference another invoice of the supplier already
   * carries, or the same document registered again
   * (lib/supplier-invoices/duplicate-lookup.ts). Asked when the person
   * submits, so a lookup still on its way is waited for.
   */
  acknowledgesInReview?: (data: SupplierInvoiceFormData) => Promise<boolean>
  /**
   * The rate that belongs to the submitted date and currency. The field can
   * still hold the rate of the date before while the lookup runs, and a rate
   * that is sent is booked as the person's own, so it is waited for.
   */
  rateFor?: (data: SupplierInvoiceFormData) => Promise<string>
  /**
   * Focus router for the always-enabled primary: called instead of a toast
   * when a required field is missing (supplier, invoice number, row account,
   * goods or services), in the same priority order as the next-step line.
   * Optional so the hook can ship before the shell rebuild wires it.
   */
  onMissingField?: (
    field: 'supplier' | 'invoice_number' | 'rows' | 'row_account' | 'reverse_charge_kind' | 'vat_registration',
    rowIndex?: number,
  ) => void
}

/**
 * Submit orchestration for the supplier-invoice editor: endpoint chooser
 * (plain create vs inbox convert), the three submit paths (EF/private direct,
 * AB review, register-and-match), duplicate-number conflict recovery and the
 * best-effort inbox field sync-back. Extracted verbatim from
 * NewSupplierInvoiceForm; both endpoints validate CreateSupplierInvoiceSchema
 * and return the canonical error envelope.
 */
export function useSupplierInvoiceSubmit({
  t,
  ta,
  toast,
  isEF,
  inboxItemId,
  originalExtracted,
  buildPayload,
  reset,
  finishCreate,
  opensCreated = false,
  documentUploadInProgress,
  documentUploadFailed,
  showNoPeriodWarning,
  canUseAccrual,
  invoiceNumberInputRef,
  onExpenseRegistered,
  onMissingField,
  settleTransactionId = null,
  euSupplier,
  registrationRefused = false,
  acknowledgesInReview,
  rateFor,
}: UseSupplierInvoiceSubmitParams) {
  const locale = useLocale() as ErrorLocale
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [showReview, setShowReview] = useState(false)
  // A check that stops the registration says so in the form's action bar (RowFailure);
  // a refusal while the review dialog is open says so in its footer, and the
  // duplicate-number dialog's own action in that dialog.
  const [submitFailure, setSubmitFailure] = useFailure()
  const [reviewFailure, setReviewFailure] = useFailure(showReview)
  // The submitted form and the bank row it is matched to, as one value: a
  // new submit starts a new one, so a row picked for an earlier submit never
  // comes along (lib/supplier-invoices/pending-registration.ts).
  const [pending, dispatchPending] = useReducer(pendingRegistrationReducer, null)
  const pendingData = pending?.data ?? null
  const pendingTransactionId = pending?.transactionId ?? null

  // Match-on-create state
  const [showBankPicker, setShowBankPicker] = useState(false)

  // Conflict state for duplicate-supplier-invoice-number
  const [conflict, setConflict] = useState<{
    message: string
    existing: ExistingSupplierInvoice | null
  } | null>(null)
  const [conflictFailure, setConflictFailure] = useFailure(conflict !== null)
  const [isResolvingConflict, setIsResolvingConflict] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Persist user edits back into the inbox item's extracted_data so the
  // inbox stays in sync with what was actually booked. Best-effort: a
  // failed PATCH never blocks the registration.
  async function patchInboxFieldsIfChanged(data: SupplierInvoiceFormData) {
    if (!inboxItemId || !originalExtracted) return
    const supplierField: Record<string, unknown> = {}
    const invoiceField: Record<string, unknown> = {}

    if (originalExtracted.invoice?.invoiceNumber !== data.supplier_invoice_number) {
      invoiceField.invoiceNumber = data.supplier_invoice_number || null
    }
    if (originalExtracted.invoice?.invoiceDate !== data.invoice_date) {
      invoiceField.invoiceDate = data.invoice_date || null
    }
    if (originalExtracted.invoice?.dueDate !== data.due_date) {
      invoiceField.dueDate = data.due_date || null
    }
    if ((originalExtracted.invoice?.paymentReference || null) !== (data.payment_reference || null)) {
      invoiceField.paymentReference = data.payment_reference || null
    }
    if (originalExtracted.invoice?.currency !== data.currency) {
      invoiceField.currency = data.currency
    }

    if (Object.keys(supplierField).length === 0 && Object.keys(invoiceField).length === 0) return

    try {
      await fetch(`/api/extensions/ext/invoice-inbox/items/${inboxItemId}/fields`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(Object.keys(supplierField).length ? { supplier: supplierField } : {}),
          ...(Object.keys(invoiceField).length ? { invoice: invoiceField } : {}),
        }),
      })
    } catch {
      // Best-effort sync; don't block registration on this.
    }
  }

  // Single submit endpoint chooser: convert when we came from inbox and the
  // company pays, plain POST otherwise (a person paying is an utlägg, which
  // only the core route books). Both endpoints validate the same CreateSupplierInvoiceSchema
  // and return the same canonical error envelope ({ error: { code, message,
  // details } }): including the recoverable duplicate-number 409.
  async function postCreate(data: SupplierInvoiceFormData): Promise<Answer<CreateResult>> {
    const url = supplierInvoiceCreateUrl(data.payer, inboxItemId)

    return answerOf<CreateResult>(
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPayload(data)),
      }),
    )
  }

  // Whether the review dialog comes first (registrationPassesReview). Asked
  // on every path, so the dialog opens with the answer already in.
  async function reviewsBeforeRegistering(data: SupplierInvoiceFormData): Promise<boolean> {
    // Busy while it is asked: a second click must not register twice.
    setIsSubmitting(true)
    try {
      const acknowledges = (await acknowledgesInReview?.(data)) ?? false
      return registrationPassesReview({ isEF, personPaid: isPersonPayer(data.payer), acknowledges })
    } finally {
      setIsSubmitting(false)
    }
  }

  async function withItsRate(submitted: SupplierInvoiceFormData): Promise<SupplierInvoiceFormData> {
    if (!rateFor) return submitted
    // Busy while it is waited for: a second click must not register twice.
    setIsSubmitting(true)
    try {
      return { ...submitted, exchange_rate: await rateFor(submitted) }
    } finally {
      setIsSubmitting(false)
    }
  }

  async function onSubmit(data: SupplierInvoiceFormData) {
    setSubmitFailure(null)
    if (documentUploadInProgress) {
      setSubmitFailure(`${t('document_upload_in_progress_title')}: ${t('document_upload_in_progress_description')}`)
      return
    }
    if (documentUploadFailed) {
      setSubmitFailure(`${t('document_upload_failed_title')}: ${t('document_upload_failed_description')}`)
      return
    }
    // Hard block: under faktureringsmetoden without deferred booking (and for
    // privately-paid kvitton) a verifikation is posted at registration, and BFL
    // 5 kap kräver att verifikationsnumret ligger i en obruten serie inom ett
    // räkenskapsår. No räkenskapsår for the invoice date → no compliant voucher
    // can exist, so we refuse rather than register an unbooked invoice.
    // Kontantmetoden books at payment and deferred booking at the Bokför step,
    // so neither is blocked here (see showNoPeriodWarning).
    if (showNoPeriodWarning) {
      setSubmitFailure(`${t('warning_title')}: ${t('no_period_warning', { date: data.invoice_date })}`)
      return
    }
    if (!data.supplier_id) {
      if (onMissingField) onMissingField('supplier')
      else setSubmitFailure(`${t('supplier_missing_title')}: ${t('supplier_missing_description')}`)
      return
    }
    // A självfaktura takes its number from the company's series (crm#1367).
    if (!data.supplier_invoice_number && !data.is_self_billed) {
      if (onMissingField) onMissingField('invoice_number')
      else setSubmitFailure(`${t('invoice_number_missing_title')}: ${t('invoice_number_missing_description')}`)
      return
    }
    // The dokument-först table starts with zero rows (the ghost entry row is
    // never part of form state): an empty items array must route to the entry
    // input instead of slipping past the per-row account check below.
    if (data.items.length === 0) {
      if (onMissingField) onMissingField('rows')
      else {
        setSubmitFailure(`${t('account_missing_title')}: ${t('account_missing_description', { row: 1 })}`)
      }
      return
    }
    const rowWithoutAccount = data.items.findIndex((item) => !item.account_number)
    if (rowWithoutAccount !== -1) {
      if (onMissingField) onMissingField('row_account', rowWithoutAccount)
      else {
        setSubmitFailure(`${t('account_missing_title')}: ${t('account_missing_description', { row: rowWithoutAccount + 1 })}`)
      }
      return
    }
    // Goods (ruta 20) or services (ruta 21) has no default: a silent
    // "services" booked EU goods in the wrong box (crm#1323).
    if (reverseChargeKindMissing(data, euSupplier)) {
      if (onMissingField) onMissingField('reverse_charge_kind')
      else setSubmitFailure(`${t('warning_title')}: ${t('reverse_charge_kind_missing')}`)
      return
    }
    if (registrationRefused) {
      if (onMissingField) onMissingField('vat_registration')
      else setSubmitFailure(`${t('warning_title')}: ${t('next_step_vat_registration')}`)
      return
    }
    // Only 25/12/6/0 % are legal Swedish VAT rates (ML 2023:200). The free-text
    // VatRateCell clamps to [0, 100] but accepts anything in between, so block
    // illegal rates here. Reverse-charge invoices skip this: their line vat_rate
    // is forced to 0 and RcRateSelect already restricts the self-assessed rate.
    // So does an invoice under a VAT registration in another country, whose
    // rates are that country's.
    if (!data.reverse_charge && !data.vat_registration_id) {
      const rowWithIllegalRate = findIllegalVatRateRow(data.items)
      if (rowWithIllegalRate !== -1) {
        setSubmitFailure(`${t('illegal_vat_rate_title')}: ${t('illegal_vat_rate_description', { row: rowWithIllegalRate + 1, rate: rateToPctString(data.items[rowWithIllegalRate].vat_rate), })}`)
        return
      }
    }
    // A row with an open periodisering panel must carry a complete period
    // before the invoice can be booked, and a period lying only in the
    // invoice month moves nothing (the API refuses it).
    const openAccrualItems = canUseAccrual
      ? data.items.filter((item) => item.accrual_balance_account != null)
      : []
    const incompleteAccrual = openAccrualItems.some(
      (item) =>
        !item.accrual_period_start ||
        !item.accrual_period_end ||
        item.accrual_period_end < item.accrual_period_start,
    )
    if (incompleteAccrual) {
      setSubmitFailure(`${ta('incomplete_toast_title')}: ${ta('incomplete_toast_description')}`)
      return
    }
    if (data.invoice_date && invoiceMonthOnlyAccrualRows(data.invoice_date, openAccrualItems).length > 0) {
      setSubmitFailure(`${ta('invoice_month_toast_title')}: ${ta('invoice_month_toast_description')}`)
      return
    }

    const rated = await withItsRate(data)
    // The form was left meanwhile, and what was uploaded in it is gone with it.
    if (!mounted.current) return
    await goOnWith(rated)
  }

  /** What was submitted passed the checks above: the bank row, the review or the registration is next. */
  async function goOnWith(data: SupplierInvoiceFormData) {
    dispatchPending({ type: 'submitted', data, knownTransactionId: inboxItemId ? settleTransactionId : null })
    if (data.payer === 'company') {
      if (settleTransactionId && inboxItemId) {
        // The bank row is already known: no picker. AB reviews first, as
        // after a pick; EF goes straight through.
        if (await reviewsBeforeRegistering(data)) setShowReview(true)
        else void handleRegisterAndSettle(data, settleTransactionId)
        return
      }
      // "Företaget" is register-and-match: open the bank-transaction picker;
      // the actual create happens on pick. For AB the review dialog is shown
      // after a transaction is picked.
      setShowBankPicker(true)
      return
    }

    // A person paying skips the AB review dialog: the answer itself is the
    // explicit user intent, and the resulting verifikat is just expense + VAT
    // against that person's liability account. Same path for EF.
    if (await reviewsBeforeRegistering(data)) setShowReview(true)
    else handleDirectSubmit(data)
  }

  // EF: create + auto-approve, no review dialog. Privately-paid invoices land
  // here too and skip auto-approve since they're already in status='paid'.
  async function handleDirectSubmit(data: SupplierInvoiceFormData) {
    setIsSubmitting(true)
    await patchInboxFieldsIfChanged(data)
    const created = await postCreate(data)

    if (!created.ok) {
      // EF/direct path also hits the duplicate-number 409 (e.g. converting an
      // inbox receipt whose number was already registered): offer recovery
      // instead of a dead-end toast.
      if (!tryHandleDuplicateConflict(created)) handleCreateError(created)
      setIsSubmitting(false)
      return
    }
    const { result } = created
    if (!result.data) {
      setIsSubmitting(false)
      return
    }

    // Clear dirty state so useUnsavedChanges doesn't fire the
    // beforeunload prompt while we navigate away on a successful submit.
    reset(data)

    if (isPersonPayer(data.payer)) {
      const claim = result.data.expense_claim
      toast(outcomeToast({
        title: t('expense_registered_title'),
        // An enskild firma owner's claim is an egen insättning (2018): no
        // debt, so there is no Att göra row to point at.
        description:
          claim && claim.liability_account !== '2018'
            ? t('expense_registered_description', {
                name: claim.claimant_name,
                number: result.data.arrival_number,
              })
            : t('arrival_number_label', { number: result.data.arrival_number }),
      }, result.warnings, locale))
      onExpenseRegistered?.()
      finishCreate()
      setIsSubmitting(false)
      return
    }

    // Auto-approve for EF
    const approved = await answerOf(fetch(`/api/supplier-invoices/${result.data.id}/approve`, { method: 'POST' }))
    if (!approved.ok) {
      toast(outcomeToast({
        title: t('warning_title'),
        description: t('auto_approve_failed_description'),
        variant: 'destructive',
      }, result.warnings, locale))
      finishCreate(result.data.id)
    } else {
      toast(outcomeToast({ title: t('invoice_registered_title'), description: t('arrival_number_label', { number: result.data.arrival_number }) }, result.warnings, locale))
      finishCreate(opensCreated ? result.data.id : undefined)
    }
    setIsSubmitting(false)
  }

  // Registered and settled against the known bank row in one request
  // (POST /api/inkorg/items/:id/register-and-settle). When the settlement
  // fails the invoice stays registered and unpaid, and the toast says why.
  async function handleRegisterAndSettle(data: SupplierInvoiceFormData, transactionId: string) {
    if (!inboxItemId) return
    setIsSubmitting(true)
    await patchInboxFieldsIfChanged(data)
    const answered = await answerOf<RegisterAndSettleResult>(
      fetch(`/api/inkorg/items/${inboxItemId}/register-and-settle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transaction_id: transactionId, invoice: buildPayload(data) }),
      }),
    )
    const { result } = answered
    if (!answered.ok || !result.data) {
      setShowReview(false)
      const failure: Answer<CreateResult> = { ...answered, result: { error: result.error } }
      if (!tryHandleDuplicateConflict(failure)) handleCreateError(failure)
      setIsSubmitting(false)
      return
    }
    const answer = result.data
    setShowReview(false)
    // Clear dirty state: see comment in handleDirectSubmit.
    reset(data)
    if (answer.settled) {
      toast(outcomeToast({
        title: t('invoice_registered_and_matched_title'),
        description: t('invoice_registered_and_matched_description', { number: answer.arrival_number }),
      }, result.warnings, locale))
    } else {
      // An EF registration is attested at once (handleDirectSubmit); a paid one has nothing left to attest.
      // An attest that did not land is said in the same toast (one toast shows at a time).
      const attested = isEF
        ? (await fetch(`/api/supplier-invoices/${answer.supplier_invoice_id}/approve`, { method: 'POST' }).catch(() => null))?.ok === true // null: not attested, said below
        : true
      toast(outcomeToast({
        title: t('invoice_registered_match_failed_title'),
        description: [
          getErrorMessage({ error: answer.settlement_error }, { context: 'supplier_invoice', locale }),
          attested ? null : t('auto_approve_failed_description'),
        ].filter(Boolean).join(' '),
        variant: 'destructive',
      }, result.warnings, locale))
    }
    finishCreate(answer.supplier_invoice_id)
    setIsSubmitting(false)
  }

  // AB: create after review dialog. If a bank transaction was picked first
  // (register-and-match flow), also match the new invoice to it.
  async function handleConfirm() {
    if (!pendingData) return
    setReviewFailure(null)
    if (settleTransactionId && pendingTransactionId === settleTransactionId && pendingData.payer === 'company') {
      await handleRegisterAndSettle(pendingData, settleTransactionId)
      return
    }
    // EF and a person's utlägg passed the dialog only to acknowledge
    // (reviewsBeforeRegistering): they register the way they do without it.
    if (isEF || isPersonPayer(pendingData.payer)) {
      setShowReview(false)
      if (pendingTransactionId) await registerAndMatchUnreviewed(pendingData, pendingTransactionId)
      else await handleDirectSubmit(pendingData)
      return
    }
    setIsSubmitting(true)
    await patchInboxFieldsIfChanged(pendingData)
    const created = await postCreate(pendingData)
    const { ok, result } = created

    if (ok && result.data) {
      const invoiceId = result.data.id
      const arrivalNumber = result.data.arrival_number
      setShowReview(false)
      // Clear dirty state: see comment in handleDirectSubmit.
      reset(pendingData)

      if (pendingTransactionId) {
        const matched = await answerOf<Pick<CreateResult, 'warnings'>>(
          fetch(`/api/transactions/${pendingTransactionId}/match-supplier-invoice`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ supplier_invoice_id: invoiceId }),
          }),
        )

        if (matched.ok) {
          toast(outcomeToast({
            title: t('invoice_registered_and_matched_title'),
            description: t('invoice_registered_and_matched_description', { number: arrivalNumber }),
          }, [...(result.warnings ?? []), ...(matched.result.warnings ?? [])], locale))
        } else {
          toast(outcomeToast({
            title: t('invoice_registered_match_failed_title'),
            description: getErrorMessage(matched.result, { context: 'supplier_invoice', statusCode: matched.status, locale }),
            variant: 'destructive',
          }, [...(result.warnings ?? []), ...(matched.result.warnings ?? [])], locale))
        }
      } else {
        toast(outcomeToast({ title: t('invoice_registered_title'), description: t('arrival_number_label', { number: arrivalNumber }) }, result.warnings, locale))
      }

      finishCreate(invoiceId)
    } else {
      // Treat duplicate-number as a recoverable conflict; everything else as a hard error,
      // said in the review dialog, which stays open on it.
      if (!tryHandleDuplicateConflict(created)) handleCreateError(created, 'review')
    }
    setIsSubmitting(false)
  }

  // Detect the recoverable duplicate-supplier-invoice-number conflict and open
  // the resolution dialog. Both the inbox `convert` route and the plain create
  // route return the same structured 409 envelope, so this works for every
  // submit path. Returns true when handled (caller should skip the error toast):
  // not when the form was left meanwhile, since the dialog went with it.
  function tryHandleDuplicateConflict({ status, result }: Answer<CreateResult>): boolean {
    const err = result.error
    if (
      !mounted.current ||
      status !== 409 ||
      typeof err !== 'object' ||
      err === null ||
      err.code !== 'SI_CREATE_DUPLICATE_INVOICE_NUMBER'
    ) {
      return false
    }
    // Close the review dialog if it was the path that triggered the conflict;
    // a no-op for the EF/direct paths where it was never opened.
    setShowReview(false)
    setConflict({
      message: err.message || t('duplicate_default_message'),
      existing: err.details?.existing ?? null,
    })
    return true
  }

  // A refusal that is not a duplicate number: said in the action bar, or in
  // the review dialog's footer when that dialog is still open. After a lost
  // answer the invoice may be registered, and a självfaktura has no number
  // that would stop a second one: said, so the person looks before pressing again.
  function handleCreateError({ status, result, lost }: Answer<CreateResult>, where: 'bar' | 'review' = 'bar') {
    const text = lost
      ? t('register_no_answer')
      : `${t('register_invoice_failed_title')}: ${getErrorMessage(result, { context: 'supplier_invoice', statusCode: status, locale })}`
    if (where === 'review') setReviewFailure(text)
    else setSubmitFailure(text)
  }

  async function handleUncreditAndRetry() {
    if (!conflict?.existing) return
    const existingId = conflict.existing.id
    const existingNumber = conflict.existing.supplier_invoice_number
    setIsResolvingConflict(true)

    setConflictFailure(null)
    const uncredited = await answerOf<Pick<CreateResult, 'warnings'>>(fetch(`/api/supplier-invoices/${existingId}/uncredit`, { method: 'POST' }))
    if (!uncredited.ok) {
      setConflictFailure(`${t('uncredit_failed_title')}: ${getErrorMessage(uncredited.result, { context: 'supplier_invoice', statusCode: uncredited.status, locale })}`)
      setIsResolvingConflict(false)
      return
    }

    setConflict(null)

    if (!pendingData) {
      setIsResolvingConflict(false)
      return
    }

    const { ok, status, result, lost } = await postCreate(pendingData)
    setIsResolvingConflict(false)

    if (ok && result.data) {
      toast(outcomeToast({
        title: t('uncredit_and_register_success_title'),
        description: t('arrival_number_label', { number: result.data.arrival_number }),
      }, [...(uncredited.result.warnings ?? []), ...(result.warnings ?? [])], locale))
      reset(pendingData)
      finishCreate(result.data.id)
      return
    }

    toast(outcomeToast({
      title: t('uncredit_but_register_failed_title'),
      description: t('uncredit_but_register_failed_description', {
        number: existingNumber,
        reason: lost ? t('register_no_answer') : getErrorMessage(result, { context: 'supplier_invoice', statusCode: status, locale }),
      }),
      variant: 'destructive',
    }, uncredited.result.warnings, locale))
  }

  function handlePickNewNumber() {
    setConflict(null)
    setTimeout(() => invoiceNumberInputRef.current?.focus(), 0)
  }

  // Match-on-create: register the invoice, then match the picked transaction.
  // EF goes straight through (auto-approve included). AB stores the picked
  // transaction and routes through the same review dialog as the plain
  // register flow: handleConfirm picks up the match step on confirmation.
  async function handlePickTransaction(transactionId: string) {
    if (!pendingData) return
    setShowBankPicker(false)

    if (await reviewsBeforeRegistering(pendingData)) {
      dispatchPending({ type: 'row_picked', transactionId })
      setShowReview(true)
      return
    }
    await registerAndMatchUnreviewed(pendingData, transactionId)
  }

  // EF's register-and-match: create, attest, then match the picked bank row.
  async function registerAndMatchUnreviewed(pendingData: SupplierInvoiceFormData, transactionId: string) {
    setIsSubmitting(true)
    await patchInboxFieldsIfChanged(pendingData)
    const created = await postCreate(pendingData)
    const { result } = created

    if (!created.ok || !result.data) {
      if (!tryHandleDuplicateConflict(created)) handleCreateError(created)
      setIsSubmitting(false)
      return
    }

    const invoiceId = result.data.id
    const arrivalNumber = result.data.arrival_number

    // Auto-approve before matching, so the invoice is in the 'approved' state
    // that match-supplier-invoice expects (it accepts registered too, but
    // EF's expectation is fully-booked).
    const approved = await answerOf(fetch(`/api/supplier-invoices/${invoiceId}/approve`, { method: 'POST' }))

    const matched = await answerOf<Pick<CreateResult, 'warnings'>>(
      fetch(`/api/transactions/${transactionId}/match-supplier-invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ supplier_invoice_id: invoiceId }),
      }),
    )
    setIsSubmitting(false)

    if (matched.ok) {
      toast(outcomeToast({
        title: t('invoice_registered_and_matched_title'),
        description: t('invoice_registered_and_matched_description', { number: arrivalNumber }),
      }, [...(result.warnings ?? []), ...(matched.result.warnings ?? [])], locale))
    } else {
      toast(outcomeToast({
        title: t('invoice_registered_match_failed_title'),
        // A paid invoice has nothing left to attest; one still unpaid has.
        description: [
          getErrorMessage(matched.result, { context: 'supplier_invoice', statusCode: matched.status, locale }),
          approved.ok ? null : t('auto_approve_failed_description'),
        ].filter(Boolean).join(' '),
        variant: 'destructive',
      }, [...(result.warnings ?? []), ...(matched.result.warnings ?? [])], locale))
    }
    reset(pendingData)
    finishCreate(invoiceId)
  }

  return {
    isSubmitting,
    submitFailure,
    reviewFailure,
    conflictFailure,
    showReview,
    setShowReview,
    pendingData,
    showBankPicker,
    setShowBankPicker,
    conflict,
    setConflict,
    isResolvingConflict,
    onSubmit,
    handleConfirm,
    handleUncreditAndRetry,
    handlePickNewNumber,
    handlePickTransaction,
  }
}
