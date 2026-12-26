'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { useCompany } from '@/contexts/CompanyContext'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useFormat } from '@/lib/hooks/use-format'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { BankRowSum } from '@/lib/transactions/bank-row-sums'
import { formatCurrency } from '@/lib/utils'

interface PreviousSystemRowsSummary {
  companyId: string
  /** The bank account the page is narrowed to, or null for all accounts. */
  cashAccountId: string | null
  cutoff: string
  count: number
  first_date: string
  last_date: string
  /** What the rows add up to, per currency: named in the confirm. */
  sums: BankRowSum[]
  /** The bank accounts the rows belong to (named in the line when no account is chosen). */
  accounts: Array<{ cash_account_id: string | null; count: number }>
}

interface PreviousSystemRowsNoticeOptions {
  /**
   * The page's count of rows to book: the rows are asked for again whenever
   * it changes (first load, a sync, a booking), so the sentence never counts
   * a row that has left.
   */
  openRowCount: number
  /** The bank account the page is narrowed to: the line counts and marks only its rows. */
  cashAccountId?: string | null
  /** Names of the company's bank accounts by id, for the line without a chosen account. */
  accountNames?: Record<string, string>
  /** Changes when rows move between bank accounts: the per-account count is read again. */
  refreshKey?: number
  /** The rows just marked: the page folds them out of the list. */
  onMarked: (transactionIds: string[]) => void
  /** Opens Alla, Ignorerade, where each marked row can be restored. */
  onShowIgnored: () => void
  /** Rows were linked to an imported verifikat or got a proposal instead: the page reads its rows again. */
  onMatched?: () => void
  /**
   * The rows the line counts and their cut-off, each time they are read, and
   * null when there are none: a list that gathers them into one row of its
   * own (Inkorg) reads them here instead of asking again.
   */
  onRows?: (rows: { cutoff: string; transactionIds: string[] } | null) => void
  /** Set to the action that opens the confirm, for a row of the page's own that offers it. */
  openConfirmRef?: { current: (() => void) | null }
  /** The page shows the rows as a row of its own: only the confirm is rendered, not the line. */
  lineHidden?: boolean
}

/**
 * The attention sentence for bank rows from before the company's SIE import
 * ends (crm#1954): "24 bankrader är från tiden före 1 oktober, som redan
 * finns i bokföringen från ditt tidigare system. Markera dem som bokförda
 * där". The relink after the import pairs a row with an imported verifikat
 * only when one bank line has its amount, so a row the old system booked
 * split stays among the rows to book, one click from a double booking.
 *
 * The action opens a small confirm dialog (design convention 10) that names
 * the last imported verifikat's date and the rows' dates; its confirm sets
 * the ignore flag on the rows counted (POST /api/transactions/previous-system),
 * after the reconciliation sweep has linked or proposed the rows an imported
 * verifikat fits, which are then not marked. They leave the list, stay under
 * Alla, Ignorerade, and are restored one by one the usual way.
 *
 * Returns null when there is nothing to say, so the page can give its single
 * attention line (design convention 6) to something else. Never asked for a
 * viewer, who could not act on it.
 */
