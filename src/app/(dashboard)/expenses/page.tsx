'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hasOwners, isEntityType } from '@/lib/company/entity-type'
import { useLocale, useTranslations } from 'next-intl'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import dynamic from 'next/dynamic'
import {
  ArrowUpTrayIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DocumentTextIcon,
  LockClosedIcon,
  PencilSquareIcon,
  PlusIcon,
  ReceiptRefundIcon,
  SparklesIcon,
  SpinnerIcon,
  XMarkIcon,
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { AttnLine } from '@/components/ui/attn-line'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Checkbox } from '@/components/ui/checkbox'
import { TH_CLASS, TD_CLASS, HOVER_REVEAL_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { ContextPicker } from '@/components/common/ContextPicker'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import InboxDocumentPicker, { type AvailableInboxDoc } from '@/components/bookkeeping/InboxDocumentPicker'
import DocumentViewerPane from '@/components/bookkeeping/DocumentViewerPane'
import HallonExpenseFetch from '@/components/expenses/HallonExpenseFetch'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import { bookedDuplicateOf } from '@/lib/transactions/booked-duplicate-answer'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import { FriskvardAllowanceNote } from '@/components/expenses/FriskvardAllowanceNote'
import { EmployeeExpenseReportsPanel } from '@/components/expenses/EmployeeExpenseReportsPanel'
import { ExpenseSubmittersPanel } from '@/components/expenses/ExpenseSubmittersPanel'
import { useAccounts, useBookingTemplates, useCompanySettings, useEmployees } from '@/lib/reference-data/hooks'
import type { BookingTemplateWithUsage } from '@/lib/reference-data/fetchers'
import { TemplateForm } from '@/components/settings/TemplateForm'
import { deriveTemplateLinesFromBooking, templateFormLines } from '@/lib/bookkeeping/template-library'
import { BOOKING_TEMPLATES, findMatchingTemplates } from '@/lib/bookkeeping/booking-templates'
import { useProposalPreview } from '@/lib/hooks/use-proposal-preview'
import { isInboxItemUnbooked } from '@/lib/documents/inbox-item-state'
import { isGeneratedVatAccount, isReverseChargeBasisLeg } from '@/lib/bookkeeping/vat-entries'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { useCapability, useCompanyOptional } from '@/contexts/CompanyContext'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { formatAmountInput, sumOre } from '@/lib/money'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { formatCurrency, formatDate, formatAmount, formatRowAmount } from '@/lib/utils'
import { answerOf } from '@/lib/browser/answer'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { ATTEST_COMMENT_MAX } from '@/lib/supplier-invoices/attest-policy'
import { postDocumentForm, uploadViaSignedUrl } from '@/lib/documents/direct-upload'
import {
  expenseClaimantKey,
  expensePayoutDebits,
  outstandingByClaimant as groupOutstandingByClaimant,
} from '@/lib/expenses/expense-payout-candidates'
import { lastOwnerClaimantName, ownerFallbackName, resolveExpenseLiabilityAccount, takesExpenseSubmitters } from '@/lib/expenses/payer'
import { ClaimantLiabilityField, useClaimantLiability } from '@/components/expenses/ClaimantLiabilityField'
import { claimExpenseAccount, receiptCostSplit } from '@/lib/expenses/receipt-rows'
import { readingRowsPerRate, type PartialReading } from '@/lib/supplier-invoices/reading-rate-rows'
import {
  PLAIN_DOCUMENT_UPLOAD_URL,
  documentIdFromPlainUpload,
  plainDocumentUploadForm,
  underlagUploadRoute,
} from '@/lib/documents/underlag-upload-route'
import { exceedsHostedUploadLimit } from '@/lib/documents/upload-size'
import { INBOX_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import { CURRENCIES, type BookingTemplateLibrary } from '@/types'
import { todayIsoStockholm } from '@/lib/dates/iso'

// The bank payment dialog and the payments client it uses load when it opens.
const PayExpensesViaBankDialog = dynamic(() => import('@/components/expenses/PayExpensesViaBankDialog'), { ssr: false })
const LinkExpensePayoutDialog = dynamic(() => import('@/components/expenses/LinkExpensePayoutDialog'), { ssr: false })
const DuplicateBookingDialog = dynamic(() => import('@/components/transactions/DuplicateBookingDialog'), { ssr: false })
const UnlinkExpensePayoutDialog = dynamic(() => import('@/components/expenses/UnlinkExpensePayoutDialog'), { ssr: false })

interface ExpenseClaim {
  id: string
  employee_id: string | null
  claimant_name: string
  description: string
  expense_date: string
  amount_sek: number
  vat_sek: number
  currency: string
  amount_in_currency: number | null
  expense_account: string
  liability_account: string
  status: 'registered' | 'paid'
  created_at: string
  /** Registered, booked, on no payslip and in no bank payment: the server's answer (lib/salary/expense-claim-payout-state.ts). */
  awaits_payout: boolean
  /** Registered, but its verifikat is reversed or gone, so no debt is booked for it. */
  without_debt: boolean
  /** Its verifikat, while it is registered and that verifikat says the company paid the purchase itself. */
  paid_by_own_entry_id: string | null
  /** The salary run that repays the claim, while it is registered and on a payslip. */
  salary_run: { salary_run_id: string; payment_date: string } | null
  /**
   * The bank payment that holds the claim, while it is registered and in one;
   * executed: the bank has paid and the debit has not booked the claim yet.
   */
  bank_payment?: { payment_order_id: string; requested_execution_date: string; status: string; claim_ids?: string[] } | null
  journal_entry_id: string | null
  document: { id: string; file_name: string | null } | null
  batch: { id: string; payout_date: string } | null
  /**
   * Where its attest stands for the signed-in user, where the attest policy
   * attests utlägg (lib/supplier-invoices/expense-claim-attest.ts); null or
   * left out: it needs none.
   */
  attest?: {
    status: 'waiting' | 'attested' | 'rejected'
    can_approve: boolean
    can_reject: boolean
    blocked: boolean
    approvals_needed: number
    rejection_comment: string | null
  } | null
}

interface InboxOption {
  id: string
  document_id: string | null
  label: string
  extracted: ExtractedReceipt | null
}

/** An inbox item as its list and its own read answer it. */
interface InboxItemRow {
  id: string
  document_id: string | null
  created_journal_entry_id: string | null
  created_supplier_invoice_id: string | null
  extracted_data?: ExtractedReceipt | null
}

const inboxOptionOf = (item: InboxItemRow): InboxOption => ({
  id: item.id,
  document_id: item.document_id,
  label:
    [item.extracted_data?.supplier?.name, item.extracted_data?.totals?.total].filter(Boolean).join(' · ') ||
    item.id.slice(0, 8),
  extracted: item.extracted_data ?? null,
})

interface PayoutBatch {
  id: string
  payout_date: string
  claimant_name: string
  /** null for a linked payout: its verifikat says it. */
  cash_account: string | null
  total_sek: number
  journal_entry_id: string | null
  /** The claims were linked to a verifikat already booked (Koppla till verifikat), which Koppla bort takes back. */
  linked_entry: boolean
}

/** The inbox's reading of a receipt: what step 1 prefills, and its rows per moms sats (readingRowsPerRate). */
interface ExtractedReceipt extends PartialReading {
  invoice?: { invoiceDate?: string | null; currency?: string | null } | null
  supplier?: { name?: string | null } | null
}

/** A moms sats as a key: whole basis points, so 0.06 and a float near it are one sats. */
function rateKey(rate: number): string {
  return String(Math.round(rate * 10000))
}

const OWNER_VALUE = 'owner'
type SellerCountry = 'se' | 'abroad' | 'eu' | 'noneu'

interface BookingRow {
  key: number
  account: string
  debit: string
  credit: string
}
let bookingRowKey = 0
const nextRowKey = () => ++bookingRowKey

const EXCLUDED_TEMPLATE_CATEGORIES = ['salary', 'year_end', 'vat', 'tax_account', 'private_transfer']
/** 2645 in the SE pack. PINNED_JURISDICTION: CompanyContext's company is loaded without its jurisdiction. */
const FOREIGN_REVERSE_CHARGE_INPUT_VAT = resolveAccountRole(PINNED_JURISDICTION, 'input_vat_reverse_charge_foreign')
/** Expense-shaped library template: every business line is a debit and no
 *  2614/2645 legs: the country selector owns the reverse-charge variant. */
const isExpenseLibraryTemplate = (tpl: BookingTemplateWithUsage) => {
  const business = tpl.lines.filter((l) => l.type === 'business')
  if (business.length === 0) return false
  if (!business.every((l) => l.side === 'debit')) return false
  if (tpl.lines.some((l) => l.account === '2614' || l.account === FOREIGN_REVERSE_CHARGE_INPUT_VAT)) return false
  return true
}

/** Deferred inbox extraction usually lands within ~20 s; stop polling after this. */
const EXTRACTION_POLL_LIMIT_MS = 90_000
const EXTRACTION_POLL_INTERVAL_MS = 3_000

type UploadState =
  | { phase: 'idle' }
  | { phase: 'uploading'; fileName: string }
  | { phase: 'extracting'; fileName: string; inboxItemId: string; documentId: string | null }
  | {
      phase: 'done'
      fileName: string
      /** Null for a receipt stored without the document inbox (no AI capability). */
      inboxItemId: string | null
      documentId: string | null
      extracted: ExtractedReceipt | null
    }
  | { phase: 'error'; message: string }

export default function ExpenseClaimsPage() {
  const t = useTranslations('expense_claims')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  // The document inbox (AI reading) is refused for a company without the AI
  // capability; the receipt is then stored through the plain documents upload.
  const receiptRoute = underlagUploadRoute({ hasAiCapability: useCapability(CAPABILITY.ai) })
  const tTpl = useTranslations('settings_booking_templates')
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const router = useRouter()
  const searchParams = useSearchParams()
  const appliedDeepLink = useRef(false)

  const [claims, setClaims] = useState<ExpenseClaim[]>([])
  // The roster from the session cache (lib/reference-data).
  const { employees } = useEmployees()
  const { accounts } = useAccounts()
  const [inboxOptions, setInboxOptions] = useState<InboxOption[]>([])
  const [inboxLoaded, setInboxLoaded] = useState(false)
  const [payoutBatches, setPayoutBatches] = useState<PayoutBatch[]>([])
  // A failed read of the booked payouts is not "none booked": the list says so, with a retry.
  const [payoutsFailed, setPayoutsFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [statusFilter, setStatusFilter] = useState<'all' | 'registered' | 'paid'>('all')
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const [creating, setCreating] = useState(false)
  const [step, setStep] = useState<1 | 2>(1)
  const [paying, setPaying] = useState(false)
  const [payoutDuplicate, setPayoutDuplicate] = useState<BookedDuplicateCandidate | null>(null)
  // A claim's own action that failed says so under its row, never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [payingViaBank, setPayingViaBank] = useState(false)
  /** Koppla till verifikat: the claims picked when it opened. */
  const [linkingClaims, setLinkingClaims] = useState<ExpenseClaim[] | null>(null)
  /** Koppla bort: the linked payout whose claims become unpaid again. */
  const [unlinking, setUnlinking] = useState<PayoutBatch | null>(null)
  /** Whether the company pays through the bank from Accounted; null until read, false when it cannot be read. */
  const [bankPaymentsAvailable, setBankPaymentsAvailable] = useState<boolean | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [deleting, setDeleting] = useState<ExpenseClaim | null>(null)
  /** Släpp: the claim whose executed bank payment an owner or admin lets its claims go. */
  const [releasing, setReleasing] = useState<ExpenseClaim | null>(null)
  /** Neka: the claim whose attest the user rejects, with the comment the registrant reads. */
  const [rejecting, setRejecting] = useState<ExpenseClaim | null>(null)
  const [rejectComment, setRejectComment] = useState('')

  // Create form
  const [description, setDescription] = useState('')
  const [expenseDate, setExpenseDate] = useState(todayIsoStockholm)
  const [amount, setAmount] = useState('')
  const [vatAmount, setVatAmount] = useState('')
  const [currency, setCurrency] = useState('SEK')
  const [expenseAccount, setExpenseAccount] = useState('5410')
  // Step 2 booking editor (the Bokio model): one owner of the rows at a
  // time. Seller country + cost account generate them, OR an applied
  // template owns them, OR a manual edit freezes them into `bookingRows`.
  const [sellerCountry, setSellerCountry] = useState<SellerCountry>('se')
  const [reverseCharge, setReverseCharge] = useState(false)
  const [bookingMode, setBookingMode] = useState<'choose' | 'book'>('choose')
  const { templates } = useBookingTemplates()
  const [templateSearch, setTemplateSearch] = useState('')
  const [appliedTemplate, setAppliedTemplate] = useState<{ name: string; description: string } | null>(null)
  const [bookingRows, setBookingRows] = useState<BookingRow[] | null>(null)
  // The account picked per moms sats when the receipt has goods at several
  // (rateKey → account); a sats not picked follows expenseAccount.
  const [rateAccounts, setRateAccounts] = useState<Record<string, string>>({})
  const [showRowEditor, setShowRowEditor] = useState(false)
  const [showSaveTemplate, setShowSaveTemplate] = useState(false)
  // Claim-level kostnadsställe/projekt: the service puts it on every cost
  // (class 3-8) row of the verifikat. Pickers only when dimensions are on.
  const { settings: companySettings } = useCompanySettings()
  const dimensionsEnabled = companySettings?.dimensions_enabled === true
  const [claimDims, setClaimDims] = useState<Record<string, string>>({})
  const [claimant, setClaimant] = useState(OWNER_VALUE)
  const [ownerName, setOwnerName] = useState('')
  // Claims registered or removed here: the waiting reports' proposals are read anew (EmployeeExpenseReportsPanel).
  const [claimsChanged, setClaimsChanged] = useState(0)
  // The receipt picked from the inbox, held whole: the picker offers items the
  // page's own list (the newest hundred) does not hold, and a pick looked up
  // there was sent without its receipt and with nothing said.
  const [inboxPick, setInboxPick] = useState<InboxOption | null>(null)
  const [showInboxPicker, setShowInboxPicker] = useState(false)
  const [upload, setUpload] = useState<UploadState>({ phase: 'idle' })
  // Split view: show the attached receipt beside the form so the user can
  // read the figures off it while booking. Auto-opens when a document exists.
  const [showReceipt, setShowReceipt] = useState(true)
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const pollAbort = useRef<{ cancelled: boolean }>({ cancelled: false })

  // Payout form
  const [payoutDate, setPayoutDate] = useState(todayIsoStockholm)
  const [cashAccount, setCashAccount] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/expense-claims')
      if (res.ok) {
        const { data } = await res.json()
        const rows: ExpenseClaim[] = data || []
        setClaims(rows)
        setLoadError(false)
        // "Jag, privat" opens with the name the owner's claims were last
        // registered under, as in the Underlag pane: an empty field books
        // as "Ägare", one more person to pay.
        setOwnerName((current) => current || lastOwnerClaimantName(rows) || '')
        // Prune ids that no longer exist or are no longer payable, so a
        // payout request never names a claim deleted or paid in another tab.
        setSelected((prev) => {
          const next = new Set(
            [...prev].filter((id) => rows.some((r) => r.id === id && r.awaits_payout)),
          )
          return next.size === prev.size ? prev : next
        })
      } else {
        setLoadError(true)
      }
    } catch {
      setLoadError(true)
    } finally {
      setLoading(false)
    }
  }, [])

  const loadInbox = useCallback(async () => {
    // Without the AI capability the screen uploads plainly (underlagUploadRoute) and
    // offers no inbox items: none of them is read, so none has a name to pick it by.
    if (receiptRoute !== 'inbox') {
      setInboxLoaded(true)
      return
    }
    try {
      const res = await fetch('/api/extensions/ext/invoice-inbox/items?limit=100')
      if (!res.ok) return
      const json = await res.json()
      const items = (json?.data?.items ?? []) as InboxItemRow[]
      setInboxOptions(items.filter((i) => i.document_id && isInboxItemUnbooked(i)).map(inboxOptionOf))
    } catch {
      setInboxOptions([])
    } finally {
      setInboxLoaded(true)
    }
  }, [receiptRoute])

  const loadPayouts = useCallback(() => {
    fetch('/api/expense-claims/payouts')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`payouts read failed: ${res.status}`))))
      .then((json) => {
        setPayoutBatches(json?.data ?? [])
        setPayoutsFailed(false)
      })
      .catch(() => setPayoutsFailed(true))
  }, [])

  useEffect(() => {
    load()
    loadInbox()
    loadPayouts()
  }, [load, loadInbox, loadPayouts])

  const cashAccounts = useMemo(
    () => accounts.filter((a) => /^19\d{2}$/.test(a.account_number)),
    [accounts],
  )
  useEffect(() => {
    if (!cashAccount && cashAccounts.length > 0) {
      setCashAccount(cashAccounts[0].account_number)
    }
  }, [cashAccount, cashAccounts])

  const accountName = useCallback(
    (num: string) => accounts.find((a) => a.account_number === num)?.account_name ?? '',
    [accounts],
  )

  const visibleClaims = useMemo(
    () => claims.filter((c) => statusFilter === 'all' || c.status === statusFilter),
    [claims, statusFilter],
  )

  const outstandingByClaimant = useMemo(() => groupOutstandingByClaimant(claims), [claims])

  const selectableIds = useMemo(
    () => visibleClaims.filter((c) => c.awaits_payout).map((c) => c.id),
    [visibleClaims],
  )
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id))
  const someSelected = selectableIds.some((id) => selected.has(id))
  const selectedClaims = useMemo(
    () => claims.filter((c) => selected.has(c.id)),
    [claims, selected],
  )
  const selectedTotal = selectedClaims.reduce((sum, c) => sum + c.amount_sek, 0)
  const selectionValid =
    selectedClaims.length > 0 &&
    new Set(selectedClaims.map(expenseClaimantKey)).size === 1
  // An employee's claims can be paid through the bank, to the account on the
  // employee card; an owner has no card (lib/expenses/bank-payment.ts). A
  // claim that waits for its attest is not paid through the bank.
  const selectionPaysViaBank =
    selectionValid && selectedClaims.every((c) => c.employee_id !== null && (!c.attest || c.attest.status === 'attested'))

  useEffect(() => {
    if (!canWrite) return
    let cancelled = false
    fetch('/api/payments/availability')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled) setBankPaymentsAvailable(json?.data?.available === true)
      })
      .catch(() => {
        // Without an answer Betala via banken stays away; Betala ut still books a payout.
        if (!cancelled) setBankPaymentsAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [canWrite])

  // Entity type drives the owner liability account (AB creditor vs enskild
  // firma egen insättning); the server resolves the same way and is the
  // authority. Outside a provider we fall back to AB's 2893.
  const companyContext = useCompanyOptional()
  const entityType = companyContext?.company?.entity_type ?? null
  // Only an owner or admin releases the claims of an executed bank payment (the route requires it too).
  const isAdmin = companyContext?.role === 'owner' || companyContext?.role === 'admin'
  // A förening has members where other forms have an owner. A claim without a
  // typed name is stored under the same noun as from Underlag: claims group by name.
  const ownerFallback = ownerFallbackName(entityType)
  const ownerOptionLabel = t(
    !isEntityType(entityType) || hasOwners(entityType) ? 'form_claimant_owner' : 'form_claimant_member',
  )
  const liability = useClaimantLiability({
    formAccount: resolveExpenseLiabilityAccount(entityType, claimant === OWNER_VALUE ? 'owner' : 'employee'),
    claimant: {
      employee_id: claimant === OWNER_VALUE ? null : claimant,
      claimant_name: claimant === OWNER_VALUE ? ownerName || ownerFallback : '',
    },
    claims: loading ? undefined : loadError ? null : claims,
    earlierClaims: claims,
  })
  const liabilityAccount = liability.account
  const parsedAmount = parseFloat(amount) || 0
  const parsedVat = parseFloat(vatAmount) || 0
  const netAmount = Math.max(0, parsedAmount - parsedVat)

  // Seller country resolves the VAT mechanics: Sweden books the receipt VAT
  // on 2641. Foreign sellers default to gross-as-cost: hotel, restaurant,
  // taxi and the like are taxed where performed (ML 6 kap.), the foreign VAT
  // is not deductible and no omvänd skattskyldighet applies. Reverse charge
  // (goods, services under huvudregeln like SaaS) is an explicit opt-in: the
  // server books the cost against the claim's liability the way a bank row
  // is booked (fiktiv moms, and the basis pair unless the cost account
  // reports ruta 20-24 itself).
  const reverseChargeBooked = sellerCountry !== 'se' && sellerCountry !== 'abroad' && reverseCharge
  const reverseChargePreview = useProposalPreview(
    reverseChargeBooked && parsedAmount > 0 && ACCOUNT_NUMBER_RE.test(expenseAccount)
      ? {
          amount: parsedAmount,
          pair: {
            debit_account: expenseAccount,
            credit_account: liabilityAccount,
            vat_treatment: 'reverse_charge',
            reverse_charge_supplier_type: sellerCountry === 'eu' ? 'eu_business' : 'non_eu_business',
          },
        }
      : null,
  )
  /** The reading of the attached receipt, from the path receiptDoc takes (upload, else the inbox pick). */
  const receiptReading = useMemo<ExtractedReceipt | null>(() => {
    if (upload.phase === 'done') return upload.extracted
    if (upload.phase === 'extracting') return null
    return inboxPick?.extracted ?? null
  }, [upload, inboxPick])
  // A receipt with goods at several moms satser opens with a cost row per
  // sats, each on the account picked for it, while its rows still fit
  // Belopp and Varav moms (readingRowsPerRate, receiptCostSplit). Otherwise one
  // cost row, as before. The moms stays one 2641 row with Varav moms.
  const vatRegistered = companySettings?.vat_registered === true
  const receiptRates = useMemo(
    () =>
      sellerCountry === 'se'
        ? readingRowsPerRate(receiptReading, { amount: parsedAmount, vat: parsedVat, currency }, { vatRegistered })
        : null,
    [sellerCountry, receiptReading, parsedAmount, parsedVat, currency, vatRegistered],
  )
  const receiptSplit = useMemo(
    () =>
      receiptRates
        ? receiptCostSplit(receiptRates, (rate) => rateAccounts[rateKey(rate)] || expenseAccount, {
            amount: parsedAmount,
            vat: parsedVat,
          })
        : null,
    [receiptRates, rateAccounts, expenseAccount, parsedAmount, parsedVat],
  )
  const receiptCost = receiptSplit?.rows ?? null
  /** A sats put on an account: every sats keeps the account it shows, and the
   *  claim's cost account follows the largest row, so the single row the form
   *  falls back to (the receipt no longer fits Belopp or Moms) stays there. */
  const pickRateAccount = (vatRate: number, account: string) => {
    if (!receiptRates) return
    const picks = Object.fromEntries(
      receiptRates.map((row) => [rateKey(row.vat_rate), rateAccounts[rateKey(row.vat_rate)] || expenseAccount]),
    )
    picks[rateKey(vatRate)] = account
    const { rows } = receiptCostSplit(receiptRates, (rate) => picks[rateKey(rate)], {
      amount: parsedAmount,
      vat: parsedVat,
    })
    setRateAccounts(picks)
    setExpenseAccount(
      claimExpenseAccount(rows.map((row) => ({ account: row.account, debit: row.amount, credit: 0 })), expenseAccount),
    )
    setBookingRows(null)
  }
  const generatedRows = useMemo<BookingRow[]>(() => {
    if (sellerCountry === 'se') {
      const vatRow = (key: number) =>
        parsedVat > 0 ? [{ key, account: '2641', debit: formatAmountInput(parsedVat, '.'), credit: '' }] : []
      if (receiptCost) {
        return [
          ...receiptCost.map((row, i) => ({
            key: -(i + 1),
            account: row.account,
            debit: row.amount > 0 ? formatAmountInput(row.amount, '.') : '',
            credit: row.amount < 0 ? formatAmountInput(-row.amount, '.') : '',
          })),
          ...vatRow(-(receiptCost.length + 1)),
        ]
      }
      return [
        { key: -1, account: expenseAccount, debit: formatAmountInput(netAmount, '.'), credit: '' },
        ...vatRow(-2),
      ]
    }
    if (!reverseChargeBooked) {
      return [
        { key: -1, account: expenseAccount, debit: formatAmountInput(parsedAmount, '.'), credit: '' },
      ]
    }
    // The claim's liability is the editor's own credit row, so the money leg
    // stays out; the cost line leads, the moms and basis legs follow it.
    const isGenerated = (account: string) => isGeneratedVatAccount(account) || isReverseChargeBasisLeg(account)
    return reverseChargePreview.lines
      .filter((line) => !line.settlement)
      .sort((a, b) => Number(isGenerated(a.account)) - Number(isGenerated(b.account)))
      .map((line, i) => ({
        key: -(i + 1),
        account: line.account,
        debit: line.side === 'debet' ? formatAmountInput(line.amount, '.') : '',
        credit: line.side === 'kredit' ? formatAmountInput(line.amount, '.') : '',
      }))
  }, [sellerCountry, receiptCost, reverseChargeBooked, reverseChargePreview.lines, expenseAccount, netAmount, parsedAmount, parsedVat])

  const editorRows = bookingRows ?? generatedRows
  const { totalDebit, totalCredit, difference: bookingDifference } = lineBalance([
    ...editorRows.map((r) => ({ debit_amount: r.debit, credit_amount: r.credit })),
    { credit_amount: parsedAmount },
  ])
  const bookingBalanced = bookingDifference === 0
  const bookingRowsValid = editorRows.every((r) => {
    const d = parseFloat(r.debit) || 0
    const c = parseFloat(r.credit) || 0
    return ACCOUNT_NUMBER_RE.test(r.account) && (d > 0) !== (c > 0)
  })

  interface ChooserItem {
    id: string
    name: string
    description: string
    lastUsedAt: string | null
    library?: BookingTemplateWithUsage
    staticAccount?: string
  }
  const chooserPool = useMemo<ChooserItem[]>(() => {
    const libraryItems: ChooserItem[] = templates
      .filter((tpl) => tpl.is_active && !tpl.is_hidden)
      .filter((tpl) => !EXCLUDED_TEMPLATE_CATEGORIES.includes(tpl.category))
      .filter(isExpenseLibraryTemplate)
      .map((tpl) => ({
        id: tpl.id,
        name: tpl.name,
        description: tpl.description ?? '',
        lastUsedAt: tpl.last_used_at,
        library: tpl,
      }))
    const libraryNames = new Set(libraryItems.map((item) => item.name))
    // The static categorization catalog carries the everyday cost templates
    // the seeded library lacks (Programvara/SaaS, IT-tjänster, ...): expose
    // them as account-picking templates. Reverse-charge variants stay out:
    // Säljarens land owns that axis.
    const staticItems: ChooserItem[] = BOOKING_TEMPLATES.filter(
      (tpl) =>
        tpl.direction === 'expense' &&
        tpl.vat_treatment !== 'reverse_charge' &&
        !libraryNames.has(tpl.name_sv),
    ).map((tpl) => ({
      id: `static:${tpl.id}`,
      name: tpl.name_sv,
      description: tpl.description_sv,
      lastUsedAt: null,
      staticAccount: tpl.debit_account_ab ?? tpl.debit_account,
    }))
    return [...libraryItems, ...staticItems]
     
  }, [templates])

  // Recommendations ride the categorization matcher against the step-1
  // description; static hits map by id, library hits by Swedish name.
  const localRecommendedIds = useMemo(() => {
    if (!description.trim()) return [] as string[]
    const byId = new Map(chooserPool.map((item) => [item.id, item]))
    const byName = new Map(chooserPool.map((item) => [item.name, item]))
    return findMatchingTemplates(
      {
        description,
        merchant_name: null,
        amount: -(parsedAmount || 1),
        mcc_code: null,
      } as never,
    )
      .map((m) => (byId.get(`static:${m.template.id}`) ?? byName.get(m.template.name_sv))?.id)
      .filter((id): id is string => Boolean(id))
      .slice(0, 3)
  }, [chooserPool, description, parsedAmount])

  // AI fallback: only when the chooser is open and the keyword matcher drew a
  // blank (unknown merchants like "Supabase Pte. Ltd."). Debounced; an empty
  // answer is a valid answer, and a stale response for an edited description
  // is dropped.
  const [aiSuggestedIds, setAiSuggestedIds] = useState<string[]>([])
  const [aiPending, setAiPending] = useState(false)
  const aiRequestKey = useRef<string | null>(null)
  useEffect(() => {
    const desc = description.trim()
    const chooserVisible = creating && step === 2 && bookingMode === 'choose'
    if (!chooserVisible || desc.length < 2 || localRecommendedIds.length > 0 || chooserPool.length === 0) {
      setAiPending(false)
      return
    }
    const key = desc.toLocaleLowerCase('sv-SE')
    if (aiRequestKey.current === key) return
    setAiPending(true)
    const timer = setTimeout(() => {
      aiRequestKey.current = key
      // Drop suggestions for the previous description: the loading row is
      // clearer than silently swapping lines under the user's cursor.
      setAiSuggestedIds((prev) => (prev.length ? [] : prev))
      fetch('/api/expense-claims/suggest-template', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: desc,
          amount: parsedAmount || undefined,
          candidates: chooserPool.slice(0, 80).map((item) => ({
            id: item.id,
            name: item.name,
            hint: item.description ? item.description.slice(0, 240) : undefined,
          })),
        }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => {
          if (aiRequestKey.current !== key) return
          setAiSuggestedIds(json?.data?.template_ids ?? [])
        })
        .catch(() => {}) // a suggestion only: on a failure the picker offers its plain list
        .finally(() => {
          if (aiRequestKey.current === key) setAiPending(false)
        })
    }, 600)
    return () => clearTimeout(timer)
  }, [creating, step, bookingMode, description, parsedAmount, localRecommendedIds, chooserPool])

  const templateSections = useMemo(() => {
    const q = templateSearch.trim().toLocaleLowerCase('sv-SE')
    const pool = chooserPool.filter(
      (item) =>
        !q ||
        item.name.toLocaleLowerCase('sv-SE').includes(q) ||
        item.description.toLocaleLowerCase('sv-SE').includes(q),
    )
    if (q) return { recommended: [], recent: [], all: pool.slice(0, 30), recommendedSource: null }
    const byId = new Map(pool.map((item) => [item.id, item]))
    // The keyword matcher wins; the AI route only fills in when it drew blank.
    const recommendedSource: 'local' | 'ai' | null =
      localRecommendedIds.length > 0 ? 'local' : aiSuggestedIds.length > 0 ? 'ai' : null
    const sourceIds = recommendedSource === 'local' ? localRecommendedIds : aiSuggestedIds
    const recommended = sourceIds
      .map((id) => byId.get(id))
      .filter((item): item is ChooserItem => Boolean(item))
      .slice(0, 3)
    const taken = new Set(recommended.map((item) => item.id))
    const recent = pool
      .filter((item) => item.lastUsedAt && !taken.has(item.id))
      .sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''))
      .slice(0, 3)
    for (const item of recent) taken.add(item.id)
    const all = pool.filter((item) => !taken.has(item.id)).slice(0, 30)
    return { recommended, recent, all, recommendedSource }
  }, [chooserPool, templateSearch, localRecommendedIds, aiSuggestedIds])

  /** Bokio's semantic: the template picks the account/type, the country picks
   *  the VAT variant. Static and single-cost library templates map onto the
   *  generator; multi-line library templates apply their rows verbatim. */
  const chooseTemplate = (item: ChooserItem) => {
    setAppliedTemplate({ name: item.name, description: item.description })
    // The template's account is every sats' account until one is picked.
    setRateAccounts({})
    if (item.staticAccount) {
      setExpenseAccount(item.staticAccount)
      setBookingRows(null)
    } else if (item.library) {
      const tpl = item.library
      const businessDebits = tpl.lines.filter((l) => l.type === 'business' && l.side === 'debit')
      if (businessDebits.length === 1) {
        setExpenseAccount(businessDebits[0].account)
        setBookingRows(null)
      } else {
        setBookingRows(
          // A per-line template's rows come without amounts, to be typed.
          templateFormLines(tpl, parsedAmount)
            // The locked row is the payment: the template's own goes, whoever's account it was saved on.
            .filter((l, i) => tpl.lines[i].type !== 'settlement' && !/^(15|19|24)/.test(l.account_number) && l.account_number !== liabilityAccount)
            .map((l) => ({
              key: nextRowKey(),
              account: l.account_number,
              debit: l.debit_amount || '',
              credit: l.credit_amount || '',
            })),
        )
      }
    }
    setBookingMode('book')
  }
  const chooseManual = () => {
    setAppliedTemplate(null)
    setBookingRows(null)
    setRateAccounts({})
    setBookingMode('book')
  }

  const applyCountry = (country: SellerCountry) => {
    setSellerCountry(country)
    setReverseCharge(false)
    setBookingRows(null)
  }

  const editRow = (key: number, patch: Partial<BookingRow>) => {
    const base = bookingRows ?? editorRows
    setBookingRows(base.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  }
  const removeRow = (key: number) => {
    const base = bookingRows ?? editorRows
    setBookingRows(base.filter((r) => r.key !== key))
  }
  const addRow = () => {
    const base = bookingRows ?? editorRows
    setBookingRows([...base, { key: nextRowKey(), account: '', debit: '', credit: '' }])
  }


  const templateSeedLines = useMemo(
    () =>
      deriveTemplateLinesFromBooking(
        [
          ...editorRows.map((r) => ({
            account_number: r.account,
            debit_amount: r.debit,
            credit_amount: r.credit,
            line_description: '',
          })),
          { account_number: liabilityAccount, debit_amount: '', credit_amount: formatAmountInput(parsedAmount, '.'), line_description: '' },
        ],
        Object.fromEntries(accounts.map((a) => [a.account_number, a.account_name])),
      ),
    [editorRows, liabilityAccount, parsedAmount, accounts],
  )
  /** The attached receipt's document, from either path (upload or inbox). */
  const receiptDoc = useMemo(() => {
    if ((upload.phase === 'done' || upload.phase === 'extracting') && upload.documentId) {
      return { id: upload.documentId, fileName: upload.fileName }
    }
    if (inboxPick?.document_id) return { id: inboxPick.document_id, fileName: inboxPick.label }
    return null
  }, [upload, inboxPick])
  /** No receipt from either path: the claim registers, but lacks its underlag. */
  const receiptMissing =
    (upload.phase === 'idle' || upload.phase === 'error') && !inboxPick

  const claimantDisplay =
    claimant === OWNER_VALUE
      ? ownerName || ownerFallback
      : (() => {
          const e = employees.find((x) => x.id === claimant)
          return e ? `${e.first_name} ${e.last_name}` : ''
        })()

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function resetCreate() {
    pollAbort.current.cancelled = true
    setDescription('')
    setAmount('')
    setVatAmount('')
    setCurrency('SEK')
    setExpenseAccount('5410')
    setClaimant(OWNER_VALUE)
    liability.reset()
    setInboxPick(null)
    setUpload({ phase: 'idle' })
    setShowReceipt(true)
    setExpenseDate(todayIsoStockholm())
    setSellerCountry('se')
    setReverseCharge(false)
    setBookingMode('choose')
    setTemplateSearch('')
    setAppliedTemplate(null)
    setBookingRows(null)
    setRateAccounts({})
    setShowRowEditor(false)
    setShowSaveTemplate(false)
    setClaimDims({})
    setStep(1)
    setCreating(false)
  }

  function setClaimDimension(dimNo: string, code: string | null) {
    setClaimDims((prev) => {
      const next = { ...prev }
      const trimmed = code?.trim()
      if (trimmed) next[dimNo] = trimmed
      else delete next[dimNo]
      return next
    })
  }

  /** Prefill only fields the user has not already filled in. */
  // What the form holds now, for a receipt whose reading comes later.
  const formNow = useRef({ pickId: null as string | null, description, expenseDate, amount, vatAmount, currency })
  useEffect(() => {
    formNow.current = { pickId: inboxPick?.id ?? null, description, expenseDate, amount, vatAmount, currency }
  })

  /**
   * Fill the form from a receipt's reading. Empty fields are filled, and so are
   * those that still hold what they held in `over`: the form when the person
   * picked this receipt, whose data replaces an earlier pick's prefill but
   * nothing typed since. Without `over` (the AI-read-on-upload path,
   * mid-typing) only empty fields are filled.
   */
  const applyExtraction = useCallback(
    (extracted: ExtractedReceipt | null, over?: Omit<(typeof formNow)['current'], 'pickId'>) => {
      if (!extracted) return
      const total = extracted.totals?.total
      const vat = extracted.totals?.vatAmount
      const date = extracted.invoice?.invoiceDate
      const curr = extracted.invoice?.currency?.toUpperCase()
      const supplier = extracted.supplier?.name
      const firstLine = extracted.lineItems?.[0]?.description

      setAmount((prev) => (total == null ? prev : !prev || prev === over?.amount ? String(total) : prev))
      setVatAmount((prev) => (vat == null ? prev : !prev || prev === over?.vatAmount ? String(vat) : prev))
      if (date) {
        setExpenseDate((prev) =>
          prev === over?.expenseDate || prev === todayIsoStockholm() ? date : prev,
        )
      }
      if (curr && (CURRENCIES as readonly string[]).includes(curr)) {
        setCurrency((prev) => (prev === over?.currency || prev === 'SEK' ? curr : prev))
      }
      const suggested = [firstLine, supplier].filter(Boolean).join(', ')
      setDescription((prev) => (suggested && (!prev || prev === over?.description) ? suggested : prev))
      // Another receipt has other satser: its rows start on the cost account.
      setRateAccounts({})
    },
    [],
  )

  /**
   * Attach an inbox item as the receipt and fill the form from its reading. An
   * item older than the page's list is read on its own; `named` is what the
   * picker already knows of it, so it is attached before that answer.
   */
  const pickInboxItem = useCallback(
    async (itemId: string, named?: InboxOption) => {
      const over = formNow.current
      const listed = inboxOptions.find((i) => i.id === itemId)
      if (listed) {
        setInboxPick(listed)
        applyExtraction(listed.extracted, over)
        return
      }
      if (named) setInboxPick(named)
      let read: InboxOption | null = null
      try {
        const res = await fetch(`/api/extensions/ext/invoice-inbox/items/${itemId}`)
        const item = res.ok ? ((await res.json())?.data as InboxItemRow | undefined) : undefined
        if (item?.document_id && isInboxItemUnbooked(item)) read = inboxOptionOf(item)
      } catch {
        // Unread: a named receipt stays attached, and the person fills in the fields.
      }
      // Another receipt was picked, or this one taken away, while it was read.
      if (!read || formNow.current.pickId !== (named ? itemId : null)) return
      setInboxPick(read)
      applyExtraction(read.extracted, over)
    },
    [inboxOptions, applyExtraction],
  )

  // Deep link from the document inbox: /expenses?new=1&inbox_item=<id> opens
  // the create dialog with that receipt picked and its extraction applied.
  useEffect(() => {
    if (appliedDeepLink.current) return
    // The link opens nothing for a read-only member.
    if (!canWrite || searchParams.get('new') !== '1') return
    const wanted = searchParams.get('inbox_item')
    if (wanted && !inboxLoaded) return // wait for the inbox answer (may be empty)
    appliedDeepLink.current = true
    setCreating(true)
    if (wanted) void pickInboxItem(wanted)
    router.replace('/expenses')
  }, [searchParams, inboxLoaded, pickInboxItem, router, canWrite])

  const startUpload = useCallback(
    async (file: File) => {
      pollAbort.current = { cancelled: false }
      setUpload({ phase: 'uploading', fileName: file.name })
      try {
        if (receiptRoute === 'documents') {
          // Stored as a plain document: nothing reads it, the person fills
          // the fields. postDocumentForm handles a file over the body cap.
          const plainRes = await postDocumentForm(
            PLAIN_DOCUMENT_UPLOAD_URL,
            plainDocumentUploadForm(),
            file,
          )
          const plainJson = await plainRes.json().catch(() => null)
          const plainId = plainRes.ok ? documentIdFromPlainUpload(plainJson) : null
          if (pollAbort.current.cancelled) return
          if (!plainId) {
            setUpload({
              phase: 'error',
              message: plainRes.ok
                ? t('upload_failed')
                : getErrorMessage(plainJson ?? {}, { statusCode: plainRes.status, locale }),
            })
            return
          }
          setUpload({
            phase: 'done',
            fileName: file.name,
            inboxItemId: null,
            documentId: plainId,
            extracted: null,
          })
          return
        }
        // Over the hosted body cap the receipt goes straight to Storage
        // (same response shape as the multipart route).
        let res: Response
        if (exceedsHostedUploadLimit(file.size)) {
          res = await uploadViaSignedUrl(file)
        } else {
          const form = new FormData()
          form.append('file', file)
          res = await fetch('/api/extensions/ext/invoice-inbox/upload', {
            method: 'POST',
            body: form,
          })
        }
        if (!res.ok) {
          const err = await res.json().catch(() => null)
          setUpload({
            phase: 'error',
            message: getErrorMessage(err ?? {}, { statusCode: res.status, locale }),
          })
          return
        }
        const { data } = await res.json()
        const inboxItemId: string = data?.inbox_item_id
        const documentId: string | null = data?.document_id ?? null
        if (!inboxItemId) {
          setUpload({ phase: 'error', message: t('upload_failed') })
          return
        }
        // Synchronous extraction (email/agent paths) arrives in the response;
        // the web path defers and we poll for it below.
        if (data?.extracted_data) {
          applyExtraction(data.extracted_data as ExtractedReceipt)
          setUpload({
            phase: 'done',
            fileName: file.name,
            inboxItemId,
            documentId,
            extracted: data.extracted_data as ExtractedReceipt,
          })
          return
        }
        setUpload({ phase: 'extracting', fileName: file.name, inboxItemId, documentId })

        // Poll the inbox until the deferred AI extraction lands, then prefill.
        const deadline = Date.now() + EXTRACTION_POLL_LIMIT_MS
        const poll = async () => {
          if (pollAbort.current.cancelled) return
          try {
            const listRes = await fetch('/api/extensions/ext/invoice-inbox/items?limit=100')
            if (listRes.ok) {
              const json = await listRes.json()
              const item = (json?.data?.items ?? []).find(
                (i: { id: string }) => i.id === inboxItemId,
              )
              const extracted: ExtractedReceipt | null = item?.extracted_data ?? null
              const docId: string | null = item?.document_id ?? documentId
              if (extracted && (extracted.totals || extracted.supplier)) {
                if (!pollAbort.current.cancelled) {
                  applyExtraction(extracted)
                  setUpload({
                    phase: 'done',
                    fileName: file.name,
                    inboxItemId,
                    documentId: docId,
                    extracted,
                  })
                }
                return
              }
              if (item?.status === 'error') {
                setUpload({
                  phase: 'done',
                  fileName: file.name,
                  inboxItemId,
                  documentId: docId,
                  extracted: null,
                })
                return
              }
            }
          } catch {
            // transient; keep polling until the deadline
          }
          if (Date.now() < deadline) {
            setTimeout(poll, EXTRACTION_POLL_INTERVAL_MS)
          } else if (!pollAbort.current.cancelled) {
            // Extraction never landed: the receipt is still uploaded and usable.
            setUpload({
              phase: 'done',
              fileName: file.name,
              inboxItemId,
              documentId,
              extracted: null,
            })
          }
        }
        setTimeout(poll, EXTRACTION_POLL_INTERVAL_MS)
      } catch {
        setUpload({ phase: 'error', message: t('upload_failed') })
      }
    },
    [applyExtraction, receiptRoute, t, locale],
  )

  function onFileChosen(files: FileList | null) {
    const file = files?.[0]
    if (file) startUpload(file)
  }

  async function handleCreate() {
    setSubmitting(true)
    try {
      const uploaded =
        upload.phase === 'done' || upload.phase === 'extracting'
          ? { inboxItemId: upload.inboxItemId, documentId: upload.documentId }
          : null
      const body: Record<string, unknown> = {
        description,
        expense_date: expenseDate,
        amount: parsedAmount,
        vat_amount: parsedVat,
        currency,
        // The claim is stored under the largest cost row it books: the
        // account the next receipt from this seller opens with.
        expense_account: claimExpenseAccount(editorRows, expenseAccount),
      }
      if (claimant === OWNER_VALUE) body.claimant_name = ownerName || ownerFallback
      else body.employee_id = claimant
      body.liability_account = liabilityAccount
      // The booking editor's rows plus the locked liability line; amounts in
      // claim currency, converted by the service at the booking rate.
      body.lines = [
        ...editorRows.map((row) => ({
          account_number: row.account,
          debit_amount: parseFloat(row.debit) || 0,
          credit_amount: parseFloat(row.credit) || 0,
        })),
        { account_number: liabilityAccount, debit_amount: 0, credit_amount: parsedAmount },
      ]
      if (dimensionsEnabled && Object.keys(claimDims).length > 0) body.dimensions = claimDims
      if (uploaded) {
        if (uploaded.inboxItemId) body.inbox_item_id = uploaded.inboxItemId
        if (uploaded.documentId) body.document_id = uploaded.documentId
      } else if (inboxPick) {
        body.inbox_item_id = inboxPick.id
        body.document_id = inboxPick.document_id
      }

      const res = await fetch('/api/expense-claims', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (res.ok) {
        const answer = (await res.json().catch(() => null)) as { warnings?: AnswerWarning[] } | null
        toast(outcomeToast({ title: t('created') }, answer?.warnings, locale))
        resetCreate()
        setClaimsChanged((n) => n + 1)
        await Promise.all([load(), loadInbox()])
      } else {
        const result = await res.json()
        toast({
          title: t('create_failed'),
          description: getErrorMessage(result, { statusCode: res.status, locale }),
          variant: 'destructive',
        })
        // The claim was saved: it is in the list, to be taken out there, and never sent again from here.
        if (result?.error?.code === 'EXPENSE_CLAIM_KEPT_UNREAD') {
          resetCreate()
          setClaimsChanged((n) => n + 1)
          await load()
        }
      }
    } catch {
      toast({ title: t('create_failed'), variant: 'destructive' })
    } finally {
      setSubmitting(false)
    }
  }

  async function handleDelete() {
    if (!deleting) return
    setSubmitting(true)
    try {
      const res = await fetch(`/api/expense-claims/${deleting.id}`, { method: 'DELETE' })
      if (res.ok) {
        toast({ title: t(deleting.without_debt ? 'deleted_no_storno' : 'deleted') })
        setDeleting(null)
        setClaimsChanged((n) => n + 1)
        await load()
      } else {
        const result = await res.json()
        toast({
          title: t('delete_failed'),
          description: getErrorMessage(result, { statusCode: res.status, locale }),
          variant: 'destructive',
        })
        // The claim is not what the list showed (paid or planned meanwhile): show what it is now.
        if (res.status === 409) {
          setDeleting(null)
          await load()
        }
      }
    } catch {
      toast({ title: t('delete_failed'), variant: 'destructive' })
    } finally {
      setSubmitting(false)
    }
  }

  // Its own verifikat says it is paid: linked to it the claim is closed, and
  // nothing is booked. Koppla bort takes it back.
  async function handleMarkPaid(claim: ExpenseClaim) {
    clearRowFailure()
    setSubmitting(true)
    const { ok, status, result, lost } = await answerOf(
      fetch('/api/expense-claims/payouts/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ claim_ids: [claim.id], journal_entry_id: claim.paid_by_own_entry_id }),
      }),
    )
    if (ok) toast({ title: t('marked_paid') })
    else if (lost) failRow(claim.id, tCommon('save_no_answer'))
    else failRow(claim.id, `${t('mark_paid_failed')}: ${getErrorMessage(result, { statusCode: status, locale })}`)
    // Whatever the answer, the list then shows what the claim is now.
    await load()
    loadPayouts()
    setSubmitting(false)
  }

  async function handleAttest(claim: ExpenseClaim, decision: 'approved' | 'rejected', comment?: string) {
    setSubmitting(true)
    try {
      const res = await fetch(`/api/expense-claims/${claim.id}/attest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, comment: comment?.trim() || null }),
      })
      if (res.ok) {
        toast({ title: t(decision === 'approved' ? 'attest_approved' : 'attest_rejected') })
        setRejecting(null)
        setRejectComment('')
        await load()
      } else {
        const result = await res.json().catch(() => null)
        toast({
          title: t('attest_failed'),
          description: getErrorMessage(result, { statusCode: res.status, locale }),
          variant: 'destructive',
        })
      }
    } catch {
      toast({ title: t('attest_failed'), variant: 'destructive' })
    } finally {
      setSubmitting(false)
    }
  }

  async function handleRelease() {
    const payment = releasing?.bank_payment
    if (!payment) return
    setSubmitting(true)
    try {
      const res = await fetch(`/api/payments/orders/${payment.payment_order_id}/release-claims`, { method: 'POST' })
      if (res.ok) {
        toast({ title: t('released') })
        setReleasing(null)
        await load()
      } else {
        const result = await res.json().catch(() => null)
        toast({
          title: t('release_failed'),
          description: getErrorMessage(result, { statusCode: res.status, locale }),
          variant: 'destructive',
        })
      }
    } catch {
      toast({ title: t('release_failed'), variant: 'destructive' })
    } finally {
      setSubmitting(false)
    }
  }

  async function handlePayout(seen?: BookedDuplicateCandidate) {
    setSubmitting(true)
    try {
      const res = await fetch('/api/expense-claims/payouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          claim_ids: selectedClaims.map((c) => c.id),
          payout_date: payoutDate,
          cash_account: cashAccount,
          ...(seen ? { force: true, expected_duplicate_journal_entry_id: seen.journal_entry_id } : {}),
        }),
      })
      setPayoutDuplicate(null)
      if (res.ok) {
        const { warnings } = (await res.json().catch(() => ({}))) as { warnings?: AnswerWarning[] }
        toast(outcomeToast({ title: t('payout_created') }, warnings, locale))
        setSelected(new Set())
        setPaying(false)
        await load()
        loadPayouts()
      } else {
        const result = await res.json()
        const duplicate = bookedDuplicateOf(result)
        if (duplicate) {
          setPayoutDuplicate(duplicate)
          return
        }
        toast({
          title: t('payout_failed'),
          description: getErrorMessage(result, { statusCode: res.status, locale }),
          variant: 'destructive',
        })
      }
    } catch {
      toast({ title: t('payout_failed'), variant: 'destructive' })
    } finally {
      setSubmitting(false)
    }
  }

  // Reverse charge picks the ruta 21 (EU) or ruta 22 (non-EU) basis pair, so
  // it cannot be booked while the region is still unanswered.
  const regionUnanswered = reverseCharge && sellerCountry === 'abroad'

  const stepOneValid =
    description.trim().length > 0 && parsedAmount > 0 && parsedVat < parsedAmount && liability.valid

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('title')}
        description={t('description')}
        action={
          canWrite ? (
            <Button size="toolbar" onClick={() => setCreating(true)}>
              <PlusIcon className="h-4 w-4" />
              {t('new_claim')}
            </Button>
          ) : (
            <Button size="toolbar" disabled title={t('viewer_disabled_tooltip')}>
              <LockClosedIcon className="h-4 w-4" />
              {t('new_claim')}
            </Button>
          )
        }
      />

      <EmployeeExpenseReportsPanel canWrite={canWrite} onDecided={() => void load()} claimsChanged={claimsChanged} />
      {canWrite && <HallonExpenseFetch disabled={loading} ownerName={ownerName} onRegistered={() => void load()} />}

      {outstandingByClaimant.length > 0 && (
        <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
          {outstandingByClaimant.map(({ key, claimant_name: name, total_sek: sum }) => (
            <button
              key={key}
              type="button"
              disabled={!canWrite}
              title={canWrite ? t('outstanding_select_hint') : undefined}
              onClick={() =>
                setSelected(
                  new Set(
                    claims
                      .filter((c) => c.awaits_payout && expenseClaimantKey(c) === key)
                      .map((c) => c.id),
                  ),
                )
              }
              className="text-left disabled:cursor-default"
            >
              <span className="text-muted-foreground">{t('outstanding_to', { name })}</span>{' '}
              <span className="font-medium tabular-nums">{formatCurrency(sum)}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {/* The status filter is a toolbar chip-picker like the other list
            pages, not a form select. */}
        <ContextPicker
          value={statusFilter}
          onChange={(id) => setStatusFilter(id as typeof statusFilter)}
          ariaLabel={t('th_status')}
          triggerLabel={
            statusFilter === 'all' ? t('filter_all') : t(`status_${statusFilter}`)
          }
          items={[
            { id: 'all', label: t('filter_all') },
            { id: 'registered', label: t('status_registered') },
            { id: 'paid', label: t('status_paid') },
          ]}
        />
        {canWrite && selected.size > 0 && (
          <Button size="toolbar"
            variant="outline"
            disabled={!selectionValid}
            title={selectionValid ? undefined : t('payout_selection_invalid')}
            onClick={() => setPaying(true)}
          >
            {t('payout_action', { count: selected.size, total: formatCurrency(selectedTotal) })}
          </Button>
        )}
        {canWrite && selected.size > 0 && (
          <Button size="toolbar"
            variant="outline"
            disabled={!selectionValid}
            title={selectionValid ? undefined : t('payout_selection_invalid')}
            onClick={() => setLinkingClaims(selectedClaims)}
          >
            {t('link_voucher')}
          </Button>
        )}
        {canWrite && bankPaymentsAvailable && selectionPaysViaBank && (
          <Button size="toolbar" variant="outline" onClick={() => setPayingViaBank(true)}>
            {t('pay_via_bank_action')}
          </Button>
        )}
      </div>

      {/* A failed reload keeps the claims on screen, with one line above them. */}
      {loadError && !loading && claims.length > 0 && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void load() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {loading ? (
        <TableSkeleton
          rows={6}
          columns={[
            { bar: 'w-20' },
            { bar: 'w-48', cell: 'w-full' },
            { bar: 'w-32', cell: 'hidden md:table-cell' },
            { bar: 'w-16' },
            { bar: 'w-20', right: true },
          ]}
        />
      ) : loadError && claims.length === 0 ? (
        <LoadError title={t('load_failed')} onRetry={() => void load()} />
      ) : visibleClaims.length === 0 && claims.length > 0 ? (
        <p className="py-3 text-[13px] text-muted-foreground">{t('no_claims_in_filter')}</p>
      ) : visibleClaims.length === 0 ? (
        <EmptyState
          icon={ReceiptRefundIcon}
          title={t('empty_title')}
          description={t('empty_description')}
          actionLabel={canWrite ? t('new_claim') : undefined}
          onAction={canWrite ? () => setCreating(true) : undefined}
        />
      ) : (
        <div className="-mx-2 overflow-x-auto">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={`${TH_CLASS} w-8`}>
                {canWrite && selectableIds.length > 0 ? (
                  <Checkbox
                    checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                    onCheckedChange={() =>
                      setSelected(allSelected ? new Set() : new Set(selectableIds))
                    }
                    aria-label={t('select_all_claims')}
                  />
                ) : null}
              </th>
              <th className={TH_CLASS}>{t('th_date')}</th>
              <th className={TH_CLASS}>{t('th_description')}</th>
              <th className={`${TH_CLASS} hidden md:table-cell`}>{t('th_claimant')}</th>
              <th className={`${TH_CLASS} hidden lg:table-cell`}>{t('th_receipt')}</th>
              <th className={TH_CLASS}>{t('th_status')}</th>
              <th className={`${TH_CLASS} text-right`}>{t('th_amount')}</th>
              <th className={TH_CLASS} />
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {visibleClaims.map((c) => (
              <Fragment key={c.id}>
              <tr
                onClick={() => {
                  if (c.journal_entry_id) router.push(`/bookkeeping/${c.journal_entry_id}`)
                }}
                className={`group transition-colors duration-150 hover:bg-secondary/35${c.journal_entry_id ? ' cursor-pointer' : ''}`}
              >
                <td
                  className={`${TD_CLASS} w-8`}
                  onClick={(e) => e.stopPropagation()}
                >
                  {c.awaits_payout && canWrite ? (
                    <Checkbox
                      checked={selected.has(c.id)}
                      onCheckedChange={() => toggleSelected(c.id)}
                      aria-label={t('select_claim')}
                    />
                  ) : null}
                </td>
                <td className={`${TD_CLASS} whitespace-nowrap tabular-nums`}>{formatDate(c.expense_date)}</td>
                <td className={TD_CLASS}>
                  {c.journal_entry_id ? (
                    <Link
                      href={`/bookkeeping/${c.journal_entry_id}`}
                      className="hover:underline"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {c.description}
                    </Link>
                  ) : (
                    c.description
                  )}
                </td>
                <td className={`${TD_CLASS} hidden md:table-cell`}>{c.claimant_name}</td>
                {/* A receipt is the normal state and says nothing; only a
                    missing one is marked. */}
                <td className={`${TD_CLASS} hidden lg:table-cell`}>
                  {!c.document && <span className="text-attn">{t('receipt_missing')}</span>}
                </td>
                <td className={TD_CLASS}>
                  {/* Chips mark exceptions (convention 5): registered and
                      paid are both normal states, so both read as muted text.
                      A claim on a salary run is repaid with that salary: the
                      status names the payment day and opens the run. */}
                  {c.salary_run ? (
                    <Link
                      href={`/salary/runs/${c.salary_run.salary_run_id}`}
                      className={`${QUIET_LINK_CLASS} whitespace-nowrap tabular-nums`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {t('status_on_salary_run', { date: formatDate(c.salary_run.payment_date) })}
                    </Link>
                  ) : c.bank_payment ? (
                    <>
                      <Link
                        href="/payments"
                        className={`${QUIET_LINK_CLASS} whitespace-nowrap tabular-nums`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {t(c.bank_payment.status === 'executed' ? 'status_bank_paid_unbooked' : 'status_in_bank_payment', {
                          date: formatDate(c.bank_payment.requested_execution_date),
                        })}
                      </Link>
                      {/* The bank has paid and its debit has not booked the
                          claims: an owner or admin may let them go, to book
                          the payout another way. */}
                      {c.bank_payment.status === 'executed' && isAdmin && (
                        <button
                          type="button"
                          className={`${QUIET_LINK_CLASS} ml-2`}
                          onClick={(e) => {
                            e.stopPropagation()
                            setReleasing(c)
                          }}
                        >
                          {t('release_action')}
                        </button>
                      )}
                    </>
                  ) : c.without_debt ? (
                    // An exception that names its way out: no payout is offered.
                    <>
                      <span className="text-xs text-attn">
                        {t(c.journal_entry_id ? 'status_verifikat_reversed' : 'status_verifikat_missing')}
                      </span>
                      {/* The year may have been reset and imported again: the
                          cost and the debt are then in the books under a
                          verifikat no claim names, and the claim is settled by
                          the verifikat that repaid it. */}
                      {!c.journal_entry_id && canWrite && (
                        <button
                          type="button"
                          className={`${QUIET_LINK_CLASS} mt-1 block text-left`}
                          onClick={(e) => {
                            e.stopPropagation()
                            setLinkingClaims([c])
                          }}
                        >
                          {t('link_missing_action')}
                        </button>
                      )}
                    </>
                  ) : c.paid_by_own_entry_id ? (
                    <>
                      <span className="text-xs text-attn">{t('status_paid_by_own_entry')}</span>
                      {canWrite && (
                        <button
                          type="button"
                          className={`${QUIET_LINK_CLASS} mt-1 block text-left`}
                          disabled={submitting}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleMarkPaid(c)
                          }}
                        >
                          {t('mark_paid_action')}
                        </button>
                      )}
                    </>
                  ) : (
                    <span className="text-xs text-muted-foreground">{t(`status_${c.status}`)}</span>
                  )}
                  {c.batch && (
                    <span className="ml-2 text-xs text-muted-foreground tabular-nums">
                      {formatDate(c.batch.payout_date)}
                    </span>
                  )}
                  {/* Attest, where the policy attests utlägg, of a claim that
                      awaits its payout: waiting and rejected are exceptions,
                      attested reads as muted text. A claim already on a
                      payslip or in a bank payment is past the gate. */}
                  {/* ph-no-capture: the title carries the Neka's comment, and
                      a recording keeps attributes as they are. */}
                  {c.attest && c.awaits_payout && (
                    <span
                      className={`ph-no-capture ml-2 whitespace-nowrap text-xs ${c.attest.status === 'attested' ? 'text-muted-foreground' : c.attest.status === 'rejected' ? 'text-destructive' : 'text-attn'}`}
                      title={c.attest.rejection_comment ?? undefined}
                    >
                      {t(
                        c.attest.status === 'attested'
                          ? 'attest_status_attested'
                          : c.attest.status === 'rejected'
                            ? 'attest_status_rejected'
                            : c.attest.blocked
                              ? 'attest_status_blocked'
                              : 'attest_status_waiting',
                      )}
                    </span>
                  )}
                  {c.awaits_payout && c.attest?.can_approve && (
                    <button
                      type="button"
                      className={`${QUIET_LINK_CLASS} ml-2`}
                      disabled={submitting}
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleAttest(c, 'approved')
                      }}
                    >
                      {t('attest_approve')}
                    </button>
                  )}
                  {c.awaits_payout && c.attest?.can_reject && (
                    <button
                      type="button"
                      className={`${QUIET_LINK_CLASS} ml-2`}
                      disabled={submitting}
                      onClick={(e) => {
                        e.stopPropagation()
                        setRejecting(c)
                      }}
                    >
                      {t('attest_reject')}
                    </button>
                  )}
                </td>
                {/* One-line rows (convention 4): the original-currency amount
                    sits inline after the SEK amount instead of a second line. */}
                <td className={`${TD_CLASS} whitespace-nowrap text-right tabular-nums`}>
                  {formatRowAmount(c.amount_sek)}
                  {c.currency !== 'SEK' && c.amount_in_currency != null && (
                    <span className="ml-1.5 text-xs text-muted-foreground">
                      {formatRowAmount(c.amount_in_currency, c.currency)}
                    </span>
                  )}
                </td>
                <td className={`${TD_CLASS} w-16 text-right`} onClick={(e) => e.stopPropagation()}>
                  {/* A claim a bank payment holds is refused until that payment is gone. */}
                  {c.status === 'registered' && canWrite && !c.bank_payment && (
                    <button
                      type="button"
                      onClick={() => setDeleting(c)}
                      className={`${QUIET_LINK_CLASS} ${HOVER_REVEAL_CLASS}`}
                    >
                      {t('row_delete')}
                    </button>
                  )}
                </td>
              </tr>
              {failureFor(c.id) && (
                <tr>
                  <td colSpan={8} className="px-2 pb-2">
                    <RowFailure>{failureFor(c.id)}</RowFailure>
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
        </div>
      )}

      {/* Booked payouts: each row is one bank transfer (skuld -> likvidkonto),
          so the list doubles as the transfer checklist after booking. */}
      {payoutsFailed && payoutBatches.length === 0 && (
        <div className="space-y-2 pt-4">
          <h2 className="text-xs font-medium text-muted-foreground">{t('payouts_heading')}</h2>
          <AttnLine action={{ label: tCommon('retry'), onClick: loadPayouts }}>{tCommon('refresh_failed')}</AttnLine>
        </div>
      )}
      {payoutBatches.length > 0 && (
        <div className="space-y-2 pt-4">
          <h2 className="text-xs font-medium text-muted-foreground">{t('payouts_heading')}</h2>
          {payoutsFailed && (
            <AttnLine action={{ label: tCommon('retry'), onClick: loadPayouts }}>{tCommon('refresh_failed')}</AttnLine>
          )}
          <div className="-mx-2 overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('th_date')}</th>
                <th className={TH_CLASS}>{t('th_claimant')}</th>
                <th className={`${TH_CLASS} hidden sm:table-cell`}>{t('payout_cash_account')}</th>
                <th className={`${TH_CLASS} text-right`}>{t('th_amount')}</th>
                <th className={TH_CLASS} />
              </tr>
            </thead>
            <tbody>
              {payoutBatches.map((b) => (
                <tr key={b.id}>
                  <td className={`${TD_CLASS} tabular-nums`}>{formatDate(b.payout_date)}</td>
                  <td className={TD_CLASS}>{b.claimant_name}</td>
                  <td className={`${TD_CLASS} hidden tabular-nums sm:table-cell`}>{b.cash_account ?? '-'}</td>
                  <td className={`${TD_CLASS} text-right font-medium tabular-nums`}>
                    {formatRowAmount(b.total_sek)}
                  </td>
                  <td className={`${TD_CLASS} whitespace-nowrap text-right`}>
                    {b.linked_entry && canWrite && (
                      <button type="button" onClick={() => setUnlinking(b)} className={`${QUIET_LINK_CLASS} mr-3`}>
                        {t('unlink_action')}
                      </button>
                    )}
                    {b.journal_entry_id && (
                      <Link
                        href={`/bookkeeping/${b.journal_entry_id}`}
                        className="text-muted-foreground underline-offset-[3px] hover:text-foreground hover:underline"
                      >
                        {t('payout_view_entry')}
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {takesExpenseSubmitters(entityType) && <ExpenseSubmittersPanel canWrite={canWrite} />}

      {/* Create dialog: step 1 receipt + details, step 2 verifikat review. */}
      <Dialog open={creating} onOpenChange={(open) => !open && !submitting && resetCreate()}>
        {/* No max height of its own: DialogContent's dvh-based one keeps the
            footer above Safari's toolbar on a phone, where a vh one does not. */}
        <DialogContent
          className={
            receiptDoc && showReceipt
              ? 'flex max-w-[min(72rem,calc(100vw-var(--agent-sheet-w,0px)))] flex-col overflow-y-hidden'
              : 'sm:max-w-xl'
          }
        >
          <DialogHeader className="shrink-0">
            {/* Convention 7: how the claim is booked lives behind the "?". */}
            <div className="flex items-center gap-2">
              <DialogTitle>
                {t('new_claim')}
                <span className="ml-3 text-sm font-normal text-muted-foreground">
                  {step === 1 ? t('step_details') : t('step_booking')}
                </span>
              </DialogTitle>
              <HelpPopover className="shrink-0">{t('new_claim_help', { account: liabilityAccount })}</HelpPopover>
            </div>
            {step === 2 && bookingMode === 'book' ? (
              <DialogDescription>{t('step_booking_help')}</DialogDescription>
            ) : (
              <DialogDescription className="sr-only">{t('new_claim_help', { account: liabilityAccount })}</DialogDescription>
            )}
          </DialogHeader>

          {receiptDoc && (
            <div className="flex shrink-0 justify-end">
              <Button type="button" variant="ghost" onClick={() => setShowReceipt((v) => !v)}>
                <DocumentTextIcon className="h-4 w-4" />
                {showReceipt ? t('hide_receipt') : t('show_receipt')}
              </Button>
            </div>
          )}

          <div
            className={
              receiptDoc && showReceipt
                ? 'grid min-h-0 flex-1 grid-cols-1 gap-6 overflow-y-auto lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]'
                : undefined
            }
          >
            {receiptDoc && showReceipt && (
              <div className="flex h-[40vh] flex-col lg:sticky lg:top-0 lg:h-[58vh] lg:self-start">
                <DocumentViewerPane
                  documentId={receiptDoc.id}
                  fileName={receiptDoc.fileName}
                  className="min-h-0 flex-1"
                />
              </div>
            )}
            <div className="min-w-0">
          {step === 1 ? (
            <div className="space-y-4">
              {/* Receipt drop zone with AI extraction */}
              <div className="space-y-2">
                <Label>{t('form_receipt_upload')}</Label>
                {upload.phase === 'idle' && inboxPick ? (
                  // A receipt picked from the inbox: one line, like an upload.
                  <div className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm bg-control shadow-raised">
                    <DocumentTextIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate" data-ph-mask="">
                      {inboxPick.label}
                    </span>
                    <span className="text-xs text-muted-foreground">{t('form_receipt')}</span>
                    <button
                      type="button"
                      aria-label={t('form_receipt_none')}
                      onClick={() => setInboxPick(null)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <XMarkIcon className="h-4 w-4" />
                    </button>
                  </div>
                ) : upload.phase === 'idle' || upload.phase === 'error' ? (
                  <>
                    {/* The zone opens the file chooser on a click anywhere
                        but the inbox link, which is its own button inside. */}
                    <div
                      onClick={(e) => {
                        if (e.target === e.currentTarget) fileInputRef.current?.click()
                      }}
                      onDragOver={(e) => {
                        e.preventDefault()
                        setDragOver(true)
                      }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault()
                        setDragOver(false)
                        onFileChosen(e.dataTransfer.files)
                      }}
                      className={`flex w-full cursor-pointer flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-lg border border-dashed px-4 py-6 text-sm text-muted-foreground transition-colors duration-150 hover:border-foreground/40 ${
                        dragOver ? 'border-foreground/60 text-foreground' : 'border-border'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="inline-flex items-center gap-2 transition-colors duration-150 hover:text-foreground"
                      >
                        <ArrowUpTrayIcon className="h-4 w-4" />
                        {t('dropzone_hint')}
                        {receiptRoute === 'inbox' && (
                          <span className="inline-flex items-center gap-1 text-xs">
                            <SparklesIcon className="h-3 w-3" />
                            {t('dropzone_ai_hint')}
                          </span>
                        )}
                      </button>
                      {inboxOptions.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowInboxPicker(true)}
                          className="underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground"
                        >
                          {t('dropzone_pick_from_inbox')}
                        </button>
                      )}
                    </div>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={INBOX_UPLOAD_ACCEPT}
                      className="hidden"
                      onChange={(e) => onFileChosen(e.target.files)}
                    />
                    {upload.phase === 'error' && (
                      <p className="text-xs text-destructive">{upload.message}</p>
                    )}
                  </>
                ) : (
                  <div className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm bg-control shadow-raised">
                    {upload.phase === 'done' && receiptRoute !== 'inbox' ? (
                      <DocumentTextIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                    ) : upload.phase === 'done' ? (
                      <SparklesIcon className="h-4 w-4 shrink-0" />
                    ) : (
                      <SpinnerIcon className="h-4 w-4 shrink-0 animate-spin" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{upload.fileName}</span>
                    <span className="text-xs text-muted-foreground">
                      {upload.phase === 'uploading' && t('upload_uploading')}
                      {upload.phase === 'extracting' && t('upload_extracting')}
                      {upload.phase === 'done' &&
                        (upload.extracted
                          ? t('upload_extracted')
                          : receiptRoute === 'inbox'
                            ? t('upload_no_extraction')
                            : t('upload_uploaded'))}
                    </span>
                    <button
                      type="button"
                      aria-label={t('upload_remove')}
                      onClick={() => {
                        pollAbort.current.cancelled = true
                        setUpload({ phase: 'idle' })
                      }}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <XMarkIcon className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="ec_description">{t('form_description')}</Label>
                <Input
                  id="ec_description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t('form_description_placeholder')}
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="ec_date">{t('form_date')}</Label>
                  <Input
                    id="ec_date"
                    type="date"
                    value={expenseDate}
                    onChange={(e) => setExpenseDate(e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ec_claimant">{t('form_claimant')}</Label>
                  <Select value={claimant} onValueChange={setClaimant}>
                    <SelectTrigger id="ec_claimant">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={OWNER_VALUE}>{ownerOptionLabel}</SelectItem>
                      {employees.map((e) => (
                        <SelectItem key={e.id} value={e.id}>
                          {e.first_name} {e.last_name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {claimant === OWNER_VALUE && (
                <div className="space-y-2">
                  <Label htmlFor="ec_owner_name">{t('form_owner_name')}</Label>
                  <Input
                    id="ec_owner_name"
                    value={ownerName}
                    onChange={(e) => setOwnerName(e.target.value)}
                    placeholder={ownerFallback}
                  />
                </div>
              )}

              <ClaimantLiabilityField
                liability={liability}
                personName={claimantDisplay}
                id="ec_liability"
                className="space-y-2"
              />

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="space-y-2">
                  <Label htmlFor="ec_amount">{t('form_amount')}</Label>
                  <Input
                    id="ec_amount"
                    type="number"
                    step="0.01"
                    min="0"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ec_vat">{t('form_vat')}</Label>
                  <Input
                    id="ec_vat"
                    type="number"
                    step="0.01"
                    min="0"
                    value={vatAmount}
                    onChange={(e) => setVatAmount(e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ec_currency">{t('form_currency')}</Label>
                  <Select value={currency} onValueChange={setCurrency}>
                    <SelectTrigger id="ec_currency">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CURRENCIES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {currency !== 'SEK' && (
                <p className="text-xs text-muted-foreground">{t('form_fx_hint')}</p>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {/* Reached by Nästa without a receipt: say it once, here. The
                  claim may still be registered; the BFL reason is behind
                  the "?". */}
              {receiptMissing && (
                <AttnLine
                  trailing={
                    <HelpPopover className="ml-2 align-[-3px]">{t('form_receipt_warning')}</HelpPopover>
                  }
                >
                  {t('form_receipt_missing')}
                </AttnLine>
              )}
              {/* Step 2: VAT mode + templates + an editable verifikat grid.
                  The liability row is locked: the payout flow reimburses
                  exactly the claim gross from that account. */}
              {bookingMode === 'choose' ? (
                <div className="space-y-3">
                  <Input
                    placeholder={t('template_search_placeholder')}
                    value={templateSearch}
                    onChange={(e) => setTemplateSearch(e.target.value)}
                  />
                  <button
                    type="button"
                    className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-secondary/35 bg-control shadow-raised"
                    onClick={chooseManual}
                  >
                    <PencilSquareIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="flex-1">
                      <span className="block text-sm font-medium">{t('book_manually')}</span>
                      <span className="block text-xs text-muted-foreground">{t('book_manually_help')}</span>
                    </span>
                    <ChevronRightIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </button>
                  <div className="max-h-[340px] space-y-3 overflow-y-auto">
                    {!templateSearch.trim() && (templateSections.recommended.length > 0 || aiPending) && (
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 px-3 pt-1 text-xs font-medium text-muted-foreground">
                          {t('templates_recommended')}
                          {templateSections.recommendedSource === 'ai' && !aiPending && (
                            <span className="flex items-center gap-1">
                              <SparklesIcon className="h-3 w-3" aria-hidden="true" />
                              {t('templates_ai_badge')}
                            </span>
                          )}
                          {aiPending && <SpinnerIcon className="h-3 w-3 animate-spin" aria-hidden="true" />}
                        </div>
                        {aiPending && templateSections.recommended.length === 0 ? (
                          <p className="px-3 py-2.5 text-sm text-muted-foreground">{t('templates_ai_loading')}</p>
                        ) : (
                          templateSections.recommended.map((tpl) => (
                            <button
                              key={tpl.id}
                              type="button"
                              className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-secondary/35"
                              onClick={() => chooseTemplate(tpl)}
                            >
                              <span className="flex-1">
                                <span className="block text-sm font-medium">{tpl.name}</span>
                                {tpl.description && (
                                  <span className="block text-xs leading-snug text-muted-foreground">{tpl.description}</span>
                                )}
                              </span>
                              <ChevronRightIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            </button>
                          ))
                        )}
                      </div>
                    )}
                    {([
                      ['templates_recent', templateSections.recent],
                      ['templates_all', templateSections.all],
                    ] as const).map(([labelKey, list]) =>
                      list.length === 0 ? null : (
                        <div key={labelKey} className="space-y-1">
                          {(templateSections.recommended.length > 0 || templateSections.recent.length > 0 || aiPending) && (
                            <p className="px-3 pt-1 text-xs font-medium text-muted-foreground">
                              {t(labelKey)}
                            </p>
                          )}
                          {list.map((tpl) => (
                            <button
                              key={tpl.id}
                              type="button"
                              className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-secondary/35"
                              onClick={() => chooseTemplate(tpl)}
                            >
                              <span className="flex-1">
                                <span className="block text-sm font-medium">{tpl.name}</span>
                                {tpl.description && (
                                  <span className="block text-xs leading-snug text-muted-foreground">{tpl.description}</span>
                                )}
                              </span>
                              <ChevronRightIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            </button>
                          ))}
                        </div>
                      ),
                    )}
                    {!aiPending &&
                      templateSections.recommended.length === 0 &&
                      templateSections.recent.length === 0 &&
                      templateSections.all.length === 0 && (
                        <p className="px-3 py-4 text-sm text-muted-foreground">{t('no_templates_found')}</p>
                      )}
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-lg bg-secondary/40 px-3 py-2.5 text-left"
                    onClick={() => setBookingMode('choose')}
                  >
                    <ChevronLeftIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="flex-1">
                      <span className="block text-sm font-medium">
                        {appliedTemplate ? appliedTemplate.name : t('book_manually')}
                      </span>
                      {appliedTemplate?.description && (
                        <span className="block text-xs leading-snug text-muted-foreground">
                          {appliedTemplate.description}
                        </span>
                      )}
                    </span>
                  </button>
                  {bookingRows === null && (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="space-y-2">
                        <Label>{t('form_seller_country')}</Label>
                        {/* Two-step (Bokio-style): Sverige/utomlands here; the
                            EU vs non-EU split only matters for reverse charge
                            (ruta 21 vs 22) and is asked when RC is opted in. */}
                        <Select
                          value={sellerCountry === 'se' ? 'se' : 'abroad'}
                          onValueChange={(v) => applyCountry(v === 'se' ? 'se' : 'abroad')}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="se">{t('seller_country_se')}</SelectItem>
                            <SelectItem value="abroad">{t('seller_country_abroad')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {receiptSplit
                        ? receiptSplit.rates.map((row) => {
                            // A cost account per moms sats of the receipt, the
                            // template's or the chosen account until one is
                            // picked, beside the amount it books.
                            const account = row.account
                            return (
                              <div key={rateKey(row.vat_rate)} className="space-y-2">
                                {/* The receipt's own amount: masked in session replay. */}
                                <Label htmlFor={`ec_rate_account_${rateKey(row.vat_rate)}`} data-ph-mask="">
                                  {t('form_expense_account_rate', {
                                    rate: Math.round(row.vat_rate * 100),
                                    amount: `${formatAmount(row.amount)} ${currency}`,
                                  })}
                                </Label>
                                <AccountCombobox
                                  id={`ec_rate_account_${rateKey(row.vat_rate)}`}
                                  value={account}
                                  accounts={accounts}
                                  selectedName={accountName(account)}
                                  onChange={(v) => pickRateAccount(row.vat_rate, v)}
                                />
                              </div>
                            )
                          })
                        : !appliedTemplate && (
                            <div className="space-y-2">
                              <Label>{t('form_expense_account')}</Label>
                              <AccountCombobox
                                value={expenseAccount}
                                accounts={accounts}
                                selectedName={accountName(expenseAccount)}
                                onChange={(v) => {
                                  setExpenseAccount(v)
                                  setBookingRows(null)
                                }}
                              />
                            </div>
                          )}
                    </div>
                  )}
                  {bookingRows === null && receiptSplit && (
                    <p className="text-xs text-muted-foreground">{t('receipt_rates_hint')}</p>
                  )}
                  {bookingRows === null && sellerCountry !== 'se' && (
                    <div className="space-y-2">
                      <label className="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={reverseCharge}
                          onCheckedChange={(v) => {
                            setReverseCharge(v === true)
                            setBookingRows(null)
                          }}
                        />
                        {t('rc_toggle')}
                      </label>
                      {reverseCharge && (
                        <div className="max-w-xs space-y-2">
                          <Label>{t('rc_region_label')}</Label>
                          <Select
                            value={sellerCountry === 'abroad' ? undefined : sellerCountry}
                            onValueChange={(v) => {
                              setSellerCountry(v as SellerCountry)
                              setBookingRows(null)
                            }}
                          >
                            <SelectTrigger>
                              <SelectValue placeholder={t('rc_region_placeholder')} />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="eu">{t('seller_country_eu')}</SelectItem>
                              <SelectItem value="noneu">{t('seller_country_noneu')}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      )}
                      <p className="text-xs text-muted-foreground">
                        {!reverseCharge
                          ? t('seller_country_gross_hint')
                          : sellerCountry === 'eu'
                            ? t('seller_country_eu_hint')
                            : sellerCountry === 'noneu'
                              ? t('seller_country_noneu_hint')
                              : t('rc_region_required')}
                      </p>
                    </div>
                  )}
                  {/* Kostnadsställe/projekt for the claim: tags the cost rows,
                      never the VAT or liability legs. */}
                  {dimensionsEnabled && (
                    <div className="max-w-md">
                      <LineDimensionFields dimensions={claimDims} onChange={setClaimDimension} />
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setShowSaveTemplate(true)}
                      disabled={templateSeedLines.length < 2}
                    >
                      {t('save_as_template')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => setShowRowEditor((v) => !v)}
                    >
                      {showRowEditor ? t('hide_row_editor') : t('edit_rows')}
                    </Button>
                  </div>
              <div className="overflow-x-auto">
              <table className="w-full min-w-[420px] border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={TH_CLASS}>{t('preview_account')}</th>
                    <th className={`${TH_CLASS} w-[110px] text-right`}>{t('preview_debit')}</th>
                    <th className={`${TH_CLASS} w-[110px] text-right`}>{t('preview_credit')}</th>
                    <th className={`${TH_CLASS} w-[36px]`} aria-hidden="true"></th>
                  </tr>
                </thead>
                <tbody>
                  {editorRows.map((row) =>
                    showRowEditor ? (
                      <tr key={row.key}>
                        <td className={`${TD_CLASS} pr-2`}>
                          <AccountCombobox
                            value={row.account}
                            accounts={accounts}
                            selectedName={accountName(row.account)}
                            onChange={(v) => editRow(row.key, { account: v })}
                          />
                        </td>
                        <td className={`${TD_CLASS} text-right`}>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            className="text-right tabular-nums"
                            value={row.debit}
                            onChange={(e) => editRow(row.key, { debit: e.target.value, credit: '' })}
                          />
                        </td>
                        <td className={`${TD_CLASS} text-right`}>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            className="text-right tabular-nums"
                            value={row.credit}
                            onChange={(e) => editRow(row.key, { credit: e.target.value, debit: '' })}
                          />
                        </td>
                        <td className={TD_CLASS}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-label={t('remove_row')}
                            onClick={() => removeRow(row.key)}
                          >
                            <XMarkIcon className="h-4 w-4" />
                          </Button>
                        </td>
                      </tr>
                    ) : (
                      <tr key={row.key}>
                        <td className={TD_CLASS}>
                          {row.account}{' '}
                          <span className="text-muted-foreground">{accountName(row.account)}</span>
                        </td>
                        <td className={`${TD_CLASS} text-right tabular-nums`}>
                          {row.debit && `${row.debit} ${currency}`}
                        </td>
                        <td className={`${TD_CLASS} text-right tabular-nums`}>
                          {row.credit && `${row.credit} ${currency}`}
                        </td>
                        <td className={TD_CLASS} />
                      </tr>
                    ),
                  )}
                  <tr>
                    <td className={TD_CLASS}>
                      <LockClosedIcon
                        className="mr-1.5 inline h-3.5 w-3.5 align-[-2px] text-muted-foreground"
                        aria-hidden="true"
                      />
                      {liabilityAccount}{' '}
                      <span className="text-muted-foreground">{accountName(liabilityAccount)}</span>
                    </td>
                    <td className={`${TD_CLASS} text-right`} />
                    <td className={`${TD_CLASS} text-right tabular-nums`}>
                      {formatAmount(parsedAmount)} {currency}
                    </td>
                    <td className={TD_CLASS} />
                  </tr>
                  <tr>
                    <td className={`${TD_CLASS} font-medium`}>
                      {showRowEditor && (
                        <Button type="button" variant="ghost" className="-ml-2" onClick={addRow}>
                          <PlusIcon className="h-4 w-4" />
                          {t('add_row')}
                        </Button>
                      )}
                    </td>
                    <td className={`${TD_CLASS} text-right font-medium tabular-nums`}>
                      {formatAmount(totalDebit)}
                    </td>
                    <td className={`${TD_CLASS} text-right font-medium tabular-nums`}>
                      {formatAmount(totalCredit)}
                    </td>
                    <td className={TD_CLASS}>
                      {/* A balanced verifikat is the normal state: only the
                          exception gets a chip (convention 5). */}
                      {!(bookingBalanced && bookingRowsValid) && (
                        <Badge variant="outline" className="font-normal text-attn">
                          {t('unbalanced')}
                        </Badge>
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>
              </div>
              <FriskvardAllowanceNote
                employeeId={claimant === OWNER_VALUE ? null : claimant}
                employeeName={claimantDisplay}
                expenseAccount={claimExpenseAccount(editorRows, expenseAccount)}
                expenseDate={expenseDate}
                amountSek={isLedgerCurrency(currency) ? parsedAmount : null}
              />
              <p className="text-xs text-muted-foreground">
                {t('preview_summary', {
                  name: claimantDisplay,
                  date: formatDate(expenseDate),
                })}
                {currency !== 'SEK' && <> {t('preview_fx_note')}</>}
              </p>
                </div>
              )}
            </div>
          )}
            </div>
          </div>

          <DialogFooter className="shrink-0">
            <Button type="button" variant="ghost" onClick={resetCreate} disabled={submitting}>
              {t('form_cancel')}
            </Button>
            {step === 2 && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  if (bookingMode === 'book') setBookingMode('choose')
                  else setStep(1)
                }}
                disabled={submitting}
              >
                {t('form_back')}
              </Button>
            )}
            {step === 1 ? (
              <Button
                type="button"
                onClick={() => setStep(2)}
                disabled={!stepOneValid || upload.phase === 'uploading'}
              >
                {t('form_next')}
              </Button>
            ) : bookingMode !== 'book' ? null : (
              // While a template is being chosen, the choice is the way on.
              <Button
                type="button"
                onClick={handleCreate}
                loading={submitting}
                disabled={
                  upload.phase === 'uploading' ||
                  regionUnanswered ||
                  !bookingBalanced ||
                  !bookingRowsValid
                }
              >
                {t('form_register')}
              </Button>
            )}
          </DialogFooter>

          <InboxDocumentPicker
            open={showInboxPicker}
            onClose={() => setShowInboxPicker(false)}
            onSelect={(doc: AvailableInboxDoc) => {
              setShowInboxPicker(false)
              void pickInboxItem(doc.inbox_item_id, {
                id: doc.inbox_item_id,
                document_id: doc.document_id,
                label: [doc.supplier_name, doc.amount].filter(Boolean).join(' · ') || doc.file_name,
                extracted: null,
              })
            }}
          />

          {showSaveTemplate && (
            <Dialog open onOpenChange={(open) => !open && setShowSaveTemplate(false)}>
              <DialogContent size="form">
                <DialogHeader>
                  <DialogTitle>{t('save_as_template')}</DialogTitle>
                </DialogHeader>
                <TemplateForm
                  mode="create"
                  entityLabels={{
                    all: tTpl('entity_all'),
                    enskild_firma: tTpl('entity_enskild_firma'),
                    aktiebolag: tTpl('entity_aktiebolag'),
                  }}
                  initialTemplate={{
                    id: '',
                    company_id: null,
                    team_id: null,
                    created_by: null,
                    name: description.trim(),
                    description: '',
                    category: 'other',
                    entity_type: 'all',
                    lines: templateSeedLines,
                    is_system: false,
                    is_active: true,
                    created_at: '',
                    updated_at: '',
                  } satisfies BookingTemplateLibrary}
                  onSaved={() => setShowSaveTemplate(false)}
                />
              </DialogContent>
            </Dialog>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <Dialog open={!!deleting} onOpenChange={(open) => !open && !submitting && setDeleting(null)}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('delete_title')}</DialogTitle>
            <DialogDescription>
              {deleting &&
                t(
                  deleting.without_debt
                    ? deleting.journal_entry_id
                      ? 'delete_help_reversed'
                      : 'delete_help_no_entry'
                    : deleting.paid_by_own_entry_id
                      ? 'delete_help_paid_by_own_entry'
                      : 'delete_help',
                  {
                    description: deleting.description,
                    total: formatCurrency(deleting.amount_sek),
                  },
                )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setDeleting(null)}
              disabled={submitting}
            >
              {t('form_cancel')}
            </Button>
            <Button type="button" variant="destructive" onClick={handleDelete} loading={submitting}>
              {t(deleting?.without_debt ? 'row_delete' : 'delete_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Neka: the attest of a claim, with the comment the registrant reads */}
      <Dialog
        open={!!rejecting}
        onOpenChange={(open) => {
          if (!open && !submitting) {
            setRejecting(null)
            setRejectComment('')
          }
        }}
      >
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('attest_reject_title')}</DialogTitle>
            {/* data-ph-mask: the claim's description is user data. */}
            <DialogDescription data-ph-mask="">
              {rejecting &&
                t('attest_reject_help', {
                  description: rejecting.description,
                  total: formatCurrency(rejecting.amount_sek),
                })}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="ec_reject_comment">{t('attest_reject_comment')}</Label>
            <Textarea
              id="ec_reject_comment"
              value={rejectComment}
              maxLength={ATTEST_COMMENT_MAX}
              onChange={(e) => setRejectComment(e.target.value)}
              rows={3}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setRejecting(null)
                setRejectComment('')
              }}
              disabled={submitting}
            >
              {t('form_cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => rejecting && handleAttest(rejecting, 'rejected', rejectComment)}
              loading={submitting}
            >
              {t('attest_reject_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Släpp: an executed bank payment lets its claims go */}
      <Dialog open={!!releasing} onOpenChange={(open) => !open && !submitting && setReleasing(null)}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('release_title')}</DialogTitle>
            <DialogDescription>
              {releasing?.bank_payment &&
                t('release_help', {
                  count: releasing.bank_payment.claim_ids?.length || 1,
                  name: releasing.claimant_name,
                  date: formatDate(releasing.bank_payment.requested_execution_date),
                })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setReleasing(null)} disabled={submitting}>
              {t('form_cancel')}
            </Button>
            <Button type="button" variant="destructive" onClick={handleRelease} loading={submitting}>
              {t('release_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Payout dialog */}
      <Dialog open={paying} onOpenChange={(open) => !open && !submitting && setPaying(false)}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('payout_title')}</DialogTitle>
            <DialogDescription>
              {t('payout_help', {
                count: selectedClaims.length,
                name: selectedClaims[0]?.claimant_name ?? '',
                total: formatCurrency(selectedTotal),
              })}
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="po_date">{t('payout_date')}</Label>
              <Input
                id="po_date"
                type="date"
                value={payoutDate}
                onChange={(e) => setPayoutDate(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="po_account">{t('payout_account')}</Label>
              <Select value={cashAccount} onValueChange={setCashAccount}>
                <SelectTrigger id="po_account">
                  <SelectValue placeholder={t('payout_account_placeholder')} />
                </SelectTrigger>
                <SelectContent>
                  {cashAccounts.map((a) => (
                    <SelectItem key={a.account_number} value={a.account_number}>
                      {a.account_number} · {a.account_name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setPaying(false)}
              disabled={submitting}
            >
              {t('form_cancel')}
            </Button>
            <Button type="button" onClick={() => void handlePayout()} disabled={!cashAccount} loading={submitting}>
              {t('payout_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* A verifikat already seems to book the payout: link the claims to it, or book anyway. */}
      {payoutDuplicate && (
        <DuplicateBookingDialog
          candidate={payoutDuplicate}
          processing={submitting}
          onCancel={() => {
            setPayoutDuplicate(null)
            // A link without an answer may have paid the claims: the list says which.
            void load()
            loadPayouts()
          }}
          onBookAnyway={() => void handlePayout(payoutDuplicate)}
          claims={{
            kind: 'expense',
            ids: selectedClaims.map((c) => c.id),
            onLinked: (voucher) => {
              toast({ title: t('link_voucher_done', { count: selectedClaims.length, voucher }) })
              setPayoutDuplicate(null)
              setPaying(false)
              setSelected(new Set())
              void load()
              loadPayouts()
            },
          }}
        />
      )}

      {/* Betala via banken: one bank payment of the picked claims, approved
          and signed under Betalningar. Mounted only while open, so each
          opening gets its own idempotency key. */}
      {payingViaBank && selectionPaysViaBank && (
        <PayExpensesViaBankDialog
          open={payingViaBank}
          onOpenChange={setPayingViaBank}
          onCreated={() => {
            setSelected(new Set())
            void load()
          }}
          claimIds={selectedClaims.map((c) => c.id)}
          claimantName={selectedClaims[0]?.claimant_name ?? ''}
          total={selectedTotal}
        />
      )}

      {linkingClaims && (
        <LinkExpensePayoutDialog
          claimIds={linkingClaims.map((c) => c.id)}
          claimantName={linkingClaims[0].claimant_name}
          total={sumOre(linkingClaims.map((c) => c.amount_sek))}
          debits={expensePayoutDebits(linkingClaims)}
          onClose={() => setLinkingClaims(null)}
          onLinked={async () => {
            await load()
            loadPayouts()
          }}
        />
      )}
      {unlinking && (
        <UnlinkExpensePayoutDialog
          payout={unlinking}
          onClose={() => setUnlinking(null)}
          onUnlinked={async () => {
            await load()
            loadPayouts()
          }}
        />
      )}
    </div>
  )
}
