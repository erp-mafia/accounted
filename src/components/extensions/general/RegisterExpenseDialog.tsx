'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogFailure,
  useDialogFailure,
  DialogConsequence,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import DocumentViewerPane from '@/components/bookkeeping/DocumentViewerPane'
import { VoucherLinesTable } from '@/components/bookkeeping/VoucherLinesTable'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { ExpenseClaimantFields } from '@/components/expenses/ExpenseClaimantFields'
import { ClaimantLiabilityField, useClaimantLiability } from '@/components/expenses/ClaimantLiabilityField'
import { readExpenseClaims } from '@/components/expenses/read-expense-claims'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import { FriskvardAllowanceNote } from '@/components/expenses/FriskvardAllowanceNote'
import { useLearnedExpenseAccount } from '@/components/expenses/use-learned-expense-account'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { useAccounts, useCompanySettings } from '@/lib/reference-data/hooks'
import { useBasCatalog } from '@/lib/hooks/use-bas-catalog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { roundOre, parseAmountInput, formatAmountInput } from '@/lib/money'
import { ACCOUNT_NUMBER_RE, ISO_DATE_RE } from '@/lib/invariants'
import { ownerFallbackName, resolveExpenseLiabilityAccount, type ExpensePayer, type LiabilityHistoryRow } from '@/lib/expenses/payer'
import {
  expenseClaimReverseChargeLines,
  expenseVatCasesForReceipt,
  reverseChargeForVatCase,
  vatCaseFromReceipt,
  type ExpenseVatCase,
} from '@/lib/expenses/expense-claim-vat'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import type { InvoiceExtractionResult } from '@/types'
import type { ReceiptReadingKept } from '@/lib/expenses/employee-expense-reports'
import { employeeReportOpensWith } from '@/lib/expenses/employee-report-opens-with'
import { todayIsoStockholm } from '@/lib/dates/iso'

// Who paid for the underlag out of their own pocket. The account rule (2893
// AB owner / 2018 EF owner / 2820 employee) lives in lib/expenses/payer.ts,
// shared with the supplier-invoice form.
export type { ExpensePayer }

interface InboxItemLike {
  id: string
  document_id: string | null
  /** An inbox item's whole reading, or what an employee's report keeps of one: the form reads the fields both have. */
  extracted_data: InvoiceExtractionResult | ReceiptReadingKept | null
}

/**
 * An expense an employee reported through their own login, which approving
 * registers (lib/expenses/employee-expense-reports.ts). The form opens with
 * what the employee said it was for and what was read off the receipt (the
 * item's extracted_data), and is locked to that employee and that receipt.
 */
export interface EmployeeExpenseReportToApprove {
  id: string
  /** Null for an association's member who is not employed: the claim is then owed to them by name. */
  employee_id: string | null
  employee_name: string
  /** As read off the receipt; null when it was not read, or gave none. */
  expense_date: string | null
  amount_sek: number | null
  /** The amount the employee said the receipt is for, when the reading got it wrong. */
  stated_amount_sek?: number | null
  /** What the expense was for, when the employee has said it. */
  description: string | null
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  item: InboxItemLike
  payer: ExpensePayer
  /** Re-read the item after the claim posted its verifikat. */
  onSuccess: () => void | Promise<void>
  /**
   * Approve this report instead of registering an inbox item: the same form,
   * prefilled from the report, posted as the decision on it. The employee and
   * the receipt are the report's; `item` then carries only the receipt's
   * document id. `payer` is 'employee', or 'owner' for a report that names
   * no employee, which books it as a member's own expense.
   */
  employeeReport?: EmployeeExpenseReportToApprove
  /** After a request the server refused: the host reads its own list again (the report may have been decided meanwhile). */
  onRefused?: () => void
}

/** What the cost is booked on: an account number in classes 4-8 (CreateExpenseClaimSchema refuses anything else). */
function isCostAccount(account: string): boolean {
  return ACCOUNT_NUMBER_RE.test(account) && /^[4-8]/.test(account)
}

function parseAmount(raw: string): number {
  return parseAmountInput(raw) ?? 0
}