export function usePreviousSystemRowsNotice({
  openRowCount,
  onMarked,
  onShowIgnored,
  onMatched,
  cashAccountId = null,
  accountNames = {},
  refreshKey = 0,
  onRows,
  openConfirmRef,
  lineHidden = false,
}: PreviousSystemRowsNoticeOptions): React.ReactNode | null {
  const t = useTranslations('previous_system_rows')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { formatDateLong, dateTime } = useFormat()
  const { toast } = useToast()
  const { company } = useCompany()
  const { canWrite } = useCanWrite()
  const companyId = company?.id ?? null

  const [summary, setSummary] = useState<PreviousSystemRowsSummary | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [marking, setMarking] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // A newer question owns the answer: a booking while one is in flight must
  // not let the older count land after the newer one.
  const generationRef = useRef(0)
  const inFlight = useRef(false)
  // The latest callback, so a new function each render never reads the rows again.
  const onRowsRef = useRef(onRows)
  useEffect(() => {
    onRowsRef.current = onRows
  })

  const load = useCallback(async () => {
    const generation = ++generationRef.current
    if (!companyId || !canWrite || openRowCount === 0) {
      setSummary(null)
      onRowsRef.current?.(null)
      return
    }
    try {
      const query = cashAccountId ? `?cash_account_id=${encodeURIComponent(cashAccountId)}` : ''
      const response = await fetch(`/api/transactions/previous-system${query}`)
      if (!response.ok) return
      const payload = (await response.json()) as {
        data?: {
          cutoff: string | null; count: number; first_date: string | null; last_date: string | null
          sums?: BankRowSum[]
          accounts?: Array<{ cash_account_id: string | null; count: number }>
          transaction_ids?: string[]
        }
      }
      if (generation !== generationRef.current) return
      const data = payload.data
      const next =
        data?.cutoff && data.count > 0 && data.first_date && data.last_date
          ? { companyId, cashAccountId, cutoff: data.cutoff, count: data.count, first_date: data.first_date, last_date: data.last_date, sums: data.sums ?? [], accounts: data.accounts ?? [] }
          : null
      setSummary(next)
      onRowsRef.current?.(next && data?.cutoff ? { cutoff: data.cutoff, transactionIds: data.transaction_ids ?? [] } : null)
      if (!next) {
        // Nothing left to confirm: a dialog a refused mark left open closes
        // with the line, so it never comes back by itself with that refusal.
        setConfirming(false)
        setFailure(null)
      }
    } catch {
      // Advisory: without an answer the line is not shown, and the rows stay
      // in the list as they were.
    }
  }, [companyId, canWrite, openRowCount, cashAccountId])

  // refreshKey: a row moved between bank accounts leaves every dependency of load as it was.
  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const mark = useCallback(async () => {
    if (!summary || inFlight.current) return
    inFlight.current = true
    setMarking(true)
    setFailure(null)
    try {
      const response = await fetch('/api/transactions/previous-system', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cutoff: summary.cutoff, ...(summary.cashAccountId ? { cash_account_id: summary.cashAccountId } : {}) }),
      })
      const body = (await response.json().catch(() => null)) as { data?: { transaction_ids?: string[]; linked?: number; suggested?: number } } | null
      if (!response.ok) {
        setFailure(getErrorMessage(body, { locale, statusCode: response.status, fallback: t('failed') }))
        // The import moved under the line: read it again for the sentence.
        if (response.status === 409) void load()
        return
      }
      const ids = body?.data?.transaction_ids ?? []
      const linked = body?.data?.linked ?? 0
      const suggested = body?.data?.suggested ?? 0
      setConfirming(false)
      setSummary(null)
      // Rows an imported verifikat fitted were linked or proposed instead of marked: say so, and
      // read the list again (their status changed, not only the marked rows').
      const matched = linked + suggested > 0
        ? [linked > 0 ? t('matched_linked', { count: linked }) : null, suggested > 0 ? t('matched_suggested', { count: suggested }) : null].filter(Boolean).join(' ')
        : null
      if (matched) onMatched?.()
      if (ids.length === 0) {
        if (matched) toast({ title: t('matched_title'), description: matched })
        // Every row left the selection before the write (booked, linked):
        // the list changed under the line, so it is read again.
        void load()
        return
      }
      // The page's count drops as the rows fold out, which reads the line again.
      onMarked(ids)
      toast({
        title: t('done_title', { count: ids.length }),
        ...(matched ? { description: matched } : {}),
        action: (
          <ToastAction altText={t('show_ignored_alt')} onClick={onShowIgnored}>
            {t('show_ignored')}
          </ToastAction>
        ),
      })
    } catch {
      setFailure(t('failed'))
    } finally {
      inFlight.current = false
      setMarking(false)
    }
  }, [summary, locale, t, load, onMarked, onMatched, onShowIgnored, toast])

  // The page's own row opens the confirm the line's action opens.
  useEffect(() => {
    if (!openConfirmRef) return
    openConfirmRef.current = summary
      ? () => {
          setFailure(null)
          setConfirming(true)
        }
      : null
  }, [openConfirmRef, summary])

  if (!summary || summary.companyId !== companyId || summary.cashAccountId !== cashAccountId) return null

  // Without a chosen account the line says which account(s) the rows are on.
  const where = summary.cashAccountId
    ? null
    : summary.accounts
        .map((a) => (a.cash_account_id ? accountNames[a.cash_account_id] ?? t('unknown_account') : t('unassigned_account')))
        .join(', ')

  // "före 1 oktober": the day after the imported books end, with the year
  // only when it is not this year.
  const dayAfter = addDaysIso(summary.cutoff, 1)
  const sameYear = dayAfter.slice(0, 4) === todayIsoStockholm().slice(0, 4)
  const dateLabel = dateTime(new Date(`${dayAfter}T00:00:00Z`), {
    day: 'numeric',
    month: 'long',
    year: sameYear ? undefined : 'numeric',
    timeZone: 'UTC',
  })

  // "12 730,43 kr ut, 1 200,00 kr in": money out and in apart, never a net.
  const sums = summary.sums
    .flatMap((sum) => [
      sum.amount_out > 0 ? t('sum_out', { amount: formatCurrency(sum.amount_out, sum.currency) }) : null,
      sum.amount_in > 0 ? t('sum_in', { amount: formatCurrency(sum.amount_in, sum.currency) }) : null,
    ])
    .filter(Boolean)
    .join(', ')

  return (
    <>
      {!lineHidden && (
      <AttnLine
        action={{
          label: t('action', { count: summary.count }),
          onClick: () => {
            setFailure(null)
            setConfirming(true)
          },
        }}
      >
        {where
          ? t('line_on_accounts', { count: summary.count, date: dateLabel, accounts: where })
          : t('line', { count: summary.count, date: dateLabel })}
      </AttnLine>
      )}
      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (marking) return
          if (!open) setConfirming(false)
        }}
      >
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('confirm_title', { count: summary.count })}</DialogTitle>
            <DialogDescription>
              {t('confirm_body', {
                count: summary.count,
                cutoff: formatDateLong(summary.cutoff),
                first: formatDateLong(summary.first_date),
                last: formatDateLong(summary.last_date),
                same: summary.first_date === summary.last_date ? 'yes' : 'no',
              })}
            </DialogDescription>
          </DialogHeader>
          {sums && <p className="text-[13px] tabular-nums">{t('confirm_sum', { sums })}</p>}
          <p className="text-[13px] text-muted-foreground">
            {t('confirm_match', { count: summary.count })} {t('confirm_restore', { count: summary.count })}
          </p>
          <DialogFooter>
            <DialogConsequence role={failure ? 'alert' : undefined} className={failure ? 'text-destructive' : undefined}>
              {failure ?? t('consequence')}
            </DialogConsequence>
            <Button variant="ghost" onClick={() => setConfirming(false)} disabled={marking}>
              {tCommon('cancel')}
            </Button>
            <Button onClick={() => void mark()} loading={marking}>
              {t('confirm_cta', { count: summary.count })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
