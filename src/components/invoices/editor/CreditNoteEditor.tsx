'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { createClient } from '@/lib/supabase/client'
import { useToast } from '@/components/ui/use-toast'
import { useDialogFailure } from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useCompany, useEmailSending } from '@/contexts/CompanyContext'
import { isInvoicerRole } from '@/lib/auth/invoicer-role'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { AutoGrowTextarea } from '@/components/invoices/AutoGrowTextarea'
import { InvoiceEditorShell, type EditorPane } from './InvoiceEditorShell'
import { InvoiceEditorShellSkeleton } from './InvoiceEditorShellSkeleton'
import { LoadError, NotFoundState } from '@/components/ui/empty-state'
import { EditorTopBar, channelMark, type TopBarMenuEntry } from './EditorTopBar'
import { EditorPreviewPane } from './EditorPreviewPane'
import { EditorEmailPreview, type EmailTextOverride } from './EditorEmailPreview'
import { EditorStatusLine } from './EditorStatusLine'
import { EditorSection } from './EditorSection'
import { SendConfirmDialog, type ConfirmVoucher } from './SendConfirmDialog'
import { NoMailDomainsNotice } from '@/components/invoices/NoMailDomainsNotice'
import { EditCustomerDialog } from '@/components/customers/EditCustomerDialog'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import type { InvoiceAttachmentFile } from '@/components/invoices/InvoiceAttachmentsSection'
import { offersInvoiceAttachments } from '@/lib/invoices/invoice-attachment-limits'
import { useInvoicePdfPreview } from './use-editor-previews'
import { buildSummaryVatLines } from '@/lib/invoices/editor/summary-vat'
import { registrationSalePurposeOf } from '@/lib/invoices/registration-vat-rules'
import {
  CHANNEL_BLOCK_KEYS,
  emailPreviewBlock,
  NO_MAILBOX_READY,
  resolveChannelOptions,
  resolveEffectiveChannel,
  type ChannelContext,
  type EditorChannel,
} from '@/lib/invoices/editor/channel'
import { resolveSendLabel } from '@/lib/invoices/editor/primary-action'
import { DIGITAL_MAILBOX_PROVIDER_NAMES } from '@/lib/digital-mailboxes/sending-status'
import { resolveEditorStatusLine } from '@/lib/invoices/editor/status-line'
import { proposeCreditNoteSendLines } from '@/lib/invoices/editor/voucher-preview'
import { creditPreviewIssueOre, invoiceHeldOre } from '@/lib/bookkeeping/ledger-carried-sek'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { persistAndSend } from '@/lib/invoices/editor/send-sequence'
import { isUnconfirmedSend } from '@/lib/invoices/unconfirmed-send'
import { creditedAmount, creditNoteNumber, creditNoteOriginalReference } from '@/lib/invoices/build-credit-note'
import { buildCreditNoteItem } from '@/lib/invoices/build-credit-note-item'
import {
  creditedByRow,
  creditedOreRounding,
  hasUnlinkedCreditNote,
  partialCreditLedgerRefusal,
  partialCreditNoteLines,
  partialCreditNoteNumber,
  partialCreditOriginalRefusal,
  planPartialCredit,
  quantityLeftToCredit,
  readEarlierCreditNotes,
  readPaidInvoiceOreRounding,
  sameQuantity,
  takesAllOfPaidInvoice,
  takesLastOfInvoice,
  unfinishedPartialCredit,
  type EarlierCreditNote,
  type PartialCreditLine,
  type PartialCreditUnsupportedReason,
} from '@/lib/invoices/partial-credit'
import { invoiceEmailTextOf } from '@/lib/invoices/invoice-email-text'
import { creditsCoverInvoice, isActiveCreditNote } from '@/lib/bookkeeping/invoice-open-amount'
import { RowNumberInput } from '@/components/invoices/RowNumberInput'
import { rowNumberText } from '@/lib/invoices/editor/row-number'
import { creditBooksOriginalFirst, creditNoteNeedsJournalEntry } from '@/lib/bookkeeping/booking-mode'
import { isEntityType } from '@/lib/company/entity-type'
import { EMAIL_PATTERN, parseInvoiceRecipientText, resolveInvoiceEmailRecipients } from '@/lib/invoices/email-recipients'
import { hasLineDiscount } from '@/lib/bookkeeping/invoice-line-amounts'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { readCreditDeductionState, type CreditDeductionState } from '@/lib/invoices/credit-deduction-notice'
import { ExclamationTriangleIcon } from '@/components/icons'
import { roundOre } from '@/lib/money'
import type { Invoice, InvoiceItem } from '@/types'
import type { InvoiceWithRelations } from '@/components/invoices/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { invoiceRowStatus } from '@/lib/invoices/status-display'
import { postalPlaceLine } from '@/lib/invoices/postal-address'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'

type CreditIntent = { kind: 'send'; channel: EditorChannel } | { kind: 'create' }

// A row's Antal to credit: the shape of the note field, as narrow as a quantity.
const QUANTITY_INPUT_CLASS =
  'w-16 rounded-md px-2 py-1 text-right text-[13px] tabular-nums transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/20 aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-destructive disabled:opacity-60 bg-control shadow-raised'

const NOTE_INPUT_CLASS =
  'w-full rounded-lg px-4 py-2 text-[13px] transition-colors duration-150 placeholder:text-muted-foreground/60 focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/20 bg-control shadow-raised'

/** Why a part of the invoice cannot be credited here, said under the rows. */
const PARTIAL_BLOCK_KEYS = {
  foreign_currency: 'partial_blocked_foreign_currency',
  rot_rut: 'partial_blocked_rot_rut',
  accrual: 'partial_blocked_accrual',
  cash_method_unpaid: 'partial_blocked_cash_method_unpaid',
  lines_not_header: 'partial_blocked_lines_not_header',
  negative_rows: 'partial_blocked_negative_rows',
  unlinked_credit_note: 'partial_blocked_unlinked_credit_note',
} as const satisfies Record<PartialCreditUnsupportedReason, string>

