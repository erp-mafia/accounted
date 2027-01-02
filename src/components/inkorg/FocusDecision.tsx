'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { ChevronDownIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { AttnLine } from '@/components/ui/attn-line'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { RowFailure } from '@/components/ui/row-failure'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { PaymentStateChips } from '@/components/supplier-invoices/PaymentStateLabel'
import { useSupplierInvoicePaymentFacts } from '@/components/supplier-invoices/use-payment-facts'
import { supplierInvoicePaymentState } from '@/lib/supplier-invoices/payment-state'
import TransactionMatchPicker from '@/components/inbox/TransactionMatchPicker'
import RegisterExpenseDialog, { type ExpensePayer } from '@/components/extensions/general/RegisterExpenseDialog'
import { InboxCreditNotePanel } from '@/components/extensions/general/InboxCreditNotePanel'
import { BrandMark } from '@/components/parties/BrandMark'
import { getResponseErrorMessage } from '@/lib/errors/get-error-message'
import { notifySessionExpired } from '@/lib/auth/session-timeout-shared'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { luhnValidate } from '@/lib/bankgiro/luhn'
import { SKATTEKONTO_BANKGIRO } from '@/lib/skatteverket/skattekonto-ocr'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { newEditorHref } from '@/lib/invoices/editor/new-editor-params'
import { cn, formatCurrency } from '@/lib/utils'
import { shortDate } from '@/lib/inkorg/dates'
import { removalPutsBack, type DecisionAction, type DecisionEvidence, type FocusDecision as Decision } from '@/lib/inkorg/decision'
import type { CardPaymentCandidate } from '@/lib/inkorg/card-payment'
import type { BankMatchNoMatchReason } from '@/lib/documents/inbox-bank-match'
import { itemHeadline, type InkorgItem } from '@/lib/inkorg/items'
import { ownerPaidLines, templateCostAccount, type CounterpartyTemplateMatch } from '@/lib/inkorg/owner-paid'
import type { OwnSale } from '@/lib/inkorg/own-sale'
import type { InkorgPaymentAccount } from '@/lib/inkorg/payment-accounts'
import type { PackageId } from '@/lib/modules/packages'
import type { InvoiceExtractionResult } from '@/types'
import type { DocumentMeta } from './FocusDocumentPreview'
import type { PayInBankTarget } from './PayInBankDialog'
import { PayFromDocumentDialog } from './PayFromDocumentDialog'
import { followCompanion } from './follow-companion'
import { registersWithoutBooking } from './one-click-words'
import { planEditorLines, planVatCode } from './plan-vat-code'
import { creditSetoffHref } from '@/lib/invoices/supplier-credit-setoff/href'
import { AccrualPeriodLine } from './AccrualPeriodLine'
import type { BookingPlan, OneClickAnswers, OneClickBooking } from './use-booking-plan'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'

// The large forms load after the page. Each is mounted closed with the answer that opens it, so its code is
// here before the click; one mounted by the click itself shows 0.3 s late the first time (React's fallback throttle).
const NewSupplierInvoiceDialog = dynamic(() => import('@/components/supplier-invoices/NewSupplierInvoiceDialog'), { ssr: false })
const EditKonteringDialog = dynamic(() => import('@/components/extensions/general/EditKonteringDialog'), { ssr: false })
const BookDirectlyDialog = dynamic(() => import('@/components/extensions/general/BookDirectlyDialog'), { ssr: false })

const ITEM_URL = (id: string) => `/api/extensions/ext/invoice-inbox/items/${id}`

/** Where a package is switched on: Inställningar, Anpassa, opened at the package the answer needs. */
const ANPASSA_PACKAGE: Record<'turn_on_supplier_invoices' | 'turn_on_expenses', PackageId> = {
  turn_on_supplier_invoices: 'supplier-invoices-and-payments',
  turn_on_expenses: 'expenses',
}

/**
 * The answers one click can give, and the plan forms each books: a paid
 * purchase as one verifikat (or, paid later, registered and settled), an
 * item linked to its row, and an unpaid invoice registered.
 */
const ONE_CLICK_FORMS: Partial<Record<DecisionAction, ReadonlyArray<NonNullable<BookingPlan['plan']['form']>>>> = {
  register_and_settle: ['direct', 'register_and_settle'],
  accept_bank_match: ['direct'],
  book: ['direct'],
  register_invoice: ['register'],
}

/**
 * Evidence that already says where the payment is, or that none is found: the
 * bank check's reason for proposing nothing would contradict it.
 */
const BANK_CHECK_SILENT: ReadonlySet<DecisionEvidence['kind']> = new Set(['bank_match', 'payment_booked', 'payment_candidates', 'company_card', 'same_purchase', 'nothing_to_book', 'on_entry'])

/** What POST /items/:id/suggest-booking answers, as far as the focus view reads it. */
export interface SuggestedBooking {
  source: string
  lines: { account_number: string; debit_amount: number; credit_amount: number; description: string; dimensions?: Record<string, string> }[]
  fallback_lines?: { account_number: string; debit_amount: number; credit_amount: number; description: string }[]
  entry_date?: string
  transaction?: { amount_sek: number; date: string } | null
}

/**
 * An action finished. `leaves`: the item is done here and leaves the queue
 * (the next opens by itself). `payInBank`: the invoice was registered to be
 * paid in the bank; the page shows what to type there, over the next item.
 * `dropped`: it left as not an underlag, nothing booked (a receipt that came
 * with it has no booking to follow). `putBack`: that removal can be undone
 * from Senast borttagna (removalPutsBack), so the toast offers Ångra.
 * `filed`: that removal kept a Skatteverket letter in the archive (file_letter),
 * and the toast says so.
 */
export type DecisionDone = (outcome: {
  leaves: boolean
  payInBank?: PayInBankTarget
  dropped?: boolean
  putBack?: boolean
  filed?: boolean
}) => Promise<void>

/**
 * The cost account the company booked this supplier on before (its
 * counterparty template), read while "Privat, med mina egna pengar" is on
 * offer, so the verifikat opens with it. Best effort: no answer leaves the
 * cost line for the person to pick.
 */
function useSupplierCostAccount(supplierName: string | null, wanted: boolean): string | null {
  const key = wanted && supplierName ? supplierName : null
  const [answer, setAnswer] = useState<{ key: string; account: string | null } | null>(null)

  useEffect(() => {
    if (!key) return
    const controller = new AbortController()
    fetch(`/api/settings/counterparty-templates?counterparty=${encodeURIComponent(key)}`, { signal: controller.signal })
      .then(async (res) => {
        const match = res.ok ? ((await res.json()) as { data?: CounterpartyTemplateMatch | null }).data : null
        setAnswer({ key, account: templateCostAccount(match) })
      })
      .catch(() => {
        if (!controller.signal.aborted) setAnswer({ key, account: null })
      })
    return () => controller.abort()
  }, [key])

  return key && answer?.key === key ? answer.account : null
}

/**
 * The one question, its evidence and at most three answers, each on the
 * action the Underlag workspace already runs: the same dialogs and the same
 * endpoints. The first two answers sit side by side; the third is a quiet
 * text button under them. Ångra follows a match and its release, the two an
 * endpoint truly undoes; everything that posts confirms in its own dialog
 * first, and dropping an item confirms because nothing can bring it back.
 *
 * The answers that follow the company's switched-off packages: paying from
 * the document and waiting for the payment write nothing and go back to the
 * list; the owner's own money books through book-direct (a receipts door,
 * never gated) with the payment on the owner's account; switching a package
 * on is a link to Anpassa, with one line saying why it is needed.
 */
