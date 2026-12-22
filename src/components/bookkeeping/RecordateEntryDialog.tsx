'use client'

import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
} from '@/components/ui/dialog'
import { submitOnEnter } from '@/components/ui/dialog-keyboard'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import RattelseExplainer from '@/components/bookkeeping/RattelseExplainer'
import { useVoucherWarningsAsk } from '@/components/bookkeeping/VoucherWarningsDialog'
import { voucherWarningsOfRefusal } from '@/lib/bookkeeping/voucher-warnings-refusal'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { ArrowRightIcon, ExclamationTriangleIcon, LockClosedIcon } from '@/components/icons'
import { formatDate } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { JournalEntry } from '@/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'

/** What a send carries past the server's questions. */
interface RecordateFlags {
  allowDeepChain?: boolean
  acknowledgedWarnings?: string[]
}

interface Props {
  entry: JournalEntry
  open: boolean
  onOpenChange: (open: boolean) => void
  onMoved: () => void
}

type PeriodStatus = {
  status: 'open' | 'locked' | 'closed'
  period_id: string | null
  lock_date: string | null
  period_name: string | null
  /** The filed momsperiod the date lies in, when the record has one. */
  filed_vat?: { tax_period: string; filed_on: string } | null
}

export default function RecordateEntryDialog({ entry, open, onOpenChange, onMoved }: Props) {
  const { toast } = useToast()
  const t = useTranslations('journal_detail')
  const [newDate, setNewDate] = useState(entry.entry_date)
  const [preview, setPreview] = useState<PeriodStatus | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  // A refused rättelse says so in the footer (DialogFailure), never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(open)
  // Non-null when the server refused with CORRECTION_CHAIN_TOO_DEEP: holds the
  // reported chain depth and opens the bypass confirm ("Flytta ändå").
  const [deepChainDepth, setDeepChainDepth] = useState<number | null>(null)
  // The answers the last send carried, so a later confirm keeps the ones
  // already given, and the server's question about a date after today.
  const lastFlags = useRef<RecordateFlags>({})
  const warningsAsk = useVoucherWarningsAsk(
    (codes) => void handleSubmit({ ...lastFlags.current, acknowledgedWarnings: codes }),
    isSubmitting,
  )

  // Reset to the original date each time the dialog opens.
  useEffect(() => {
    if (open) {
      setNewDate(entry.entry_date)
      setPreview(null)
      setPreviewError(null)
    }
  }, [open, entry.entry_date])

  // Resolve the target period status whenever a valid, changed date is entered.
  useEffect(() => {
    if (!open) return
    if (!ISO_DATE_RE.test(newDate) || newDate === entry.entry_date) {
      setPreview(null)
      setPreviewError(null)
      return
    }
    let cancelled = false
    setPreviewLoading(true)
    setPreviewError(null)
    const handle = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/bookkeeping/fiscal-periods/period-status?date=${encodeURIComponent(newDate)}`
        )
        if (!res.ok) throw new Error('period_status_failed')
        const { data } = await res.json()
        if (!cancelled) {
          setPreview((data as PeriodStatus) ?? null)
          setPreviewError(null)
        }
      } catch {
        if (!cancelled) {
          setPreview(null)
          setPreviewError('Kunde inte kontrollera perioden. Försök igen.')
        }
      } finally {
        if (!cancelled) setPreviewLoading(false)
      }
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [newDate, open, entry.entry_date])

  const dateChanged = ISO_DATE_RE.test(newDate) && newDate !== entry.entry_date
  const targetOpen = preview?.status === 'open' && !!preview?.period_id
  const noCoveringPeriod = preview?.status === 'open' && !preview?.period_id
  // Soft, non-blocking advisory when moving into a past date: the moms for
  // that period may already have been filed.
  const today = todayIsoStockholm()
  const movingIntoPast = dateChanged && newDate < today

  // previewLoading: while the check for the date on screen has not answered,
  // `preview` still holds the previous date's answer, so nothing moves.
  const canSubmit = dateChanged && targetOpen && !previewLoading && !isSubmitting

  async function handleSubmit(flags: RecordateFlags = {}) {
    if (!canSubmit) return
    lastFlags.current = flags
    setDialogFailure(null)
    setIsSubmitting(true)
    try {
      const res = await fetch(`/api/bookkeeping/journal-entries/${entry.id}/recordate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          new_entry_date: newDate,
          ...(flags.allowDeepChain ? { allow_deep_chain: true } : {}),
          ...(flags.acknowledgedWarnings && flags.acknowledgedWarnings.length > 0
            ? { acknowledged_warnings: flags.acknowledgedWarnings }
            : {}),
        }),
      })
      const result = await res.json()
      // A date after today (VOUCHER_NEEDS_CONFIRMATION): "Bokför ändå"
      // moves it with the codes shown.
      const warnings = voucherWarningsOfRefusal(result)
      if (warnings) {
        warningsAsk.ask(warnings)
        return
      }
      if (!res.ok) {
        // Chain-depth guard: open the bypass confirm instead of a dead-end
        // toast. "Flytta ändå" resubmits with allow_deep_chain=true.
        const structured = (result as { error?: { code?: string; details?: { depth?: number } } })?.error
        if (structured?.code === 'CORRECTION_CHAIN_TOO_DEEP') {
          setDeepChainDepth(structured.details?.depth ?? 3)
          return
        }
        const error = new Error('Failed to move entry') as Error & { body?: unknown; status?: number }
        error.body = result
        error.status = res.status
        throw error
      }
      setDeepChainDepth(null)
      const correctedId = result.data?.corrected?.id
      toast({
        title: 'Verifikatet flyttat',
        description: 'En storno och en rättelse med rätt datum har bokförts.',
        action: correctedId ? (
          <Button variant="outline" asChild>
            <Link href={`/bookkeeping/${correctedId}`}>Visa rättelsen</Link>
          </Button>
        ) : undefined,
      })
      onOpenChange(false)
      onMoved()
    } catch (err) {
      const anyErr = err as { body?: unknown; status?: number }
      setDialogFailure(`${'Kunde inte flytta verifikatet'}: ${getErrorMessage(anyErr.body ?? err, { context: 'journal_entry', statusCode: anyErr.status })}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  // "Flytta ändå" past the chain-depth guard, with the answers already given.
  function moveAnyway() {
    setDeepChainDepth(null)
    void handleSubmit({ ...lastFlags.current, allowDeepChain: true })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="form" onKeyDown={(e) => submitOnEnter(e, () => void handleSubmit(), canSubmit)}>
        <DialogHeader>
          {/* Convention 7: the how-it-works copy lives behind the "?", not in
              the dialog flow. */}
          <div className="flex items-center gap-2">
            <DialogTitle>Rätta datum</DialogTitle>
            <RattelseExplainer>
              <p>
                Raderna behålls oförändrade: ett stornoverifikat nollställer
                originalet i sin period, och ett nytt verifikat bokförs med
                samma rader på det nya datumet.
              </p>
              <p>
                Spårbarheten ligger i stornokedjan: originalet,
                stornoverifikatet och det nya verifikatet förblir synliga
                i bokföringen och länkade till varandra.
              </p>
            </RattelseExplainer>
          </div>
        </DialogHeader>

        {/* Original */}
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm text-muted-foreground flex-wrap">
            <span className="font-mono">{formatVoucher(entry)}</span>
            <span className="tabular-nums">{formatDate(entry.entry_date)}</span>
            <Badge variant="outline" className="text-xs">Original</Badge>
          </div>
          <p className="text-sm">{entry.description}</p>
        </div>

        {/* New date */}
        <div className="space-y-2">
          <label htmlFor="recordate-date" className="text-sm font-medium">
            Nytt datum
          </label>
          <Input
            id="recordate-date"
            type="date"
            value={newDate}
            onChange={(e) => setNewDate(e.target.value)}
            className="tabular-nums"
          />

          {/* Target period feedback */}
          {dateChanged && (
            <div className="text-sm" aria-live="polite">
              {previewLoading && <span className="text-muted-foreground">Kontrollerar period…</span>}

              {!previewLoading && previewError && (
                <span className="inline-flex items-center gap-1.5 text-destructive">
                  <ExclamationTriangleIcon className="h-4 w-4" />
                  {previewError}
                </span>
              )}

              {!previewLoading && !previewError && targetOpen && (
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <ArrowRightIcon className="h-4 w-4" />
                  Flyttas till {preview?.period_name ?? 'rätt räkenskapsår'}
                </span>
              )}

              {!previewLoading && noCoveringPeriod && (
                <span className="text-destructive">
                  Det finns ingen räkenskapsperiod som täcker datumet. Skapa eller öppna räkenskapsåret först.
                </span>
              )}

              {!previewLoading && preview?.status === 'closed' && (
                <span className="text-destructive">
                  {/* The registry's answer, as the refused move would give it:
                      not "kan inte återöppnas", which is untrue while the
                      årsredovisning is unsigned (crm#1290). */}
                  {getErrorEntry('TARGET_PERIOD_CLOSED')?.message_sv}
                </span>
              )}

              {!previewLoading && preview?.status === 'locked' && (
                <span className="inline-flex items-center gap-1.5 text-destructive">
                  <LockClosedIcon className="h-4 w-4" />
                  Perioden är låst{preview?.lock_date ? ` t.o.m. ${formatDate(preview.lock_date)}` : ''}. Lås upp perioden för att flytta verifikatet dit.
                </span>
              )}
            </div>
          )}

          {/* The target date lies in a momsperiod on record as filed: said as
              the fact it is. Without a record, the soft advisory for a past
              date stays (a filing made elsewhere may not be on record). */}
          {targetOpen && preview?.filed_vat ? (
            <div className="inline-flex items-start gap-1.5 text-sm text-muted-foreground">
              <ExclamationTriangleIcon className="h-4 w-4 mt-0.5 shrink-0" />
              <span>
                {t('recordate_period_filed', {
                  period: preview.filed_vat.tax_period,
                  date: formatDate(preview.filed_vat.filed_on),
                })}
              </span>
            </div>
          ) : targetOpen && movingIntoPast ? (
            <div className="inline-flex items-start gap-1.5 text-sm text-muted-foreground">
              <ExclamationTriangleIcon className="h-4 w-4 mt-0.5 shrink-0" />
              <span>
                Om momsen för perioden redan är inlämnad kan du behöva lämna en rättad momsdeklaration.
              </span>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          {dialogFailure && <DialogFailure>{dialogFailure}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
            Avbryt
          </Button>
          <Button onClick={() => handleSubmit()} disabled={!canSubmit}>
            {isSubmitting ? 'Flyttar…' : 'Flytta verifikatet'}
          </Button>
        </DialogFooter>

        {/* Chain-depth guard confirm: the server refused because this entry
            already sits deep in a rättelse chain. Advisory, never a dead end:
            "Flytta ändå" resubmits with allow_deep_chain=true. */}
        <Dialog open={deepChainDepth != null} onOpenChange={(next) => { if (!next) setDeepChainDepth(null) }}>
          <DialogContent size="confirm">
            <DialogHeader>
              <DialogTitle>{t('deep_chain_title')}</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">
              {t('deep_chain_body', { depth: deepChainDepth ?? 3 })}
            </p>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDeepChainDepth(null)} disabled={isSubmitting}>
                {t('deep_chain_cancel')}
              </Button>
              <Button
                onClick={moveAnyway}
                disabled={isSubmitting}
              >
                {t('deep_chain_move_anyway')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>

      {warningsAsk.dialog}
    </Dialog>
  )
}
