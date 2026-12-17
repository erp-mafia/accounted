'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useTranslations, useLocale } from 'next-intl'
import { Button } from '@/components/ui/button'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import { Badge } from '@/components/ui/badge'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { StartCard } from '@/components/dashboard/StartCard'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import {
  TH_CLASS,
  TD_CLASS,
  QUIET_LINK_CLASS,
  HOVER_REVEAL_CLASS,
  RowSelectCheckbox,
} from '@/components/ui/dry-table'
import { OpenInNewTab } from '@/components/ui/open-in-new-tab'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { ToastAction } from '@/components/ui/toast'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { DialogLoadingSkeleton } from '@/components/ui/dialog-loading-skeleton'
import { cn, formatRowAmount } from '@/lib/utils'
import {
  formatCurrency,
  formatDate,
  formatDateLong,
  formatDateTime,
} from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { rowsNeedingInterestDate } from '@/lib/skatteverket/interest-period'
import {
  skvAuthErrorNeedsReconnect,
  skvStatusNeedsReconnect,
  type SkvStatusLike,
} from '@/lib/notices/predicates'
import { ArrowPathIcon, Square2StackIcon } from '@/components/icons'
import { useCapability, useCompany } from '@/contexts/CompanyContext'
import { createClient } from '@/lib/supabase/client'
import {
  readSkattekontoBankPayments,
  SKATTEKONTO_PAYMENT_COVER_STATUSES,
  skattekontoBankPaymentCovers,
  skattekontoPaymentsCovering,
  type SkattekontoBankPaymentRow,
  type SkattekontoPaymentOrderCover,
} from '@/lib/payments/orders/skattekonto-underway'
import { roundOre } from '@/lib/money'
import { CAPABILITY } from '@/lib/entitlements/keys'
import type {
  SkatteverketSaldoResponse,
  SkattekontoTransactionWithSuggestion,
  StoredSkattekontoTransaction,
} from '@/extensions/general/skatteverket/types'
import type { SkattekontoBatchRowResult } from '@/types/skatteverket'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { SKATTEKONTO_ACCOUNT_DEFAULT, isSkattekontoLedgerAccount } from '@/lib/skatteverket/skattekonto-account'
import { isOpenSkattekontoRow, isSkattekontoRowBeforeHistory } from '@/lib/skatteverket/skattekonto-open-rows'
import { bookSkattekontoRows, splitSkattekontoBulk } from '@/lib/skatteverket/skattekonto-bulk-book'
import { refreshWorklistBadges } from '@/lib/hooks/use-worklist-badges'
import { useSkattekontoLedgerProposalCount } from '@/components/skattekonto/use-ledger-proposal-count'
import { useSkattekontoBulkOutcome } from '@/components/skattekonto/use-skattekonto-bulk-outcome'
import { fetchPaymentsAvailability } from '@/components/payments/payments-client'
import { BankAppQrDisclosure } from '@/components/payments/BankAppQr'
import { skattekontoBankAppQr, skattekontoBankAppQrDay } from '@/lib/payments/bank-app-qr'

const SkattekontoMatchDialog = dynamic(
  () =>
    import('@/components/skattekonto/SkattekontoMatchDialog').then(
      (module) => module.SkattekontoMatchDialog,
    ),
  { loading: DialogLoadingSkeleton },
)

const PaySkattekontoViaBankDialog = dynamic(
  () => import('@/components/payments/PaySkattekontoViaBankDialog'),
  { loading: DialogLoadingSkeleton },
)

const SkattekontoBookDialog = dynamic(
  () => import('@/components/skattekonto/SkattekontoBookDialog'),
  { loading: DialogLoadingSkeleton },
)

const SkattekontoBulkBookDialog = dynamic(
  () => import('@/components/skattekonto/SkattekontoBulkBookDialog'),
  { loading: DialogLoadingSkeleton },
)

const SkattekontoLinkProposalsDialog = dynamic(
  () =>
    import('@/components/skattekonto/SkattekontoLinkProposalsDialog').then(
      (module) => module.SkattekontoLinkProposalsDialog,
    ),
  { loading: DialogLoadingSkeleton },
)

interface SaldoEnvelope {
  data: SkatteverketSaldoResponse | null
  fetchedAt: string | null
  lastSyncedAt: string | null
}

interface TransaktionerEnvelope {
  data: {
    booked: SkattekontoTransactionWithSuggestion[]
    overdue: StoredSkattekontoTransaction[]
    upcoming: StoredSkattekontoTransaction[]
    ignored_count: number
    ignored?: StoredSkattekontoTransaction[]
    /** The company's skattekonto account: 1630, or 2012 for an enskild firma that runs it there. */
    skattekonto_account?: string
    /** The date of the ingående balans on that account: an unbooked row before it is carried by it. */
    opening_balance_date?: string | null
    /** false: the company keeps its skattekonto outside the books, so no row is work here. */
    in_books?: boolean
  }
}

