'use client'

import { useState, useEffect, useCallback, useRef, use } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RecordHeader } from '@/components/ui/record-header'
import { PageHeaderOverflowItems } from '@/components/ui/page-header-actions'
import { useCommitDraft } from '@/components/bookkeeping/use-commit-draft'
import { AccountNumber } from '@/components/ui/account-number'
import { VoucherLinesTable, type VoucherTableLine } from '@/components/bookkeeping/VoucherLinesTable'
import { voucherLineView } from '@/lib/bookkeeping/voucher-line-view'
import { Textarea } from '@/components/ui/textarea'
import {
  ArrowDownTrayIcon,
  ArrowLeftIcon,
  ArrowUturnLeftIcon,
  CalendarDaysIcon,
  ChatBubbleLeftIcon,
  CpuChipIcon,
  DocumentTextIcon,
  EllipsisHorizontalIcon,
  LockClosedIcon,
  MapIcon,
  PencilIcon,
  PencilSquareIcon,
  ScissorsIcon,
  Square2StackIcon,
  TrashIcon,
  UsersIcon,
} from '@/components/icons'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatAmount, formatCurrency, formatDate } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { DetailSection, DefRow, DefEmpty } from '@/components/ui/detail-section'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState, LoadError, NotFoundState } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import JournalEntryAttachments from '@/components/bookkeeping/JournalEntryAttachments'
import JournalEntryTransactionLinks from '@/components/bookkeeping/JournalEntryTransactionLinks'
import BookingWhy from '@/components/bookkeeping/BookingWhy'
import JournalEntryStatusBadge, { useSourceTypeLabels } from '@/components/bookkeeping/JournalEntryStatusBadge'
import CorrectionEntryDialog from '@/components/bookkeeping/CorrectionEntryDialog'
import CorrectOpeningBalanceDialog from '@/components/bookkeeping/CorrectOpeningBalanceDialog'
import SplitOpeningBalanceDialog from '@/components/bookkeeping/SplitOpeningBalanceDialog'
import StrikeLinesDialog from '@/components/bookkeeping/StrikeLinesDialog'
import CorrectMetadataDialog from '@/components/bookkeeping/CorrectMetadataDialog'
import EditDraftEntryDialog from '@/components/bookkeeping/EditDraftEntryDialog'
import RecordateEntryDialog from '@/components/bookkeeping/RecordateEntryDialog'
import CorrectionChain from '@/components/bookkeeping/CorrectionChain'
import RetagLineDialog, { type RetagLine } from '@/components/dimensions/RetagLineDialog'
import { ManualAccrualDialog, type ManualAccrualPrefill } from '@/components/bookkeeping/ManualAccrualDialog'
import { dimensionDisplayName } from '@/components/dimensions/dimension-label'
import { basDeferralDirection } from '@/lib/bookkeeping/result-account-ranges'
import { useCompanySettings } from '@/components/settings/useSettings'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Badge } from '@/components/ui/badge'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { downloadFile } from '@/lib/browser/download-file'
import { failureDescription } from '@/lib/browser/action-failure'
import { useDimensions, useFiscalPeriods } from '@/lib/reference-data/hooks'
import { verifikatAccountHref } from '@/lib/reports/report-drilldown'
import { DetailPager } from '@/components/common/DetailPager'
import { listContextKey } from '@/lib/navigation/list-context'
import { useListReturnHref } from '@/lib/hooks/use-detail-pager'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { useAttribution } from '@/lib/attribution/use-attribution'
import type { JournalEntry, JournalEntryLine } from '@/types'
import type { UnderlagReference } from '@/lib/core/bookkeeping/journal-entry-references'
import type { VoucherOwner } from '@/lib/core/bookkeeping/voucher-owner'
import { OwnedVoucherActionDialog } from '@/components/bookkeeping/OwnedVoucherActionDialog'
import { useReverseJournalEntry } from '@/components/bookkeeping/use-reverse-journal-entry'
import type { SieDeleteBlock, SpendItemDeleteBlock } from '@/lib/core/bookkeeping/voucher-delete-guard'
import { correctionPaths, isCurrencyRevaluation } from '@/lib/core/bookkeeping/correction-paths'
import { draftVoucherPreviewer } from '@/lib/bookkeeping/draft-voucher-preview'
import { DetailPageSkeleton } from '@/components/common/DetailPageSkeleton'
import { DOCUMENT_SPLIT_GRID, DocumentSplitDivider, useDocumentSplit } from '@/components/bookkeeping/DocumentSplit'

// Snapshot of a struck line, as stored in journal_entry_rattelse_log.
type StruckLineSnapshot = {
  id: string
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  line_description: string | null
  sort_order: number
}

type RattelseLogRow = {
  id: string
  rattelse_type: 'metadata' | 'lines'
  old_description: string | null
  new_description: string | null
  old_entry_date: string | null
  new_entry_date: string | null
  struck_lines: StruckLineSnapshot[] | null
  added_lines: StruckLineSnapshot[] | null
  actor: string | null
  // Resolved server-side from profiles (rattelse-log route); null when the
  // actor is unknown or the lookup failed.
  actor_label: string | null
  created_at: string
  // 'sie_import': correction history carried by the imported SIE file
  // (#BTRANS/#RTRANS); the source system's signature stands in for the actor.
  source?: 'user' | 'sie_import' | null
  external_signature?: string | null
}

type PeriodStatus = 'open' | 'locked' | 'closed'

// Ledger amounts render as plain sv-SE numbers with two decimals (no currency
// suffix), the same way the verifikat list's line tables do.
const fmtAmount = (value: number | string): string => formatAmount(Number(value))

