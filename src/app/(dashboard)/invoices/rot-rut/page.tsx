'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import dynamic from 'next/dynamic'
import {
  ArrowDownTrayIcon,
  ArrowTopRightOnSquareIcon,
  EllipsisHorizontalIcon,
  ExclamationTriangleIcon,
  ReceiptRefundIcon,
  ArrowUpTrayIcon,
  PlusIcon,
} from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { RowFailure, useHeaderFailure, useRowFailure } from '@/components/ui/row-failure'
import { PageHeader } from '@/components/ui/page-header'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { TH_CLASS, TD_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { downloadFile } from '@/lib/browser/download-file'
import { failureDescription } from '@/lib/browser/action-failure'
import {
  getErrorMessage,
  getResponseErrorMessage,
  type ErrorLocale,
} from '@/lib/errors/get-error-message'
import { computeRefusedShares } from '@/lib/invoices/rot-rut-refused-shares'
import { expectedRotRutPayoutAmount } from '@/lib/invoices/rot-rut-payout-matching'
import { formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { todayIsoStockholm } from '@/lib/dates/iso'
import {
  DEDUCTION_TYPE_LABELS,
  DEDUCTION_TYPE_LABEL_KEYS,
  GRON_TEKNIK_SERVICE_URL,
  ROT_RUT_SERVICE_URL,
  isDeductionType,
  type DeductionType,
} from '@/lib/bookkeeping/rot-rut-rules'
import { readyTileOf } from '@/lib/invoices/rot-rut-overview'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { roundOre } from '@/lib/money'

const RotRutPayoutDialog = dynamic(() => import('@/components/invoices/RotRutPayoutDialog'), {
  ssr: false,
})
const RotRutLinkVoucherDialog = dynamic(() => import('@/components/invoices/RotRutLinkVoucherDialog'), {
  ssr: false,
})
// Points companies that moved from Visma at the deduction step on /import;
// renders nothing for everyone else.
const MigratedDeductionPointer = dynamic(
  () => import('@/components/extensions/general/MigratedDeductionPointer'),
  { ssr: false },
)

type RequestStatus = 'generated' | 'submitted' | 'paid' | 'partially_paid' | 'rejected' | 'cancelled'

interface RequestItem {
  id: string
  invoice_id: string
  requested_amount: number | string
  decided_amount: number | string | null
  reclaimed_amount: number | string | null
  invoice: { id: string; invoice_number: string | null; status: string; remaining_amount: number | string } | null
}

interface PayoutRequest {
  id: string
  name: string
  deduction_type: DeductionType
  status: RequestStatus
  requested_total: number | string
  decided_total: number | string | null
  file_name: string
  file_document_id: string | null
  created_at: string
  submitted_at: string | null
  decided_at: string | null
  settlement_journal_entry_id: string | null
  reclaim_journal_entry_id: string | null
  reclaimed_at: string | null
  skv_referensnummer: string | null
  items: RequestItem[]
}

interface BeslutImportResult {
  imported: number
  already_imported: number
  errors: number
  results: Array<{ namn: string; status: string; error?: string }>
}

// Chips mark exceptions: a file not yet uploaded, a
// partial grant and a rejection deviate; uploaded, granted and cancelled are
// normal states and render as muted text.
const EXCEPTION_VARIANT: Partial<Record<RequestStatus, 'warning' | 'destructive'>> = {
  generated: 'warning',
  partially_paid: 'warning',
  rejected: 'destructive',
}

/** Days between an ISO timestamp and now, floored at 0. */
function daysSince(iso: string): number {
  const ms = Date.now() - new Date(iso).getTime()
  return Math.max(0, Math.floor(ms / 86_400_000))
}


/**
 * Refused share and whether it still needs its reclaim voucher. An invoice
 * re-requested in a later live begäran (avslag → new file) is being reviewed
 * again, so its refused share stays at Skatteverket: no reclaim offered, the
 * same rule the reclaim route enforces.
 */
function refusedState(
  request: PayoutRequest,
  allRequests: PayoutRequest[],
): { refused: number; needsReclaim: boolean; splitUnknown: boolean; rerequested: boolean } {
  const computed = computeRefusedShares(request, request.items)
  if (!computed.ok) {
    return {
      refused: 0,
      needsReclaim: false,
      splitUnknown: computed.code === 'ROT_RUT_RECLAIM_SPLIT_UNKNOWN',
      rerequested: false,
    }
  }
  const ownInvoices = new Set(request.items.map((item) => item.invoice_id))
  const rerequested = allRequests.some(
    (other) =>
      other.id !== request.id &&
      other.status !== 'cancelled' &&
      other.status !== 'rejected' &&
      other.items.some((item) => ownInvoices.has(item.invoice_id)),
  )
  // Pending = refused legs whose item marker (reclaimed_amount) is still
  // unset. Before the voucher that is every refused leg; after a partial
  // failure it is the legs the service will resume, so the action stays
  // available until the whole begäran is applied.
  const pending = computed.shares
    .filter((share) => share.refused > 0)
    .filter((share) => request.items.find((item) => item.id === share.itemId)?.reclaimed_amount == null)
    .reduce((sum, share) => sum + share.refused, 0)
  return {
    refused: computed.total,
    needsReclaim: pending > 0 && !rerequested,
    splitUnknown: false,
    rerequested,
  }
}

export default function RotRutOverviewPage() {
  const t = useTranslations('rot_rut_overview')
  const tNav = useTranslations('nav')
  const tCommon = useTranslations('common')
  const tInvoices = useTranslations('invoices')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const loadSequence = useRef(0)

  const [requests, setRequests] = useState<PayoutRequest[]>([])
  const [eligibleCounts, setEligibleCounts] = useState<Record<DeductionType, number>>({
    rot: 0,
    rut: 0,
    gron_teknik: 0,
  })
  const [isLoading, setIsLoading] = useState(true)
  // 'initial': nothing loaded yet, the list says so in place of the rows.
  // 'refresh': a reload failed behind the rows already on screen, which stay.
  const [loadError, setLoadError] = useState<{ kind: 'initial' | 'refresh'; description?: string } | null>(null)
  const hasLoaded = useRef(false)
  // The figures line waits for the first answer: zeros before it read as a
  // real "nothing at Skatteverket, nothing ready".
  const [loaded, setLoaded] = useState(false)
  // The counts are of now, not of before the last file was made: the dialog
  // opens on the first kind that has any.
  const [countsFresh, setCountsFresh] = useState(false)
  // A count of invoices ready to request could not be read: never shown as 0.
  const [eligibleFailed, setEligibleFailed] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  // A failed mark, cancel or download says so under the request's row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  // Importera beslut sits in the top bar: its failure is said under the bar.
  const headerFailure = useHeaderFailure()
  const [importing, setImporting] = useState(false)
  const [linkingRequest, setLinkingRequest] = useState<PayoutRequest | null>(null)

  // The file dialog is driven by ?new=1 so the browser back button closes it
  // (same pattern as /invoices and /invoices/recurring).
  const showNewRequest = canWrite && searchParams.has('new')
  // ?type= opens the dialog on that list (the invoice page links its own kind).
  // Otherwise the first kind with an invoice ready, so a RUT firm does not land
  // on an empty ROT list; the dialog waits for those counts.
  const typeParam = searchParams.get('type')
  const readyTile = readyTileOf(eligibleCounts)
  const dialogInitialType: DeductionType = isDeductionType(typeParam)
    ? typeParam
    : (readyTile.parts[0]?.kind ?? 'rot')
  const dialogTypeKnown = isDeductionType(typeParam) || countsFresh
  // ?invoice= (from the invoice page) opens the dialog on that invoice's row.
  const focusInvoiceId = searchParams.get('invoice')
  const openNewRequest = () => router.push('/invoices/rot-rut?new=1', { scroll: false })
  const closeNewRequest = () => router.replace('/invoices/rot-rut', { scroll: false })

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current
    const current = () => sequence === loadSequence.current
    setIsLoading(true)
    setCountsFresh(false)

    // How many invoices of one kind are ready; null when the list could not be
    // read, which the page says instead of counting it as 0.
    const countReady = async (kind: DeductionType): Promise<number | null> => {
      try {
        const res = await fetch(`/api/rot-rut/eligible?type=${kind}`)
        const json = res.ok ? ((await res.json()) as { data?: { eligible?: unknown[] } }) : null
        return Array.isArray(json?.data?.eligible) ? json.data.eligible.length : null
      } catch {
        // No answer, or one that will not parse: null, said on the page.
        return null
      }
    }
    const readCounts = async () => {
      const [rot, rut, gron_teknik] = await Promise.all([countReady('rot'), countReady('rut'), countReady('gron_teknik')])
      if (!current()) return
      setEligibleFailed(rot === null || rut === null || gron_teknik === null)
      setEligibleCounts({ rot: rot ?? 0, rut: rut ?? 0, gron_teknik: gron_teknik ?? 0 })
      setCountsFresh(true)
    }
    /** Answers why the requests could not be read, or null when they were. */
    const readRequests = async (): Promise<{ description?: string } | null> => {
      try {
        const res = await fetch('/api/rot-rut/payout-requests')
        if (!res.ok) return { description: await getResponseErrorMessage(res, 'invoice', locale) }
        const body = (await res.json()) as { data: PayoutRequest[] }
        if (current()) setRequests(body.data)
        return null
      } catch (error) {
        return { description: getErrorMessage(error, { context: 'invoice', locale }) }
      }
    }

    // The counts land on their own: the dialog needs them and not the requests.
    const [failure] = await Promise.all([readRequests(), readCounts()])
    if (!current()) return
    if (failure) setLoadError({ kind: hasLoaded.current ? 'refresh' : 'initial', ...failure })
    else {
      hasLoaded.current = true
      setLoaded(true)
      setLoadError(null)
    }
    setIsLoading(false)
  }, [locale])

  useEffect(() => {
    void load()
  }, [load])

  const summary = useMemo(() => {
    let atSkv = 0
    let awaitingDecision = 0
    let refusedOpen = 0
    let refusedOpenCount = 0
    for (const request of requests) {
      if (request.status === 'cancelled') continue
      const state = refusedState(request, requests)
      if (state.needsReclaim) {
        refusedOpen += state.refused
        refusedOpenCount += 1
      }
      // A file only made here has not reached Skatteverket: nothing is there yet.
      if (request.status === 'rejected' || request.status === 'generated') continue
      if (!request.settlement_journal_entry_id) {
        atSkv += expectedRotRutPayoutAmount(request)
        if (!request.decided_at) awaitingDecision += 1
      }
    }
    return { atSkv: roundOre(atSkv), awaitingDecision, refusedOpen: roundOre(refusedOpen), refusedOpenCount }
  }, [requests])

  /** PATCHes a begäran's status; answers why it failed, or nothing when done. */
  async function setStatus(request: PayoutRequest, status: 'submitted' | 'cancelled'): Promise<string | undefined> {
    setBusyId(request.id)
    try {
      const response = await fetch(`/api/rot-rut/payout-requests/${request.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      })
      if (!response.ok) {
        return `${t('update_failed_title')}: ${await getResponseErrorMessage(response, 'invoice', locale)}`
      }
      toast({ title: t(status === 'submitted' ? 'uploaded_title' : 'cancelled_title') })
      await load()
    } catch (error) {
      // Not swallowed: the row or the confirm says it.
      return `${t('update_failed_title')}: ${getErrorMessage(error, { context: 'invoice', locale })}`
    } finally {
      setBusyId(null)
    }
  }

  async function markUploaded(request: PayoutRequest) {
    if (!canWrite || busyId) return
    clearRowFailure()
    const failure = await setStatus(request, 'submitted')
    if (failure) failRow(request.id, failure)
  }

  async function cancelRequest(request: PayoutRequest) {
    if (!canWrite || busyId) return
    clearRowFailure()
    await confirm(
      {
        title: t('cancel_confirm_title'),
        description: t('cancel_confirm_description', { name: request.name, count: request.items.length }),
        confirmLabel: t('cancel_request'),
        cancelLabel: t('cancel_confirm_keep'),
        variant: 'warning',
      },
      () => setStatus(request, 'cancelled'),
    )
  }

  async function reclaim(request: PayoutRequest) {
    if (!canWrite || busyId) return
    const state = refusedState(request, requests)
    // The affärshändelse is Skatteverkets beslut, so the voucher is dated on
    // the decision day (Swedish calendar date of decided_at), not on the day
    // the bookkeeper clicks; today only when no decision date is recorded.
    const bookingDate = request.decided_at
      ? todayIsoStockholm(new Date(request.decided_at))
      : todayIsoStockholm()
    // The action runs inside the confirm: a refusal stays there, said in its footer.
    await confirm(
      {
        title: t('reclaim_confirm_title'),
        description: t('reclaim_confirm_description', {
          amount: formatCurrency(state.refused),
          count: request.items.length,
          name: request.name,
          date: formatDate(bookingDate),
        }),
        confirmLabel: t('reclaim_confirm_action'),
        variant: 'warning',
      },
      async () => {
        setBusyId(request.id)
        try {
          const response = await fetch(`/api/rot-rut/payout-requests/${request.id}/reclaim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ booking_date: bookingDate }),
          })
          if (!response.ok) {
            return `${t('reclaim_failed_title')}: ${await getResponseErrorMessage(response, 'invoice', locale)}`
          }
          const body = (await response.json()) as {
            data: { reclaimed_total: number; invoices: Array<{ invoice_id: string }> }
          }
          toast({
            title: t('reclaim_done_title'),
            description: t('reclaim_done_description', {
              amount: formatCurrency(body.data.reclaimed_total),
              count: body.data.invoices.length,
            }),
          })
          await load()
        } catch (error) {
          // Not swallowed: the confirm stays open and says it in its footer.
          return `${t('reclaim_failed_title')}: ${getErrorMessage(error, { context: 'invoice', locale })}`
        } finally {
          setBusyId(null)
        }
      },
    )
  }

  async function importBeslut(file: File) {
    if (!canWrite || importing) return
    setImporting(true)
    headerFailure.clear()
    try {
      let parsed: unknown
      try {
        parsed = JSON.parse(await file.text())
      } catch {
        headerFailure.fail(`${t('import_failed_title')}: ${t('import_invalid_json')}`)
        return
      }
      const response = await fetch('/api/rot-rut/beslut/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
      })
      if (!response.ok) {
        headerFailure.fail(`${t('import_failed_title')}: ${await getResponseErrorMessage(response, 'invoice', locale)}`)
        return
      }
      const body = (await response.json()) as { data: BeslutImportResult }
      const failed = body.data.results.filter((r) => r.status === 'error')
      const summary =
        t('import_done_description', {
          imported: body.data.imported,
          already: body.data.already_imported,
          errors: body.data.errors,
        }) + (failed.length > 0 ? ' ' + failed.map((r) => `${r.namn}: ${r.error ?? ''}`).join(' ') : '')
      // Nothing imported and some refused is a failure, said under the bar; a
      // mixed result is a done message that lists the refused ones.
      if (body.data.errors > 0 && body.data.imported === 0) headerFailure.fail(`${t('import_failed_title')}: ${summary}`)
      else toast({ title: t('import_done_title'), description: summary })
      await load()
    } catch (error) {
      headerFailure.fail(`${t('import_failed_title')}: ${getErrorMessage(error, { context: 'invoice', locale })}`)
    } finally {
      setImporting(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  async function downloadArchivedFile(request: PayoutRequest) {
    if (!request.file_document_id || busyId) return
    clearRowFailure()
    setBusyId(request.id)
    try {
      const result = await downloadFile({
        url: `/api/documents/${request.file_document_id}/inline`,
        filename: request.file_name,
        locale,
      })
      if (!result.ok) {
        failRow(
          request.id,
          `${t('download_failed_title')}: ${failureDescription(result, {
            timeout: t('download_timeout'),
            network: t('download_network'),
          })}`,
        )
      }
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="space-y-8">
      <PageHeader
        parent={{ label: tNav('v3_invoices'), href: '/invoices' }}
        title={t('title')}
        help={
          <HelpPopover>
            <div className="space-y-2">
              <p>{t('description')}</p>
              <p>{t('upload_help')}</p>
              <p>
                <span className="font-medium">{t('tile_at_skv')}:</span> {t('tile_at_skv_help')}
              </p>
              <p>
                <span className="font-medium">{t('tile_awaiting')}:</span> {t('tile_awaiting_help')}
              </p>
            </div>
          </HelpPopover>
        }
        action={
          <div className="flex flex-wrap gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) void importBeslut(file)
              }}
            />
            <Button size="toolbar"
              type="button"
              variant="outline"
              disabled={!canWrite}
              loading={importing}
              onClick={() => fileInputRef.current?.click()}
              title={!canWrite ? t('viewer_disabled_tooltip') : t('import_beslut_help')}
            >
              {!importing && <ArrowUpTrayIcon className="h-4 w-4" />}
              {t('import_beslut')}
            </Button>
            <Button
              size="toolbar"
              type="button"
              onClick={openNewRequest}
              disabled={!canWrite}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            >
              <PlusIcon className="h-4 w-4" />
              {t('new_request')}
            </Button>
          </div>
        }
        failure={headerFailure.failure}
      />

      {loadError?.kind === 'refresh' ? (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void load() }}>{tCommon('refresh_failed')}</AttnLine>
      ) : loaded && eligibleFailed ? (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void load() }}>{t('eligible_load_failed')}</AttnLine>
      ) : null}

      {/* Summary line: what sits at Skatteverket, what waits, what came back
          refused. One facts line on the panel, not a strip of number cards
          (Stil v3: no KPI stat strips); the static definitions live behind
          the "?" (convention 7), only figures stay here. Without a begäran
          and with nothing to ask for, the empty state says it all, and a
          refused amount is a fact only when there is one. */}
      {loaded && (requests.length > 0 || readyTile.ready > 0) && (
        <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-[13px]">
          <div className="flex items-baseline gap-1.5">
            <dt className="text-muted-foreground">{t('tile_at_skv')}</dt>
            <dd className="font-medium tabular-nums text-strong">{formatCurrency(summary.atSkv)}</dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className="text-muted-foreground">{t('tile_awaiting')}</dt>
            <dd className="font-medium tabular-nums text-strong">{summary.awaitingDecision}</dd>
          </div>
          {summary.refusedOpenCount > 0 && (
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">{t('tile_refused')}</dt>
              <dd className="font-medium tabular-nums text-strong">{formatCurrency(summary.refusedOpen)}</dd>
              <dd className="text-xs text-muted-foreground">
                {t('tile_refused_help', { count: summary.refusedOpenCount })}
              </dd>
            </div>
          )}
          {!eligibleFailed && (
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">{t('tile_ready')}</dt>
              <dd className="font-medium tabular-nums text-strong">{readyTile.ready}</dd>
              {readyTile.parts.length > 0 && (
                <dd className="text-xs text-muted-foreground">
                  {readyTile.parts
                    .map((part) => `${part.count} ${DEDUCTION_TYPE_LABELS[part.kind].short}`)
                    .join(' · ')}
                </dd>
              )}
            </div>
          )}
        </dl>
      )}

      {ENABLED_EXTENSION_IDS.has('arcim-migration') && <MigratedDeductionPointer />}

      {isLoading ? (
        <TableSkeleton
          label={t('loading')}
          rows={4}
          columns={[
            { bar: 'w-40', cell: 'w-full' },
            { bar: 'w-20' },
            { bar: 'w-20' },
            { bar: 'w-20', right: true },
            { bar: 'w-20', right: true },
            { bar: 'w-16', right: true },
          ]}
        />
      ) : loadError?.kind === 'initial' ? (
        <LoadError title={t('load_failed_title')} description={loadError.description} onRetry={() => void load()} />
      ) : requests.length === 0 ? (
        <EmptyState
          icon={ReceiptRefundIcon}
          title={t('empty_title')}
          description={t('empty_description')}
          actionLabel={canWrite ? t('new_request') : undefined}
          onAction={canWrite ? openNewRequest : undefined}
        />
      ) : (
        <div className="-mx-2 overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={TH_CLASS}>{t('col_name')}</th>
                <th className={TH_CLASS}>{t('col_status')}</th>
                <th className={TH_CLASS}>{t('col_created')}</th>
                <th className={`${TH_CLASS} text-right`}>{t('col_requested')}</th>
                <th className={`${TH_CLASS} text-right`}>{t('col_decided')}</th>
                <th className={`${TH_CLASS} text-right`}>{t('col_refused')}</th>
                <th className={TH_CLASS}>{t('col_waiting')}</th>
                <th className={`${TH_CLASS} text-right`}>{t('col_actions')}</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((request) => {
                const state = refusedState(request, requests)
                const isBusy = busyId === request.id
                // Made here and not uploaded yet: it can still be marked or cancelled.
                const canCancel = request.status === 'generated' && canWrite
                // Waiting = at Skatteverket without a beslut. A decided begäran
                // (beslutsfil imported, status may still read submitted) is
                // waiting for money, not for a decision: no counter.
                const waitingSince =
                  !request.settlement_journal_entry_id &&
                  !request.decided_at &&
                  request.status !== 'generated' &&
                  request.status !== 'cancelled' &&
                  request.status !== 'rejected'
                    ? request.submitted_at ?? request.created_at
                    : null
                return (
                  <Fragment key={request.id}>
                  <tr className="group transition-colors duration-150 hover:bg-secondary/35">
                    <td className={TD_CLASS}>
                      <details>
                        <summary className="cursor-pointer list-none">
                          <span className="font-medium">{request.name}</span>
                          <span className="ml-2 whitespace-nowrap text-xs text-muted-foreground">
                            {tInvoices(DEDUCTION_TYPE_LABEL_KEYS[request.deduction_type] ?? 'rot_rut_type_rot')} · {t('cases', { count: request.items.length })}
                          </span>
                        </summary>
                        <ul className="mt-2 space-y-1 text-xs">
                          {request.items.map((item) => (
                            <li key={item.id} className="flex flex-wrap justify-between gap-2">
                              <Link href={`/invoices/${item.invoice_id}`} className={QUIET_LINK_CLASS}>
                                {item.invoice?.invoice_number ?? item.invoice_id.slice(0, 8)}
                              </Link>
                              <span className="tabular-nums text-muted-foreground">
                                {formatRowAmount(Number(item.requested_amount))}
                                {item.decided_amount != null && ` · ${t('item_decided', { amount: formatRowAmount(Number(item.decided_amount)) })}`}
                                {item.reclaimed_amount != null && Number(item.reclaimed_amount) > 0 && ` · ${t('item_reclaimed', { amount: formatRowAmount(Number(item.reclaimed_amount)) })}`}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    </td>
                    <td className={TD_CLASS}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {EXCEPTION_VARIANT[request.status] ? (
                          <Badge variant={EXCEPTION_VARIANT[request.status]} className="font-normal">
                            {t(`status_${request.status}`)}
                          </Badge>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t(`status_${request.status}`)}</span>
                        )}
                        {/* The file is only made here: the way to where it is uploaded and signed. */}
                        {request.status === 'generated' && (
                          <a
                            href={request.deduction_type === 'gron_teknik' ? GRON_TEKNIK_SERVICE_URL : ROT_RUT_SERVICE_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={`${QUIET_LINK_CLASS} inline-flex items-center gap-1 text-xs`}
                          >
                            {t('upload_link')}
                            <ArrowTopRightOnSquareIcon className="h-3 w-3" aria-hidden="true" />
                          </a>
                        )}
                        {request.settlement_journal_entry_id && (
                          <Link href={`/bookkeeping/${request.settlement_journal_entry_id}`} className={`${QUIET_LINK_CLASS} text-xs`}>
                            {t('settled_link')}
                          </Link>
                        )}
                        {request.reclaim_journal_entry_id && (
                          <Link href={`/bookkeeping/${request.reclaim_journal_entry_id}`} className={`${QUIET_LINK_CLASS} text-xs`}>
                            {t('reclaimed_link')}
                          </Link>
                        )}
                      </div>
                    </td>
                    <td className={`${TD_CLASS} whitespace-nowrap tabular-nums`}>{formatDate(request.created_at)}</td>
                    <td className={`${TD_CLASS} text-right tabular-nums`}>{formatRowAmount(Number(request.requested_total))}</td>
                    <td className={`${TD_CLASS} text-right tabular-nums`}>
                      {request.decided_total == null ? <span className="text-muted-foreground">-</span> : formatRowAmount(Number(request.decided_total))}
                    </td>
                    <td className={`${TD_CLASS} text-right tabular-nums`}>
                      {state.splitUnknown ? (
                        <span className="inline-flex items-center gap-1 text-attn" title={t('split_unknown_hint')}>
                          <ExclamationTriangleIcon className="h-3.5 w-3.5" />
                          {t('split_unknown')}
                        </span>
                      ) : state.refused > 0 ? (
                        <span
                          className={state.needsReclaim ? 'text-attn' : undefined}
                          title={state.rerequested ? t('rerequested_hint') : undefined}
                        >
                          {formatRowAmount(state.refused)}
                          {state.rerequested && (
                            <span className="ml-1 text-xs text-muted-foreground">{t('rerequested')}</span>
                          )}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </td>
                    <td className={`${TD_CLASS} whitespace-nowrap`}>
                      {waitingSince ? t('waiting_days', { days: daysSince(waitingSince) }) : <span className="text-muted-foreground">-</span>}
                    </td>
                    <td className={`${TD_CLASS} text-right`}>
                      <div className="flex items-center justify-end gap-1.5">
                        {/* The next step (Markera uppladdad, Bokför nekat
                            belopp) is the row's button; download and cancel
                            sit in its menu, so the button stays on the row's
                            own line. */}
                        {canCancel && (
                          <Button type="button" loading={isBusy} onClick={() => void markUploaded(request)}>
                            {t('mark_uploaded')}
                          </Button>
                        )}
                        {!request.settlement_journal_entry_id &&
                          request.status !== 'generated' &&
                          request.status !== 'cancelled' &&
                          request.status !== 'rejected' &&
                          canWrite && (
                            <Button type="button" variant="ghost" disabled={isBusy} onClick={() => setLinkingRequest(request)}>
                              {t('link_voucher_action')}
                            </Button>
                          )}
                        {state.needsReclaim && canWrite && (
                          <Button type="button" loading={isBusy} onClick={() => void reclaim(request)}>
                            {t('book_refused')}
                          </Button>
                        )}
                        {(request.file_document_id || canCancel) && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button type="button" variant="ghost" size="icon" disabled={isBusy} aria-label={tCommon('more_options')}>
                                <EllipsisHorizontalIcon className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {request.file_document_id && (
                                <DropdownMenuItem onSelect={() => void downloadArchivedFile(request)}>
                                  <ArrowDownTrayIcon className="h-4 w-4" />
                                  {t('download')}
                                </DropdownMenuItem>
                              )}
                              {canCancel && (
                                <DropdownMenuItem onSelect={() => void cancelRequest(request)}>{t('cancel_request')}</DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </div>
                    </td>
                  </tr>
                  {failureFor(request.id) && (
                    <tr>
                      <td colSpan={8} className="px-2 pb-2">
                        <RowFailure>{failureFor(request.id)}</RowFailure>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <DestructiveConfirmDialog {...dialogProps} />

      {linkingRequest && (
        <RotRutLinkVoucherDialog
          request={{
            id: linkingRequest.id,
            name: linkingRequest.name,
            expected: expectedRotRutPayoutAmount(linkingRequest),
          }}
          onOpenChange={(open) => {
            if (!open) setLinkingRequest(null)
          }}
          onLinked={() => {
            setLinkingRequest(null)
            void load()
          }}
        />
      )}

      {showNewRequest && dialogTypeKnown && (
        <RotRutPayoutDialog
          open
          initialType={dialogInitialType}
          focusInvoiceId={focusInvoiceId}
          onOpenChange={(open) => {
            if (!open) {
              closeNewRequest()
              void load()
            }
          }}
          canWrite={canWrite}
        />
      )}
    </div>
  )
}