export default function SkattekontoPage() {
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const t = useTranslations('skattekonto')
  const errorLocale = useLocale() as ErrorLocale
  const tStart = useTranslations('start_cards')
  const hasSkvCapability = useCapability(CAPABILITY.skatteverket)
  const [showPayment, setShowPayment] = useState(false)
  // Betala via banken is offered where bank payments are switched on for the
  // company (GET /api/payments/availability), beside the manual details.
  const [bankPaymentsAvailable, setBankPaymentsAvailable] = useState(false)
  const [showBankPayment, setShowBankPayment] = useState(false)
  // /skattekonto?betala=1 (the Hem row Betala in till Skatteverket) opens the
  // payment at once: through the bank where it is switched on, else the
  // details to pay by hand.
  const [paymentAsked] = useState(
    () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('betala') === '1',
  )
  const [saldo, setSaldo] = useState<SaldoEnvelope | null>(null)
  // The company's bank payments to the skattekonto that the saldo may not
  // show yet, each with its signing and the columns that tell one a stopped
  // signing kept at the bank unsigned (members read payment_orders and
  // payment_order_batches; a failed read counts nothing).
  const companyId = useCompany().company?.id ?? null
  const [skattekontoOrders, setSkattekontoOrders] = useState<SkattekontoPaymentOrderCover[]>([])
  // The debt prompt below waits for this read: before it answers (or when it
  // fails) a payment already on its way would read as money still owed.
  const [skattekontoOrdersRead, setSkattekontoOrdersRead] = useState(false)
  useEffect(() => {
    if (!companyId) return
    let cancelled = false
    const supabase = createClient()
    // A payment to Skatteverket made outside the app counts while its bank row
    // is unbooked (skattekontoBankPaymentCovers); a failed read of those adds none.
    const bankPayments = readSkattekontoBankPayments(supabase, companyId, todayIsoStockholm()).catch(
      (): SkattekontoBankPaymentRow[] => [],
    )
    void supabase
      .from('payment_orders')
      .select(
        'amount, status, requested_execution_date, executed_at, provider_payment_id, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at, created_at)',
      )
      .eq('company_id', companyId)
      .eq('purpose', 'skattekonto')
      .in('status', [...SKATTEKONTO_PAYMENT_COVER_STATUSES])
      .then(async ({ data, error }) => {
        if (cancelled || error) return
        const placed = (data ?? []) as SkattekontoPaymentOrderCover[]
        const rows = await bankPayments
        if (cancelled) return
        setSkattekontoOrders([...placed, ...skattekontoBankPaymentCovers(rows, placed)])
        setSkattekontoOrdersRead(true)
      })
    return () => {
      cancelled = true
    }
  }, [companyId, saldo])
  const [tx, setTx] = useState<TransaktionerEnvelope['data'] | null>(null)
  // The company's skattekonto account (1630, or 2012 for an enskild firma that
  // runs it there), as the rows' list route reports it.
  const skattekontoAccount = isSkattekontoLedgerAccount(tx?.skattekonto_account)
    ? tx.skattekonto_account
    : SKATTEKONTO_ACCOUNT_DEFAULT
  // The company keeps its skattekonto outside the books
  // (lib/company/skattekonto-in-books.ts): the rows are shown as they
  // stand at Skatteverket, with nothing to book, match or ignore.
  const inBooks = tx?.in_books !== false
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  // Row whose inline booking dialog is open (null = closed).
  const [bookTarget, setBookTarget] = useState<SkattekontoTransactionWithSuggestion | null>(
    null,
  )
  const [notConnected, setNotConnected] = useState(false)
  const [loadError, setLoadError] = useState(false)
  // Open rows a verifikat already holds (imported history, PH 171), linked
  // in one action from the page's attention line.
  const [linkAllOpen, setLinkAllOpen] = useState(false)
  const openRowCount = tx?.booked.filter((r) => !r.journal_entry_id).length ?? 0
  const { count: ledgerProposals, refresh: refreshLedgerProposals } = useSkattekontoLedgerProposalCount(
    openRowCount > 0,
    openRowCount,
  )
  // Reason string from a failed call; the flag is the same state found
  // proactively by the /status probe. Two pieces so reload() stays
  // dependency-free. The banner renders on either.
  const [reconnectMessage, setReconnectMessage] = useState<string | null>(null)
  const [needsReconnect, setNeedsReconnect] = useState(false)
  const [matchOpenFor, setMatchOpenFor] = useState<StoredSkattekontoTransaction | null>(
    null,
  )
  // Rows ticked together for "Matcha mot verifikat" (bulk bar): matched to
  // ONE verifikat as a group; null = dialog closed.
  const [groupMatchRows, setGroupMatchRows] = useState<StoredSkattekontoTransaction[] | null>(
    null,
  )
  // "Bokför N" in the bulk bar: the confirm, the run while it goes (its rows
  // and how many are answered), and the server's refusals, shown on the rows
  // until the page is left.
  const [bulkBookOpen, setBulkBookOpen] = useState(false)
  const [bulkRun, setBulkRun] = useState<{ rows: SkattekontoTransactionWithSuggestion[]; done: number } | null>(null)
  const bulkRunningRef = useRef(false)
  const [bulkRefusals, setBulkRefusals] = useState<ReadonlyMap<string, SkattekontoBatchRowResult>>(new Map())
  const { toastOutcome: toastBulkOutcome } = useSkattekontoBulkOutcome()
  // Ignored rows are always fetched (include_ignored=1) but rendered only on
  // demand: the count line below the table toggles the "Ignorerade" band.
  const [showIgnored, setShowIgnored] = useState(false)
  // Skatteverket's informationstext: folded until asked for.
  const [showSkvMessages, setShowSkvMessages] = useState(false)
  const { dialogProps: ignoreConfirmProps, confirm: confirmIgnore } =
    useDestructiveConfirm()
  // Bulk ignore (hover-checkbox pattern from /transactions and /orders): a
  // sole trader's skattekonto carries private tax rows that are not the
  // firm's affärshändelser, often dozens at a time. The selection itself
  // (useBulkSelection below) holds only rows that are still ignorable, so a
  // row booked or ignored meanwhile drops out on reload instead of being
  // carried into the next bulk call.

  // The /status probe is fire-and-forget, so a slow response from an earlier
  // reload can land after a later one and overwrite the fresher banner state.
  // Each reload bumps the sequence; a probe only applies its result while it
  // is still the latest.
  const statusProbeSeqRef = useRef(0)

  const reload = useCallback(async () => {
    setLoading(true)
    setLoadError(false)
    // /skattekonto/saldo answers 200 for a token flagged needs_reconsent (it
    // keeps the stale snapshot visible on purpose), so nothing in the payload
    // below reveals a dead session. Probe /status for it. Any failure just
    // leaves the banner off.
    const probeSeq = ++statusProbeSeqRef.current
    void (async () => {
      try {
        const res = await fetch('/api/extensions/ext/skatteverket/status')
        if (probeSeq !== statusProbeSeqRef.current) return
        if (!res.ok) {
          setNeedsReconnect(false)
          return
        }
        const s = (await res.json()) as SkvStatusLike
        if (probeSeq !== statusProbeSeqRef.current) return
        // Shared reconnect predicate (lib/notices): the same decision the
        // transactions page and the Hem notice make, never a local variant.
        const stale = skvStatusNeedsReconnect(s)
        setNeedsReconnect(stale)
        // Also clears a message left by an earlier failed sync: otherwise only
        // syncNow's success path ever cleared it, so a transient 401 kept the
        // banner up until a full remount.
        if (!stale) setReconnectMessage(null)
      } catch {
        if (probeSeq !== statusProbeSeqRef.current) return
        setNeedsReconnect(false)
      }
    })()
    try {
      const [saldoRes, txRes] = await Promise.all([
        fetch('/api/extensions/ext/skatteverket/skattekonto/saldo'),
        fetch('/api/extensions/ext/skatteverket/skattekonto/transaktioner?include_ignored=1'),
      ])

      if (saldoRes.status === 401) {
        setNotConnected(true)
        // A skattekontoutdrag file import populates the table without any
        // SKV connection: keep rendering those rows. The StartCard only
        // shows when the table is empty too.
        if (txRes.ok) {
          const txJson = (await txRes.json()) as TransaktionerEnvelope
          setTx(txJson.data)
        }
        return
      }
      // A non-401 response proves a connection now exists: clear a stale
      // not-connected state so a reload after connecting (in another tab or
      // via the visibility refetch below) actually flips the page over.
      setNotConnected(false)

      // A non-auth failure must NOT fall through to the "inget saldo hämtat
      // ännu"-tomvy - that reads as "not configured" when the truth is "the
      // fetch broke". Surface it as an error with a retry instead.
      if (!saldoRes.ok) {
        setLoadError(true)
        return
      }

      const saldoJson = (await saldoRes.json()) as SaldoEnvelope
      setSaldo(saldoJson)

      if (txRes.ok) {
        const txJson = (await txRes.json()) as TransaktionerEnvelope
        setTx(txJson.data)
      }
    } catch {
      setLoadError(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    let cancelled = false
    const asked = () => {
      if (!paymentAsked || cancelled) return
      // Once: a reload of the page shows it without opening the payment again.
      window.history.replaceState(null, '', window.location.pathname)
    }
    fetchPaymentsAvailability()
      .then((data) => {
        if (cancelled) return
        setBankPaymentsAvailable(data.available)
        if (paymentAsked) {
          if (data.available) setShowBankPayment(true)
          else setShowPayment(true)
        }
        asked()
      })
      .catch(() => {
        if (cancelled) return
        setBankPaymentsAvailable(false)
        if (paymentAsked) setShowPayment(true)
        asked()
      })
    return () => {
      cancelled = true
    }
  }, [paymentAsked])

  // Auto-recover from the "inte anslutet" empty state when the user returns
  // to this tab: the connect flow lives in Inställningar (often completed in
  // another tab or after a mobile BankID app-switch), so no in-window signal
  // can reach this page. Also fires while the reconnect banner is showing:
  // same journey, and otherwise the banner survives the consent that fixed
  // it. Throttled so rapid tab toggling doesn't hammer the API.
  const staleConnectionRef = useRef(false)
  useEffect(() => {
    staleConnectionRef.current = notConnected || needsReconnect || reconnectMessage !== null
  }, [notConnected, needsReconnect, reconnectMessage])
  const lastVisibilityReloadRef = useRef(0)
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState !== 'visible') return
      if (!staleConnectionRef.current) return
      const now = Date.now()
      if (now - lastVisibilityReloadRef.current < 5_000) return
      lastVisibilityReloadRef.current = now
      void reload()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [reload])

  async function syncNow() {
    setSyncing(true)
    try {
      const res = await fetch('/api/extensions/ext/skatteverket/skattekonto/sync', {
        method: 'POST',
      })
      const json = await res.json()
      if (!res.ok) {
        // 401 covers several distinct auth states (see handleSkvError in the
        // skatteverket extension). Only NOT_CONNECTED means "no connection
        // exists" - the rest (SESSION_EXPIRED, MISSING_SCOPE, TOKEN_REVOKED,
        // …) fire while Inställningar truthfully shows the stored token as
        // "Ansluten". Showing the full "inte anslutet"-tomvy for those
        // contradicts the settings panel; show the server's actual reason
        // with a reconnect CTA instead (the header's Anslut igen, the reason
        // in a toast and its tooltip). The split lives in the shared
        // skvAuthErrorNeedsReconnect predicate (lib/notices), never inline.
        if (res.status === 401) {
          if (skvAuthErrorNeedsReconnect(res.status, json.code)) {
            const reason = getUserErrorMessage(json, { locale: errorLocale, fallback: t('attn_reconnect_body') })
            setReconnectMessage(reason)
            toast({ title: t('sync_failed'), description: reason, variant: 'destructive' })
          } else {
            setNotConnected(true)
          }
          return
        }
        // Map the parsed body plus the status, never `new Error(json.error)`:
        // the Error constructor stringifies a non-string body field, and the
        // mapper would discard the route's own Swedish reason.
        toast({
          title: t('sync_failed'),
          description: getUserErrorMessage(json, { statusCode: res.status }),
          variant: 'destructive',
        })
        return
      }
      setReconnectMessage(null)
      setNeedsReconnect(false)
      toast({
        title: 'Skattekonto synkroniserat',
        description: `${json.data.booked} bokförda, ${json.data.upcoming} kommande`,
      })
      await reload()
    } catch (err) {
      toast({
        title: t('sync_failed'),
        description: err instanceof Error ? getUserErrorMessage(err) : undefined,
        variant: 'destructive',
      })
    } finally {
      setSyncing(false)
    }
  }

  function bokfor(id: string) {
    // Open the inline booking dialog instead of the old draft-then-navigate
    // detour. The row may live in any bucket: genomförda rows carry the
    // booking suggestion, kommande/förfallna open in plain draft mode.
    const row =
      tx?.booked.find((r) => r.id === id) ??
      tx?.overdue.find((r) => r.id === id) ??
      tx?.upcoming.find((r) => r.id === id) ??
      null
    if (row) setBookTarget(row)
  }

  function handleBooked(_rowId: string, result: SkattekontoBatchRowResult) {
    setBookTarget(null)
    const voucherLabel =
      result.voucher_series && result.voucher_number != null
        ? formatVoucher({
            voucher_series: result.voucher_series,
            voucher_number: result.voucher_number,
          })
        : null
    toast({
      title: t('booked_toast_title'),
      description: voucherLabel
        ? t('booked_toast_description', { voucher: voucherLabel })
        : undefined,
      action: result.journal_entry_id ? (
        <ToastAction altText={t('booked_toast_show')} asChild>
          <Link href={`/bookkeeping/${result.journal_entry_id}`}>
            {t('booked_toast_show')}
          </Link>
        </ToastAction>
      ) : undefined,
    })
    void reload()
  }

  // The shared dialog fetches candidates (single, combined and joined, see
  // findMatchCandidates) and links on its own; the page only reloads.
  function openMatch(row: StoredSkattekontoTransaction) {
    setMatchOpenFor(row)
  }
  const closeMatch = useCallback(() => setMatchOpenFor(null), [])
  const closeGroupMatch = useCallback(() => setGroupMatchRows(null), [])

  function copyOcr(ocr: string) {
    navigator.clipboard
      .writeText(ocr)
      .then(() => toast({ title: 'OCR kopierat' }))
      .catch(() => {})
  }

  async function unignoreRow(id: string) {
    try {
      const res = await fetch(
        `/api/extensions/ext/skatteverket/skattekonto/transaktioner/${id}/ignore`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_ignored: false }),
        },
      )
      if (!res.ok) {
        const json = await res.json().catch(() => ({}))
        toast({
          title: t('unignore_failed'),
          description: getUserErrorMessage(json, { statusCode: res.status }),
          variant: 'destructive',
        })
        return
      }
      await reload()
    } catch (err) {
      toast({
        title: t('unignore_failed'),
        description: err instanceof Error ? getUserErrorMessage(err) : undefined,
        variant: 'destructive',
      })
    }
  }

  async function ignoreRow(row: StoredSkattekontoTransaction) {
    // Semi-destructive (the row leaves the work list), so confirm up front;
    // the toast's Ångra plus the standing "Ignorerade" band are the second
    // and third recovery affordances. Never a delete: the row stays in the
    // table with is_ignored = true.
    const ok = await confirmIgnore(
      {
        title: t('ignore_confirm_title'),
        description: t('ignore_confirm_body', {
          text: row.transaktionstext,
          amount: formatCurrency(Number(row.belopp_skatteverket)),
          date: formatDate(row.transaktionsdatum),
        }),
        confirmLabel: t('ignore_confirm_cta'),
        cancelLabel: t('ignore_confirm_cancel'),
        variant: 'warning',
      },
      async () => {
        const res = await fetch(
          `/api/extensions/ext/skatteverket/skattekonto/transaktioner/${row.id}/ignore`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ is_ignored: true }),
          },
        )
        if (!res.ok) {
          const json = await res.json().catch(() => ({}))
          toast({
            title: t('ignore_failed'),
            description: getUserErrorMessage(json, { statusCode: res.status }),
            variant: 'destructive',
          })
          throw new Error('ignore failed')
        }
      },
    )
    if (!ok) return
    toast({
      title: t('ignored_toast_title'),
      action: (
        <ToastAction altText={t('ignored_undo')} onClick={() => void unignoreRow(row.id)}>
          {t('ignored_undo')}
        </ToastAction>
      ),
    })
    await reload()
  }

  /**
   * PATCH the ignore flag on many rows through the same per-row route the
   * single action uses (one select + one conditional update each, so N calls
   * stay cheap and every row keeps the same booked-row 409 guard). Bounded
   * concurrency: a sole trader can select a whole year in one go.
   */
  async function patchIgnoreMany(
    ids: string[],
    isIgnored: boolean,
  ): Promise<{ done: string[]; failed: string[] }> {
    const done: string[] = []
    const failed: string[] = []
    const queue = [...ids]
    const worker = async () => {
      for (;;) {
        const id = queue.shift()
        if (!id) return
        try {
          const res = await fetch(
            `/api/extensions/ext/skatteverket/skattekonto/transaktioner/${id}/ignore`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ is_ignored: isIgnored }),
            },
          )
          if (res.ok) done.push(id)
          else failed.push(id)
        } catch {
          failed.push(id)
        }
      }
    }
    await Promise.allSettled(Array.from({ length: Math.min(6, ids.length) }, worker))
    return { done, failed }
  }

  async function unignoreMany(ids: string[]) {
    const { failed } = await patchIgnoreMany(ids, false)
    if (failed.length > 0) {
      toast({
        title: t('unignore_failed'),
        description: t('bulk_unignore_partial', { failed: failed.length }),
        variant: 'destructive',
      })
    }
    await reload()
  }

  async function ignoreSelected(ids: string[]) {
    if (ids.length === 0) return
    // Same shape as the single-row flow: confirm once up front, Ångra in the
    // toast, and the standing "Ignorerade" band as the lasting way back.
    let outcome: { done: string[]; failed: string[] } = { done: [], failed: [] }
    const ok = await confirmIgnore(
      {
        title: t('bulk_ignore_confirm_title', { count: ids.length }),
        description: t('bulk_ignore_confirm_body', { count: ids.length }),
        confirmLabel: t('bulk_ignore_cta', { count: ids.length }),
        cancelLabel: t('ignore_confirm_cancel'),
        variant: 'warning',
      },
      async () => {
        outcome = await patchIgnoreMany(ids, true)
      },
    )
    if (!ok) return
    selection.clear()
    const undo =
      outcome.done.length > 0 ? (
        <ToastAction
          altText={t('ignored_undo')}
          onClick={() => void unignoreMany(outcome.done)}
        >
          {t('ignored_undo')}
        </ToastAction>
      ) : undefined
    if (outcome.failed.length === 0) {
      toast({ title: t('bulk_ignored_toast_title', { count: outcome.done.length }), action: undo })
    } else {
      // Partial result stays honest: the count that landed, the count that
      // did not (a row booked meanwhile answers 409), and Ångra for the
      // ones that did.
      toast({
        title: t('bulk_ignore_partial_title', { done: outcome.done.length, total: ids.length }),
        description: t('bulk_ignore_partial_body', { failed: outcome.failed.length }),
        variant: 'destructive',
        action: undo,
      })
    }
    await reload()
  }

  /**
   * Books the ticked rows that have a proposal (splitSkattekontoBulk), after
   * the one confirm. The dialog stays up with the progress until every row is
   * answered, so nothing can be pressed twice. Booked rows leave the
   * selection; a refused row keeps its tick and says why, and so do the rows
   * that were left out.
   */
  async function bookSelected() {
    if (bulkRunningRef.current) return
    const rows = bulkSplit.bookable
    if (rows.length === 0) {
      setBulkBookOpen(false)
      return
    }
    bulkRunningRef.current = true
    setBulkRun({ rows, done: 0 })
    let results: SkattekontoBatchRowResult[] = []
    try {
      results = await bookSkattekontoRows(rows.map((r) => r.id), (done) => setBulkRun({ rows, done }))
    } finally {
      bulkRunningRef.current = false
      setBulkRun(null)
      setBulkBookOpen(false)
    }
    setBulkRefusals((prev) => {
      const next = new Map(prev)
      for (const r of results) {
        if (r.ok) next.delete(r.id)
        else next.set(r.id, r)
      }
      return next
    })
    // A kept draft (COMMIT_FAILED) holds its row like a posted verifikat does.
    selection.deselect(results.filter((r) => r.journal_entry_id).map((r) => r.id))
    toastBulkOutcome(results)
    refreshWorklistBadges()
    await reload()
  }

  // Next charge (concept attn line): the earliest upcoming due date and the
  // sum of everything Skatteverket draws that day. Ignored rows stay out of
  // the work-list buckets, but SKV draws an upcoming charge regardless of our
  // ignore flag, so the saldo-coverage math re-includes them here (same
  // future-due predicate the server bucket applies to unignored rows).
  const nextCharge = useMemo(() => {
    const dueOf = (r: StoredSkattekontoTransaction) =>
      r.forfallodatum ?? r.transaktionsdatum
    const today = todayIsoStockholm()
    const ignoredUpcoming = (tx?.ignored ?? []).filter(
      (r) => r.status !== 'booked' && dueOf(r) >= today,
    )
    const upcoming = [...(tx?.upcoming ?? []), ...ignoredUpcoming]
    const due = upcoming.map(dueOf).sort()[0]
    if (!due) return null
    const rows = upcoming.filter((r) => dueOf(r) === due)
    const amount = rows.reduce((sum, r) => sum + Number(r.belopp_skatteverket), 0)
    return { due, count: rows.length, amount: Math.round(Math.abs(amount) * 100) / 100 }
  }, [tx])

  // Ignorable rows in rendered order (upcoming, overdue, then the unbooked
  // rows of Genomförda): the order shift-range selection follows. Booked
  // rows can never be ignored (the route answers 409, the DB CHECK agrees)
  // and the Ignorerade band is already ignored, so neither gets a checkbox.
  const selectableIds = useMemo(
    () =>
      tx?.in_books === false
        ? []
        : [...(tx?.upcoming ?? []), ...(tx?.overdue ?? []), ...(tx?.booked ?? [])]
            .filter((r) => !r.journal_entry_id)
            .map((r) => r.id),
    [tx],
  )
  const selection = useBulkSelection(selectableIds)
  const activeSelectedIds = selection.selectedIds
  // The bulk bar matches the ticked rows to one verifikat only when every
  // one is settled (Genomförda): a kommande row cannot be linked yet. Date
  // order, so the dialog lists them the way they happened.
  const selectedSettledRows = useMemo(
    () =>
      (tx?.booked ?? [])
        .filter((r) => activeSelectedIds.has(r.id) && !r.journal_entry_id)
        .sort((a, b) =>
          a.transaktionsdatum < b.transaktionsdatum ? -1 : a.transaktionsdatum > b.transaktionsdatum ? 1 : 0,
        ),
    [tx, activeSelectedIds],
  )
  const canMatchSelection =
    selectedSettledRows.length >= 2 && selectedSettledRows.length === activeSelectedIds.size
  // What "Bokför N" takes of the ticked rows and what it leaves out. A row the
  // server refused is not offered again; one that got no answer (UNKNOWN) is.
  const bulkSplit = useMemo(() => {
    const refused = new Set(
      [...bulkRefusals.values()].filter((r) => (r.error_code ?? 'UNKNOWN') !== 'UNKNOWN').map((r) => r.id),
    )
    return splitSkattekontoBulk(
      [...(tx?.booked ?? []), ...(tx?.overdue ?? []), ...(tx?.upcoming ?? [])].filter((r) => activeSelectedIds.has(r.id)),
      tx?.opening_balance_date ?? null,
      refused,
    )
  }, [tx, activeSelectedIds, bulkRefusals])
  // "2 saknar bokföringsförslag, 1 är en möjlig dublett"
  const bulkHeldReasons = bulkSplit.held.map(({ reason, count }) => t(`bulk_held_${reason}`, { count })).join(', ')
  const toggleSelect = selection.toggle

  const saldoNow = saldo?.data ? saldo.data.saldoSkatteverket : null
  // A bank payment to the skattekonto is not in the saldo until Skatteverket
  // books its deposit: the shortfall counts it, by the rule Hem and the
  // payment dialog use (lib/payments/orders/skattekonto-underway.ts), so this
  // line never asks for money already on its way. The booked rows say which
  // deposits Skatteverket has booked; before they load, only a payment
  // executed after the fetch counts.
  const fetchedAtMs = saldo?.fetchedAt ? Date.parse(saldo.fetchedAt) : Number.NaN
  // Every deposit Skatteverket booked, ignored here or not: ignoring a row
  // hides it from the list, never the money from the saldo (the server reads
  // its credits the same way, lib/worklist/categories.ts).
  const bookedCredits = tx ? [...tx.booked, ...(tx.ignored ?? []).filter((row) => row.status === 'booked')] : null
  // One clock reading for both coverage sums, so a signing cutoff cannot fall
  // between them.
  const nowMs = Date.now()
  const paymentsCovering = skattekontoPaymentsCovering(
    skattekontoOrders,
    nextCharge?.due ?? null,
    Number.isFinite(fetchedAtMs) ? fetchedAtMs : null,
    nowMs,
    bookedCredits,
  )
  // A day whose rows net to zero draws nothing: no charge to cover, so a
  // saldo below zero is the debt below (the rule Hem uses, nextCharge > 0).
  const missing =
    nextCharge && nextCharge.amount > 0 && saldoNow !== null && saldoNow < nextCharge.amount
      ? roundOre(nextCharge.amount - saldoNow - paymentsCovering)
      : null
  const shortfall = missing !== null && missing > 0 ? missing : null
  // Without a charge the saldo does not cover, a saldo below zero is a debt
  // to pay in now (Hem's negative_balance row, listSkattekontoPaymentDue): a
  // charge drawn and unpaid leaves the upcoming list on the draw day, while
  // Skatteverket charges kostnadsränta until it is paid in. Every bank
  // payment on its way pays towards it, so the prompt waits for that read.
  const debtCovering = skattekontoPaymentsCovering(
    skattekontoOrders,
    null,
    Number.isFinite(fetchedAtMs) ? fetchedAtMs : null,
    nowMs,
    bookedCredits,
  )
  const debtMissing =
    shortfall === null && skattekontoOrdersRead && saldoNow !== null && saldoNow < 0
      ? roundOre(-saldoNow - debtCovering)
      : null
  const debt = debtMissing !== null && debtMissing > 0 ? debtMissing : null

  const helpNode = (
    <HelpPopover>
      <p>{t('help_text')}</p>
    </HelpPopover>
  )

  const hasLocalRows =
    tx !== null &&
    tx.booked.length + tx.overdue.length + tx.upcoming.length + tx.ignored_count > 0

  // Drives the header action and nothing else: nothing on this page is hidden
  // or removed while it is true. needs_reconsent is the resting state for the
  // personal-token cohort (93% of connected companies on 2026-08-26), so
  // anything that HIDES on this flag hides from nearly everyone. The one
  // swap is Synkronisera nu for Anslut igen: a sync cannot succeed on a
  // session that needs reconsent (resolveReadAuth answers SESSION_EXPIRED),
  // and a near-permanent ochre line would hold the page's one attention slot
  // that the shortfall line needs.
  const showReconnect = needsReconnect || reconnectMessage !== null
  const reconnectBody = reconnectMessage ?? t('attn_reconnect_body')

  if (notConnected && !hasLocalRows) {
    return (
      <div className="space-y-8">
        <PageHeader title="Skattekonto" help={helpNode} />
        <div className="animate-fade-in">
          <StartCard
            card="abacus"
            layout="side-right"
            title={tStart('skattekonto_title')}
            body={tStart('skattekonto_body')}
            primary={{ label: tStart('skattekonto_primary'), href: '/settings/skatteverket' }}
            secondary={{ label: t('import_statement_action'), href: '/import?mode=skattekonto' }}
          />
        </div>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="space-y-8">
        <PageHeader title="Skattekonto" help={helpNode} />
        <LoadError
          title="Kunde inte hämta skattekontot"
          description="Något gick fel när saldo och transaktioner skulle hämtas. Försök igen om en stund."
          onRetry={() => void reload()}
        />
      </div>
    )
  }

  const data = saldo?.data ?? null
  // Betalningsuppgifter's bank-app code: what the next charge lacks, with the
  // company's OCR, on the banking day before Skatteverket draws. Nothing
  // missing, no code.
  const bankAppQr =
    data && nextCharge && shortfall !== null
      ? skattekontoBankAppQr({
          ocr: data.ocrNummer,
          amount: shortfall,
          date: skattekontoBankAppQrDay(nextCharge.due, todayIsoStockholm()),
        })
      : data && debt !== null
        ? skattekontoBankAppQr({ ocr: data.ocrNummer, amount: debt, date: todayIsoStockholm() })
        : null
  // The page's one ochre line (convention 6). The shortfall outranks the
  // ledger proposals: it has a date and costs kostnadsränta if missed, while
  // linking the imported rows can wait. The proposals then stay as a quiet
  // line, since hiding them invites a second booking of the same events.
  const showShortfall = !notConnected && data !== null && ((shortfall !== null && nextCharge !== null) || debt !== null)

  return (
    <div className="space-y-8">
      <PageHeader
        title="Skattekonto"
        help={helpNode}
        action={
          notConnected ? (
            <Button size="toolbar"
              variant="ghost"
              asChild
              className="text-muted-foreground hover:text-foreground"
            >
              <Link href="/import?mode=skattekonto">{t('import_statement_action')}</Link>
            </Button>
          ) : showReconnect ? (
            // The same connect flow the reconnect line used to link; the
            // reason (the server's own, when a sync just failed) in the tooltip.
            <Button size="toolbar" variant="outline" asChild>
              <Link href="/settings/skatteverket" title={reconnectBody}>
                {t('attn_reconnect_action')}
              </Link>
            </Button>
          ) : (
            // The span carries the tooltip: `title` is suppressed on disabled elements.
            <span title={lockedTitle ?? (!hasSkvCapability ? 'Synk mot Skatteverket kräver ett abonnemang' : undefined)}>
              <Button size="toolbar"
                variant="ghost"
                onClick={syncNow}
                disabled={!canWrite || syncing || !hasSkvCapability}
                className="text-muted-foreground hover:text-foreground"
              >
                <ArrowPathIcon className={`mr-2 h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />
                {syncing ? 'Synkroniserar…' : 'Synkronisera nu'}
              </Button>
            </span>
          )
        }
      />

      {/* Page level, not nested in the saldo section. An expired Skatteverket
          session is not a line here: the header action turns into Anslut
          igen instead (see showReconnect). */}
      {(ledgerProposals ?? 0) > 0 ? (
        // Rows the imported books already hold win over the connect hint:
        // without the link they read as unbooked and invite a second booking.
        showShortfall ? (
          <p className="text-xs leading-5 text-muted-foreground">
            {t('ledger_attn_body', { count: ledgerProposals ?? 0, skattekonto: skattekontoAccount })}{' '}
            <button type="button" onClick={() => setLinkAllOpen(true)} disabled={!canWrite} title={lockedTitle} className={cn(QUIET_LINK_CLASS, 'print:hidden')}>
              {t('ledger_attn_cta')}
            </button>
          </p>
        ) : (
          <AttnLine action={canWrite ? { label: t('ledger_attn_cta'), onClick: () => setLinkAllOpen(true) } : undefined}>
            {t('ledger_attn_body', { count: ledgerProposals ?? 0, skattekonto: skattekontoAccount })}
          </AttnLine>
        )
      ) : notConnected ? (
        // File-imported rows without a connection: no saldo to show, but the
        // booking/matching flows below work on the local table. One ochre
        // sentence with the connect action, per the attn convention.
        <AttnLine
          action={{ label: tStart('skattekonto_primary'), href: '/settings/skatteverket' }}
        >
          {t('imported_not_connected_attn')}
        </AttnLine>
      ) : null}

      {/* Saldo as compact stat tiles (house metric-card idiom, KPIHeroCards).
          Hidden entirely for unconnected companies rendering imported rows:
          there is no saldo to fetch and the "Synkronisera nu" hint would
          point at a button that cannot work. */}
      {!notConnected && (
      <section className="space-y-4">
        {loading && !data ? (
          <LateReveal className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Skeleton className="h-28 w-full rounded-lg" />
            <Skeleton className="h-28 w-full rounded-lg" />
          </LateReveal>
        ) : !data ? (
          // With a reconnect pending the header holds Anslut igen, not the
          // sync button this sentence names: say why there is no saldo instead.
          <p className="py-4 text-sm text-muted-foreground">
            {showReconnect ? reconnectBody : 'Inget saldo hämtat ännu: klicka på ”Synkronisera nu”.'}
          </p>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg p-4 bg-control shadow-raised">
                <div className="flex items-center gap-2">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/logos/skatteverket_color.svg" alt="" className="h-4 w-4 shrink-0 rounded-sm object-contain dark:bg-white" />
                  <p className="text-xs text-muted-foreground">Saldo hos Skatteverket</p>
                </div>
                <p
                  className={cn(
                    'mt-2 font-display text-2xl tabular-nums tracking-tight',
                    data.saldoSkatteverket < 0 && 'text-destructive',
                  )}
                >
                  {formatCurrency(data.saldoSkatteverket)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  OCR <span className="tabular-nums">{data.ocrNummer}</span>{' '}
                  <button
                    type="button"
                    onClick={() => copyOcr(data.ocrNummer)}
                    className={QUIET_LINK_CLASS}
                    aria-label="Kopiera OCR"
                  >
                    {t('copy')}
                  </button>
                  {saldo?.lastSyncedAt && (
                    <>
                      {' '}· synkad{' '}
                      <span className="tabular-nums">{formatDateTime(saldo.lastSyncedAt)}</span>
                    </>
                  )}
                </p>
                {data.rantaSkatteverket !== 0 && (
                  <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                    Preliminär ränta: {formatCurrency(data.rantaSkatteverket)}
                  </p>
                )}
                {data.saldoKronofogden !== 0 && (
                  <p className="mt-1 text-xs font-medium tabular-nums text-destructive">
                    Hos Kronofogden: {formatCurrency(data.saldoKronofogden)}
                    {data.rantaKronofogden !== 0 &&
                      ` (ränta ${formatCurrency(data.rantaKronofogden)})`}
                  </p>
                )}
              </div>

              <div className="rounded-lg p-4 bg-control shadow-raised">
                <p className="text-xs text-muted-foreground">Nästa dragning</p>
                {nextCharge ? (
                  <>
                    <p className="mt-2 font-display text-2xl tabular-nums tracking-tight">
                      {formatCurrency(nextCharge.amount)}
                    </p>
                    <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                      {formatDateLong(nextCharge.due)}
                      {nextCharge.count > 1 && ` · ${nextCharge.count} händelser`}
                    </p>
                  </>
                ) : (
                  <p className="mt-2 text-sm text-muted-foreground">
                    Inga kommande dragningar.
                  </p>
                )}
              </div>
            </div>

            {/* The shortfall notice, which needs `data`. Deliberately still
                shown while a reconnect is pending: it is the warning that
                prevents kostnadsränta, and its action is this page's only
                route to the bankgiro and OCR. */}
            {shortfall !== null && nextCharge ? (
              <AttnLine
                action={{ label: t('attn_show_payment'), onClick: () => setShowPayment(true) }}
              >
                {t('attn_shortfall', {
                  date: formatDateLong(nextCharge.due),
                  charge: formatCurrency(nextCharge.amount),
                  missing: formatCurrency(shortfall),
                })}
              </AttnLine>
            ) : debt !== null ? (
              <AttnLine
                action={{ label: t('attn_show_payment'), onClick: () => setShowPayment(true) }}
              >
                {t('attn_negative_balance', { missing: formatCurrency(debt) })}
              </AttnLine>
            ) : null}

            {/* Optional chain on purpose: `data` is Skatteverket's raw saldo
                JSON cast to our interface, and informationstext is not a
                required field in SKV's own v2.1.0 schema. A response without
                it blanked the whole Skattekonto page. Folded behind a quiet
                disclosure: Skatteverket's general texts are read on demand,
                not set in the page flow (convention 7). */}
            {(data.informationstext?.length ?? 0) > 0 && (
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => setShowSkvMessages((v) => !v)}
                  aria-expanded={showSkvMessages}
                  className={QUIET_LINK_CLASS}
                >
                  {t('skv_messages', { count: data.informationstext?.length ?? 0 })}
                </button>
                {showSkvMessages &&
                  (data.informationstext ?? []).map((info, i) => (
                    <p key={i} className="text-xs leading-5 text-muted-foreground">
                      {info}
                    </p>
                  ))}
              </div>
            )}
          </>
        )}
      </section>
      )}

      {/* Bulkbar (transactions-page pattern): hidden until at least one
          ignorable row is selected via the hover checkboxes. Outside the
          books no row is selectable, so there is no bar. */}
      <BulkSelectionBar
        selection={selection}
        selectableCount={selectableIds.length}
        countLabel={t('bulkbar_selected', { count: activeSelectedIds.size })}
        selectAllLabel={t('bulk_select_all', { count: selectableIds.length })}
        clearLabel={t('bulk_clear')}
      >
        {bulkSplit.bookable.length > 0 ? (
          <Button onClick={() => setBulkBookOpen(true)}>
            {t('bulk_book_cta', { count: bulkSplit.bookable.length })}
          </Button>
        ) : (
          // No ticked row can be booked: the count says why, in Bokför's place.
          <span className="min-w-0 whitespace-normal text-muted-foreground">
            {t('bulk_book_none', { reasons: bulkHeldReasons })}
          </span>
        )}
        <Button variant="outline" onClick={() => void ignoreSelected([...activeSelectedIds])}>
          {t('bulk_ignore_cta', { count: activeSelectedIds.size })}
        </Button>
        {canMatchSelection && (
          <Button variant="outline" onClick={() => setGroupMatchRows(selectedSettledRows)}>
            {t('bulk_match_cta')}
          </Button>
        )}
      </BulkSelectionBar>

      {!inBooks && (
        <p className="px-1 text-xs leading-5 text-muted-foreground">
          {t('not_in_books_notice')}{' '}
          <Link href="/settings/skatteverket" className={QUIET_LINK_CLASS}>
            {t('not_in_books_settings_link')}
          </Link>
        </p>
      )}

      {/* One dry table with band rows (concept): Kommande, Förfallna, Genomförda */}
      <SkattekontoTable
        tx={tx}
        showIgnored={showIgnored}
        refusals={bulkRefusals}
        selectedIds={activeSelectedIds}
        onToggleSelect={toggleSelect}
        onBokfor={bokfor}
        onMatch={openMatch}
        onIgnore={ignoreRow}
        onUnignore={(row) => void unignoreRow(row.id)}
      />

      {/* Ignored rows never disappear silently: a standing count line with a
          toggle keeps them one click away (BFL 5 kap anti-vanish ethos). */}
      {(tx?.ignored_count ?? 0) > 0 && (
        <p className="px-1 text-xs leading-5 text-muted-foreground">
          {t('ignored_count_line', { count: tx?.ignored_count ?? 0 })}{' '}
          <button
            type="button"
            onClick={() => setShowIgnored((v) => !v)}
            className={QUIET_LINK_CLASS}
          >
            {showIgnored ? t('hide_ignored') : t('show_ignored')}
          </button>
        </p>
      )}

      <DestructiveConfirmDialog {...ignoreConfirmProps} />

      {bulkBookOpen && (
        <SkattekontoBulkBookDialog
          rows={bulkRun?.rows ?? bulkSplit.bookable}
          isSubmitting={bulkRun !== null}
          progress={bulkRun && { done: bulkRun.done, total: bulkRun.rows.length }}
          note={
            bulkSplit.held.length > 0
              ? t('bulk_book_held', {
                  held: activeSelectedIds.size - bulkSplit.bookable.length,
                  total: activeSelectedIds.size,
                  reasons: bulkHeldReasons,
                })
              : undefined
          }
          // Held open while the run goes: it closes with the last answer.
          onOpenChange={(open) => {
            if (!open && !bulkRunningRef.current) setBulkBookOpen(false)
          }}
          onConfirm={() => void bookSelected()}
        />
      )}

      {bookTarget && (
        <SkattekontoBookDialog
          row={bookTarget}
          skattekontoAccount={skattekontoAccount}
          open
          onOpenChange={(o) => {
            if (!o) setBookTarget(null)
          }}
          onBooked={handleBooked}
          onMatch={() => {
            const target = bookTarget
            setBookTarget(null)
            openMatch(target)
          }}
          onLinked={() => {
            void reload()
            refreshLedgerProposals()
          }}
        />
      )}

      {linkAllOpen && (
        <SkattekontoLinkProposalsDialog
          open
          onOpenChange={(o) => {
            if (!o) setLinkAllOpen(false)
          }}
          onLinked={() => {
            void reload()
            refreshLedgerProposals()
          }}
          skattekontoAccount={skattekontoAccount}
        />
      )}

      <SkattekontoMatchDialog
        row={matchOpenFor}
        open={!!matchOpenFor}
        onClose={closeMatch}
        onMatched={() => void reload()}
        skattekontoAccount={skattekontoAccount}
      />

      <SkattekontoMatchDialog
        row={null}
        rows={groupMatchRows}
        open={!!groupMatchRows}
        onClose={closeGroupMatch}
        onMatched={() => {
          selection.clear()
          void reload()
        }}
        skattekontoAccount={skattekontoAccount}
      />

      <Dialog open={showPayment} onOpenChange={setShowPayment}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle className="text-lg">
              {t('payment_title')}
            </DialogTitle>
            {nextCharge ? (
              <DialogDescription className="text-[13px] leading-relaxed">
                {t('payment_description', {
                  date: formatDateLong(nextCharge.due),
                  charge: formatCurrency(nextCharge.amount),
                })}
              </DialogDescription>
            ) : debt !== null ? (
              <DialogDescription className="text-[13px] leading-relaxed">
                {t('payment_description_negative_balance', { missing: formatCurrency(debt) })}
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <dl className="space-y-3 text-sm">
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">{t('payment_bankgiro_label')}</dt>
              <dd className="font-medium tabular-nums">5050-1055</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">OCR</dt>
              <dd className="flex items-center gap-2 font-medium tabular-nums">
                {data?.ocrNummer}
                {data && (
                  <button
                    type="button"
                    onClick={() => copyOcr(data.ocrNummer)}
                    className="text-muted-foreground transition-colors hover:text-foreground"
                    aria-label="Kopiera OCR"
                  >
                    <Square2StackIcon className="h-3.5 w-3.5" />
                  </button>
                )}
              </dd>
            </div>
            {(shortfall ?? debt) !== null && (
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-muted-foreground">{t('payment_shortfall_label')}</dt>
                <dd className="font-medium tabular-nums">{formatCurrency((shortfall ?? debt) as number)}</dd>
              </div>
            )}
          </dl>
          <BankAppQrDisclosure qr={bankAppQr} />
          {bankPaymentsAvailable && (
            <DialogFooter>
              <Button
                disabled={!canWrite}
                title={lockedTitle}
                onClick={() => {
                  setShowPayment(false)
                  setShowBankPayment(true)
                }}
              >
                {t('payment_pay_via_bank')}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>

      {showBankPayment && (
        <PaySkattekontoViaBankDialog
          open
          onOpenChange={(open) => {
            if (!open) setShowBankPayment(false)
          }}
          onDone={() => void reload()}
        />
      )}
    </div>
  )
}

type TableSection = {
  key: 'upcoming' | 'overdue' | 'booked' | 'ignored'
  label: string
  rows: SkattekontoTransactionWithSuggestion[]
}

/** The server's answer to a row a bulk booking could not book: short, and in full. */
interface RowRefusal {
  text: string
  detail?: string
}

/**
 * The date this row shows in the Datum column. Upcoming and overdue rows lead
 * with their due date; genomförda rows lead with the transaction date.
 */
function rowDisplayDate(
  row: StoredSkattekontoTransaction,
  section: TableSection['key'],
): string {
  return section === 'upcoming' || section === 'overdue'
    ? (row.forfallodatum ?? row.transaktionsdatum)
    : row.transaktionsdatum
}

function SkattekontoTable({
  tx,
  showIgnored,
  refusals,
  selectedIds,
  onToggleSelect,
  onBokfor,
  onMatch,
  onIgnore,
  onUnignore,
}: {
  tx: TransaktionerEnvelope['data'] | null
  showIgnored: boolean
  /** What the server answered the rows a bulk booking could not book. */
  refusals: ReadonlyMap<string, SkattekontoBatchRowResult>
  selectedIds: Set<string>
  onToggleSelect: (id: string, extend?: boolean) => void
  onBokfor: (id: string) => void
  onMatch: (row: StoredSkattekontoTransaction) => void
  onIgnore: (row: StoredSkattekontoTransaction) => void
  onUnignore: (row: StoredSkattekontoTransaction) => void
}) {
  const t = useTranslations('skattekonto')
  const { refusalReason } = useSkattekontoBulkOutcome()
  function refusalOf(row: StoredSkattekontoTransaction): RowRefusal | null {
    const refusal = refusals.get(row.id)
    // A row booked or linked since has its answer; a kept draft is still not posted.
    if (!refusal || (row.journal_entry_id && refusal.error_code !== 'COMMIT_FAILED')) return null
    const text = refusalReason(refusal.error_code) ?? t('chip_refused')
    return { text: text.charAt(0).toUpperCase() + text.slice(1), detail: refusal.error_message }
  }
  // Unbooked rows dated before the ingående balans on the skattekonto
  // account are carried by it: no work, so the band count leaves them out
  // and the row says so (isOpenSkattekontoRow, the reading Att göra counts).
  const openingDate = tx?.opening_balance_date ?? null
  const inBooks = tx?.in_books !== false

  const allSections: TableSection[] = [
    { key: 'upcoming', label: t('band_upcoming'), rows: tx?.upcoming ?? [] },
    { key: 'overdue', label: t('band_overdue'), rows: tx?.overdue ?? [] },
    { key: 'booked', label: t('band_booked'), rows: tx?.booked ?? [] },
    ...(showIgnored
      ? [{ key: 'ignored' as const, label: t('band_ignored'), rows: tx?.ignored ?? [] }]
      : []),
  ]
  // Rows from a retroactive omprövningsbeslut share date, text and amount, so
  // they render identically unless we surface ränteberäkningsdatum. Resolved
  // per band, since rows are only confusable with the rows beside them.
  const sections = allSections
    .filter((s) => s.rows.length > 0)
    .map((s) => ({
      ...s,
      interestDateRowIds: rowsNeedingInterestDate(
        s.rows.map((r) => ({
          id: r.id,
          displayDate: rowDisplayDate(r, s.key),
          transaktionstext: r.transaktionstext,
          belopp: Number(r.belopp_skatteverket),
          ranteberakningsdatum: r.ranteberakningsdatum,
        })),
      ),
    }))

  if (sections.length === 0) {
    return (
      <EmptyState title={t('no_transactions')} />
    )
  }

  return (
    // Negative margin: the list bleeds 8px past the gutter like every list,
    // and the scroller reaches exactly the panel padding (MainContainer px-4,
    // md:px-6): more scrolls the page sideways on a phone. The scroller clips
    // whatever hangs outside the table, so the selection checkbox has a
    // column of its own (transactions-page pattern).
    <div
      className="-mx-4 overflow-x-auto px-2 md:-mx-6 md:px-4"
      role="region"
      aria-label="Skattekontohändelser"
    >
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr>
            <th className={cn(TH_CLASS, 'w-7 !pl-0 !pr-2')} aria-hidden="true"></th>
            <th className={cn(TH_CLASS, 'w-[110px] !pl-0')}>Datum</th>
            <th className={TH_CLASS}>Händelse</th>
            <th className={cn(TH_CLASS, 'text-right')}>Belopp</th>
            <th className={cn(TH_CLASS, 'w-[150px]')} />
          </tr>
        </thead>
        <tbody className="stagger-enter">
          {sections.map((section) => (
            <Fragment key={section.key}>
              <tr className="bg-muted/30">
                <td
                  colSpan={5}
                  className="px-4 py-2 text-xs font-semibold text-muted-foreground"
                >
                  {section.label}
                  {inBooks && section.key === 'booked' && section.rows.some((r) => isOpenSkattekontoRow(r, openingDate)) && (
                    <span className="ml-2 font-normal normal-case tracking-normal">
                      · {t('band_not_booked_count', { count: section.rows.filter((r) => isOpenSkattekontoRow(r, openingDate)).length })}
                    </span>
                  )}
                </td>
              </tr>
              {section.rows.map((row) => (
                <SkattekontoRow
                  key={row.id}
                  row={row}
                  section={section.key}
                  isSelected={selectedIds.has(row.id)}
                  onToggleSelect={onToggleSelect}
                  onBokfor={onBokfor}
                  onMatch={onMatch}
                  onIgnore={onIgnore}
                  onUnignore={onUnignore}
                  showInterestDate={section.interestDateRowIds.has(row.id)}
                  inOpeningBalance={section.key === 'booked' && isSkattekontoRowBeforeHistory(row, openingDate)}
                  refusal={section.key === 'booked' ? refusalOf(row) : null}
                  inBooks={inBooks}
                />
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function SkattekontoRow({
  row,
  section,
  isSelected,
  onToggleSelect,
  onBokfor,
  onMatch,
  onIgnore,
  onUnignore,
  showInterestDate,
  inOpeningBalance,
  refusal,
  inBooks,
}: {
  row: SkattekontoTransactionWithSuggestion
  section: TableSection['key']
  isSelected: boolean
  onToggleSelect: (id: string, extend?: boolean) => void
  onBokfor: (id: string) => void
  onMatch: (row: StoredSkattekontoTransaction) => void
  onIgnore: (row: StoredSkattekontoTransaction) => void
  onUnignore: (row: StoredSkattekontoTransaction) => void
  showInterestDate: boolean
  /** Unbooked but dated before the ingående balans, which carries it. */
  inOpeningBalance: boolean
  /** Why the last bulk booking did not book the row; null when it has no such answer. */
  refusal: RowRefusal | null
  /** false: the skattekonto is kept outside the books; the row is shown, never worked. */
  inBooks: boolean
}) {
  const t = useTranslations('skattekonto')
  // Whether shift was held on the checkbox click, for range selection.
  const shiftHeld = useRef(false)
  const amount = Number(row.belopp_skatteverket)
  const isBooked = !!row.journal_entry_id
  const isIgnoredSection = section === 'ignored'
  const { canWrite, lockedTitle } = useViewerLock()
  const selectable = inBooks && canWrite && !isBooked && !isIgnoredSection
  const displayDate = rowDisplayDate(row, section)

  return (
    <tr
      className={cn(
        'group transition-colors duration-150 hover:bg-secondary/35',
        isIgnoredSection && 'opacity-60',
        isSelected && 'bg-secondary/40',
      )}
    >
      {/* Hover-revealed selection checkbox in a real first column
          (transactions-page pattern): hung in the page margin, the list's
          scroller clipped half of it. Selected rows keep it visible. */}
      <td className={cn(TD_CLASS, 'w-7 !pl-0 !pr-2 select-none')}>
        {selectable && (
          <RowSelectCheckbox
            checked={isSelected}
            onClick={(e) => {
              shiftHeld.current = e.shiftKey
            }}
            onCheckedChange={() => onToggleSelect(row.id, shiftHeld.current)}
            aria-label={t('select_row_aria', { text: row.transaktionstext })}
            className="block"
          />
        )}
      </td>
      <td className={cn(TD_CLASS, '!pl-0 whitespace-nowrap date-figures text-muted-foreground')}>
        {formatDate(displayDate)}
      </td>
      <td className={TD_CLASS}>
        <span className="inline-flex flex-wrap items-center gap-2">
          {row.transaktionstext}
          {/* A retroactive beslut arrives as one row per re-charged month,
              identical apart from ränteberäkningsdatum. Without this the rows
              read as duplicates from the automatic hämtning. */}
          {showInterestDate && row.ranteberakningsdatum && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {t('interest_from', { date: formatDate(row.ranteberakningsdatum) })}
            </span>
          )}
          {/* Chips mark exceptions: only a *genomförd* row that is still
              unbooked deviates; upcoming rows are unbooked by nature. */}
          {refusal ? (
            /* The server's own sentence sits in the title; it can carry
               user data, hence data-ph-mask. The chip wraps on a phone. */
            <Badge
              variant="warning"
              className="h-auto min-h-5.5 whitespace-normal font-normal"
              title={refusal.detail}
              data-ph-mask=""
            >
              {refusal.text}
            </Badge>
          ) : inBooks && section === 'booked' && !isBooked && (
            row.match_suggestion ? (
              /* data-ph-mask: the voucher reference is user data */
              <Badge variant="warning" className="font-normal" data-ph-mask="">
                {t('chip_possible_duplicate', {
                  voucher:
                    row.match_suggestion.voucher_series && row.match_suggestion.voucher_number
                      ? formatVoucher({
                          voucher_series: row.match_suggestion.voucher_series,
                          voucher_number: row.match_suggestion.voucher_number,
                        })
                      : t('chip_draft'),
                })}
              </Badge>
            ) : (
              /* Plain fact, not an exception: quiet text, and the band
                 header carries the count once (a row the IB carries is
                 not in it). */
              <span className="text-xs text-muted-foreground">
                {inOpeningBalance ? t('chip_in_opening_balance') : t('chip_not_booked').toLowerCase()}
              </span>
            )
          )}
          {/* Nobody clicked this link: the sync made it from an exact match. */}
          {isBooked && row.link_basis === 'rule_amount_date' && (
            <span className="text-xs text-muted-foreground">{t('linked_automatically')}</span>
          )}
        </span>
      </td>
      <td
        className={cn(
          TD_CLASS,
          'whitespace-nowrap text-right tabular-nums',
          amount > 0 && 'text-success',
        )}
      >
        {amount > 0 ? `+${formatRowAmount(amount)}` : formatRowAmount(amount)}
      </td>
      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right')}>
        {isIgnoredSection ? (
          <span className={cn('inline-flex items-center gap-3', HOVER_REVEAL_CLASS)}>
            <button
              type="button"
              onClick={() => onUnignore(row)}
              disabled={!canWrite}
              title={lockedTitle}
              className={QUIET_LINK_CLASS}
            >
              {t('action_unignore')}
            </button>
          </span>
        ) : isBooked ? (
          <span className="inline-flex items-center justify-end gap-1">
            <Link
              href={`/bookkeeping/${row.journal_entry_id}`}
              className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS)}
            >
              {t('action_show_voucher')}
            </Link>
            <OpenInNewTab href={`/bookkeeping/${row.journal_entry_id}`} />
          </span>
        ) : !inBooks ? null : (
          <span className={cn('inline-flex items-center gap-3', HOVER_REVEAL_CLASS)}>
            <button
              type="button"
              onClick={() => onIgnore(row)}
              disabled={!canWrite}
              title={lockedTitle}
              className={QUIET_LINK_CLASS}
            >
              {t('ignore_action')}
            </button>
            <button
              type="button"
              onClick={() => onMatch(row)}
              disabled={!canWrite}
              className={QUIET_LINK_CLASS}
              title={lockedTitle ?? 'Koppla till befintligt verifikat'}
            >
              {t('action_match')}
            </button>
            <button
              type="button"
              onClick={() => onBokfor(row.id)}
              disabled={!canWrite}
              title={lockedTitle}
              className={QUIET_LINK_CLASS}
            >
              {t('action_book')}
            </button>
          </span>
        )}
      </td>
    </tr>
  )
}