export default function JournalEntryDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  const router = useRouter()
  const { canWrite } = useCanWrite()
  const companyContext = useCompanyOptional()
  const company = companyContext?.company ?? null
  const isOwnerOrAdmin = companyContext?.role === 'owner' || companyContext?.role === 'admin'
  // Back to the verifikat list as it was when this verifikat was opened from
  // it: its filters, search and page (crm#1998).
  const listHref = useListReturnHref(listContextKey('bookkeeping', company?.id), '/bookkeeping', id)
  const { toast } = useToast()
  const errorLocale = useLocale() as ErrorLocale
  const t = useTranslations('journal_detail')
  const tCommon = useTranslations('common')
  const tNav = useTranslations('nav')
  const tCorrection = useTranslations('journal_correction')
  const tAccruals = useTranslations('accruals')
  const { format: attribute } = useAttribution()
  const sourceTypeLabels = useSourceTypeLabels()
  const [entry, setEntry] = useState<JournalEntry | null>(null)
  const [chain, setChain] = useState<JournalEntry[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // A verifikat that does not exist (404) is not a failed read to retry.
  const [notFound, setNotFound] = useState(false)
  const [showCorrection, setShowCorrection] = useState(false)
  const [showCorrectIB, setShowCorrectIB] = useState(false)
  const [showSplitIB, setShowSplitIB] = useState(false)
  // The accounts the year opens on that this IB verifikat does not name, when
  // its mark as the IB can be taken away (the chain route reads it).
  const [ibLeavesOut, setIbLeavesOut] = useState<string[]>([])
  const [showUnmarkIB, setShowUnmarkIB] = useState(false)
  const [showStrikeLines, setShowStrikeLines] = useState(false)
  const [showCorrectMetadata, setShowCorrectMetadata] = useState(false)
  const [rattelseLog, setRattelseLog] = useState<RattelseLogRow[]>([])
  // Lock state of the period covering entry_date, from the period-status
  // preview endpoint. Decides which correction paths the Rätta menu offers
  // (correctionPaths): inline rättelse, and the promoted "Stryk rader"
  // button, only while the period is open; anything else or unknown offers
  // only the paths that book past a lock.
  const [periodStatus, setPeriodStatus] = useState<PeriodStatus | null>(null)
  // The entry's own fiscal period closed or locked: the period lock trigger
  // refuses every write to the row, the note included (crm#1234). Not the
  // company lock date: it holds a date and a posting, so a note behind it
  // is still saved.
  const [noteLock, setNoteLock] = useState<'closed' | 'locked' | null>(null)
  // The filed momsperiod the verifikat is dated in, from the same answer: a
  // rättelse, a struck line, a new date or a storno there changes a
  // declaration already filed, and the Rätta menu says so before the choice.
  const [filedVat, setFiledVat] = useState<{
    tax_period: string
    filed_on: string
    period_start: string
    period_end: string
  } | null>(null)
  // Monotonic id of the latest fetchData run. The period-status fetch is not
  // awaited, and fetchData re-runs on every id change and after every dialog
  // success, so an earlier response can resolve last; only the response that
  // belongs to the most recent run may set periodStatus.
  const periodStatusRequestRef = useRef(0)
  const [showEdit, setShowEdit] = useState(false)
  const [showRecordate, setShowRecordate] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showReverseConfirm, setShowReverseConfirm] = useState(false)
  // Non-null when the server refused the storno with CORRECTION_CHAIN_TOO_DEEP:
  // holds the reported chain depth and opens the bypass confirm ("Återför ändå").
  const [reverseDeepChainDepth, setReverseDeepChainDepth] = useState<number | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [isCommitting, setIsCommitting] = useState(false)
  // Confirm-before-posting (convention 10). The list already gates this exact
  // action; the detail page used to fire the commit straight from the button.
  const [showCommitConfirm, setShowCommitConfirm] = useState(false)
  const [commitVoucherPreview, setCommitVoucherPreview] = useState<string | null>(null)
  const [isLastInSeries, setIsLastInSeries] = useState(false)
  // Set when the database refuses deleting this verifikat whatever the user
  // does (an SIE-imported verifikat, or the storno of an undone SIE import):
  // no "Radera verifikat" then, only where to go instead (PH 212).
  const [deleteBlock, setDeleteBlock] = useState<SieDeleteBlock | null>(null)
  // The verifikat a booked transition to K3 was posted with (the chain
  // route reads k3TransitionRecordsVoucher): the database keeps its lines and
  // its date and never deletes it, so neither is offered, only its text and
  // the storno that opens the transition again.
  const [k3TransitionVoucher, setK3TransitionVoucher] = useState(false)
  // A card expense's verifikat the database refuses to delete (the chain
  // route reads spend_item_entry_delete_refusal): the one a card expense is
  // linked to, corrected by storno, or a storno that released one, which
  // stays. No "Radera verifikat" then, only what to do instead.
  const [spendItemDeleteBlock, setSpendItemDeleteBlock] = useState<SpendItemDeleteBlock | null>(null)
  // null until the list is read whole: a failed read is not "none".
  const [attachmentCount, setAttachmentCount] = useState<number | null>(null)
  const [attachmentsComplete, setAttachmentsComplete] = useState(false)
  const onAttachmentCount = useCallback((count: number | null, complete: boolean) => {
    setAttachmentCount(count)
    setAttachmentsComplete(complete)
  }, [])
  const [attachmentsRead, setAttachmentsRead] = useState(false)
  const onAttachmentsRead = useCallback(() => setAttachmentsRead(true), [])
  // The width the underlag panel takes beside the verifikat: the person's, as
  // on the booking screen (DocumentSplit).
  const documentSplit = useDocumentSplit()
  const [references, setReferences] = useState<UnderlagReference[]>([])
  const [referencesFailed, setReferencesFailed] = useState(false)
  // The object the verifikat books (an invoice, a periodisering, ...), from
  // the references GET: Vänd and Rätta lead with its own action first.
  const [owner, setOwner] = useState<VoucherOwner | null>(null)
  const [ownedIntent, setOwnedIntent] = useState<'reverse' | 'correct_lines' | 'correct_date' | null>(null)
  const [editingNotes, setEditingNotes] = useState(false)
  const [notesValue, setNotesValue] = useState('')
  const [savingNotes, setSavingNotes] = useState(false)
  // Dimension registry, fetched once when any line carries a dimensions map:
  // used to resolve display names for the per-line dimension text
  // ('Kostnadsställe: Butik') and the retag history; it falls back to raw
  // codes when the fetch fails or a code is unregistered.
  // Dimension names for tagged lines, from the session-cached registry
  // (lib/reference-data); null until it is there, raw codes render meanwhile.
  const { dimensions } = useDimensions()
  const { periods: fiscalPeriods } = useFiscalPeriods()
  const registryDims = dimensions.length > 0 ? dimensions : null
  // Tier-2 retro-tagging (dimensions plan PR6): pencil on posted lines opens
  // the audited retag dialog; the log renders as a history section below.
  // Both render only when dimensions are enabled for the company.
  const { settings } = useCompanySettings()
  const dimensionsEnabled = settings?.dimensions_enabled === true
  const [retagLine, setRetagLine] = useState<RetagLine | null>(null)
  const [accrualPrefill, setAccrualPrefill] = useState<ManualAccrualPrefill | null>(null)
  const [retagLog, setRetagLog] = useState<
    { id: string; line_id: string; old_dimensions: Record<string, string>; new_dimensions: Record<string, string>; reason: string; created_at: string }[]
  >([])

  const fetchData = useCallback(async () => {
    setIsLoading(true)
    setError(null)
    setNotFound(false)
    try {
      const [chainRes, refsRes, retagRes, rattelseRes] = await Promise.all([
        fetch(`/api/bookkeeping/journal-entries/${id}/chain`),
        fetch(`/api/bookkeeping/journal-entries/${id}/references`),
        fetch(`/api/bookkeeping/journal-entries/${id}/retag-log`),
        fetch(`/api/bookkeeping/journal-entries/${id}/rattelse-log`),
      ])
      if (retagRes.ok) {
        const retagPayload = await retagRes.json()
        setRetagLog(Array.isArray(retagPayload.data) ? retagPayload.data : [])
      }
      if (rattelseRes.ok) {
        const rattelsePayload = await rattelseRes.json()
        setRattelseLog(Array.isArray(rattelsePayload.data) ? rattelsePayload.data : [])
      }
      if (chainRes.status === 404) {
        setEntry(null)
        setNotFound(true)
        return
      }
      if (!chainRes.ok) {
        const failure = await chainRes.json().catch(() => null)
        setError(getErrorMessage(failure, { fallback: t('error_load_failed') }))
        return
      }
      const { data } = await chainRes.json()
      setEntry(data.entry)
      setChain(data.chain)
      setIsLastInSeries(data.is_last_in_series ?? false)
      setDeleteBlock(data.delete_block ?? null)
      setK3TransitionVoucher(data.k3_transition_voucher === true)
      setSpendItemDeleteBlock(data.spend_item_delete_block ?? null)
      setIbLeavesOut(data.opening_balance_leaves_out ?? [])
      // Period lock state for the entry's date, best-effort and not awaited
      // (the page paints without it): the endpoint fails closed (a lookup
      // failure reads as 'locked'), and a missing answer offers only the
      // correction that books past a lock.
      setPeriodStatus(null)
      setNoteLock(null)
      setFiledVat(null)
      const periodRequest = ++periodStatusRequestRef.current
      void fetch(
        `/api/bookkeeping/fiscal-periods/period-status?date=${encodeURIComponent(data.entry.entry_date)}`,
      )
        .then(async (periodRes) => {
          if (!periodRes.ok) return
          const { data: period } = await periodRes.json()
          // A newer fetchData has run since; its own response owns the state.
          if (periodRequest !== periodStatusRequestRef.current) return
          const status = period?.status
          setPeriodStatus(status === 'open' || status === 'locked' || status === 'closed' ? status : null)
          setNoteLock(
            status === 'closed'
              ? 'closed'
              : status === 'locked' && period?.period_id && !period?.lock_date
                ? 'locked'
                : null,
          )
          const filed = period?.filed_vat
          setFiledVat(
            filed &&
              typeof filed.tax_period === 'string' &&
              typeof filed.filed_on === 'string' &&
              typeof filed.period_start === 'string' &&
              typeof filed.period_end === 'string'
              ? { tax_period: filed.tax_period, filed_on: filed.filed_on, period_start: filed.period_start, period_end: filed.period_end }
              : null,
          )
        })
        .catch(() => {
          if (periodRequest === periodStatusRequestRef.current) setPeriodStatus(null)
        })
      // Underlag references (linked invoices), best-effort; the verifikat still
      // renders if this fails, it just falls back to documents-only.
      setReferencesFailed(!refsRes.ok)
      if (refsRes.ok) {
        const { data: refData } = await refsRes.json()
        setReferences(refData?.references ?? [])
        setOwner(refData?.owned_by ?? null)
      } else {
        setReferences([])
        setOwner(null)
      }
    } catch {
      setError(t('error_load_failed'))
    } finally {
      setIsLoading(false)
    }
  }, [id, t])

  const saveNotes = useCallback(async (value: string) => {
    setSavingNotes(true)
    try {
      const res = await fetch(`/api/bookkeeping/journal-entries/${id}/notes`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: value || null }),
      })
      if (res.ok) {
        setEntry(prev => prev ? { ...prev, notes: value || null } : prev)
        setEditingNotes(false)
      } else {
        // The refusal says why (a closed or locked period), not just that it failed.
        const result = await res.json().catch(() => null)
        toast({
          title: t('toast_save_note_failed'),
          ...(result ? { description: getErrorMessage(result, { context: 'journal_entry' }) } : {}),
          variant: 'destructive',
        })
      }
    } catch {
      toast({ title: t('toast_save_note_failed'), variant: 'destructive' })
    } finally {
      setSavingNotes(false)
    }
  }, [id, toast, t])

  // Open the confirm dialog and fetch the predicted voucher number, in the
  // draft's own period and series. The prediction is indicative (numbers are
  // assigned atomically at commit); the success toast always shows the real
  // one. Mirrors JournalEntryList.
  const [previewDraftVoucher] = useState(() => draftVoucherPreviewer(setCommitVoucherPreview))
  const openCommitConfirm = useCallback(() => {
    setShowCommitConfirm(true)
    if (!entry) {
      setCommitVoucherPreview(null)
      return
    }
    previewDraftVoucher(entry)
  }, [entry, previewDraftVoucher])

  // The commit meets the booking-time voucher warnings (useCommitDraft).
  const onDraftPosted = useCallback(
    async (posted: { voucher_series?: string | null; voucher_number?: number | null } | null) => {
      toast({
        title: t('toast_posted_title'),
        description: t('toast_posted_description', { voucher: formatVoucher(posted ?? {}) }),
      })
      await fetchData()
    },
    [toast, t, fetchData],
  )
  const onDraftCommitFailed = useCallback(
    (result: unknown) => {
      toast({ title: t('toast_post_failed'), description: getErrorMessage(result, { context: 'journal_entry' }), variant: 'destructive' })
    },
    [toast, t],
  )
  const { commit: commitDraft, dialog: commitWarningsDialog } = useCommitDraft({ onPosted: onDraftPosted, onFailed: onDraftCommitFailed })

  const handleCommit = useCallback(async () => {
    setIsCommitting(true)
    try {
      await commitDraft(id)
    } catch {
      toast({ title: t('toast_post_failed_generic'), variant: 'destructive' })
    } finally {
      setIsCommitting(false)
    }
  }, [id, toast, t, commitDraft])

  const handleDelete = useCallback(async () => {
    setIsDeleting(true)
    try {
      // The status this page shows and the dialog described: a draft posted
      // since the page was read is refused instead of deleted.
      const query = entry ? `?expected_status=${encodeURIComponent(entry.status)}` : ''
      const res = await fetch(`/api/bookkeeping/journal-entries/${id}${query}`, { method: 'DELETE' })
      const result = await res.json()
      if (res.ok) {
        const wasDraft = result.data?.was_draft === true
        toast({
          title: wasDraft ? t('toast_delete_draft_title') : t('toast_delete_entry_title'),
          description: wasDraft
            ? t('toast_delete_draft_description')
            : t('toast_delete_entry_description', { voucher: formatVoucher(result.data ?? {}) }),
        })
        router.push(listHref)
      } else {
        toast({ title: t('toast_delete_failed'), description: getErrorMessage(result, { context: 'journal_entry' }), variant: 'destructive' })
        setShowDeleteConfirm(false)
        if (result?.error?.code === 'JOURNAL_ENTRY_STATUS_CHANGED') void fetchData()
      }
    } catch {
      toast({ title: t('toast_delete_failed_generic'), variant: 'destructive' })
      setShowDeleteConfirm(false)
    } finally {
      setIsDeleting(false)
    }
  }, [id, entry, router, toast, t, listHref, fetchData])

  // The verifikation as a PDF (rows, sums, underlag by name, rättelser). The
  // server names the file; a refusal comes back as a toast, never as a saved
  // JSON file.
  const [isDownloadingPdf, setIsDownloadingPdf] = useState(false)
  const handleDownloadPdf = useCallback(async () => {
    setIsDownloadingPdf(true)
    try {
      const result = await downloadFile({
        url: `/api/bookkeeping/journal-entries/${id}/pdf`,
        filename: 'verifikation.pdf',
        preferServerFilename: true,
        locale: errorLocale,
        errorContext: 'journal_entry',
      })
      if (!result.ok) {
        toast({
          title: t('toast_pdf_failed'),
          description: failureDescription(result, {
            timeout: tCommon('download_timeout'),
            network: tCommon('download_network'),
          }),
          variant: 'destructive',
        })
      }
    } finally {
      setIsDownloadingPdf(false)
    }
  }, [id, errorLocale, toast, t, tCommon])

  // Pure reversal (storno), shared with the journal list (useReverseJournalEntry).
  const { reverse, isReversing } = useReverseJournalEntry({
    onReversed: async () => {
      setShowReverseConfirm(false)
      setReverseDeepChainDepth(null)
      await fetchData()
    },
    onDeepChain: (depth) => {
      setShowReverseConfirm(false)
      setReverseDeepChainDepth(depth)
    },
  })
  const handleReverse = useCallback(
    (allowDeepChain = false) => reverse(id, allowDeepChain),
    [reverse, id],
  )

  const handleUnmarkIB = useCallback(async () => {
    try {
      const res = await fetch(`/api/bookkeeping/journal-entries/${id}/opening-balance-mark`, { method: 'DELETE' })
      if (!res.ok) {
        const failure = await res.json().catch(() => null)
        toast({ title: t('unmark_opening_balance_failed'), description: getErrorMessage(failure, { statusCode: res.status }), variant: 'destructive' })
        return
      }
      toast({ title: t('unmark_opening_balance_done') })
      void fetchData()
    } catch {
      toast({ title: t('unmark_opening_balance_failed'), variant: 'destructive' })
    }
  }, [id, toast, t, fetchData])

  useEffect(() => {
    fetchData()
  }, [fetchData])

  if (isLoading) {
    return <DetailPageSkeleton layout="voucher" />
  }

  if (error || !entry) {
    return (
      <div className="space-y-8">
        {/* NotFoundState carries the way back itself. */}
        {!notFound && (
          <Link
            href={listHref}
            className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowLeftIcon className="h-4 w-4" />
            {t('back')}
          </Link>
        )}
        {error ? (
          <LoadError title={error} onRetry={() => void fetchData()} />
        ) : notFound ? (
          <NotFoundState
            title={t('error_not_found')}
            description={t('not_found_hint')}
            backHref={listHref}
            backLabel={t('back')}
          />
        ) : (
          <EmptyState title={t('error_not_found')} />
        )}
      </div>
    )
  }

  const lines = ((entry.lines || []) as JournalEntryLine[])
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order)

  const totalDebit = lines.reduce((sum, l) => sum + (Number(l.debit_amount) || 0), 0)

  const foreignLines = lines.filter(l => l.currency && l.currency !== 'SEK' && l.amount_in_currency != null)
  const hasForeignCurrency = foreignLines.length > 0
  // For the summary: use the first foreign line's data (the settlement line)
  const foreignCurrency = hasForeignCurrency ? foreignLines[0].currency! : null
  const foreignTotal = hasForeignCurrency ? Math.abs(Number(foreignLines[0].amount_in_currency) || 0) : 0
  const foreignExchangeRate = hasForeignCurrency ? (Number(foreignLines[0].exchange_rate) || null) : null

  // A correction is itself a regular posted verifikation and can be corrected
  // again (BFL 5 kap. 5 §, the chain just grows). Storno entries are pure
  // reversals and cannot be corrected directly; the user walks to the latest
  // correction (or the original) and corrects that one. A verifikat corrected
  // by a storno in a later open period keeps status 'posted' (its locked year
  // takes no write); the posted storno in its chain says it is done.
  const stornoedInLaterPeriod = chain.some((linked) => linked.reverses_id === entry.id && linked.status === 'posted')
  const canCorrect = entry.status === 'posted' && entry.source_type !== 'storno' && !stornoedInLaterPeriod

  // The correction paths that apply to this verifikat now (one definition,
  // lib/core/bookkeeping/correction-paths.ts): inline rättelse first in an
  // open, unlocked period with the storno paths still there; past a lock, a
  // close or the lock date only Rätta rader, moved to the first open period.
  // A path the server would refuse is not offered.
  const paths = correctionPaths({
    status: entry.status,
    source_type: entry.source_type,
    source_id: entry.source_id,
    stornoed: stornoedInLaterPeriod,
    periodStatus,
    k3TransitionVoucher,
  })

  // Struck lines (from the immutable rättelse log) render inline in the
  // lines table with strikethrough, Fortnox-style: the original stays
  // visible per BFL 5 kap 5 § even though it no longer counts.
  const struckDisplayLines = rattelseLog
    .filter((r) => r.rattelse_type === 'lines')
    .flatMap((r) =>
      (r.struck_lines ?? []).map((s) => ({
        ...s,
        struck_at: r.created_at,
        struck_by: r.source === 'sie_import' ? (r.external_signature ?? null) : r.actor_label,
        imported: r.source === 'sie_import',
      }))
    )

  // The struck marker beside a struck row: who and when at a glance, the
  // date alone when the actor could not be resolved. Imported history has no
  // "when" (SIE carries only the signature), so it says where instead.
  const struckMarker = (s: { struck_at: string; struck_by: string | null; imported?: boolean }) => {
    if (s.imported) {
      return s.struck_by
        ? t('struck_marker_imported_by', { actor: s.struck_by })
        : t('struck_marker_imported')
    }
    return s.struck_by
      ? t('struck_marker_by', { date: formatDate(s.struck_at), actor: s.struck_by })
      : t('struck_marker', { date: formatDate(s.struck_at) })
  }

  // Live and struck lines interleaved by original position.
  const displayRows: Array<
    | { kind: 'live'; line: JournalEntryLine }
    | { kind: 'struck'; line: StruckLineSnapshot & { struck_at: string; struck_by: string | null; imported?: boolean } }
  > = [
    ...lines.map((l) => ({ kind: 'live' as const, line: l })),
    ...struckDisplayLines.map((s) => ({ kind: 'struck' as const, line: s })),
  ].sort(
    (a, b) =>
      (a.line.sort_order ?? 0) - (b.line.sort_order ?? 0) ||
      // On a sort_order tie the struck original renders above its replacement.
      (a.kind === 'struck' ? -1 : 0) - (b.kind === 'struck' ? -1 : 0)
  )

  // An opening-balance verifikat must be corrected through the IB-aware flow
  // (storno + rebook + relink the period's opening_balance_entry_id), never the
  // generic "Rätta rader": that books a `correction` entry but leaves the
  // period pointing at the stornoed IB, so the Balansrapport "Ingående balans"
  // column goes stale. Only surface it on the *active* IB (posted; stornoed
  // predecessors are `reversed`, so exactly one posted IB exists per period).
  const isOpeningBalance = entry.source_type === 'opening_balance' && entry.status === 'posted'

  // Include current entry in the chain for the visualization
  const fullChain = [entry, ...chain]

  // Display-only dimension text for a line (e.g. 'Kostnadsställe: Butik ·
  // Projekt: P001'). Every dimension is prefixed by its registry name
  // (dimensionDisplayName), the system pair included, so a custom dimension
  // reads like the built-in ones. Value names resolve through the registry
  // when loaded; raw codes otherwise. Muted text, not chips: dimensions are
  // normal data on a line, and chips mark exceptions only. Stays Swedish
  // (verifikat surface).
  const renderDimensions = (line: JournalEntryLine) => {
    const entries = Object.entries(line.dimensions ?? {})
      .filter(([, code]) => code)
      .sort(([a], [b]) => Number(a) - Number(b))
    if (entries.length === 0) return null
    const text = entries
      .map(([dimNo, code]) => {
        const dim = registryDims?.find((d) => String(d.sie_dim_no) === dimNo)
        const value = dim?.values.find((v) => v.code === code)
        const hasName = !!value && value.name !== '' && value.name !== value.code
        return `${dimensionDisplayName(registryDims, dimNo)}: ${hasName ? value.name : code}`
      })
      .join(' · ')
    return (
      // data-ph-mask: dimension names and codes are user data. No title
      // attribute: replay masking covers text nodes, not attributes, so
      // a title tooltip would ship the masked content in the clear.
      <span data-ph-mask="" className="block text-xs text-muted-foreground">
        {text}
      </span>
    )
  }

  const retagButton = (line: JournalEntryLine) =>
    dimensionsEnabled && canWrite && entry.status === 'posted' ? (
      <button
        type="button"
        onClick={() => setRetagLine(line as unknown as RetagLine)}
        className="rounded-sm p-1 text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground"
        aria-label="Ändra dimensioner"
        title="Ändra dimensioner (påverkar endast internredovisningen)"
      >
        <PencilIcon className="h-3 w-3" />
      </button>
    ) : null

  // "Periodisera" only on a line that put an amount on a förutbetald account
  // (a debit on 1710-1740/1790, a credit on 2970-2979): the dialog prefills
  // what remains on the account, read from the ledger.
  const accrualButton = (line: JournalEntryLine) => {
    const direction = basDeferralDirection(line.account_number)
    if (!canWrite || entry.status !== 'posted' || !direction) return null
    const net = Number(line.debit_amount ?? 0) - Number(line.credit_amount ?? 0)
    if (direction === 'expense' ? net <= 0 : net >= 0) return null
    return (
      <button
        type="button"
        className="rounded-sm px-1 text-xs text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground"
        onClick={() => setAccrualPrefill({
          direction,
          balance_account: line.account_number,
          description: entry.description ?? '',
          origin_journal_entry_id: entry.id,
          origin_label: formatVoucher(entry),
        })}
      >
        {tAccruals('line_action')}
      </button>
    )
  }

  // Title in the serif: the voucher label for posted entries, a plain
  // "Utkast till verifikat" while the number is still unassigned.
  const title = entry.status === 'draft' ? t('title_draft') : t('title', { label: formatVoucher(entry) })

  // The posting date lives once, in Detaljer ("Bokförd"), not also here.
  const metaParts = [formatDate(entry.entry_date), entry.description].filter(Boolean)

  // Header actions (convention 9): the one next step as a filled button, at
  // most a couple of quiet secondaries, everything else in the ⋯ menu. The
  // old surface offered no actions at all on reversed/cancelled entries; keep
  // that gate for every write. The PDF is a read: every numbered verifikat
  // has one, a reversed one too.
  const showActions = entry.status === 'posted' || entry.status === 'draft'
  const pdfOffered = entry.status !== 'draft' && !!entry.voucher_number
  const deleteOffered = showActions && (entry.status === 'draft' || isLastInSeries)
  const showDelete = deleteOffered && !deleteBlock && !k3TransitionVoucher && !spendItemDeleteBlock
  // A year closed with a year-end closing takes no write (crm#1290): the
  // group says so and how to reopen it, beside the one path that still books.
  const yearClosed = periodStatus === 'closed'
  const showRattelseGroup =
    canCorrect && !isOpeningBalance && (paths.inline.length > 0 || paths.storno.length > 0 || yearClosed)
  // Inline rättelse is the normal correction path while the period is open,
  // so "Stryk rader" is promoted to a visible secondary button there (#1554:
  // a user who never opens the ⋯ menu concluded the feature did not exist).
  // The ⋯ item stays, so the menu remains the complete action list.
  const showStrikeButton = showRattelseGroup && paths.inline.includes('strike_lines')

  const underlagAside = (() => {
    const parts = [
      attachmentCount ? t('attachments_count', { count: attachmentCount }) : null,
      references.length > 0 ? t('references_count', { count: references.length }) : null,
    ].filter(Boolean)
    const held = parts.length > 0 ? <span className="text-xs tabular-nums text-muted-foreground">{parts.join(' · ')}</span> : undefined
    // "None" only when both were read. The list says itself that its own read failed.
    if (!attachmentsComplete) return held
    if (!referencesFailed) return held ?? <AttnLine>{t('no_attachments')}</AttnLine>
    return (
      <div className="flex flex-wrap items-baseline justify-end gap-x-4 gap-y-1">
        {held}
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchData() }}>{t('references_load_failed')}</AttnLine>
      </div>
    )
  })()

  const statusChips = (
    <>
      <JournalEntryStatusBadge entry={entry} showStatus={entry.status !== 'posted'} />
      {rattelseLog.length > 0 && (
        <Badge variant="outline" title={t('rattelse_history_title')}>
          Rättad
        </Badge>
      )}
    </>
  )

  return (
    <div className="space-y-8 stagger-enter">
      {/* Header: title, status chips only for deviations (a plain posted
          verifikat carries none), a quiet meta line, the next step right.
          The page-header hooks turn it into the top bar, like the invoice
          detail page: the sidebar says where we are, so there is no back
          link, and the prev/next pager sits in the bar. */}
      <RecordHeader
        parent={{ label: tNav('v3_vouchers'), href: listHref }}
        title={title}
        // The title carries the voucher number, the facts the entry description.
        mask
        help={
          // Convention 7: which correction track applies when, behind the "?"
          <HelpPopover>
            <p>{t('help_rattelse_tracks_open')}</p>
            <p className="mt-2">{t('help_rattelse_tracks_locked')}</p>
          </HelpPopover>
        }
        status={statusChips}
        facts={metaParts.join(' · ')}
        actions={<>
          <DetailPager
            contextKey={listContextKey('bookkeeping', company?.id)}
            basePath="/bookkeeping"
            currentId={id}
            className="shrink-0"
            // Arrow paging unmounts the page and would destroy an unsaved notes
            // draft; the textarea only guards arrows while it has focus, so gate
            // the keyboard bindings on the editing state itself.
            keyboard={!editingNotes}
          />
          {(showActions || pdfOffered) && (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {entry.status === 'draft' && (
                <Button size="toolbar"
                  variant="outline"
                  onClick={() => setShowEdit(true)}
                  disabled={!canWrite}
                  title={!canWrite ? t('read_only_tooltip') : undefined}
                >
                  {!canWrite ? <LockClosedIcon className="h-4 w-4" /> : <PencilIcon className="h-4 w-4" />}
                  {t('edit_draft')}
                </Button>
              )}
              {entry.status === 'draft' && (
                <Button size="toolbar"
                  onClick={openCommitConfirm}
                  disabled={!canWrite}
                  loading={isCommitting}
                  title={!canWrite ? t('read_only_tooltip') : undefined}
                >
                  {!canWrite && !isCommitting && <LockClosedIcon className="h-4 w-4" />}
                  {t('post')}
                </Button>
              )}
              {canCorrect && isOpeningBalance && (
                <Button size="toolbar"
                  variant="outline"
                  onClick={() => setShowCorrectIB(true)}
                  disabled={!canWrite}
                  title={!canWrite ? t('read_only_tooltip') : undefined}
                >
                  {!canWrite ? <LockClosedIcon className="h-4 w-4" /> : <PencilIcon className="h-4 w-4" />}
                  {t('correct_opening_balances')}
                </Button>
              )}
              {showStrikeButton && (
                <Button size="toolbar"
                  variant="outline"
                  onClick={() => setShowStrikeLines(true)}
                  disabled={!canWrite}
                  title={!canWrite ? t('read_only_tooltip') : undefined}
                >
                  {!canWrite ? <LockClosedIcon className="h-4 w-4" /> : <ScissorsIcon className="h-4 w-4" />}
                  {t('strike_lines')}
                </Button>
              )}

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-toolbar" aria-label={tCommon('more_options')} data-topbar-overflow-host="">
                    <EllipsisHorizontalIcon className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-[240px]">
                  {/* On a phone the bar's other actions are listed here first. */}
                  <PageHeaderOverflowItems />
                  {pdfOffered && (
                    <DropdownMenuItem onSelect={() => void handleDownloadPdf()} disabled={isDownloadingPdf}>
                      <ArrowDownTrayIcon className="h-4 w-4" />
                      {t('download_pdf')}
                    </DropdownMenuItem>
                  )}
                  {/* Copy is not status-gated: it only prefills a fresh manual
                      draft (no voucher number, date or attachments carried over),
                      so it is offered on drafts too, matching the list surfaces. */}
                  {showActions && (
                    <DropdownMenuItem asChild disabled={!canWrite}>
                      <Link href={`/bookkeeping?copy_from=${entry.id}`}>
                        <Square2StackIcon className="h-4 w-4" />
                        {t('copy_entry')}
                      </Link>
                    </DropdownMenuItem>
                  )}
                  {/* "Dela upp IB per projekt" (#3313): the IB verifikat's
                      own inline rättelse; the dialog previews first and the
                      server refuses a year that does not allow it. */}
                  {canCorrect && isOpeningBalance && entry.fiscal_period_id && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={() => setShowSplitIB(true)} disabled={!canWrite}>
                        <ScissorsIcon className="h-4 w-4" />
                        {t('split_opening_balance_per_project')}
                      </DropdownMenuItem>
                      {isOwnerOrAdmin && periodStatus === 'open' && ibLeavesOut.length > 0 && (
                        <DropdownMenuItem onSelect={() => setShowUnmarkIB(true)} disabled={!canWrite}>
                          <ArrowUturnLeftIcon className="h-4 w-4" />
                          {t('unmark_opening_balance')}
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                  {showRattelseGroup && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuLabel>{t('correct_menu')}</DropdownMenuLabel>
                      {yearClosed && (
                        <p className="max-w-64 px-2 pb-1.5 text-xs text-muted-foreground">
                          {t('correct_menu_year_closed')}
                        </p>
                      )}
                      {filedVat && periodStatus === 'open' && (
                        <p className="max-w-64 px-2 pb-1.5 text-xs text-muted-foreground">
                          {t('correct_menu_period_filed', { period: filedVat.tax_period, date: formatDate(filedVat.filed_on) })}
                        </p>
                      )}
                      {/* The K3 transition's verifikat: why Stryk rader,
                          Rätta rader and Rätta datum are not here and the
                          date stays, beside the Återför it points to. */}
                      {k3TransitionVoucher && paths.storno.includes('reverse') && (
                        <p className="max-w-64 px-2 pb-1.5 text-xs text-muted-foreground">
                          {t('correct_menu_k3_transition')}
                        </p>
                      )}
                      {/* A currency revaluation: why Rätta rader and Rätta
                          datum are not here, beside the Återför. */}
                      {isCurrencyRevaluation(entry) && paths.storno.includes('reverse') && (
                        <p className="max-w-64 px-2 pb-1.5 text-xs text-muted-foreground">
                          {t('correct_menu_currency_revaluation')}
                        </p>
                      )}
                      {/* Inside the same verifikat first; the storno paths
                          after the line, past a lock only Rätta rader. */}
                      {paths.inline.includes('strike_lines') && (
                        <DropdownMenuItem onSelect={() => setShowStrikeLines(true)} disabled={!canWrite}>
                          <ScissorsIcon className="h-4 w-4" />
                          {t('strike_lines')}
                        </DropdownMenuItem>
                      )}
                      {paths.inline.includes('correct_metadata') && (
                        <DropdownMenuItem onSelect={() => setShowCorrectMetadata(true)} disabled={!canWrite}>
                          <PencilSquareIcon className="h-4 w-4" />
                          {t('correct_metadata')}
                        </DropdownMenuItem>
                      )}
                      {paths.inline.length > 0 && paths.storno.length > 0 && <DropdownMenuSeparator />}
                      {paths.storno.includes('correct_lines') && (
                        <DropdownMenuItem onSelect={() => (owner ? setOwnedIntent('correct_lines') : setShowCorrection(true))} disabled={!canWrite}>
                          <PencilIcon className="h-4 w-4" />
                          {t('correct_lines')}
                        </DropdownMenuItem>
                      )}
                      {paths.storno.includes('correct_date') && (
                        <DropdownMenuItem onSelect={() => (owner ? setOwnedIntent('correct_date') : setShowRecordate(true))} disabled={!canWrite}>
                          <CalendarDaysIcon className="h-4 w-4" />
                          {t('correct_date')}
                        </DropdownMenuItem>
                      )}
                      {paths.storno.includes('reverse') && (
                        <DropdownMenuItem onSelect={() => (owner ? setOwnedIntent('reverse') : setShowReverseConfirm(true))} disabled={!canWrite}>
                          <ArrowUturnLeftIcon className="h-4 w-4" />
                          {t('reverse_action')}
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                  {deleteOffered && deleteBlock && (
                    <>
                      <DropdownMenuSeparator />
                      <p className="max-w-64 px-2 py-1.5 text-xs text-muted-foreground">
                        {deleteBlock === 'sie_batch_entry'
                          ? t('delete_blocked_sie_batch')
                          : t('delete_blocked_sie_undo_storno')}
                      </p>
                    </>
                  )}
                  {deleteOffered && k3TransitionVoucher && (
                    <>
                      <DropdownMenuSeparator />
                      <p className="max-w-64 px-2 py-1.5 text-xs text-muted-foreground">
                        {t('delete_blocked_k3_transition')}
                      </p>
                    </>
                  )}
                  {deleteOffered && spendItemDeleteBlock && (
                    <>
                      <DropdownMenuSeparator />
                      <p className="max-w-64 px-2 py-1.5 text-xs text-muted-foreground">
                        {spendItemDeleteBlock === 'spend_item_link'
                          ? t('delete_blocked_spend_item_link')
                          : t('delete_blocked_spend_item_storno')}
                      </p>
                    </>
                  )}
                  {showDelete && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onSelect={() => setShowDeleteConfirm(true)}
                        disabled={!canWrite}
                        className="text-destructive focus:text-destructive"
                      >
                        <TrashIcon className="h-4 w-4" />
                        {entry.status === 'draft' ? t('delete_draft') : t('delete_entry')}
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </>}
      />

      {/* The underlag in a fixed panel: beside the verifikat once
          the page is 960px wide, on the left as on the booking screen, sticky
          while the facts and lines scroll, its width the person's. Narrower
          it stacks under the lines, the underlag shown at once, never folded.
          The DOM order is the stacked one: facts and lines, underlag, the
          rest; the grid places them side by side. */}
      <div className="@container">
        <div
          {...documentSplit.gridProps}
          className={cn('grid grid-cols-1 gap-8', DOCUMENT_SPLIT_GRID.container, '@min-[960px]:grid-rows-[auto_1fr]')}
        >
          <div className="@container min-w-0 space-y-8 @min-[960px]:col-start-2 @min-[960px]:row-start-1">
            {/* Facts on the left, the internal note on the right, where the column has room for both. */}
            <div className="grid gap-x-12 gap-y-8 @min-[720px]:grid-cols-2">
              <DetailSection kicker={t('details_title')}>
                <DefRow label={t('field_voucher')}>
                  {entry.status === 'draft' ? <DefEmpty /> : <span className="tabular-nums">{formatVoucher(entry)}</span>}
                </DefRow>
                <DefRow label={t('field_date')}>
                  <span className="tabular-nums">{formatDate(entry.entry_date)}</span>
                </DefRow>
                <DefRow label={t('field_type')}>{sourceTypeLabels[entry.source_type] || entry.source_type}</DefRow>
                {/* The object the verifikat books, unless Underlag already links it. */}
                {owner && !references.some((ref) => ref.id === owner.owner_id) && (
                  <DefRow label={t('owned_by_field')}>
                    <Link href={owner.href} className="hover:underline">
                      {`${t(`owner_name_${owner.kind}`)} ${owner.label ?? ''}`.trim()}
                    </Link>
                  </DefRow>
                )}
                {/* The bank / skattekonto händelse behind the entry, when there is
                    one: followable in the other direction from "Visa verifikat". */}
                <JournalEntryTransactionLinks journalEntryId={entry.id} variant="detail" />
                {entry.source_voucher_series && entry.source_voucher_number != null && (
                  <DefRow label={t('field_source_voucher')}>
                    <span className="tabular-nums">
                      {formatVoucher({ voucher_series: entry.source_voucher_series, voucher_number: entry.source_voucher_number })}
                    </span>
                  </DefRow>
                )}
                {entry.committed_at && (
                  <DefRow label={t('field_posted_at')}>
                    <span className="tabular-nums">{formatDate(entry.committed_at)}</span>
                  </DefRow>
                )}
                {entry.committed_at && entry.committed_actor_type && (
                  <DefRow label={t('field_committed_by')}>
                    <span className="inline-flex items-center gap-1">
                      {entry.committed_actor_type !== 'user' && <CpuChipIcon className="h-4 w-4 shrink-0 text-muted-foreground" />}
                      {/* Who relayed the commit (committed_actor_*; commit_method
                          records how), named with the person it acted for:
                          committed_by, or the entry's user before it was stamped. */}
                      {attribute({
                        actorType: entry.committed_actor_type,
                        actorLabel: entry.committed_actor_label,
                        userId: entry.committed_by ?? entry.user_id,
                      })}
                    </span>
                  </DefRow>
                )}
                {/* Foreign-currency conversion audit: rate and original amount from
                    the settlement line, as plain facts beside the other details. */}
                {hasForeignCurrency && foreignCurrency && (
                  <>
                    <DefRow label={t('currency_rate')}>
                      <span className="tabular-nums">
                        {foreignExchangeRate
                          ? `1 ${foreignCurrency} = ${foreignExchangeRate.toLocaleString('sv-SE', { minimumFractionDigits: 4, maximumFractionDigits: 4 })} SEK`
                          : '-'}
                      </span>
                    </DefRow>
                    <DefRow label={t('currency_original_amount')}>
                      <span className="tabular-nums">{fmtAmount(foreignTotal)} {foreignCurrency}</span>
                    </DefRow>
                  </>
                )}
              </DetailSection>

              {/* Notes: internal metadata, not BFL verifikation content; editable
                  while the entry's period is open (a closed or locked period is
                  read-only, the note included). */}
              <DetailSection
                kicker={t('field_note')}
                aside={
                  !editingNotes && canWrite && !noteLock && entry.notes ? (
                    <button
                      type="button"
                      onClick={() => { setNotesValue(entry.notes || ''); setEditingNotes(true) }}
                      aria-label={t('edit_note_aria')}
                      className="text-xs text-muted-foreground transition-colors hover:text-foreground hover:underline"
                    >
                      {tCommon('edit')}
                    </button>
                  ) : undefined
                }
              >
                {editingNotes ? (
                  <div className="space-y-2">
                    <Textarea
                      value={notesValue}
                      onChange={(e) => setNotesValue(e.target.value)}
                      placeholder={t('note_placeholder')}
                      className="resize-none text-sm"
                      rows={3}
                      maxLength={2000}
                      autoFocus
                    />
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="ghost"
                        onClick={() => setEditingNotes(false)}
                        disabled={savingNotes}
                      >
                        {tCommon('cancel')}
                      </Button>
                      <Button
                        onClick={() => saveNotes(notesValue)}
                        loading={savingNotes}
                      >
                        {tCommon('save')}
                      </Button>
                    </div>
                  </div>
                ) : entry.notes ? (
                  // break-words: a pasted link or reference has no break point and
                  // ran past a phone's edge.
                  <p className="py-2 text-sm whitespace-pre-wrap break-words">{entry.notes}</p>
                ) : canWrite && !noteLock ? (
                  // An empty, editable note is an action, not a muted "Ingen
                  // anteckning" next to a quiet Ändra (accounted#183).
                  <div className="py-2">
                    <Button variant="outline" onClick={() => { setNotesValue(''); setEditingNotes(true) }}>
                      <ChatBubbleLeftIcon className="mr-2 h-4 w-4" />
                      {t('add_note')}
                    </Button>
                  </div>
                ) : (
                  <p className="py-2 text-sm text-muted-foreground">{t('no_note')}</p>
                )}
                {noteLock && !editingNotes && (
                  <p className="text-xs text-muted-foreground">
                    {t(noteLock === 'closed' ? 'note_period_closed' : 'note_period_locked')}
                  </p>
                )}
              </DetailSection>
            </div>

            {/* Lines: the list-page table idiom straight on the panel. */}
            <DetailSection
              kicker={t('lines_title')}
              aside={
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t('lines_count', { count: lines.length })}
                </span>
              }
            >
              <VoucherLinesTable
                swedish
                showTotals
                className="text-[13px]"
                accountHref={entry.status === 'draft' ? undefined : (account) => verifikatAccountHref(account, entry.entry_date, fiscalPeriods)}
                lines={displayRows.map((row): VoucherTableLine => {
                  if (row.kind === 'struck') {
                    const s = row.line
                    return {
                      ...voucherLineView(s),
                      key: `struck-${s.id}`,
                      struck: true,
                      extra: <span data-ph-mask="" className="text-xs">{struckMarker(s)}</span>,
                    }
                  }
                  const line = row.line
                  return {
                    ...voucherLineView(line),
                    extra: (
                      <>
                        {accrualButton(line)}
                        {retagButton(line)}
                        {renderDimensions(line)}
                      </>
                    ),
                  }
                })}
              />
            </DetailSection>
          </div>

          {/* Underlag: linked invoices and lönekörningar as rows, then the
              document list and the underlag itself. Each row is the followable
              half of a link the app already stores (BFL 5 kap 7 §, hänvisning
              till underlag). */}
          <div
            className={cn(
              'relative flex min-w-0 flex-col @min-[960px]:sticky @min-[960px]:top-16 @min-[960px]:col-start-1 @min-[960px]:row-span-2 @min-[960px]:row-start-1 @min-[960px]:h-[calc(100dvh-11rem)] @min-[960px]:self-start',
              // What stands under it is shown once the list has its length: a
              // verifikat with no underlag, one or five cannot be reserved for.
              attachmentsRead ? undefined : '[&~*]:invisible',
            )}
          >
            <DetailSection
              kicker={t('attachments_title')}
              aside={underlagAside}
              className="flex min-h-0 flex-1 flex-col"
              bodyClassName="flex min-h-0 flex-1 flex-col"
            >
              {references.length > 0 && (
                <DefRow label={t('references_title')} className="items-baseline">
                  <ul className="divide-y-hairline">
                    {references.map((ref) => {
                      // The körjournal reference carries the verifikat's own
                      // id and its trip count: it opens the körjournal.
                      const href =
                        ref.type === 'invoice'
                          ? `/invoices/${ref.id}`
                          : ref.type === 'supplier_invoice'
                            ? `/supplier-invoices/${ref.id}`
                            : ref.type === 'mileage'
                              ? '/mileage'
                              : `/salary/runs/${ref.id}`
                      // A supplier invoice without the supplier's number (NULL)
                      // reads as plain "Leverantörsfaktura" and still links to it.
                      const number = ref.number ?? ''
                      const label =
                        ref.type === 'invoice'
                          ? t('reference_invoice', { number })
                          : ref.type === 'supplier_invoice'
                            ? t('reference_supplier_invoice', { number })
                            : ref.type === 'mileage'
                              ? t('reference_mileage', { count: Number(number) || 0 })
                              : t('reference_salary_run', { number })
                      const Icon =
                        ref.type === 'salary_run' ? UsersIcon : ref.type === 'mileage' ? MapIcon : DocumentTextIcon
                      return (
                        <li key={`${ref.type}-${ref.id}`} className="py-1 first:pt-0 last:pb-0">
                          <Link href={href} className="inline-flex items-center gap-2 hover:underline">
                            <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
                            <span className="truncate">{label}</span>
                          </Link>
                        </li>
                      )
                    })}
                  </ul>
                </DefRow>
              )}
              <JournalEntryAttachments
                journalEntryId={entry.id}
                onCountChange={onAttachmentCount}
                onRead={onAttachmentsRead}
                variant="panel"
              />
            </DetailSection>
            <DocumentSplitDivider split={documentSplit} from="container" gap={8} />
          </div>

          <div className="min-w-0 space-y-8 @min-[960px]:col-start-2 @min-[960px]:row-start-2">
            {/* Därför bokades den så: who booked it, how and when, from the
                recorded decision receipts; the detail starts collapsed. Booked
                entries only: a draft has not been decided yet. */}
            {(entry.status === 'posted' || entry.status === 'reversed') && <BookingWhy journalEntryId={entry.id} />}

            {/* Correction chain (storno/rättelse pairs). The explanatory copy sits
                behind the kicker's "?" instead of an always-visible info box. */}
            {chain.length > 0 && (
              <DetailSection
                kicker={t('history_title')}
                help={
                  <HelpPopover>
                    <p>{tCorrection('info')}</p>
                  </HelpPopover>
                }
              >
                <CorrectionChain currentEntryId={id} chain={fullChain} />
              </DetailSection>
            )}

            {/* Rättelsehistorik (BFL 5 kap 5 § / 9 §): the immutable who/when trail
                behind inline rättelser. Stays Swedish (voucher detail surface). */}
            {rattelseLog.length > 0 && (
              <DetailSection kicker={t('rattelse_history_title')}>
                <ul className="divide-y-hairline text-sm">
                  {rattelseLog.map((row) => (
                    <li key={row.id} className="py-2">
                      <div className="flex items-center justify-between gap-3">
                        {/* data-ph-mask: the actor label is a person's e-mail or name */}
                        <span data-ph-mask="" className="text-muted-foreground">
                          <span className="tabular-nums">{formatDate(row.created_at)}</span>
                          {row.source === 'sie_import'
                            ? row.external_signature
                              ? ` · ${t('rattelse_imported_signature', { actor: row.external_signature })}`
                              : ''
                            : row.actor_label
                              ? ` · ${row.actor_label}`
                              : ''}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {row.source === 'sie_import'
                            ? t('rattelse_kind_imported')
                            : row.rattelse_type === 'metadata'
                              ? t('rattelse_kind_metadata')
                              : t('rattelse_kind_lines')}
                        </span>
                      </div>
                      {row.rattelse_type === 'metadata' ? (
                        <div className="space-y-1">
                          {row.old_description !== row.new_description && (
                            <p>
                              <span className="text-muted-foreground line-through">{row.old_description}</span>
                              {' → '}
                              <span>{row.new_description}</span>
                            </p>
                          )}
                          {row.old_entry_date !== row.new_entry_date && (
                            <p className="tabular-nums">
                              <span className="text-muted-foreground line-through">{formatDate(row.old_entry_date || '')}</span>
                              {' → '}
                              <span>{formatDate(row.new_entry_date || '')}</span>
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-1">
                          {(row.struck_lines ?? []).map((s) => (
                            <p key={s.id} className="tabular-nums text-muted-foreground">
                              <span className="line-through decoration-foreground/25">
                                {s.account_number}
                                {' '}
                                {Number(s.debit_amount) > 0
                                  ? `${fmtAmount(s.debit_amount)} D`
                                  : `${fmtAmount(s.credit_amount)} K`}
                              </span>
                            </p>
                          ))}
                          {(row.added_lines ?? []).map((a) => (
                            <p key={a.id} className="tabular-nums">
                              {a.account_number}
                              {' '}
                              {Number(a.debit_amount) > 0
                                ? `${fmtAmount(a.debit_amount)} D`
                                : `${fmtAmount(a.credit_amount)} K`}
                            </p>
                          ))}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </DetailSection>
            )}

            {/* Dimension retag history (dimensions plan PR6): the immutable
                before/after trail. Stays Swedish (voucher detail surface). Each
                side shows the dimension's registry name and the code as logged:
                codes are what the trail recorded, names can change later. */}
            {dimensionsEnabled && retagLog.length > 0 && (
              <DetailSection kicker="Ändringshistorik för dimensioner">
                <ul className="divide-y-hairline text-sm">
                  {retagLog.map((row) => {
                    const lineForRow = lines.find((l) => l.id === row.line_id)
                    const fmt = (dims: Record<string, string>) => {
                      const entries = Object.entries(dims ?? {}).sort(([a], [b]) => Number(a) - Number(b))
                      return entries.length > 0
                        ? entries.map(([no, code]) => `${dimensionDisplayName(registryDims, no)}: ${code}`).join(', ')
                        : '-'
                    }
                    return (
                      <li key={row.id} className="py-2">
                        <div className="flex items-center justify-between gap-3">
                          <span className="tabular-nums text-muted-foreground">{formatDate(row.created_at)}</span>
                          {lineForRow && <AccountNumber number={lineForRow.account_number} />}
                        </div>
                        {/* data-ph-mask: dimension names and codes are user data */}
                        <p data-ph-mask="" className="tabular-nums">
                          <span className="text-muted-foreground line-through">{fmt(row.old_dimensions)}</span>
                          {' → '}
                          <span>{fmt(row.new_dimensions)}</span>
                        </p>
                        <p className="text-xs text-muted-foreground">{row.reason}</p>
                      </li>
                    )
                  })}
                </ul>
              </DetailSection>
            )}
          </div>
        </div>
      </div>

      {/* Retag dialog (Tier-2 retro-tagging) */}
      <RetagLineDialog
        open={retagLine !== null}
        onOpenChange={(open) => {
          if (!open) setRetagLine(null)
        }}
        line={retagLine}
        onRetagged={fetchData}
      />

      <ManualAccrualDialog
        open={accrualPrefill !== null}
        onOpenChange={(open) => { if (!open) setAccrualPrefill(null) }}
        prefill={accrualPrefill ?? undefined}
        onCreated={fetchData}
      />

      {/* Inline rättelse dialogs (strike lines / metadata) */}
      {showStrikeLines && entry && (
        <StrikeLinesDialog
          entry={entry}
          open={showStrikeLines}
          onOpenChange={setShowStrikeLines}
          filedVat={periodStatus === 'open' ? filedVat : null}
          onCorrected={() => {
            setShowStrikeLines(false)
            fetchData()
          }}
        />
      )}
      {showCorrectMetadata && entry && (
        <CorrectMetadataDialog
          entry={entry}
          open={showCorrectMetadata}
          onOpenChange={setShowCorrectMetadata}
          filedVat={periodStatus === 'open' ? filedVat : null}
          k3TransitionVoucher={k3TransitionVoucher}
          onCorrected={() => {
            setShowCorrectMetadata(false)
            fetchData()
          }}
        />
      )}

      {/* Correction dialog */}
      {showCorrection && entry && (
        <CorrectionEntryDialog
          entry={entry}
          open={showCorrection}
          onOpenChange={setShowCorrection}
          onCorrected={() => {
            setShowCorrection(false)
            fetchData()
          }}
        />
      )}

      {/* Opening-balance correction dialog: IB-aware (storno + rebook + relink) */}
      {showCorrectIB && entry && (
        <CorrectOpeningBalanceDialog
          entry={entry}
          open={showCorrectIB}
          onOpenChange={setShowCorrectIB}
          onCorrected={() => {
            setShowCorrectIB(false)
            fetchData()
          }}
        />
      )}

      {/* Split the IB per project: inline rättelse of the same verifikat */}
      {showSplitIB && entry?.fiscal_period_id && (
        <SplitOpeningBalanceDialog
          fiscalPeriodId={entry.fiscal_period_id}
          open={showSplitIB}
          onOpenChange={setShowSplitIB}
          onApplied={() => {
            setShowSplitIB(false)
            fetchData()
          }}
        />
      )}

      {/* Recordate (move to correct date) dialog */}
      {showRecordate && entry && (
        <RecordateEntryDialog
          entry={entry}
          open={showRecordate}
          onOpenChange={setShowRecordate}
          onMoved={() => {
            setShowRecordate(false)
            fetchData()
          }}
        />
      )}

      {/* Edit draft dialog: drafts only; PATCHes the entry in place */}
      {showEdit && entry && entry.status === 'draft' && (
        <EditDraftEntryDialog
          entry={entry}
          open={showEdit}
          onOpenChange={setShowEdit}
          onUpdated={() => {
            setShowEdit(false)
            fetchData()
          }}
        />
      )}

      {/* Confirm-before-posting for drafts (convention 10): describes the
          outcome ("Bokförs som A-218 ...") before the commit runs, matching
          the same action on the list. */}
      <ConfirmDialog
        open={showCommitConfirm}
        onOpenChange={setShowCommitConfirm}
        title={t('confirm_post_title')}
        description={
          commitVoucherPreview
            ? t('confirm_post_description', {
                voucher: commitVoucherPreview,
                description: entry?.description || '',
                amount: formatCurrency(totalDebit),
              })
            : t('confirm_post_description_generic', { description: entry?.description || '' })
        }
        confirmLabel={t('post')}
        onConfirm={handleCommit}
      />

      {/* Take the opening balance mark off a verifikat that is an ordinary
          event on the year's first day (#5524). */}
      <ConfirmDialog
        open={showUnmarkIB}
        onOpenChange={setShowUnmarkIB}
        title={t('unmark_opening_balance_title')}
        description={t('unmark_opening_balance_body', {
          voucher: formatVoucher(entry),
          accounts: ibLeavesOut.slice(0, 5).join(', '),
          more: Math.max(0, ibLeavesOut.length - 5),
        })}
        confirmLabel={t('unmark_opening_balance_confirm')}
        onConfirm={handleUnmarkIB}
      />

      {/* Delete confirmation dialog */}
      <ConfirmationDialog
        open={showDeleteConfirm}
        onOpenChange={setShowDeleteConfirm}
        onConfirm={handleDelete}
        isSubmitting={isDeleting}
        title={entry?.status === 'draft' ? t('delete_draft') : t('delete_entry')}
        warningText={
          entry?.status === 'draft'
            ? t('delete_warning_draft')
            : t('delete_warning_entry', { voucher: entry ? formatVoucher(entry) : '' })
        }
        confirmLabel={t('delete_confirm_label')}
      >
        {/* Plain consequence text: the title names the action and the attn
            line carries the warning, so no second boxed banner. */}
        <p className="text-sm text-muted-foreground">
          {entry?.status === 'draft' ? t('delete_dialog_draft_body') : t('delete_dialog_entry_body')}
        </p>
      </ConfirmationDialog>

      {/* Vänd or Rätta on a verifikat an object owns: its own action first,
          the verifikat alone as the second way on. */}
      {owner && ownedIntent && (
        <OwnedVoucherActionDialog
          owner={owner}
          intent={ownedIntent === 'reverse' ? 'reverse' : 'correct'}
          open
          onOpenChange={(next) => {
            if (!next) setOwnedIntent(null)
          }}
          onProceed={() => {
            if (ownedIntent === 'reverse') setShowReverseConfirm(true)
            else if (ownedIntent === 'correct_lines') setShowCorrection(true)
            else setShowRecordate(true)
          }}
        />
      )}

      {/* Reverse (storno) confirmation dialog */}
      <ConfirmationDialog
        open={showReverseConfirm}
        onOpenChange={setShowReverseConfirm}
        onConfirm={() => handleReverse()}
        isSubmitting={isReversing}
        title={t('reverse_confirm_title')}
        warningText={t('reverse_warning')}
        confirmLabel={t('reverse_confirm_label')}
      >
        <div className="space-y-1 text-sm">
          <p className="font-medium">{t('reverse_dialog_heading', { voucher: formatVoucher(entry) })}</p>
          <p className="text-muted-foreground">{t('reverse_dialog_body')}</p>
        </div>
      </ConfirmationDialog>

      {/* Chain-depth guard confirm: the storno was refused because this entry
          already sits deep in a rättelse chain. Advisory, never a dead end. */}
      <ConfirmationDialog
        open={reverseDeepChainDepth != null}
        onOpenChange={(next) => { if (!next) setReverseDeepChainDepth(null) }}
        onConfirm={() => handleReverse(true)}
        isSubmitting={isReversing}
        title={t('deep_chain_title')}
        warningText={t('deep_chain_body', { depth: reverseDeepChainDepth ?? 3 })}
        confirmLabel={t('deep_chain_reverse_anyway')}
      >
        <div className="space-y-1 text-sm">
          <p className="font-medium">{t('deep_chain_reverse_heading', { voucher: formatVoucher(entry) })}</p>
          <p className="text-muted-foreground">{t('deep_chain_reverse_body')}</p>
        </div>
      </ConfirmationDialog>

      {/* Booking-time voucher warnings on the draft's commit */}
      {commitWarningsDialog}
    </div>
  )
}