/**
 * /invoices/[id]/credit: the kreditfaktura of an issued invoice in the
 * editor's two-pane shell. The rows are the original's, negated. Each row's
 * Antal can be lowered, to 0 to leave the row out: that credits part of the
 * invoice (lib/invoices/partial-credit.ts, POST /api/invoices with lines),
 * where the invoice allows it; with every row whole and nothing credited
 * before, the whole invoice is credited as before. The reason prints as the
 * note; the live preview is the credit note itself. The top bar sends it (or
 * marks it sent) through the same small confirm as the editor, which states
 * the reversal it books, then lands on the credit note.
 */
/** The notice the editor shows for the begäran om utbetalning that carries the invoice. */
const DEDUCTION_NOTICE_KEYS = {
  decided: 'deduction_payout_decided',
  submitted: 'deduction_payout_submitted',
  generated: 'deduction_payout_not_uploaded',
} as const satisfies Record<CreditDeductionState, string>

export function CreditNoteEditor({ invoiceId }: { invoiceId: string }) {
  const router = useRouter()
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const { company, role, isSandbox } = useCompany()
  const canEmail = useEmailSending()
  const { settings: companySettings, error: settingsUnread } = useCompanySettings()
  const locale = useLocale() as ErrorLocale
  const decimalMark = locale.startsWith('sv') ? ',' : '.'
  const t = useTranslations('invoice_credit')
  const tDetail = useTranslations('invoice_detail')
  const tCommon = useTranslations('common')
  const tInvoices = useTranslations('invoices')
  const tShell = useTranslations('invoice_editor_shell')
  const tSend = useTranslations('invoice_send_dialog')
  const supabase = useMemo(() => createClient(), [])
  const isCompanyAdmin = role === 'owner' || role === 'admin'

  const [invoice, setInvoice] = useState<InvoiceWithRelations | null>(null)
  // The read failed: the page says so with "Försök igen" (bumps reloadKey).
  const [loadFailed, setLoadFailed] = useState(false)
  // No invoice under this id: not a failure to retry.
  const [notFound, setNotFound] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [reason, setReason] = useState('')
  // The credit notes the invoice already has, and the quantity to credit of
  // each row (by row id; NaN while the field holds no number).
  const [earlierCreditNotes, setEarlierCreditNotes] = useState<EarlierCreditNote[]>([])
  const [quantities, setQuantities] = useState<Record<string, number>>({})
  const [channelChoice, setChannelChoice] = useState<EditorChannel | null>(null)
  // The text typed on the Mejl tab; null = reset, undefined = not touched.
  const [typedEmailText, setTypedEmailText] = useState<EmailTextOverride | null | undefined>(undefined)
  const [extraCcText, setExtraCcText] = useState('')
  const [pane, setPane] = useState<EditorPane>('form')
  const [confirmIntent, setConfirmIntent] = useState<CreditIntent | null>(null)
  // A create or send that failed with nothing saved says so in the confirm's footer (DialogFailure).
  const [confirmFailure, setConfirmFailure] = useDialogFailure(confirmIntent !== null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isEditCustomerOpen, setIsEditCustomerOpen] = useState(false)
  // The preview prints the customer's card: bumped when it is saved from here.
  const [previewRefreshKey, setPreviewRefreshKey] = useState(0)
  // Bilagor picked in the confirm (#79): linked once the send has created the credit note.
  const [stagedAttachments, setStagedAttachments] = useState<InvoiceAttachmentFile[]>([])
  // A begäran om utbetalning that carries the invoice (rot, rut, grön teknik):
  // what crediting it means there, said before the credit is made.
  const [deductionState, setDeductionState] = useState<{ invoiceId: string; state: CreditDeductionState | null } | null>(null)
  useEffect(() => {
    if (!invoice || !company?.id || Number(invoice.deduction_total ?? 0) <= 0) return
    let cancelled = false
    void readCreditDeductionState(supabase, company.id, invoice.id).then((state) => {
      if (!cancelled) setDeductionState({ invoiceId: invoice.id, state })
    })
    return () => {
      cancelled = true
    }
  }, [supabase, invoice, company?.id])
  const deductionNotice = invoice && deductionState?.invoiceId === invoice.id ? deductionState.state : null

  useEffect(() => {
    let cancelled = false
    async function load() {
      const { data, error } = await supabase
        .from('invoices')
        .select(`
          *,
          customer:customers(*),
          items:invoice_items(*)
        `)
        .eq('id', invoiceId)
        .single()
      if (cancelled) return

      if (error || !data) {
        // .single() answers PGRST116 when no row matched.
        if ((!error && !data) || error?.code === 'PGRST116') setNotFound(true)
        else setLoadFailed(true)
        return
      }
      // Only an issued invoice has a number a credit note can refer to (ML
      // 17 kap 22-23 §§); a partly paid one is refused by the create route.
      if (!['sent', 'paid', 'overdue'].includes(data.status)) {
        toast({ title: t('cannot_credit_title'), description: t('cannot_credit_description'), variant: 'destructive' })
        router.push(`/invoices/${invoiceId}`)
        return
      }
      if (data.items) data.items.sort((a: InvoiceItem, b: InvoiceItem) => a.sort_order - b.sort_order)
      // The credit notes it already has: what each row has left to credit.
      let notes: EarlierCreditNote[]
      try {
        notes = await readEarlierCreditNotes(supabase, data.company_id, data.id)
      } catch {
        if (!cancelled) setLoadFailed(true)
        return
      }
      if (cancelled) return
      // Each row starts at what is left of it.
      const credited = creditedByRow(notes.filter(isActiveCreditNote))
      const start: Record<string, number> = {}
      for (const item of (data.items ?? []) as InvoiceItem[]) {
        if (item.line_type === 'text') continue
        start[item.id] = quantityLeftToCredit(item, credited)
      }
      setEarlierCreditNotes(notes)
      setQuantities(start)
      setInvoice(data as InvoiceWithRelations)
      setReason(t('reason_default', { number: creditNoteOriginalReference(data) ?? '' }))
    }
    void load()
    return () => {
      cancelled = true
    }
    // supabase is memoised; t and toast are stable for the page's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoiceId, reloadKey])

  const originalNumber = invoice ? creditNoteOriginalReference(invoice) : null
  const customer = invoice?.customer ?? null
  const currency = invoice?.currency ?? 'SEK'

  const accountingMethod = companySettings?.accounting_method === 'cash' ? 'cash' : 'accrual'
  // A credit note reverses what was booked: under kontantmetoden an unpaid,
  // unbooked original has nothing to reverse.
  const books = invoice ? creditNoteNeedsJournalEntry(accountingMethod, invoice) : false
  // accounted#45: a deferred original that was never booked is booked first,
  // on its own date, then credited.
  const booksOriginalFirst = invoice ? creditBooksOriginalFirst(companySettings, invoice) : false

  // ===== Part of the invoice ===============================================
  // Whether a part can be credited: the refusals of partial-credit.ts, read
  // off the invoice, its credit notes and (one read) its books. undefined
  // while that is not known yet; the rows stay as they are meanwhile.
  const pureRefusal =
    invoice && companySettings ? (partialCreditOriginalRefusal(invoice, { journalEntryRequired: books })?.details.reason ?? null) : null
  const [ledgerRefusal, setLedgerRefusal] = useState<{ invoiceId: string; reason: PartialCreditUnsupportedReason | null } | null>(null)
  useEffect(() => {
    if (!invoice || !company?.id || !companySettings || pureRefusal) return
    let cancelled = false
    const invoiceId = invoice.id
    void partialCreditLedgerRefusal(supabase, company.id, invoice).then(
      (refusal) => {
        if (!cancelled) setLedgerRefusal({ invoiceId, reason: refusal?.details.reason ?? null })
      },
      // A failed read decides nothing here: the create route reads it again
      // and refuses with the reason.
      () => {
        if (!cancelled) setLedgerRefusal({ invoiceId, reason: null })
      },
    )
    return () => {
      cancelled = true
    }
  }, [supabase, invoice, company?.id, companySettings, pureRefusal])
  const activeCreditNotes = earlierCreditNotes.filter(isActiveCreditNote)
  // Company settings that never come (a failed read) leave the whole
  // invoice to credit, as before: kontantmetoden cannot be ruled out.
  const partialBlock: PartialCreditUnsupportedReason | 'settings_unread' | null | undefined = !invoice
    ? undefined
    : !companySettings
      ? settingsUnread ? 'settings_unread' : undefined
      : (pureRefusal ??
        (hasUnlinkedCreditNote(activeCreditNotes) ? 'unlinked_credit_note' : null) ??
        (ledgerRefusal?.invoiceId === invoice.id ? ledgerRefusal.reason : undefined))
  const partialAllowed = partialBlock === null
  // A partial credit started and not finished (created and never sent, or
  // stopped in its issue) is the one the create route finishes, for its own
  // rows only (unfinishedPartialCredit): the rows show its quantities, fixed,
  // the plan reads the credit notes without it, and it keeps its own number.
  const unfinished =
    invoice && companySettings ? unfinishedPartialCredit(invoice, earlierCreditNotes, { journalEntryRequired: books }) : null
  const unfinishedLines = new Map((unfinished ? partialCreditNoteLines(unfinished) : []).map((line) => [line.line_id, line.quantity]))
  // Part of it credited already, and no more part can be: the create route
  // refuses a full credit then too (its rule: credit notes that do not cover
  // the invoice, linked to rows or not), so nothing can be credited here.
  const partlyCredited = !!invoice && activeCreditNotes.length > 0 && !creditsCoverInvoice(invoice, activeCreditNotes)
  const nothingMore = !unfinished && partlyCredited && !!partialBlock
  const productItems = (invoice?.items ?? []).filter((item) => item.line_type !== 'text')
  const quantityOf = (item: InvoiceItem): number =>
    unfinished ? (unfinishedLines.get(item.id) ?? 0) : (quantities[item.id] ?? NaN)
  const quantitiesValid = productItems.every((item) => Number.isFinite(quantityOf(item)) && quantityOf(item) >= 0)
  // Every row whole and nothing credited before: the whole invoice, as the
  // page always credited it (KR-<number>, its öresavrundning mirrored).
  const wholeInvoice =
    activeCreditNotes.length === 0 && productItems.every((item) => sameQuantity(quantityOf(item), Number(item.quantity)))
  const partial = !!unfinished || (partialAllowed && !wholeInvoice)
  const chosenLines: PartialCreditLine[] = productItems
    .filter((item) => quantityOf(item) > 0)
    .map((item) => ({ line_id: item.id, quantity: quantityOf(item) }))
  const otherCreditNotes = earlierCreditNotes.filter((note) => note.id !== unfinished?.id)
  const plan = invoice && partial && quantitiesValid ? planPartialCredit(invoice, chosenLines, otherCreditNotes) : null
  const okPlan = plan?.ok ? plan : null
  // The öresavrundning this credit says it takes back from the invoice: what
  // the books still hold of it when a part credits the last of the invoice
  // (invoiceHeldOre), and what was paid beside the total when all of a paid
  // one is credited (readPaidInvoiceOreRounding). undefined while the books
  // are read, null when it says none. One already sent keeps what it was
  // printed with. Preview only: the credit reads the books again when it is
  // written and when it is issued.
  const alreadySent = !!unfinished && unfinished.status !== 'draft'
  const takesLast =
    !!invoice &&
    !alreadySent &&
    (partial ? !!okPlan && takesLastOfInvoice(invoice, okPlan.total, otherCreditNotes) : takesAllOfPaidInvoice(invoice))
  const [heldOre, setHeldOre] = useState<{ invoiceId: string; partial: boolean; ore: number | null } | null>(null)
  useEffect(() => {
    if (!takesLast || !invoice || !company?.id) return
    let cancelled = false
    const invoiceId = invoice.id
    const read = partial
      ? invoiceHeldOre(supabase, company.id, invoice, { booksFirst: booksOriginalFirst, company: companySettings })
      : readPaidInvoiceOreRounding(supabase, company.id, invoice)
    void read.then(
      (ore) => {
        if (!cancelled) setHeldOre({ invoiceId, partial, ore })
      },
      () => {
        if (!cancelled) setHeldOre({ invoiceId, partial, ore: null })
      },
    )
    return () => {
      cancelled = true
    }
  }, [supabase, takesLast, partial, invoice, company?.id, booksOriginalFirst, companySettings])
  const takenOre = alreadySent
    ? (unfinished.credited_ore_rounding ?? null)
    : !takesLast
      ? null
      : heldOre?.invoiceId !== invoice.id || heldOre.partial !== partial
        ? undefined
        : okPlan
          ? creditedOreRounding(okPlan.total, heldOre.ore ?? 0)
          : heldOre.ore
  // What stops this credit, said under the rows; null when it can go.
  function describePartialProblem(): string | null {
    if (!partial) return null
    if (!quantitiesValid) return t('partial_quantity_invalid')
    if (chosenLines.length === 0 || !plan) return t('partial_nothing_chosen')
    if (plan.ok) return null
    switch (plan.code) {
      case 'INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING': {
        const lineId = plan.details.line_id
        return t('partial_quantity_exceeds', {
          row: productItems.find((item) => item.id === lineId)?.description ?? '',
          remaining: rowNumberText(plan.details.remaining, decimalMark),
        })
      }
      case 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED':
        return t(PARTIAL_BLOCK_KEYS[plan.details.reason])
      default:
        return t('partial_nothing_chosen')
    }
  }
  const partialProblem = describePartialProblem()
  // Until it is known whether a part can be credited, and with which
  // öresavrundning, nothing is previewed or sent.
  const creditReady = partialBlock !== undefined && takenOre !== undefined && partialProblem === null && !nothingMore
  const creditNumber = originalNumber
    ? partial
      ? (unfinished?.invoice_number ?? partialCreditNoteNumber(originalNumber, earlierCreditNotes.length + 1))
      : creditNoteNumber(originalNumber)
    : null
  // The rows POST /api/invoices credits: absent for the whole invoice.
  const creditLines = partial ? chosenLines : undefined

  // A draft credit note made earlier and finished here keeps the text written
  // for it: shown until another is typed. Always named in the request, since a
  // cancelled one that is reopened can hold a text this page does not show.
  const startedDraft = unfinished ?? activeCreditNotes.find((note) => note.status === 'draft')
  const emailOverride = typedEmailText === undefined ? invoiceEmailTextOf(startedDraft) : typedEmailText
  const emailText = { email_subject: emailOverride?.subject ?? null, email_body: emailOverride?.body ?? null }

  // The live previews: the credit note POST /api/invoices would create, with
  // this reason as its note. A part that cannot be credited keeps the last
  // preview; the rows say why.
  const previewBody =
    invoice && creditReady
      ? JSON.stringify({ credited_invoice_id: invoice.id, notes: reason, lines: creditLines })
      : null
  const emailRequestBody =
    invoice && creditReady
      ? JSON.stringify({
          credited_invoice_id: invoice.id,
          notes: reason,
          lines: creditLines,
          ...emailText,
        })
      : null
  const pdf = useInvoicePdfPreview(previewBody, previewRefreshKey)
  // The credit of the whole invoice mirrors the öresavrundning the original's
  // issue booked, or will book when the credit books it first
  // (creditPreviewIssueOre). Preview only: the credit decides again when it
  // books. null while the ledger is read, so the confirm never shows the
  // exact-total reversal as the one that books before the answer is in.
  const [issueOre, setIssueOre] = useState<{ invoiceId: string; ore: number } | null>(null)
  useEffect(() => {
    if (!invoice || !company?.id || !books) return
    let cancelled = false
    const invoiceId = invoice.id
    void creditPreviewIssueOre(
      supabase,
      company.id,
      invoice,
      {
        total: creditedAmount(invoice.total),
        vat_amount: creditedAmount(invoice.vat_amount),
        items: invoice.items.map((item) => buildCreditNoteItem(invoice.id, item)),
      },
      booksOriginalFirst,
      companySettings ?? null,
    ).then((ore) => {
      if (!cancelled) setIssueOre({ invoiceId, ore })
    })
    return () => {
      cancelled = true
    }
  }, [supabase, invoice, company?.id, books, booksOriginalFirst, companySettings])
  const resolvedIssueOre = invoice && issueOre?.invoiceId === invoice.id ? issueOre.ore : null
  const channelContext: ChannelContext = {
    documentType: 'invoice',
    canEmail,
    isSandbox,
    customerSelected: Boolean(customer),
    customerEmail: customer?.email ?? null,
    // A kreditfaktura never goes as an e-faktura or to a digital mailbox
    // (both sends refuse it).
    peppol: null,
    mailboxReady: NO_MAILBOX_READY,
  }
  const channelOptions = resolveChannelOptions(channelContext)
  const channel = resolveEffectiveChannel(channelChoice, channelContext)
  // The Mejl tab is off, with the reason, whenever this send emails nothing.
  const emailTabBlock = emailPreviewBlock(channel, channelOptions)
  const emailDisabledReason =
    emailTabBlock === null
      ? null
      : emailTabBlock === 'manual'
        ? tShell('email_unavailable_manual')
        : emailTabBlock === 'peppol'
          ? tShell('email_unavailable_peppol')
          : emailTabBlock === 'kivra' || emailTabBlock === 'billo'
            ? tShell('email_unavailable_mailbox', { provider: DIGITAL_MAILBOX_PROVIDER_NAMES[emailTabBlock] })
            : tShell(CHANNEL_BLOCK_KEYS[emailTabBlock])
  const primaryLabel = tShell(resolveSendLabel({ documentType: 'invoice', channel, booksOnIssue: books }))

  const extraCc = parseInvoiceRecipientText(extraCcText)
  const invalidExtraCc = extraCc.find((address) => !EMAIL_PATTERN.test(address)) ?? null
  const extraCcError = invalidExtraCc ? tShell('email_copy_invalid', { address: invalidExtraCc }) : null

  function requestIntent(intent: CreditIntent) {
    if (!invoice || !canWrite || isSubmitting || !creditReady) return
    if (intent.kind === 'send') setChannelChoice(intent.channel)
    setConfirmIntent(intent)
  }

  // Cmd/Ctrl+Enter opens the confirm, as in the editor.
  const requestRef = useRef(requestIntent)
  const channelRef = useRef(channel)
  useEffect(() => {
    requestRef.current = requestIntent
    channelRef.current = channel
  })
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      event.preventDefault()
      requestRef.current({ kind: 'send', channel: channelRef.current })
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  async function createWithoutSending() {
    if (!invoice) return
    setConfirmFailure(null)
    setIsSubmitting(true)
    try {
      const response = await fetch('/api/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credited_invoice_id: invoice.id, reason, lines: creditLines, ...emailText }),
      })
      // Map the parsed body plus the status: the route answers with the
      // canonical { error: { code, message } } envelope.
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        // Nothing was saved: the confirm stays open and says why.
        setConfirmFailure(`${t('create_failed_title')}: ${getErrorMessage(body, { locale, statusCode: response.status })}`)
        setIsSubmitting(false)
        return
      }
      const creditNote = (body as { data: Invoice }).data
      toast({
        title: t('created_toast_title'),
        description: creditNote.invoice_number
          ? t('created_toast_description', { number: creditNote.invoice_number })
          : undefined,
      })
      setConfirmIntent(null)
      router.replace(`/invoices/${creditNote.id}`)
    } catch (error) {
      setConfirmFailure(`${t('create_failed_title')}: ${getErrorMessage(error, { locale })}`)
      setIsSubmitting(false)
    }
  }

  async function send(channel: EditorChannel) {
    if (!invoice) return
    setConfirmFailure(null)
    setIsSubmitting(true)
    try {
      const result = await persistAndSend({
        mode: 'create',
        documentType: 'invoice',
        payload: { credited_invoice_id: invoice.id, reason, lines: creditLines, ...emailText },
        channel,
        attachmentDocumentIds: channel === 'email' ? stagedAttachments.map((file) => file.document_id) : undefined,
        email:
          channel === 'email'
            ? {
                additional_cc: isCompanyAdmin ? extraCc : undefined,
                email_subject: emailOverride?.subject,
                email_body: emailOverride?.body,
              }
            : undefined,
      })
      if (!result.ok) {
        const description = getErrorMessage(result.error ?? new Error(`HTTP ${result.status}`), {
          locale,
          context: 'invoice',
          statusCode: result.status || undefined,
        })
        if (result.invoiceId) {
          // The credit note exists now: its own page sends it.
          // No clear answer from the mail provider: the customer may have it
          // already, so the toast never offers to send it from there.
          const unclear = isUnconfirmedSend(result.error)
          toast({
            title: tShell(unclear ? 'toast_send_unclear_title' : 'toast_saved_not_sent_title'),
            description: unclear ? description : tShell('toast_saved_not_sent', { error: description }),
            variant: 'destructive',
          })
          setConfirmIntent(null)
          router.replace(`/invoices/${result.invoiceId}`)
          return
        }
        // Nothing was saved: the confirm stays open and says why.
        setConfirmFailure(`${t('create_failed_title')}: ${description}`)
        setIsSubmitting(false)
        return
      }
      const booked = books && !result.partial
      const marked = channel === 'manual'
      toast({
        title: tShell(
          marked
            ? booked ? 'toast_marked_book_title' : 'toast_marked_title'
            : booked ? 'toast_sent_book_title' : 'toast_sent_title',
        ),
        description: result.partial
          ? marked
            ? tSend('mark_partial_success')
            : tSend('partial_success', { message: result.message ?? tShell('toast_sent_title') })
          : channel === 'email'
            ? result.message ?? undefined
            : undefined,
        ...(result.partial ? { variant: 'destructive' as const } : {}),
      })
      setConfirmIntent(null)
      router.replace(
        marked && !result.partial
          ? `/invoices/${result.invoiceId}?download=1`
          : `/invoices/${result.invoiceId}`,
      )
    } catch (error) {
      // persistAndSend reports every failed request in its result; anything
      // else must not leave the confirm busy with Avbryt disabled.
      setConfirmFailure(`${t('create_failed_title')}: ${getErrorMessage(error, { locale })}`)
      setIsSubmitting(false)
    }
  }

  if (notFound) {
    return (
      <div className="px-4 pt-4 md:px-6">
        <NotFoundState title={tDetail('not_found')} backHref="/invoices" backLabel={tCommon('back_to_list')} />
      </div>
    )
  }

  if (loadFailed) {
    // Full-bleed route: the editor owns its padding, so the state brings the gutter.
    return (
      <div className="px-4 pt-4 md:px-6">
        <LoadError
          title={t('load_failed_title')}
          onRetry={() => {
            setLoadFailed(false)
            setReloadKey((key) => key + 1)
          }}
        />
      </div>
    )
  }

  if (!invoice) return <InvoiceEditorShellSkeleton />

  const items = invoice.items ?? []
  // The credit note's own rows, as the create route writes them: a rabatt
  // row of the original comes back positive (accounted#58). In a credit of
  // part of the invoice a row credits what the plan takes of it, nothing for
  // a row left at 0.
  const planned = new Map((okPlan?.rows ?? []).map((row) => [row.item.id, row]))
  const creditRows = items.map((item) => {
    const row = { id: item.id, ...buildCreditNoteItem(invoice.id, item) }
    if (!partial) return row
    const part = planned.get(item.id)
    return {
      ...row,
      line_total: part ? creditedAmount(part.net) : 0,
      vat_amount: part ? creditedAmount(part.vat) : 0,
    }
  })
  // What each row has left to credit, after the credit notes that count.
  const creditedSoFar = creditedByRow(activeCreditNotes.filter((note) => note.id !== unfinished?.id))
  const originalItems = new Map(items.map((item) => [item.id, item]))
  const creditSubtotal = partial ? creditedAmount(okPlan?.subtotal ?? 0) : creditedAmount(invoice.subtotal)
  const creditTotal = partial ? creditedAmount(okPlan?.total ?? 0) : creditedAmount(invoice.total)
  // As the credit note prints it: what it takes back (takenOre), else a credit
  // of the whole invoice rounds as the invoice did, and a part not at all.
  const shownTotal = getDisplayTotal(
    { total: creditTotal, currency, ore_rounding: partial ? false : invoice.ore_rounding, credited_ore_rounding: takenOre },
    companySettings,
  )
  const productCount = items.filter((item) => item.line_type !== 'text').length
  const today = todayIsoStockholm()
  const vatByRate = new Map<number, { base: number; vat: number }>()
  for (const row of creditRows) {
    if (row.line_type === 'text') continue
    const rate = row.vat_rate ?? 0
    const group = vatByRate.get(rate) ?? { base: 0, vat: 0 }
    vatByRate.set(rate, {
      base: roundOre(group.base + row.line_total),
      vat: roundOre(group.vat + row.vat_amount),
    })
  }
  // The same VAT lines as the invoice editor's Summering, from the credit
  // rows: a 0 % rate says why (the original's treatment).
  const summaryVatLines = buildSummaryVatLines({
    vatRegistered: companySettings?.vat_registered !== false,
    groups: Array.from(vatByRate.entries()).map(([rate, group]) => ({ rate, ...group })),
    treatment: invoice.vat_treatment,
    registrationSale: invoice.vat_registration_id
      ? registrationSalePurposeOf(invoice.vat_treatment_override ?? null)
      : null,
  })
  // The original's status as the invoice list and its own page show it
  // (lib/invoices/status-display.ts invoiceRowStatus).
  const originalStatus = invoiceRowStatus(invoice, today)
  const originalStatusValues =
    originalStatus.values && 'date' in originalStatus.values
      ? { date: formatDate(originalStatus.values.date) }
      : originalStatus.values
  const statusLabel = originalStatus.labelKey ? tInvoices(originalStatus.labelKey, originalStatusValues) : invoice.status
  const customerLine = customer
    ? [
        customer.customer_type === 'individual' ? '' : customer.org_number ?? '',
        [customer.address_line1, postalPlaceLine(customer)].filter(Boolean).join(', '),
        customer.email ?? '',
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  const statusLine = resolveEditorStatusLine({
    nextStep: { kind: 'ready' },
    missing: [],
    documentType: 'invoice',
    pageCount: pdf.pageCount,
    previewFailed: Boolean(pdf.error),
    notes: reason,
    productRowCount: productCount,
    hasDeduction: false,
  })
  const renderStatusLine = (className?: string) => (
    <EditorStatusLine
      status={statusLine}
      describeStep={() => ({ prefix: '', label: '' })}
      onStep={() => undefined}
      canAddPayee={false}
      onAddPayee={() => undefined}
      className={className}
    />
  )

  // ===== Confirm ===========================================================
  const confirmChannel = confirmIntent?.kind === 'send' ? confirmIntent.channel : null
  const customerName = customer?.name ?? ''
  const doc = t('doc_lower')
  const confirmTitle =
    confirmIntent?.kind === 'create'
      ? tShell('confirm_title_create', { doc, number: creditNumber ?? '', customer: customerName })
      : confirmChannel === 'email'
        ? tShell('confirm_title_email', { doc, number: creditNumber ?? '', customer: customerName })
        : tShell('confirm_title_manual', { doc, number: creditNumber ?? '', customer: customerName })
  const confirmRows: Array<{ label: string; value: string }> = []
  if (confirmChannel === 'email') {
    confirmRows.push({
      label: tShell('confirm_row_to'),
      value: [tShell('confirm_to_with_pdf', { email: customer?.email ?? '' }), ...(isCompanyAdmin ? extraCc : [])].join(', '),
    })
  } else if (confirmChannel) {
    confirmRows.push({ label: tShell('confirm_row_channel'), value: tShell('confirm_channel_manual') })
  }
  confirmRows.push({ label: tShell('confirm_row_number'), value: creditNumber ?? '' })
  confirmRows.push({ label: t('to_credit'), value: formatCurrency(shownTotal.displayed, currency) })
  if (confirmChannel && booksOriginalFirst) {
    confirmRows.push({
      label: t('confirm_row_original'),
      value: t('original_booked_first', { date: formatDate(invoice.invoice_date) }),
    })
  }
  let confirmVoucher: ConfirmVoucher | null = null
  if (confirmIntent?.kind === 'create') {
    confirmVoucher = { kind: 'note', text: tShell('confirm_create_note') }
  } else if (confirmChannel) {
    if (!books) {
      confirmVoucher = { kind: 'note', text: t('voucher_not_booked') }
    } else {
      // No legal form, no proposal: the accounts depend on it, and a guess
      // would show a reversal that is not the one booked.
      const entityType = companySettings?.entity_type ?? company?.entity_type
      // It books the öresavrundning it says it takes back (takenOre).
      const mirroredOre = partial || takenOre != null ? -(takenOre ?? 0) : resolvedIssueOre
      const lines = isEntityType(entityType) && mirroredOre !== null
        ? proposeCreditNoteSendLines(
            { ...invoice, customer: invoice.customer ?? undefined },
            {
              entityType,
              today,
              issueOre: mirroredOre,
              ...(partial && okPlan && creditNumber ? { partial: { plan: okPlan, invoiceNumber: creditNumber } } : {}),
            },
          )
        : []
      confirmVoucher =
        isEntityType(entityType) && mirroredOre === null
          ? { kind: 'note', text: tShell('preview_loading') }
          : lines.length > 0
            ? {
                kind: 'lines',
                date: today,
                lines: voucherLineViews(lines),
              }
            : { kind: 'note', text: tShell('confirm_voucher_foreign') }
    }
  }
  const confirmLabel =
    confirmIntent?.kind === 'create'
      ? tShell('action_create_without_sending')
      : tShell(resolveSendLabel({ documentType: 'invoice', channel: confirmChannel ?? channel, booksOnIssue: books }))

  const menu: { channels: TopBarMenuEntry[]; actions: TopBarMenuEntry[] } = {
    channels: channelOptions.map((option) => ({
      key: option.channel,
      label: tShell(`channel_${option.channel}`),
      mark: channelMark(option.channel),
      selected: option.channel === channel,
      disabled: !option.available || !canWrite,
      reason: option.reason ? tShell(CHANNEL_BLOCK_KEYS[option.reason]) : null,
      onSelect: () => requestIntent({ kind: 'send', channel: option.channel }),
    })),
    actions: [
      {
        key: 'create',
        label: tShell('action_create_without_sending'),
        disabled: !canWrite,
        onSelect: () => requestIntent({ kind: 'create' }),
      },
    ],
  }

  return (
    <>
      <InvoiceEditorShell
        pane={pane}
        onPaneChange={setPane}
        renderTopBar={(paneSwitch) => (
          <EditorTopBar
            breadcrumb={{ label: t('breadcrumb_invoice', { number: originalNumber ?? '' }), href: `/invoices/${invoice.id}` }}
            title={t('title_short')}
            documentTypes={null}
            documentType="invoice"
            onDocumentTypeChange={() => undefined}
            help={<p>{t('warning_description')}</p>}
            meta={creditNumber ? t('meta', { number: creditNumber }) : ''}
            paneSwitch={paneSwitch}
            primary={{
              label: primaryLabel,
              onClick: () => requestIntent({ kind: 'send', channel }),
              disabled: isSubmitting || !canWrite || !creditReady,
              loading: isSubmitting && confirmIntent === null,
              title: !canWrite ? t('viewer_disabled_tooltip') : undefined,
              locked: !canWrite,
            }}
            menu={menu}
          />
        )}
        preview={
          <EditorPreviewPane
            documentLabel={t('doc_label')}
            pdf={pdf}
            statusLine={renderStatusLine()}
            emailDisabledReason={emailDisabledReason}
            renderEmail={() => (
              <EditorEmailPreview
                requestBody={emailRequestBody}
                override={emailOverride}
                onOverrideChange={setTypedEmailText}
                canAddCopies={isCompanyAdmin}
                extraCcText={extraCcText}
                onExtraCcTextChange={setExtraCcText}
                extraCcError={extraCcError}
              />
            )}
          />
        }
        form={
          <div className="space-y-8">
            {/* What is credited: one muted line, the only place besides the
                breadcrumb that names the original invoice. */}
            <p className="text-xs text-muted-foreground" data-ph-mask="">
              {t(partial ? 'credits_line_partial' : 'credits_line', {
                number: originalNumber ?? '',
                date: formatDate(invoice.invoice_date),
                amount: formatCurrency(Math.abs(invoice.total), currency),
                status: statusLabel,
              })}
            </p>

            {deductionNotice && (
              <div className="flex items-start gap-2 rounded-lg p-3 text-xs bg-control shadow-raised" role="note">
                <ExclamationTriangleIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-attn" />
                <span>{t(DEDUCTION_NOTICE_KEYS[deductionNotice])}</span>
              </div>
            )}

            <EditorSection label={t('customer_label')}>
              <div className="rounded-lg bg-secondary/35 px-4 py-3 bg-control shadow-raised" data-ph-mask="">
                <p className="text-[15px]">{customer?.name ?? ''}</p>
                {customerLine && <p className="text-xs text-muted-foreground">{customerLine}</p>}
              </div>
              <p className="mt-3 text-xs text-muted-foreground">
                {t('details_line', {
                  date: formatDate(today),
                  currency,
                  language: customer?.language === 'en' ? t('language_en') : t('language_sv'),
                })}
              </p>
            </EditorSection>

            <EditorSection label={t('rows_title')}>
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={VTH_CLASS}>{t('th_description')}</th>
                    <th className={cn(VTH_CLASS, 'text-right')}>{t('th_quantity')}</th>
                    <th className={cn(VTH_CLASS, 'text-right')}>{t('th_unit_price')}</th>
                    <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('th_amount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {creditRows.map((item) =>
                    item.line_type === 'text' ? (
                      <tr key={item.id}>
                        <td colSpan={4} className={cn(VTD_CLASS, 'italic text-muted-foreground')}>
                          {item.description}
                        </td>
                      </tr>
                    ) : (
                      <tr key={item.id} className="align-top">
                        <td className={VTD_CLASS}>
                          <span className="block">{item.description}</span>
                          {hasLineDiscount(item.discount_percent) && (
                            <Badge variant="secondary" className="mt-1 tabular-nums">
                              {t('badge_discount', { percent: item.discount_percent ?? 0 })}
                            </Badge>
                          )}
                        </td>
                        <td className={cn(VTD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                          {partialAllowed || unfinished ? (
                            <>
                              <span className="inline-flex items-baseline justify-end gap-1">
                                <RowNumberInput
                                  value={unfinished ? (unfinishedLines.get(item.id) ?? 0) : quantities[item.id]}
                                  onValueChange={(value) => setQuantities((current) => ({ ...current, [item.id]: value }))}
                                  aria-label={t('quantity_to_credit_label', { row: item.description })}
                                  disabled={!canWrite || isSubmitting || !!unfinished}
                                  className={QUANTITY_INPUT_CLASS}
                                />
                                {item.unit && <span>{item.unit}</span>}
                              </span>
                              <span className="mt-1 block text-xs text-muted-foreground">
                                {t('quantity_left', {
                                  quantity: rowNumberText(
                                    quantityLeftToCredit(originalItems.get(item.id) ?? { id: item.id, quantity: 0 }, creditedSoFar),
                                    decimalMark,
                                  ),
                                })}
                              </span>
                            </>
                          ) : (
                            <>
                              {item.quantity} {item.unit}
                            </>
                          )}
                        </td>
                        <td className={cn(VTD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                          {formatRowAmount(item.unit_price, currency)}
                        </td>
                        <td className={cn(VTD_CLASS, 'whitespace-nowrap pr-0 text-right tabular-nums')}>
                          {formatRowAmount(item.line_total, currency)}
                        </td>
                      </tr>
                    ),
                  )}
                </tbody>
              </table>

              <dl className="ml-auto mt-6 grid w-full max-w-xs grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-1 text-[13px] tabular-nums">
                <dt className="text-muted-foreground">{t('subtotal')}</dt>
                <dd className="text-right">{formatCurrency(creditSubtotal, currency)}</dd>
                {/* A rate with no VAT to reverse says nothing; a 0 % rate says why. */}
                {summaryVatLines
                  .filter((line) => line.kind === 'vat' && line.rate !== null)
                  .map((line) => (
                    <div key={line.rate} className="contents">
                      <dt className="text-muted-foreground">
                        {t('vat_at_rate', { rate: line.rate ?? 0 })}
                        {line.kind === 'vat' && line.reason && ` · ${tShell(`vat_zero_reason_${line.reason}`)}`}
                      </dt>
                      <dd className="text-right">{formatCurrency(line.amount, currency)}</dd>
                    </div>
                  ))}
                {shownTotal.applies && (
                  <>
                    <dt className="text-muted-foreground">{t('ore_rounding')}</dt>
                    <dd className="text-right">{formatCurrency(shownTotal.roundingDelta, currency)}</dd>
                  </>
                )}
                {currency !== 'SEK' && invoice.total_sek ? (
                  <>
                    <dt className="text-muted-foreground">{t('in_sek', { rate: invoice.exchange_rate ?? 1 })}</dt>
                    <dd className="text-right">{formatCurrency(creditedAmount(invoice.total_sek))}</dd>
                  </>
                ) : null}
                {/* One row spanning both columns: an unbroken rule above the total. */}
                <div className="col-span-2 mt-2 flex items-baseline justify-between gap-6 border-t-hairline pt-2 font-display text-xl">
                  <dt>{t('to_credit')}</dt>
                  <dd className="text-right">{formatCurrency(shownTotal.displayed, currency)}</dd>
                </div>
              </dl>

              {/* Why the rows cannot be lowered here, or what stops this part. */}
              {unfinished ? (
                <p className="mt-4 text-xs text-muted-foreground" role="note">
                  {t('partial_unfinished', { number: unfinished.invoice_number ?? '' })}
                </p>
              ) : partialBlock && partialBlock !== 'settings_unread' ? (
                <p className={cn('mt-4 text-xs', nothingMore ? 'text-destructive' : 'text-muted-foreground')} role="note">
                  {t(nothingMore ? 'partial_blocked_after_partial' : 'partial_blocked', { why: t(PARTIAL_BLOCK_KEYS[partialBlock]) })}
                </p>
              ) : null}
              {partialProblem && (
                <p className="mt-4 text-xs text-destructive" role="alert">
                  {partialProblem}
                </p>
              )}
            </EditorSection>

            <EditorSection label={t('reason_card_title')} aside={t('reason_card_description')}>
              <AutoGrowTextarea
                id="credit-reason"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder={t('reason_placeholder')}
                aria-label={t('reason_label')}
                className={NOTE_INPUT_CLASS}
              />
            </EditorSection>

            {renderStatusLine(cn('@min-[900px]:hidden'))}
          </div>
        }
      />

      <SendConfirmDialog
        open={confirmIntent !== null}
        onOpenChange={(open) => {
          if (!open && !isSubmitting) setConfirmIntent(null)
        }}
        title={confirmTitle}
        rows={confirmRows}
        voucher={confirmVoucher}
        attachments={
          canWrite && offersInvoiceAttachments({ channel: confirmChannel, status: null, isSandbox, canEmail, invoicer: isInvoicerRole(role) })
            ? { kind: 'staged', files: stagedAttachments, onChange: setStagedAttachments }
            : null
        }
        extra={
          confirmChannel && customer ? (
            <NoMailDomainsNotice
              recipients={resolveInvoiceEmailRecipients({
                to: customer.email ?? '',
                configuredCc: companySettings?.invoice_email_cc_addresses,
                configuredBcc: companySettings?.invoice_email_bcc_addresses,
                customerCc: customer.invoice_email_cc_addresses,
                customerBcc: customer.invoice_email_bcc_addresses,
                additionalCc: isCompanyAdmin ? extraCc : [],
              })}
              byHand={confirmChannel !== 'email'}
              onOpenCustomer={
                isSubmitting
                  ? undefined
                  : () => {
                      setConfirmIntent(null)
                      setIsEditCustomerOpen(true)
                    }
              }
            />
          ) : null
        }
        confirmLabel={confirmLabel}
        confirmDisabled={!canWrite || !creditReady || (confirmChannel === 'email' && isCompanyAdmin && extraCcError !== null)}
        busy={isSubmitting}
        failure={confirmFailure}
        onConfirm={() => {
          if (confirmIntent?.kind === 'create') void createWithoutSending()
          else if (confirmIntent?.kind === 'send') void send(confirmIntent.channel)
        }}
      />

      {/* The customer's card over the credit note: the quantities and the reason stay. */}
      {customer && (
        <EditCustomerDialog
          customerId={customer.id}
          open={isEditCustomerOpen}
          onOpenChange={setIsEditCustomerOpen}
          onSaved={(saved) => {
            setInvoice((current) => current && { ...current, customer: saved })
            setPreviewRefreshKey((key) => key + 1)
          }}
        />
      )}
    </>
  )
}