/**
 * RegisterExpenseDialog: the confirm step behind "Vem betalade? Jag, privat /
 * En anställd" in the Underlag pane. One screen, prefilled from the
 * extraction: who, where the seller is, cost account, amount and VAT, then
 * the outcome spelled out before anything posts (design convention 10).
 * The receipt stands beside the form, as in BookDirectlyDialog, because the
 * dialog covers the page it was opened from and every field is read off it.
 * Posts through POST /api/expense-claims, which books cost + moms (or, for a
 * service bought abroad without VAT, omvänd skattskyldighet) against the
 * person's liability account and stamps the inbox item as booked.
 */
export default function RegisterExpenseDialog({ open, onOpenChange, item, payer, onSuccess, employeeReport, onRefused }: Props) {
  const t = useTranslations('inbox_workspace')
  const tReport = useTranslations('employee_expenses')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { accounts } = useAccounts()
  // Standard accounts the chart lacks: the booking adds the one picked (lib/bookkeeping/account-backfill.ts).
  const { catalog } = useBasCatalog()
  const entityType = useCompanyOptional()?.company?.entity_type ?? null

  const data = item.extracted_data
  const [description, setDescription] = useState('')
  const [expenseDate, setExpenseDate] = useState(todayIsoStockholm())
  const [amountInput, setAmountInput] = useState('')
  const [vatInput, setVatInput] = useState('')
  // Where the seller is and what the receipt shows (lib/expenses/
  // expense-claim-vat.ts); null until the receipt or the user answers.
  const [vatCase, setVatCase] = useState<ExpenseVatCase | null>(null)
  const [expenseAccount, setExpenseAccount] = useState('')
  // A person's pick (or clearing) of the cost account: the learned account never replaces it.
  const accountPicked = useRef(false)
  const [ownerName, setOwnerName] = useState('')
  const [employeeId, setEmployeeId] = useState('')
  const [employeeName, setEmployeeName] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  // A refused booking says so in the footer (DialogFailure), never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(open)
  // Kostnadsställe/projekt for the cost line (the claim-level bag); the
  // pickers render only when company_settings.dimensions_enabled.
  const { settings: companySettings } = useCompanySettings()
  const dimensionsEnabled = companySettings?.dimensions_enabled === true
  const [dimensions, setDimensions] = useState<Record<string, string>>({})
  // An employee is repaid in kronor, whatever currency the receipt is in.
  const readCurrency = (data?.invoice?.currency ?? 'SEK').toUpperCase()
  const currency = employeeReport ? 'SEK' : readCurrency
  const reportId = employeeReport?.id ?? null
  const reportEmployeeId = employeeReport?.employee_id ?? ''
  const reportEmployeeName = employeeReport?.employee_name ?? ''
  const reportDescription = employeeReport?.description ?? ''
  const reportDate = employeeReport?.expense_date ?? ''
  // The form opens with the amount that was read. An amount the employee
  // stated is shown beside the field, never filled in: the approver checks
  // both against the receipt.
  const reportStatedAmount = employeeReport?.stated_amount_sek ?? null
  const reportAmount = employeeReport?.amount_sek ?? null
  const vatCaseOptions = expenseVatCasesForReceipt({ merchantCategory: data?.merchantCategory })
  // A form whose org number is the owner's personnummer has no separate
  // legal person to owe the owner: the money is an egen insättning, not a
  // debt, so the help and the outcome line say so instead of naming a
  // liability.
  const ownerIsTheCompany = isEntityType(entityType) && usesPersonnummerAsOrgNumber(entityType)

  // Reset per open so a previous underlag's numbers never carry over.
  useEffect(() => {
    if (!open) return
    setDescription(data?.supplier?.name?.trim() || '')
    setExpenseDate(data?.invoice?.invoiceDate || todayIsoStockholm())
    // Figures a receipt gives in another currency are not what an employee's
    // report is repaid with: the approver states the kronor.
    const figuresApply = !reportId || isLedgerCurrency(readCurrency)
    const total = figuresApply ? data?.totals?.total : null
    const vat = figuresApply ? data?.totals?.vatAmount : null
    setAmountInput(total != null && total > 0 ? formatAmountInput(total) : '')
    // VAT the extraction did not read stays empty: a Swedish receipt's moms
    // is typed, never assumed to be 0.
    setVatInput(vat != null && vat > 0 ? formatAmountInput(vat) : vat === 0 ? '0' : '')
    // Prefilled only from VAT the receipt shows; otherwise the user answers.
    setVatCase(vatCaseFromReceipt({ currency: readCurrency, vatAmount: vat, sellerVatNumber: data?.supplier?.vatNumber, sellerAddress: data?.supplier?.address }))
    setExpenseAccount('')
    accountPicked.current = false
    setEmployeeId(reportEmployeeId)
    setEmployeeName(reportEmployeeName)
    setDimensions({})
    if (reportId) {
      // What a report opens with has one definition, which the booking
      // proposed on the approver's row is made of too
      // (lib/expenses/employee-report-opens-with.ts). The approver checks it
      // against the receipt, and states what the report has none of.
      const opens = employeeReportOpensWith({
        description: reportDescription || null,
        expense_date: reportDate || null,
        amount_sek: reportAmount,
        reading: (data ?? null) as ReceiptReadingKept | null,
      })
      setDescription(opens.description)
      setExpenseDate(opens.expenseDate ?? todayIsoStockholm())
      setAmountInput(opens.amount !== null ? formatAmountInput(opens.amount) : '')
      setVatInput(opens.vatAmount != null && opens.vatAmount > 0 ? formatAmountInput(opens.vatAmount) : opens.vatAmount === 0 ? '0' : '')
      setVatCase(opens.vatCase)
    }
  }, [open, item.id, data, readCurrency, reportId, reportEmployeeId, reportEmployeeName, reportDescription, reportDate, reportAmount])

  // What the company booked this merchant on before (lib/expenses/learned-account.ts) opens in the empty
  // account field, so a receipt from a known merchant is not a fresh pick every time (PH 101).
  const merchant = data?.supplier?.name?.trim() || null
  const chart = useMemo(() => new Set(accounts.map((a) => a.account_number)), [accounts])
  const learned = useLearnedExpenseAccount(open ? merchant : null, chart)
  const learnedAccount = learned?.account ?? null
  useEffect(() => {
    if (!open || !learnedAccount || !isCostAccount(learnedAccount) || accountPicked.current || expenseAccount) return
    setExpenseAccount(learnedAccount)
  }, [open, learnedAccount, expenseAccount])

  function setDimension(dimNo: string, code: string | null) {
    setDimensions((prev) => {
      const next = { ...prev }
      const trimmed = code?.trim()
      if (trimmed) next[dimNo] = trimmed
      else delete next[dimNo]
      return next
    })
  }

  const amount = parseAmount(amountInput)
  // Only a Swedish seller's moms is deductible. Abroad the field is locked
  // and 0 is what gets submitted, whatever the extraction said: foreign VAT
  // is cost, and a receipt under omvänd skattskyldighet carries none.
  const vatDeductible = vatCase === 'domestic'
  const vatLocked = vatCase !== null && !vatDeductible
  const vatAmount = vatDeductible ? parseAmount(vatInput) : 0
  const reverseCharge = vatCase ? reverseChargeForVatCase(vatCase) : undefined
  const net = roundOre(amount - vatAmount)
  const claimantName = reportId
    ? reportEmployeeName
    : payer === 'owner'
      ? ownerName.trim() || ownerFallbackName(entityType)
      : employeeName

  // The account the person is owed on opens as on their latest claim.
  const [claims, setClaims] = useState<LiabilityHistoryRow[] | null | undefined>(undefined)
  useEffect(() => {
    if (!open) return
    let current = true
    void readExpenseClaims().then((rows) => {
      if (current) setClaims(rows as LiabilityHistoryRow[] | null)
    })
    return () => {
      current = false
    }
  }, [open])
  const liability = useClaimantLiability({
    formAccount: resolveExpenseLiabilityAccount(entityType, payer),
    claimant: { employee_id: payer === 'employee' ? employeeId : null, claimant_name: claimantName },
    claims,
  })
  const liabilityAccount = liability.account

  const accountRow = useMemo(
    () => accounts.find((a) => a.account_number === expenseAccount) ?? null,
    [accounts, expenseAccount],
  )
  const accountName =
    accountRow?.account_name ?? catalog.find((a) => a.account_number === expenseAccount)?.account_name ?? ''

  // The reverse-charge lines from the function the service books them with,
  // so the preview cannot drift; null when the cost account reports a box of
  // its own that the answer cannot join, which the service refuses too.
  const reverseChargeLines = useMemo(
    () => (reverseCharge ? expenseClaimReverseChargeLines(amount, reverseCharge, expenseAccount, accountRow) : []),
    [reverseCharge, amount, expenseAccount, accountRow],
  )

  const canSubmit =
    !isSubmitting &&
    vatCase !== null &&
    reverseChargeLines !== null &&
    description.trim().length > 0 &&
    ISO_DATE_RE.test(expenseDate) &&
    amount > 0 &&
    (!vatDeductible || vatInput.trim().length > 0) &&
    vatAmount >= 0 &&
    vatAmount < amount &&
    isCostAccount(expenseAccount) &&
    liability.valid &&
    (payer === 'owner' || !!employeeId)

  // The verifikat the answer books, in the receipt's currency (the service
  // converts at the date's rate). The reverse-charge rows come from the
  // service's own builder; the cost, moms and liability rows mirror
  // planExpenseClaim (lib/expenses/expense-claims-service.ts).
  const previewLines = useMemo(() => {
    if (vatCase === null || reverseChargeLines === null || !(amount > 0) || vatAmount >= amount) return []
    return voucherLineViews([
      { account_number: expenseAccount || '____', debit_amount: net, credit_amount: 0 },
      ...(vatAmount > 0 ? [{ account_number: '2641', debit_amount: vatAmount, credit_amount: 0 }] : []),
      ...reverseChargeLines,
      { account_number: liabilityAccount, debit_amount: 0, credit_amount: amount },
    ])
  }, [vatCase, reverseChargeLines, amount, vatAmount, net, expenseAccount, liabilityAccount])

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return
    setDialogFailure(null)
    setIsSubmitting(true)
    try {
      const body: Record<string, unknown> = {
        description: description.trim(),
        expense_date: expenseDate,
        amount,
        vat_amount: vatAmount,
        currency,
        expense_account: expenseAccount,
        inbox_item_id: item.id,
        document_id: item.document_id ?? undefined,
      }
      body.liability_account = liabilityAccount
      if (reverseCharge) body.reverse_charge = reverseCharge
      if (payer === 'owner') body.claimant_name = claimantName
      else body.employee_id = employeeId
      if (dimensionsEnabled && Object.keys(dimensions).length > 0) body.dimensions = dimensions
      // Approving a report sends the claim's booking input as the decision: who it is for and its receipt are the report's.
      const res = reportId
        ? await fetch(`/api/expense-claims/employee-reports/${reportId}/decision`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              decision: 'approve',
              description: body.description,
              expense_date: body.expense_date,
              amount: body.amount,
              vat_amount: body.vat_amount,
              expense_account: body.expense_account,
              liability_account: body.liability_account,
              reverse_charge: body.reverse_charge,
              dimensions: body.dimensions,
            }),
          })
        : await fetch('/api/expense-claims', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
      const json = (await res.json().catch(() => ({}))) as {
        data?: { journal_entry_id?: string | null; verifikat_missing?: boolean; others_figures?: boolean }
        warnings?: AnswerWarning[]
        error?: unknown
      }
      if (!res.ok) {
        setDialogFailure(
          `${reportId ? tReport('approve_failed_title') : t('expense_failed_title')}: ${getErrorMessage(json, { context: 'journal_entry', statusCode: res.status, locale })}`,
        )
        onRefused?.()
        return
      }
      if (reportId && json.data?.verifikat_missing) {
        // Approved with a claim that was used before it was booked: said, never as an ordinary success.
        toast({
          title: tReport('approve_done_unbooked_title'),
          description: tReport('approve_done_unbooked_body'),
          variant: 'destructive',
        })
      } else if (reportId && json.data?.others_figures) {
        // A colleague had registered the expense already: approved now, with their figures.
        toast({ title: tReport('approve_done_others_title'), description: tReport('approve_done_others_body') })
      } else {
        toast(outcomeToast({
          title: reportId ? tReport('approve_done_title') : t('expense_booked_title'),
          description: t('expense_booked_description', { name: claimantName }),
        }, json.warnings, locale))
      }
      await onSuccess()
      onOpenChange(false)
    } finally {
      setIsSubmitting(false)
    }
  }, [
    canSubmit,
    description,
    expenseDate,
    amount,
    vatAmount,
    currency,
    expenseAccount,
    liabilityAccount,
    item.id,
    item.document_id,
    reverseCharge,
    payer,
    claimantName,
    employeeId,
    dimensionsEnabled,
    dimensions,
    toast,
    t,
    tReport,
    locale,
    reportId,
    onSuccess,
    onRefused,
    onOpenChange,
    setDialogFailure,
  ])

  const formRef = useRef<HTMLDivElement>(null)

  // The receipt's own toolbar comes before the form, and Radix would open on
  // it: the focus starts in the first field instead, as it does without a
  // receipt. On a touch screen the dialog itself takes it, because a focused
  // field raises the keyboard over the receipt.
  function chooseOpeningFocus(event: Event) {
    if (!item.document_id) return
    if (window.matchMedia('(pointer: coarse)').matches) {
      event.preventDefault()
      if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true })
      return
    }
    const field = formRef.current?.querySelector<HTMLElement>('input:not(:disabled), button:not(:disabled)')
    if (!field) return
    event.preventDefault()
    field.focus({ preventScroll: true })
    if (field instanceof HTMLInputElement) field.select()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !isSubmitting && onOpenChange(next)}>
      <DialogContent size={item.document_id ? 'document' : 'form'} onOpenAutoFocus={chooseOpeningFocus}>
        <DialogHeader>
          <DialogTitle>{reportId ? tReport('approve_dialog_title') : t('expense_dialog_title')}</DialogTitle>
          <DialogDescription>
            {reportId
              ? tReport('approve_dialog_help')
              : payer === 'owner'
              ? ownerIsTheCompany
                ? t('expense_dialog_help_owner_ef')
                : t('expense_dialog_help_owner', { account: liabilityAccount })
              : t('expense_dialog_help_employee', { account: liabilityAccount })}
          </DialogDescription>
        </DialogHeader>

        <div className={item.document_id ? 'grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,520px)]' : undefined}>
          {/* The receipt: beside the form from lg, where it stays in sight
              while the form scrolls; above it on a smaller screen, at 35vh, so
              the form is still within reach (as in BookDirectlyDialog). */}
          {item.document_id && (
            <div className="h-[35vh] lg:sticky lg:top-0 lg:h-[min(72vh,calc(100dvh-15rem))] lg:self-start">
              <DocumentViewerPane documentId={item.document_id} className="h-full" />
            </div>
          )}

          <div ref={formRef} className="min-w-0 space-y-4">
            {reportId ? (
              // The report's own employee: shown, never chosen.
              <p className="text-sm">
                <span className="text-muted-foreground">{tReport('approve_employee')}</span>{' '}
                <span data-ph-mask="">{reportEmployeeName}</span>
              </p>
            ) : (
              <ExpenseClaimantFields
                payer={payer}
                ownerName={ownerName}
                onOwnerNameChange={setOwnerName}
                employeeId={employeeId}
                onEmployeeChange={(id, name) => {
                  setEmployeeId(id)
                  setEmployeeName(name)
                }}
                disabled={isSubmitting}
                idPrefix="re"
              />
            )}

            <div className="space-y-1.5">
              <Label htmlFor="re-description">{t('expense_description')}</Label>
              <Input
                id="re-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={isSubmitting}
              />
            </div>

            {/* Where the seller is and what was bought decide the moms, not the
                currency (crm#1028). Asked before the amounts so the Moms field
                follows the answer; unanswered blocks Bokför, each option
                carries its consequence. */}
            <div className="space-y-1.5">
              <Label htmlFor="re-vat-case">{t('expense_vat_case')}</Label>
              <Select
                value={vatCase ?? ''}
                onValueChange={(next) => setVatCase(next as ExpenseVatCase)}
                disabled={isSubmitting}
              >
                <SelectTrigger id="re-vat-case">
                  {/* Explicit children: the items render label + help, and the
                      trigger shows the label alone. */}
                  <SelectValue placeholder={t('expense_vat_case_placeholder')}>
                    {vatCase ? t(`expense_vat_case_${vatCase}`) : null}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent align="start" className="w-[var(--radix-select-trigger-width)]">
                  {vatCaseOptions.map((option) => (
                    <SelectItem key={option} value={option} className="py-2">
                      <span className="block">{t(`expense_vat_case_${option}`)}</span>
                      <span className="block text-xs text-muted-foreground">{t(`expense_vat_case_help_${option}`)}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {vatCase ? t(`expense_vat_case_help_${vatCase}`) : t('expense_vat_case_required')}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="re-date">{t('expense_date')}</Label>
                <Input
                  id="re-date"
                  type="date"
                  value={expenseDate}
                  onChange={(e) => setExpenseDate(e.target.value)}
                  disabled={isSubmitting}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="re-amount">{t('expense_amount', { currency })}</Label>
                <Input
                  id="re-amount"
                  inputMode="decimal"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  disabled={isSubmitting}
                  className="tabular-nums"
                />
                {/* The employee's own figure, said because they found the reading wrong: shown, never filled in. */}
                {reportStatedAmount != null && (
                  <p className="text-xs text-attn">{tReport('approve_stated_amount', { amount: formatAmountInput(reportStatedAmount) })}</p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="re-vat">{t('expense_vat')}</Label>
                <Input
                  id="re-vat"
                  inputMode="decimal"
                  value={vatLocked ? '0' : vatInput}
                  onChange={(e) => setVatInput(e.target.value)}
                  disabled={isSubmitting || vatLocked}
                  className="tabular-nums"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>{t('expense_account')}</Label>
              <AccountCombobox
                value={expenseAccount}
                accounts={accounts}
                catalog={catalog}
                onChange={(account) => {
                  accountPicked.current = true
                  setExpenseAccount(account)
                }}
                disabled={isSubmitting}
                selectedName={accountName}
              />
              {learnedAccount && expenseAccount === learnedAccount && merchant && (
                <p data-ph-mask="" className="text-xs text-muted-foreground">
                  {t('expense_account_learned', { merchant })}
                </p>
              )}
              {reverseChargeLines === null && (
                <p className="attn text-xs">{t('expense_reverse_charge_account', { account: expenseAccount })}</p>
              )}
            </div>

            <FriskvardAllowanceNote
              employeeId={payer === 'employee' ? employeeId : null}
              employeeName={employeeName}
              expenseAccount={expenseAccount}
              expenseDate={expenseDate}
              amountSek={isLedgerCurrency(currency) ? amount : null}
            />

            {/* Beside the cost account, never first: the dialog opens in its first field, and an account field opens its list over the form. */}
            <ClaimantLiabilityField liability={liability} personName={claimantName} disabled={isSubmitting} id="re-liability" />

            {/* Kostnadsställe/projekt on the cost line (VAT and the liability
                leg stay untagged). */}
            {dimensionsEnabled && (
              <LineDimensionFields dimensions={dimensions} onChange={setDimension} disabled={isSubmitting} />
            )}

            {previewLines.length > 0 && (
              <div className="rounded-lg px-4 py-3 text-xs text-muted-foreground space-y-2 bg-control shadow-raised">
                {/* Kronor only for a receipt in the ledger currency: the rows are in the receipt's currency until the service converts them. */}
                <VoucherLinesTable lines={previewLines} withCurrency={isLedgerCurrency(currency)} />
                {payer === 'owner' && ownerIsTheCompany ? (
                  <p>{t('expense_outcome_ef')}</p>
                ) : (
                  claimantName && <p>{t('expense_outcome_att_gora', { name: claimantName })}</p>
                )}
                {!isLedgerCurrency(currency) && <p>{t('expense_fx_note')}</p>}
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          {dialogFailure ? (
            <DialogFailure>{dialogFailure}</DialogFailure>
          ) : (
            <DialogConsequence>
              {reportId ? (
                // data-ph-mask: the employee's name is personal data
                <span data-ph-mask="">{tReport('approve_consequence', { name: claimantName })}</span>
              ) : (
                t('expense_consequence')
              )}
            </DialogConsequence>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
            {t('expense_cancel')}
          </Button>
          <Button onClick={handleSubmit} disabled={!canSubmit} loading={isSubmitting}>
            {reportId ? tReport('approve_confirm') : t('expense_confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