export function FocusDecision({
  item,
  decision,
  suggestion,
  documentMeta,
  bookingLine,
  onDone,
  ownerAccount = null,
  matchedSupplierId = null,
  onBack,
  bookingPlan = null,
  planPending = false,
  answers = {},
  onBook,
  openEditor = null,
  canWrite = true,
  noMatchReason = null,
  paymentAccounts = [],
  onOtherPurchase,
}: {
  item: InkorgItem
  decision: Decision
  suggestion: SuggestedBooking | null
  documentMeta: DocumentMeta | null
  /**
   * "Bokförs på ...": where it will be booked, between the evidence and the answers. Given the
   * way to the form the accounts are chosen in ("Ändra kontering"), where this decision has one.
   */
  bookingLine?: (chooseAccount: (() => void) | undefined) => ReactNode
  onDone: DecisionDone
  /** The account a cost paid with the owner's own money is booked against (enskild firma: 2018). */
  ownerAccount?: string | null
  /** The supplier card the reading matched, for the pay-from-document panel's payee check. */
  matchedSupplierId?: string | null
  /** Back to the list with the item untouched. */
  onBack?: () => void
  /** What one click books (GET /api/inkorg/items/:id/booking-plan), or what it asks first. */
  bookingPlan?: BookingPlan | null
  /** The plan is being read: the editors that take its omvänd moms with them wait for it. */
  planPending?: boolean
  /** What the person answered on the page, sent with the booking. */
  answers?: OneClickAnswers
  /**
   * One click: hands the booking to the page, which holds it a moment (Ångra) and sends it.
   * registersOnly: it registers a supplier invoice the company books in its own Bokför step.
   */
  onBook?: (booking: OneClickBooking, registersOnly: boolean) => void
  /** Bumped when a one-click booking was refused for its date: the editor opens, prefilled. */
  openEditor?: number | null
  /** False for a read-only member: every answer is locked. */
  canWrite?: boolean
  /** Why the bank check found no payment, while that still holds (bank_match_no_match_reason). */
  noMatchReason?: BankMatchNoMatchReason | null
  /** The company's cards and other accounts no bank feed brings rows in for (lib/inkorg/payment-accounts.ts). */
  paymentAccounts?: readonly InkorgPaymentAccount[]
  /** "Det är ett annat köp" (other_purchase): the item asks its usual question instead. */
  onOtherPurchase: () => void
}) {
  const t = useTranslations('inkorg')
  const tWork = useTranslations('inbox_workspace')
  const tCommon = useTranslations('common')
  const lockedTitle = canWrite ? undefined : tCommon('viewer_disabled_tooltip')
  const { toast } = useToast()
  const locale = useLocale()
  const router = useRouter()
  // Looks paid by a bank row, open or booked: picking another row is "another payment".
  const paidLooking = decision.question === 'already_paid' || decision.question === 'payment_booked'
  // Registered as a supplier invoice: whether that invoice is paid, as its own page says it.
  const registeredInvoiceId = decision.question === 'supplier_invoice_done' ? item.created_supplier_invoice_id : null
  const registeredFacts = useSupplierInvoicePaymentFacts(registeredInvoiceId ? [{ id: registeredInvoiceId }] : [])[registeredInvoiceId ?? '']
  const { dialogProps, confirm } = useDestructiveConfirm()
  // invoice: register it; settle: register it and settle it against the bank row; pay: register it to pay in the bank;
  // pay_doc: pay from the document, nothing registered; owner: book it as paid with the owner's own money;
  // account: book it as paid from a company card or another account with no bank feed (paidFrom);
  // plan_editor: the one verifikat one click would book, opened in the editor with the plan's lines;
  // sale: the company's own invoice booked against kundfordringar (faktureringsmetoden).
  const [open, setOpen] = useState<null | 'invoice' | 'credit' | 'settle' | 'pay' | 'pay_doc' | 'match' | 'book' | 'owner' | 'account' | 'editor' | 'plan_editor' | 'sale'>(null)
  const [paidFrom, setPaidFrom] = useState<InkorgPaymentAccount | null>(null)
  const plan = bookingPlan?.plan ?? null
  const planLines = planEditorLines(plan)
  // The omvänd moms the purchase carries: the editors lay it on the cost row they open with.
  const purchaseVatCode = planVatCode(plan)
  // The invoice states the months it covers: the supplier invoice editor
  // opens with the periodisering, never the one verifikat (lib/operations/inkorg-one-click.ts).
  const accrualAsked = plan?.ask === 'editor' && plan.reason === 'accrual_period'
  const { settings: companySettings } = useCompanySettings()
  // The legal form picks the sales accounts (getRevenueAccount); unknown, the sale opens with blank rows.
  const entityType = useCompanyOptional()?.company?.entity_type ?? null
  const ownerCostAccount = useSupplierCostAccount(
    item.extracted_data?.supplier?.name?.trim() || null,
    (!!ownerAccount && decision.actions.includes('owner_paid')) || decision.actions.includes('paid_from_account'),
  )
  const [expensePayer, setExpensePayer] = useState<ExpensePayer | null>(null)
  const [busy, setBusy] = useState<DecisionAction | null>(null)
  // A decision that failed says so under the decision's buttons, where it was
  // pressed; Ångra pressed in a toast keeps saying it in a toast. Keyed to the
  // item: the stage keeps this component as the next item comes in.
  const [failedOn, setFailedOn] = useState<{ itemId: string; text: string } | null>(null)
  const setActionFailure = (text: string | null) => setFailedOn(text ? { itemId: item.id, text } : null)
  const actionFailure = failedOn?.itemId === item.id ? failedOn.text : null
  // "Någon av dessa?": the bank row being linked, while its press is on its way.
  const [pickingRow, setPickingRow] = useState<string | null>(null)
  const data = item.extracted_data
  // What "Bokför mot kundfordringar" opens with: the sale on the invoice date (lib/inkorg/own-sale.ts).
  const [ownSale, setOwnSale] = useState<OwnSale | null>(null)

  /**
   * "Bokför mot kundfordringar": the sale's lines are worked out on the click, and
   * their code (the invoice registration's line builder) loads only then, so the
   * Inkorg's first load stays inside its JavaScript budget.
   */
  async function openSale() {
    setActionFailure(null)
    try {
      const { ownSaleBooking } = await import('@/lib/inkorg/own-sale')
      setOwnSale(ownSaleBooking(data ?? null, { vatRegistered: companySettings?.vat_registered, entityType }))
      setOpen('sale')
    } catch {
      setActionFailure(t('action_book_sale_failed'))
    }
  }

  /** "Tankkort (1939)": the account's name and ledger; a nameless one by its kind. */
  function paymentAccountLabel(account: InkorgPaymentAccount): string {
    if (account.name) return t('payment_account_named', { name: account.name, account: account.ledger_account })
    return t(account.kind === 'card' ? 'payment_account_card' : 'payment_account_unnamed', { account: account.ledger_account })
  }

  async function failed(title: string, res: Response) {
    notifySessionExpired(res)
    setActionFailure(`${title}: ${await getResponseErrorMessage(res, undefined, locale === 'en' ? 'en' : 'sv')}`)
  }

  /** The same, for Ångra pressed in a toast: said in a toast, where it was pressed. */
  async function failedInToast(title: string, res: Response) {
    notifySessionExpired(res)
    toast({ title, description: await getResponseErrorMessage(res, undefined, locale === 'en' ? 'en' : 'sv'), variant: 'destructive' })
  }

  async function post(url: string, body?: unknown): Promise<Response> {
    setActionFailure(null)
    return fetch(url, {
      method: 'POST',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
  }

  /** Ångra for a match: release it again. */
  function offerUndoMatch(title: string) {
    toast({
      title,
      action: (
        <ToastAction
          altText={t('undo')}
          onClick={async () => {
            const res = await post(`${ITEM_URL(item.id)}/unmatch-transaction`)
            if (!res.ok) return failedInToast(t('undo_failed'), res)
            toast({ title: t('undone') })
            await onDone({ leaves: false })
          }}
        >
          {t('undo')}
        </ToastAction>
      ),
    })
  }

  /** Ser redan betald ut: link it to the bank row found on arrival, as the picker would. */
  async function acceptBankMatch() {
    if (decision.evidence?.kind !== 'bank_match') return
    const transactionId = decision.evidence.transactionId
    setBusy('accept_bank_match')
    try {
      const res = await post(`${ITEM_URL(item.id)}/match-transaction`, { transaction_id: transactionId })
      if (!res.ok) return failed(t('bank_match_failed'), res)
      await onDone({ leaves: false })
      offerUndoMatch(t('matched'))
    } finally {
      setBusy(null)
    }
  }

  /**
   * Paid and booked already (payment_booked): the document goes onto the
   * verifikat of the bank row that paid it, through the match door, which
   * completes it there. Final, so the fit check runs first and refuses a
   * document that plainly belongs to another purchase.
   */
  async function attachToPayment() {
    if (decision.evidence?.kind !== 'payment_booked') return
    const { transactionId, voucher } = decision.evidence
    setBusy('attach_to_payment')
    try {
      const res = await post(`${ITEM_URL(item.id)}/match-transaction`, { transaction_id: transactionId, check_fit: true })
      if (!res.ok) return failed(t('attach_to_payment_failed'), res)
      toast({ title: voucher ? t('attached_to_payment', { voucher }) : t('attached_to_payment_no_voucher') })
      await onDone({ leaves: true })
    } finally {
      setBusy(null)
    }
  }

  /**
   * The verifikat books this purchase already (purchase_on_entry): the document
   * becomes one of its underlag through the link door, which stamps the item
   * with it. Nothing is booked, and a link to a verifikat stays, so no Ångra.
   */
  async function attachToEntry() {
    if (decision.evidence?.kind !== 'on_entry' || !item.document_id) return
    const { journalEntryId, voucher } = decision.evidence
    setBusy('attach_to_entry')
    try {
      const res = await post(`/api/documents/${item.document_id}/link`, { journal_entry_id: journalEntryId, inbox_item_id: item.id })
      if (!res.ok) return failed(t('attach_to_payment_failed'), res)
      toast({ title: t('attached_to_payment', { voucher }) })
      await onDone({ leaves: true })
    } finally {
      setBusy(null)
    }
  }

  /**
   * "Någon av dessa?" (pick_payment): the row the person pressed, through the
   * door its kind already has. An open row is linked as accept_bank_match
   * links one (Ångra releases it); a booked row gets the document as its
   * underlag as attach_to_payment does, after the fit check, for good.
   */
  async function pickPayment(row: CardPaymentCandidate) {
    setBusy('pick_payment')
    setPickingRow(row.transaction_id)
    try {
      if (row.journal_entry_id) {
        const res = await post(`${ITEM_URL(item.id)}/match-transaction`, { transaction_id: row.transaction_id, check_fit: true })
        if (!res.ok) return failed(t('attach_to_payment_failed'), res)
        toast({ title: row.voucher ? t('attached_to_payment', { voucher: row.voucher }) : t('attached_to_payment_no_voucher') })
        await onDone({ leaves: true })
        return
      }
      const res = await post(`${ITEM_URL(item.id)}/match-transaction`, { transaction_id: row.transaction_id })
      if (!res.ok) return failed(t('bank_match_failed'), res)
      await onDone({ leaves: false })
      offerUndoMatch(t('matched'))
    } finally {
      setBusy(null)
      setPickingRow(null)
    }
  }

  async function unmatch() {
    const previous = item.matched_transaction_id
    setBusy('unmatch')
    try {
      const res = await post(`${ITEM_URL(item.id)}/unmatch-transaction`)
      if (!res.ok) return failed(t('unmatch_failed'), res)
      await onDone({ leaves: false })
      if (!previous) return
      // Ångra makes the same match again: match-transaction restores what unmatch released.
      toast({
        title: t('unmatched'),
        action: (
          <ToastAction
            altText={t('undo')}
            onClick={async () => {
              const again = await post(`${ITEM_URL(item.id)}/match-transaction`, { transaction_id: previous })
              if (!again.ok) return failedInToast(t('undo_failed'), again)
              toast({ title: t('undone') })
              await onDone({ leaves: false })
            }}
          >
            {t('undo')}
          </ToastAction>
        ),
      })
    } finally {
      setBusy(null)
    }
  }

  async function retryReading() {
    const hasFields = !!(data?.supplier?.name || data?.totals?.total != null)
    const run = async () => {
      setBusy('retry_reading')
      try {
        const res = await post(`${ITEM_URL(item.id)}/retry-extraction`)
        if (!res.ok) return failed(t('retry_failed'), res)
        await onDone({ leaves: false })
      } finally {
        setBusy(null)
      }
    }
    // A new reading replaces the fields, corrections included: ask first when there is anything to lose.
    if (!hasFields) return run()
    await confirm(
      { title: t('retry_confirm_title'), description: tWork('retry_overwrite_confirm'), confirmLabel: t('action_retry_reading'), variant: 'warning' },
      run,
    )
  }

  /** Nothing is written: the item stays, and the bank check offers its row once the payment arrives. */
  function leaveUntilPaid() {
    setOpen(null)
    toast({ title: t('offered_when_paid') })
    onBack?.()
  }

  /**
   * The other half of this purchase is booked already: add this one to that
   * verifikat as one more underlag (POST /api/inkorg/items/:id/companion,
   * which takes the invoice and the receipt in either order of booking).
   * Never a booking of its own.
   */
  async function attachToBooking() {
    if (item.pairing?.role !== 'booked_companion') return
    const pairing = item.pairing
    const [invoiceId, receiptId] = pairing.booked_kind === 'invoice' ? [pairing.booked_item_id, item.id] : [item.id, pairing.booked_item_id]
    setBusy('attach_to_booking')
    setActionFailure(null)
    try {
      const answer = await followCompanion(invoiceId, receiptId, locale === 'en' ? 'en' : 'sv')
      if (answer.status === 'completed' || answer.status === 'already_done') {
        toast({ title: pairing.voucher ? t('attached_to_booking', { voucher: pairing.voucher }) : t('attached_to_booking_no_voucher') })
        await onDone({ leaves: true })
      } else if (answer.status === 'waiting') {
        setActionFailure(`${t('attach_to_booking_failed')}: ${t(`companion_waiting_${answer.reason}`)}`)
      } else {
        const message = answer.status === 'failed' && answer.message
        setActionFailure(message ? `${t('attach_to_booking_failed')}: ${message}` : t('attach_to_booking_failed'))
      }
    } finally {
      setBusy(null)
    }
  }

  async function dropItem() {
    // Senast borttagna is promised only for an item whose removal keeps a copy that can come back.
    const putBack = removalPutsBack(item, decision)
    await confirm(
      {
        title: t('drop_confirm_title'),
        description: putBack ? t('drop_confirm_body_put_back') : t('drop_confirm_body'),
        confirmLabel: t('drop_confirm_label'),
        variant: 'destructive',
      },
      async () => {
        const res = await fetch(ITEM_URL(item.id), { method: 'DELETE' })
        if (!res.ok) {
          await failed(t('drop_failed'), res)
          throw new Error('drop failed')
        }
        await onDone({ leaves: true, dropped: true, putBack })
      },
    )
  }

  /**
   * The company's own invoice read with its customer or a payee as the seller:
   * the person says the seller is the company itself (PATCH /items/:id/fields,
   * sellerIsOwnCompany), which empties the seller on the reading, so it asks
   * first. The item stays and asks again as the company's own invoice.
   */
  async function markOwnInvoice() {
    await confirm(
      {
        title: t('mark_own_invoice_confirm_title'),
        description: t('mark_own_invoice_confirm_body'),
        confirmLabel: t('mark_own_invoice_confirm_label'),
        variant: 'warning',
      },
      async () => {
        const res = await fetch(`${ITEM_URL(item.id)}/fields`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sellerIsOwnCompany: true }),
        })
        if (!res.ok) {
          await failed(t('mark_own_invoice_failed'), res)
          throw new Error('mark own invoice failed')
        }
        toast({ title: t('marked_own_invoice') })
        await onDone({ leaves: false })
      },
    )
  }

  /**
   * A Skatteverket letter is kept in the archive and leaves the Inkorg: the
   * removal not_underlag makes, said as what it is. Nothing to confirm when
   * Ångra in the toast can put it back; when it cannot, the removal's own
   * confirm says so.
   */
  async function fileLetter() {
    if (!removalPutsBack(item, decision)) return dropItem()
    setBusy('file_letter')
    try {
      const res = await fetch(ITEM_URL(item.id), { method: 'DELETE' })
      if (!res.ok) return failed(t('file_letter_failed'), res)
      await onDone({ leaves: true, dropped: true, putBack: true, filed: true })
    } finally {
      setBusy(null)
    }
  }

  /** The bank row the decision shows; a plan that names another is not booked by this answer. */
  const evidenceRow = decision.evidence?.kind === 'bank_match' ? decision.evidence.transactionId : null

  /** Whether `action` books in one click: the plan's form is one this answer books, and nothing is asked. */
  function oneClick(action: DecisionAction): boolean {
    if (!plan || !bookingPlan || !onBook || plan.ask !== null || !plan.form) return false
    if (!(ONE_CLICK_FORMS[action] ?? []).includes(plan.form)) return false
    return !evidenceRow || plan.transactionId === evidenceRow
  }

  /**
   * The primary answer waits while the plan asks the person what was bought, or where the seller is: only
   * when the plan books the row the answer names, since otherwise the answer links the row and books nothing.
   */
  function waitsForAnswer(action: DecisionAction, index: number): boolean {
    return (
      index === 0 &&
      !!plan?.form &&
      (plan.ask === 'category' || plan.ask === 'seller_country') &&
      !!ONE_CLICK_FORMS[action] &&
      (!evidenceRow || plan.transactionId === evidenceRow)
    )
  }

  function book() {
    if (!bookingPlan || !onBook) return
    onBook(
      { preview_token: bookingPlan.preview_token, ...answers, ...(bookingPlan.plan.transactionId ? { transaction_id: bookingPlan.plan.transactionId } : {}) },
      // Held as a registration, not a booking, where the company books supplier invoices in its own Bokför step.
      registersWithoutBooking(bookingPlan.plan, companySettings),
    )
  }

  /** The editor one click would have spared: the plan's verifikat, or the invoice form, prefilled. */
  function openPlanEditor() {
    if (decision.actions.includes('book')) setOpen('book')
    else if (plan?.form === 'direct' && planLines && !accrualAsked) setOpen('plan_editor')
    else if (decision.actions.includes('register_and_settle')) setOpen('settle')
    else if (decision.actions.includes('register_invoice')) setOpen('invoice')
    else if (decision.editorEscape) setOpen('editor')
  }

  // A one-click booking refused for its date (a locked period): the editor opens, the date never
  // moved, once the plan it is prefilled from is read again.
  const openedFor = useRef<number | null>(null)
  useEffect(() => {
    if (!openEditor || !bookingPlan || openedFor.current === openEditor) return
    openedFor.current = openEditor
    openPlanEditor()
    // The bump and the plan open it, once per bump.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openEditor, bookingPlan])

  // The first answer is the primary button, the second the raised one beside it, the third a quiet text button.
  const variantAt = (index: number) => (index === 0 ? 'default' : index === 1 ? 'outline' : 'ghost')
  // Two buttons side by side from a tablet up, the quiet third under them; on a phone all
  // three full width, the third centred like the others rather than alone at the edge.
  const width = 'w-full sm:w-auto'

  function renderAction(action: DecisionAction, index: number) {
    const variant = variantAt(index)
    const waits = waitsForAnswer(action, index)
    switch (action) {
      case 'register_invoice':
        return (
          <Button key={action} variant={variant} className={width} disabled={waits} onClick={() => (oneClick(action) ? book() : setOpen('invoice'))}>
            {paidLooking
              ? t('action_not_paid')
              : decision.question === 'invoice_paid'
                ? t('action_register_unpaid')
                : decision.question === 'who_paid'
                  ? t('action_nobody_paid_yet')
                  : t('action_register_invoice')}
          </Button>
        )
      case 'register_and_settle':
        return (
          <Button
            key={action}
            variant={variant}
            className={width}
            disabled={waits}
            onClick={() =>
              oneClick(action)
                ? book()
                : plan?.ask === 'editor' && plan.form === 'direct' && planLines && !accrualAsked
                  ? setOpen('plan_editor')
                  : setOpen('settle')
            }
          >
            {t('action_register_and_settle')}
          </Button>
        )
      case 'pay_in_bank':
        return (
          <Button key={action} variant={variant} className={width} onClick={() => setOpen('pay')}>
            {t('action_pay_in_bank')}
          </Button>
        )
      case 'accept_bank_match':
        return (
          <Button
            key={action}
            variant={variant}
            className={width}
            disabled={busy !== null || waits}
            loading={busy === 'accept_bank_match'}
            onClick={() => (oneClick(action) ? book() : void acceptBankMatch())}
          >
            {/* Booked with it in the same click, it says so. */}
            {oneClick(action) ? t('action_register_and_settle') : t('action_accept_bank_match')}
          </Button>
        )
      case 'match_purchase':
        return (
          <Button key={action} variant={variant} className={width} onClick={() => setOpen('match')}>
            {paidLooking
              ? t('action_pick_other_row')
              : decision.question === 'which_payment'
                ? t('action_none_of_them')
                : decision.question === 'company_card'
                  ? t('action_pick_row')
                  : decision.question === 'invoice_paid'
                    ? t('action_match_paid')
                    : decision.question === 'own_invoice'
                      ? t('action_match_payment')
                      : t('action_match_company')}
          </Button>
        )
      case 'expense':
        return (
          <DropdownMenu key={action}>
            <DropdownMenuTrigger asChild>
              <Button variant={variant} className={width}>
                {t('action_expense')}
                <ChevronDownIcon aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => setExpensePayer('owner')}>{tWork('payer_owner')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setExpensePayer('employee')}>{tWork('payer_employee')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )
      case 'paid_from_account': {
        // The card the receipt names, or the company's one such account, is the answer itself;
        // otherwise the person picks one.
        const lead = decision.paymentAccount ?? null
        const payFrom = (account: InkorgPaymentAccount) => {
          setPaidFrom(account)
          setOpen('account')
        }
        if (lead) {
          return (
            // data-ph-mask: the label carries the account's own name, user data in a replay.
            <Button key={action} variant={variant} className={width} data-ph-mask="" disabled={planPending} onClick={() => payFrom(lead)}>
              {paymentAccountLabel(lead)}
            </Button>
          )
        }
        return (
          <DropdownMenu key={action}>
            <DropdownMenuTrigger asChild>
              <Button variant={variant} className={width} disabled={planPending}>
                {t('action_paid_from_account')}
                <ChevronDownIcon aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {paymentAccounts.map((account) => (
                <DropdownMenuItem key={account.id} onSelect={() => payFrom(account)}>
                  {paymentAccountLabel(account)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )
      }
      case 'book':
        return (
          <Button key={action} variant={variant} className={width} disabled={waits || planPending} onClick={() => (oneClick(action) ? book() : setOpen('book'))}>
            {oneClick(action) ? t('action_book') : suggestion?.lines.length || planLines ? tWork('review_and_book') : tWork('book_manually')}
          </Button>
        )
      case 'unmatch':
        return (
          <Button key={action} variant={variant} className={width} onClick={() => void unmatch()} loading={busy === 'unmatch'}>
            {t('action_unmatch')}
          </Button>
        )
      case 'not_underlag':
        return (
          <Button key={action} variant={variant} className={width} onClick={() => void dropItem()}>
            {t('action_not_underlag')}
          </Button>
        )
      case 'retry_reading':
        return (
          <Button key={action} variant={variant} className={width} onClick={() => void retryReading()} loading={busy === 'retry_reading'}>
            {t('action_retry_reading')}
          </Button>
        )
      case 'open_entry': {
        const entryId = item.created_journal_entry_id ?? item.document_journal_entry_id
        return entryId ? (
          <Button key={action} asChild variant={variant} className={width}>
            <Link href={`/bookkeeping/${entryId}`}>{t('action_open_entry')}</Link>
          </Button>
        ) : null
      }
      case 'attach_to_booking': {
        const voucher = item.pairing?.role === 'booked_companion' ? (item.pairing.voucher ?? null) : null
        return (
          <Button key={action} variant={variant} className={width} disabled={busy !== null} loading={busy === 'attach_to_booking'} onClick={() => void attachToBooking()}>
            {voucher ? t('action_attach_to_booking', { voucher }) : t('action_attach_to_booking_no_voucher')}
          </Button>
        )
      }
      case 'attach_to_payment': {
        const voucher = decision.evidence?.kind === 'payment_booked' ? decision.evidence.voucher : null
        return (
          <Button
            key={action}
            variant={variant}
            className={width}
            disabled={busy !== null || waits}
            loading={busy === 'attach_to_payment'}
            onClick={() => void attachToPayment()}
          >
            {voucher ? t('action_attach_to_payment', { voucher }) : t('action_attach_to_payment_no_voucher')}
          </Button>
        )
      }
      case 'attach_to_entry':
        return decision.evidence?.kind === 'on_entry' ? (
          <Button key={action} variant={variant} className={width} disabled={busy !== null} loading={busy === 'attach_to_entry'} onClick={() => void attachToEntry()}>
            {t('action_attach_to_payment', { voucher: decision.evidence.voucher })}
          </Button>
        ) : null
      case 'other_purchase':
        return (
          <Button key={action} variant={variant} className={width} disabled={busy !== null} onClick={onOtherPurchase}>
            {t('action_other_purchase')}
          </Button>
        )
      case 'open_booked_entry': {
        // The verifikat the other half of the purchase is booked on, or the one the same file or the purchase sits on.
        const entryId =
          decision.evidence?.kind === 'same_file_on' || decision.evidence?.kind === 'on_entry'
            ? decision.evidence.journalEntryId
            : item.pairing?.role === 'booked_companion'
              ? (item.pairing.journal_entry_id ?? null)
              : null
        return entryId ? (
          <Button key={action} asChild variant={variant} className={width}>
            <Link href={`/bookkeeping/${entryId}`}>{t('action_open_entry')}</Link>
          </Button>
        ) : null
      }
      case 'open_matched_entry':
        return item.matched_transaction_journal_entry_id ? (
          <Button key={action} asChild variant={variant} className={width}>
            <Link href={`/bookkeeping/${item.matched_transaction_journal_entry_id}`}>{t('action_open_entry')}</Link>
          </Button>
        ) : null
      case 'book_sale':
        // The sale against kundfordringar on the invoice date, in the verifikat form, the document beside it.
        return (
          <Button key={action} variant={variant} className={width} onClick={() => void openSale()}>
            {t('action_book_sale')}
          </Button>
        )
      case 'register_self_billed':
        // The self-billing form, filled in from this document's reading (PH 325).
        return (
          <Button key={action} asChild variant={variant} className={width}>
            <Link href={newEditorHref({ type: 'self_billed', inboxItemId: item.id })}>{t('action_register_self_billed')}</Link>
          </Button>
        )
      case 'open_supplier_invoice':
        return item.created_supplier_invoice_id ? (
          <Button key={action} asChild variant={variant} className={width}>
            <Link href={`/supplier-invoices/${item.created_supplier_invoice_id}`}>{t('action_open_supplier_invoice')}</Link>
          </Button>
        ) : null
      case 'pay_in_bank_unregistered':
        return (
          <Button key={action} variant={variant} className={width} onClick={() => setOpen('pay_doc')}>
            {t('action_pay_in_bank')}
          </Button>
        )
      case 'wait_for_payment':
        return (
          <Button key={action} variant={variant} className={width} onClick={leaveUntilPaid}>
            {t('action_wait_for_payment')}
          </Button>
        )
      case 'owner_paid':
        return (
          // Without the owner's account (never for an enskild firma) the verifikat editor stands in.
          <Button key={action} variant={variant} className={width} disabled={planPending} onClick={() => setOpen(ownerAccount ? 'owner' : 'editor')}>
            {t('action_owner_paid')}
          </Button>
        )
      case 'turn_on_supplier_invoices':
      case 'turn_on_expenses':
        return (
          <Button key={action} asChild variant={variant} className={width}>
            <Link href={`/settings/anpassa?package=${ANPASSA_PACKAGE[action]}`}>{t(`action_${action}`)}</Link>
          </Button>
        )
      case 'file_letter':
        return (
          <Button key={action} variant={variant} className={width} disabled={busy !== null} loading={busy === 'file_letter'} onClick={() => void fileLetter()}>
            {t('action_file_letter')}
          </Button>
        )
      case 'open_skattekonto':
        // The saldo, what is due on it, and Betala via banken.
        return (
          <Button key={action} asChild variant={variant} className={width}>
            <Link href="/skattekonto">{t('action_open_skattekonto')}</Link>
          </Button>
        )
      case 'credit':
        // The credit note's own panel: which invoice it credits, and Kreditera.
        return null
      case 'pick_payment':
        // The candidate rows are the answer, each with its own press, listed under the question.
        return null
    }
  }

  const buttons = decision.actions.filter((a) => a !== 'credit')
  const settleWith =
    decision.evidence?.kind === 'bank_match'
      ? {
          transactionId: decision.evidence.transactionId,
          date: decision.evidence.date,
          amount: decision.evidence.amount,
          currency: decision.evidence.currency,
          counterparty: decision.evidence.counterparty,
        }
      : null

  const evidence = decision.evidence
  // A reading the AI provider could not take is said as such, not as "not read".
  const question =
    evidence?.kind === 'bank_match'
      ? t('q_already_paid_on', { date: shortDate(evidence.date, locale) })
      : evidence?.kind === 'not_read' && evidence.retry
        ? t('q_not_read_provider')
        : evidence?.kind === 'payment_candidates' && evidence.rows.length === 1
          ? t('q_which_payment_one')
          : decision.question === 'same_invoice_handled'
            ? t('q_same_invoice_handled', { voucher: item.same_invoice?.handled_voucher ?? 'none' })
            : t(`q_${decision.question}`)
  const rendered = buttons.map(renderAction).filter(Boolean)
  // The item is on its way to the supplier ledger: its accounts are changed in the invoice form (a row each,
  // so one invoice can be split on several), which one click skips. The verifikat editor under it books
  // directly and never becomes a supplier invoice, and its link says so (crm#1799).
  const registersInvoice = decision.actions.includes('register_invoice') || decision.actions.includes('register_and_settle')
  const changesAccounts = registersInvoice && decision.question !== 'who_paid'

  return (
    <section aria-labelledby={`q-${item.id}`} className="space-y-6">
      <div className="space-y-3">
        <h3 id={`q-${item.id}`} className="text-2xl leading-8 tracking-[-0.02em]">
          {question}
        </h3>
        {registeredFacts && (
          <PaymentStateChips
            invoice={registeredFacts}
            state={supplierInvoicePaymentState(registeredFacts, { proof: registeredFacts.proof })}
            size="sm"
          />
        )}
        {/* Addressed to another company: who, before anything is booked from it (markBuyerElsewhere). */}
        {decision.addressedElsewhere && (
          <p className="text-[13px] text-attn" data-ph-mask="">
            {t('ev_other_company', {
              buyer: [decision.addressedElsewhere.name, decision.addressedElsewhere.orgNumber ? formatOrgNumberDisplay(decision.addressedElsewhere.orgNumber) : null]
                .filter(Boolean)
                .join(', ') || t('ev_other_company_unnamed'),
            })}
          </p>
        )}
        {evidence?.kind === 'bank_match' ? (
          <BankMatchEvidence evidence={evidence} item={item} />
        ) : evidence?.kind === 'tax_account' ? (
          <TaxAccountEvidence evidence={evidence} />
        ) : evidence?.kind === 'payment_candidates' ? (
          <ReadOnlyLock locked={!canWrite} title={lockedTitle} block>
            <PaymentCandidates evidence={evidence} picking={pickingRow} disabled={busy !== null} onPick={(row) => void pickPayment(row)} />
          </ReadOnlyLock>
        ) : (
          <Evidence evidence={evidence} suggestion={suggestion} />
        )}
        {/* What the bank check found, when it proposed no payment; a document with nothing to search by says nothing
            here, and neither does one whose evidence already says where its payment is or that none is found. */}
        {!(evidence && BANK_CHECK_SILENT.has(evidence.kind)) && noMatchReason && noMatchReason !== 'not_searchable' && (
          <p className="text-xs text-muted-foreground">{t(`bank_check_${noMatchReason}`)}</p>
        )}
      </div>

      {bookingLine?.(changesAccounts ? openPlanEditor : undefined)}

      {accrualAsked && plan?.accrual && <AccrualPeriodLine accrual={plan.accrual} />}

      {/* Another item reads as this same supplier invoice (lib/inkorg/same-invoice.ts): its other page or a copy. */}
      {item.same_invoice && (
        <p className="text-xs text-muted-foreground">
          {item.same_invoice.handled_item_id
            ? t('same_invoice_handled', { voucher: item.same_invoice.handled_voucher ?? 'none' })
            : t('same_invoice_open', { count: item.same_invoice.item_ids.length })}
        </p>
      )}

      {decision.actions.includes('credit') && (
        <ReadOnlyLock locked={!canWrite} title={lockedTitle} block>
          <InboxCreditNotePanel
            itemId={item.id}
            extracted={(data ?? null) as Record<string, unknown> | null}
            onCredited={() => onDone({ leaves: true })}
            onRegisterOwn={() => setOpen('credit')}
            onFieldsUpdated={() => void onDone({ leaves: false })}
          />
        </ReadOnlyLock>
      )}

      {rendered.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <ReadOnlyLock locked={!canWrite} title={lockedTitle}>{rendered.slice(0, 2)}</ReadOnlyLock>
          </div>
          {rendered.length > 2 && (
            <div className="flex">
              <ReadOnlyLock locked={!canWrite} title={lockedTitle}>{rendered.slice(2)}</ReadOnlyLock>
            </div>
          )}
          {/* Why a package has to be switched on first: one plain line. */}
          {decision.actions.includes('turn_on_supplier_invoices') && (
            <p className="text-xs text-muted-foreground">{t('why_supplier_invoices')}</p>
          )}
          {decision.actions.includes('turn_on_expenses') && <p className="text-xs text-muted-foreground">{t('why_expenses')}</p>}
        </div>
      )}
      <RowFailure className="-mt-4">{actionFailure}</RowFailure>

      {(decision.editorEscape || decision.quietActions.length > 0) && (
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          <ReadOnlyLock locked={!canWrite} title={lockedTitle}>
          {changesAccounts && (
            <button type="button" onClick={openPlanEditor} className={cn(QUIET_LINK_CLASS, 'text-xs')}>
              {t('action_change_accounts')}
            </button>
          )}
          {decision.quietActions.includes('register_invoice') && (
            <button type="button" onClick={() => setOpen('invoice')} className={cn(QUIET_LINK_CLASS, 'text-xs')}>
              {t('action_register_as_invoice')}
            </button>
          )}
          {decision.editorEscape && (
            <button type="button" onClick={() => setOpen('editor')} className={cn(QUIET_LINK_CLASS, 'text-xs')}>
              {registersInvoice ? t('action_book_without_invoice') : tWork('payer_open_editor')}
            </button>
          )}
          {decision.quietActions.includes('attach_to_entry') && decision.evidence?.kind === 'on_entry' && (
            <button type="button" disabled={busy !== null} onClick={() => void attachToEntry()} className={cn(QUIET_LINK_CLASS, 'text-xs')}>
              {t('action_attach_to_payment', { voucher: decision.evidence.voucher })}
            </button>
          )}
          {decision.quietActions.includes('other_purchase') && (
            <button type="button" disabled={busy !== null} onClick={onOtherPurchase} className={cn(QUIET_LINK_CLASS, 'text-xs')}>
              {t('action_other_purchase')}
            </button>
          )}
          {decision.quietActions.includes('not_underlag') && (
            <button type="button" onClick={() => void dropItem()} className={cn(QUIET_LINK_CLASS, 'text-xs')}>
              {t('action_not_underlag')}
            </button>
          )}
          {decision.quietActions.includes('mark_own_invoice') && (
            <button type="button" onClick={() => void markOwnInvoice()} className={cn(QUIET_LINK_CLASS, 'text-xs')}>
              {t('action_mark_own_invoice')}
            </button>
          )}
          </ReadOnlyLock>
        </div>
      )}

      <NewSupplierInvoiceDialog
        open={open === 'invoice' || open === 'settle' || open === 'pay' || open === 'credit'}
        onOpenChange={(next) => {
          if (!next) setOpen(null)
        }}
        inboxItemId={item.id}
        documentId={item.document_id}
        // Settled on registration against the bank row it looks paid by (POST /api/inkorg/items/:id/register-and-settle).
        settleWith={open === 'settle' ? settleWith : null}
        // The account of what was bought, as one click would book it, on every line the reading gives.
        prefillAccount={plan?.costAccount ?? null}
        asCredit={open === 'credit'}
        onCreated={async (invoiceId) => {
          const mode = open
          setOpen(null)
          // On to the credit's own page, with Kvitta mot fakturor open on the invoice it credits.
          if (mode === 'credit' && invoiceId) router.push(creditSetoffHref(invoiceId))
          await onDone(mode === 'pay' ? { leaves: true, payInBank: { inboxItemId: item.id, supplierInvoiceId: invoiceId ?? null } } : { leaves: true })
        }}
      />
      <TransactionMatchPicker
        open={open === 'match'}
        onClose={() => setOpen(null)}
        inboxItemId={item.id}
        extractedData={data as InvoiceExtractionResult | null}
        onMatched={async () => {
          setOpen(null)
          await onDone({ leaves: false })
          offerUndoMatch(t('matched'))
        }}
      />
      {expensePayer && (
        <RegisterExpenseDialog
          open
          onOpenChange={(next) => {
            if (!next) setExpensePayer(null)
          }}
          item={item}
          payer={expensePayer}
          onSuccess={async () => {
            setExpensePayer(null)
            await onDone({ leaves: true })
            // The Utlägg menu row shows once a claim exists; the layout computes it.
            router.refresh()
          }}
        />
      )}
      {decision.actions.includes('book') && (
        <EditKonteringDialog
          open={open === 'book'}
          onOpenChange={(next) => setOpen(next ? 'book' : null)}
          itemId={item.id}
          documentId={item.document_id}
          documentMime={documentMeta?.mime ?? null}
          documentUrl={null}
          fileName={null}
          transactionId={item.matched_transaction_id}
          // The bank's date is the business event for a matched purchase; then the document's own date.
          entryDate={plan?.entryDate ?? suggestion?.entry_date ?? data?.invoice?.invoiceDate ?? todayIsoStockholm()}
          description={data?.supplier?.name ?? item.email_subject ?? t('document_label')}
          // The plan's lines when it has them (its VAT included), else the bank row's proposal.
          lines={planLines ?? (suggestion?.lines.length ? suggestion.lines : (suggestion?.fallback_lines ?? []))}
          purchaseVatCode={purchaseVatCode}
          matchedTransaction={suggestion?.transaction ?? null}
          onBooked={() => {
            setOpen(null)
            void onDone({ leaves: true })
          }}
        />
      )}
      {planLines && plan?.form === 'direct' && !decision.actions.includes('book') && (
        <EditKonteringDialog
          open={open === 'plan_editor'}
          onOpenChange={(next) => setOpen(next ? 'plan_editor' : null)}
          itemId={item.id}
          documentId={item.document_id}
          documentMime={documentMeta?.mime ?? null}
          documentUrl={null}
          fileName={null}
          transactionId={plan.transactionId}
          entryDate={plan.entryDate ?? data?.invoice?.invoiceDate ?? todayIsoStockholm()}
          description={data?.supplier?.name ?? item.email_subject ?? t('document_label')}
          lines={planLines}
          purchaseVatCode={purchaseVatCode}
          onBooked={() => {
            setOpen(null)
            void onDone({ leaves: true })
          }}
        />
      )}
      {decision.actions.includes('owner_paid') && ownerAccount && (
        <EditKonteringDialog
          open={open === 'owner'}
          onOpenChange={(next) => setOpen(next ? 'owner' : null)}
          itemId={item.id}
          documentId={item.document_id}
          documentMime={documentMeta?.mime ?? null}
          documentUrl={null}
          fileName={null}
          // Never touched the company account: no bank row, and the payment side is the owner's.
          transactionId={null}
          entryDate={data?.invoice?.invoiceDate ?? todayIsoStockholm()}
          description={data?.supplier?.name ?? item.email_subject ?? t('document_label')}
          lines={ownerPaidLines(data ?? null, ownerAccount, companySettings?.vat_registered, ownerCostAccount)}
          purchaseVatCode={purchaseVatCode}
          onBooked={() => {
            setOpen(null)
            void onDone({ leaves: true })
          }}
        />
      )}
      {decision.actions.includes('paid_from_account') && (
        <EditKonteringDialog
          open={open === 'account'}
          onOpenChange={(next) => setOpen(next ? 'account' : null)}
          itemId={item.id}
          documentId={item.document_id}
          documentMime={documentMeta?.mime ?? null}
          documentUrl={null}
          fileName={null}
          // No bank row brings this purchase in: the payment side is the card's or the account's own ledger.
          transactionId={null}
          entryDate={data?.invoice?.invoiceDate ?? todayIsoStockholm()}
          description={data?.supplier?.name ?? item.email_subject ?? t('document_label')}
          // The cost account the page names ("Bokförs på ..."), else the one the supplier is booked on.
          lines={paidFrom ? ownerPaidLines(data ?? null, paidFrom.ledger_account, companySettings?.vat_registered, plan?.costAccount ?? ownerCostAccount) : []}
          purchaseVatCode={purchaseVatCode}
          onBooked={() => {
            setOpen(null)
            void onDone({ leaves: true })
          }}
        />
      )}
      {(ownSale || decision.actions.includes('book_sale')) && (
        <EditKonteringDialog
          open={open === 'sale' && !!ownSale?.invoiceDate}
          onOpenChange={(next) => setOpen(next ? 'sale' : null)}
          itemId={item.id}
          documentId={item.document_id}
          documentMime={documentMeta?.mime ?? null}
          documentUrl={null}
          fileName={null}
          // The sale, not its payment: no bank row. The payment is booked against 1510 when it arrives.
          transactionId={null}
          // Never today in its place: the answer is offered only with an invoice date read (focusDecision).
          entryDate={ownSale?.invoiceDate ?? ''}
          description={ownSale?.description ?? ''}
          lines={ownSale?.lines ?? []}
          onBooked={() => {
            setOpen(null)
            void onDone({ leaves: true })
          }}
        />
      )}
      {decision.actions.includes('pay_in_bank_unregistered') && (
        <PayFromDocumentDialog
          open={open === 'pay_doc'}
          reading={data ?? null}
          matchedSupplierId={matchedSupplierId}
          onClose={() => setOpen(null)}
          onDone={leaveUntilPaid}
        />
      )}
      {decision.editorEscape && (
        <BookDirectlyDialog
          open={open === 'editor'}
          onOpenChange={(next) => setOpen(next ? 'editor' : null)}
          item={item}
          docUrl={documentMeta?.url ?? null}
          docMime={documentMeta?.mime ?? null}
          purchaseVatCode={purchaseVatCode}
          purchaseVatPending={planPending}
          onSuccess={async () => {
            setOpen(null)
            await onDone({ leaves: true })
          }}
        />
      )}
      <DestructiveConfirmDialog {...dialogProps} />
    </section>
  )
}

/**
 * Locks the controls inside for a read-only member (links stay live); a
 * writer gets the children untouched. No company context is read here: the
 * page can render outside a provider, so the role comes down as a prop.
 */
function ReadOnlyLock({ locked, title, block = false, children }: { locked: boolean; title: string | undefined; block?: boolean; children: ReactNode }) {
  if (!locked) return <>{children}</>
  return (
    <fieldset disabled title={title} className={block ? 'm-0 min-w-0 border-0 p-0' : 'contents'}>
      {children}
    </fieldset>
  )
}

function Evidence({ evidence, suggestion }: { evidence: DecisionEvidence | null; suggestion: SuggestedBooking | null }) {
  const t = useTranslations('inkorg')
  const tWork = useTranslations('inbox_workspace')
  const locale = useLocale()
  if (!evidence) return null

  const line = (() => {
    switch (evidence.kind) {
      case 'due':
        return t(evidence.overdue ? 'ev_overdue' : 'ev_due', { date: shortDate(evidence.date, locale) })
      case 'issued':
        return t('ev_issued', { date: shortDate(evidence.date, locale) })
      case 'paid_with':
        return evidence.method === 'card' && evidence.cardLast4
          ? t(evidence.cardKnown ? 'ev_paid_card_last4' : 'ev_paid_card_last4_unknown', { last4: evidence.cardLast4 })
          : t(`ev_paid_${evidence.method}`)
      case 'amount':
        return evidence.date
          ? t('ev_amount_on', { amount: formatCurrency(evidence.amount, evidence.currency), date: shortDate(evidence.date, locale) })
          : formatCurrency(evidence.amount, evidence.currency)
      case 'linked_purchase':
        return suggestion?.transaction
          ? t('ev_linked_on', {
              date: shortDate(suggestion.transaction.date, locale),
              amount: formatCurrency(Math.abs(suggestion.transaction.amount_sek), 'SEK'),
            })
          : t('ev_linked')
      case 'underlag_status':
      case 'bank_match':
      case 'tax_account':
        return null
      case 'credit_note':
        return t('ev_credit_note')
      case 'own_invoice':
        return evidence.bookSale ? t('ev_own_invoice_book_sale') : t('ev_own_invoice')
      case 'reading':
        return t('ev_reading')
      case 'unreadable':
        return t('ev_unreadable')
      case 'no_file':
        return t('ev_no_file')
      case 'not_read':
        return evidence.retry ? t(`ev_not_read_${evidence.retry}`) : t('ev_not_read')
      case 'booked':
        return t('ev_booked')
      case 'booked_with': {
        const doc = evidence.bookedKind
        if (!evidence.voucher) return t('ev_booked_with_no_voucher', { doc })
        return evidence.locked ? t('ev_booked_with_locked', { doc, voucher: evidence.voucher }) : t('ev_booked_with', { doc, voucher: evidence.voucher })
      }
      case 'same_file_on':
        return t('ev_same_file_on', { voucher: evidence.voucher })
      case 'on_entry':
        return `${t(`ev_on_entry_${evidence.basis}`, { voucher: evidence.voucher, date: shortDate(evidence.date, locale), text: evidence.text })} ${t(`ev_on_entry_${evidence.place}`)}`
      case 'same_purchase':
        return evidence.booked
          ? t(`ev_same_purchase_booked_${evidence.basis}`, { voucher: evidence.voucher ?? 'none' })
          : t(`ev_same_purchase_open_${evidence.basis}`)
      case 'nothing_to_book':
        return t(
          evidence.zeroTotal
            ? 'ev_nothing_to_book_zero'
            : evidence.behindLink
              ? 'ev_nothing_to_book_link'
              : evidence.noDocument
                ? 'ev_nothing_to_book_no_document'
                : 'ev_nothing_to_book',
        )
      case 'company_card':
        return t(evidence.account ? 'ev_company_card_account' : 'ev_company_card_no_row', { last4: evidence.cardLast4 })
      case 'payment_candidates':
        return null
      case 'payment_booked':
        return evidence.voucher
          ? t('ev_payment_booked', {
              date: shortDate(evidence.date, locale),
              amount: formatCurrency(Math.abs(evidence.amount), evidence.currency),
              voucher: evidence.voucher,
            })
          : t('ev_payment_booked_no_voucher', { date: shortDate(evidence.date, locale), amount: formatCurrency(Math.abs(evidence.amount), evidence.currency) })
    }
  })()

  if (evidence.kind === 'underlag_status') {
    return <AttnLine>{tWork(`underlag_${evidence.status}`)}</AttnLine>
  }
  return (
    <p data-ph-mask="" className="text-[13px] text-muted-foreground">
      {line}
    </p>
  )
}

/**
 * A letter about the skattekonto: what to pay there and by when, when the
 * letter asks for it, as a card with what the bank needs (the skattekonto's
 * bankgiro, the OCR read off the letter when it is a valid one, the amount);
 * then how it is booked, which is never now. A förfallodag that has passed
 * only says what was due: the letter is history, not a to-do.
 */
function TaxAccountEvidence({ evidence }: { evidence: Extract<DecisionEvidence, { kind: 'tax_account' }> }) {
  const t = useTranslations('inkorg')
  const locale = useLocale()
  const payment = evidence.payment
  const letter = evidence.finalTax ? 'final_tax' : 'letter'
  const ocr = payment?.ocr && /^\d{13}$/.test(payment.ocr) && luhnValidate(payment.ocr) ? payment.ocr : null
  const date = payment ? shortDate(payment.dueDate, locale) : ''
  return (
    <div className="space-y-3">
      {payment && (
        <p data-ph-mask="" className="text-[13px]">
          {payment.passed
            ? t('ev_tax_pay_passed', { date })
            : payment.amount !== null
              ? t('ev_tax_pay', { amount: formatCurrency(payment.amount, 'SEK'), date })
              : t('ev_tax_pay_no_amount', { letter, date })}
        </p>
      )}
      {payment && !payment.passed && (
        <div className="space-y-1.5">
          <div
            role="group"
            aria-label={t('tax_pay_label')}
            className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg px-4 py-3 text-[13px] bg-control shadow-raised"
          >
            <span className="shrink-0 tabular-nums">{t('tax_pay_bankgiro', { giro: SKATTEKONTO_BANKGIRO })}</span>
            {ocr && (
              <span data-ph-mask="" className="shrink-0 tabular-nums">
                {t('tax_pay_ocr', { ocr })}
              </span>
            )}
            {payment.amount !== null && (
              <span data-ph-mask="" className="ml-auto shrink-0 tabular-nums">
                {formatCurrency(payment.amount, 'SEK')}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('ev_tax_balance_counts')}</p>
        </div>
      )}
      <p className="text-[13px] text-muted-foreground">
        {t(evidence.ownTax ? 'ev_tax_own' : evidence.finalTax ? 'ev_tax_final' : 'ev_tax_letter')}
      </p>
    </div>
  )
}

/**
 * The bank row it looks paid by, as a card: the payee's mark, the day, the
 * bank's own text in a monospace face and the amount as the bank has it;
 * under it, in plain words, why they belong together, and how sure that is.
 */
function BankMatchEvidence({ evidence, item }: { evidence: Extract<DecisionEvidence, { kind: 'bank_match' }>; item: InkorgItem }) {
  const t = useTranslations('inkorg')
  const locale = useLocale()
  const bankText = evidence.counterparty ?? t('ev_bank_match_unknown')
  const supplier = itemHeadline(item).name
  const doc = itemHeadline(item).kind === 'receipt' ? 'receipt' : 'invoice'
  return (
    <div className="space-y-3">
      <div
        role="group"
        aria-label={t('bank_row_label')}
        className="flex items-center gap-3 rounded-lg px-4 py-3 text-[13px] bg-control shadow-raised"
      >
        <BrandMark name={evidence.counterparty ?? supplier ?? '?'} variant="mark" size={22} logoUrl={item.logo_url} />
        <span className="shrink-0 tabular-nums">{shortDate(evidence.date, locale)}</span>
        <span data-ph-mask="" className="min-w-0 flex-1 truncate font-mono text-xs">
          {bankText}
        </span>
        <span data-ph-mask="" className="shrink-0 tabular-nums">
          {formatCurrency(evidence.amount, evidence.currency)}
        </span>
      </div>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
        <span>
          {evidence.companyCard
            ? t('reason_company_card', { doc, last4: evidence.companyCard })
            : t(evidence.level === 'mojlig' ? 'reason_mojlig' : evidence.cardAgrees ? 'reason_rule_amount_date_card' : `reason_${evidence.basis}`, { doc })}
        </span>
        <span className="inline-flex items-center rounded-md border border-border px-2 py-0.5 text-xs leading-none tracking-[0.02em] text-foreground">
          {t(`level_${evidence.level}`)}
        </span>
      </p>
    </div>
  )
}

/**
 * "Någon av dessa?": the bank rows a purchase paid with the company's card
 * could be (lib/inkorg/card-payment.ts), each as a row of its own with the
 * day, the bank's text, the amount and whether it is booked, and one press
 * that makes it the payment. Under them the line says why these: the card is
 * the company's, and these rows have the amount around the date.
 */
function PaymentCandidates({
  evidence,
  picking,
  disabled,
  onPick,
}: {
  evidence: Extract<DecisionEvidence, { kind: 'payment_candidates' }>
  picking: string | null
  disabled: boolean
  onPick: (row: CardPaymentCandidate) => void
}) {
  const t = useTranslations('inkorg')
  const locale = useLocale()
  return (
    <div className="space-y-3">
      <p className="text-[13px] text-muted-foreground">{t('ev_payment_candidates', { last4: evidence.cardLast4, count: evidence.rows.length })}</p>
      <ul aria-label={t('payment_candidates_label')} className="space-y-2">
        {evidence.rows.map((row) => (
          // The bank's text on a line of its own, the day and whether it is booked under it: on a
          // phone the text is still read, where one line cut it to its first letter.
          <li key={row.transaction_id} className="flex items-center gap-3 rounded-lg px-4 py-3 text-[13px] bg-control shadow-raised">
            <span className="min-w-0 flex-1">
              <span data-ph-mask="" className="block truncate font-mono text-xs">
                {row.counterparty ?? t('ev_bank_match_unknown')}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                <span className="tabular-nums">{shortDate(row.date, locale)}</span>
                {' · '}
                {row.journal_entry_id
                  ? row.voucher
                    ? t('payment_candidate_booked', { voucher: row.voucher })
                    : t('payment_candidate_booked_no_voucher')
                  : t('payment_candidate_open')}
              </span>
            </span>
            <span data-ph-mask="" className="shrink-0 tabular-nums">
              {formatCurrency(row.amount, row.currency)}
            </span>
            <Button variant="outline" disabled={disabled} loading={picking === row.transaction_id} onClick={() => onPick(row)}>
              {t('action_this_row')}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}
