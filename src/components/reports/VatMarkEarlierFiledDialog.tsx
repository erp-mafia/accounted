'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogFailure,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { compareVatPeriods } from '@/lib/vat/period-defaults'
import type { VatFilingPeriodType, VatPeriodKey } from '@/lib/vat/filing-record'
import type { EarlierVatPeriod } from '@/lib/vat/filing-record-store'

export interface EarlierVatPeriodsState {
  /**
   * Every ended period of the books in the cadence, oldest first, with where
   * each stands; the last list loaded stays while a reload runs. Null before
   * the first answer, or when the last load failed.
   */
  periods: EarlierVatPeriod[] | null
  /** Why the last load failed, when it did. */
  failure: unknown
  reload: () => void
}

/**
 * The earlier periods of the books as the server lists them
 * (GET /api/reports/vat-declaration/filings/earlier, built on
 * vatPeriodsOfBooks): the Moms page offers the bulk mark only when one of
 * them is unfiled, and the dialog counts from the same list, so the offer
 * and the count agree with what the write will do. `periodType` null loads
 * nothing; a new `scope` (company, filing records) loads again.
 */
export function useEarlierVatPeriods(periodType: VatFilingPeriodType | null, scope: string): EarlierVatPeriodsState {
  const [reloadKey, setReloadKey] = useState(0)
  const [loaded, setLoaded] = useState<{ base: string; periods: EarlierVatPeriod[] | null; failure: unknown } | null>(
    null,
  )
  // What a list stays valid for; the reload counter only refreshes it.
  const base = periodType ? `${scope}:${periodType}` : null
  const loadKey = base ? `${base}:${reloadKey}` : null

  useEffect(() => {
    if (loadKey === null || base === null || periodType === null) return
    let cancelled = false
    fetch(`/api/reports/vat-declaration/filings/earlier?period_type=${periodType}`)
      .then(async (res) => {
        const json = await res.json().catch(() => null)
        if (cancelled) return
        if (res.ok && Array.isArray(json?.data?.periods)) setLoaded({ base, periods: json.data.periods, failure: null })
        else setLoaded({ base, periods: null, failure: json })
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoaded({ base, periods: null, failure: err })
      })
    return () => {
      cancelled = true
    }
  }, [loadKey, base, periodType])

  const reload = useCallback(() => setReloadKey((k) => k + 1), [])
  const current = loaded !== null && loaded.base === base ? loaded : null
  return { periods: current?.periods ?? null, failure: current?.failure ?? null, reload }
}

interface VatMarkEarlierFiledDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  periodType: VatFilingPeriodType
  /** The last period picked when the dialog opens: the newest listed period not after it, else none. */
  defaultThrough: VatPeriodKey
  earlier: EarlierVatPeriodsState
  /** Called after periods were marked: the owner refetches the filing records. */
  onMarked: () => void
}

const keyOf = (period: VatPeriodKey) => `${period.year}:${period.period}`

/**
 * "Markera tidigare perioder som inlämnade": every earlier VAT period that is
 * not on record as filed, from and up to the periods the person picks, is
 * marked in one step (POST /api/reports/vat-declaration/filings/earlier), for
 * a company that declared them in its previous program or on
 * skatteverket.se. The person sees how many periods, from which to which,
 * before anything is written; filed periods and declarations under way
 * through the Skatteverket connection are left alone. "Från och med" bounds
 * the range for a company whose redovisningsperiod changed over the years:
 * which cadence an earlier year was filed in is not recorded anywhere.
 */
export function VatMarkEarlierFiledDialog({
  open,
  onOpenChange,
  periodType,
  defaultThrough,
  earlier,
  onMarked,
}: VatMarkEarlierFiledDialogProps) {
  const t = useTranslations('reports')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale
  const [pickedFrom, setPickedFrom] = useState<string | null>(null)
  const [pickedThrough, setPickedThrough] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  // Opening reads the list again (another tab or the kvittens cron may have
  // moved it); the last list stays on screen meanwhile.
  const { reload } = earlier
  useEffect(() => {
    if (open) reload()
  }, [open, reload])

  const oldestFirst = earlier.periods ?? []
  const newestFirst = [...oldestFirst].reverse()
  // No fallback past the default: with nothing at or before it, the person picks.
  const through =
    newestFirst.find((p) => keyOf(p) === pickedThrough) ??
    newestFirst.find((p) => compareVatPeriods(p, defaultThrough) <= 0) ??
    null
  const fromOptions = through ? newestFirst.filter((p) => compareVatPeriods(p, through) <= 0) : newestFirst
  // The first unfiled period by default, shown so the person can move it.
  const from =
    fromOptions.find((p) => keyOf(p) === pickedFrom) ??
    oldestFirst.find((p) => p.state === 'unfiled' && (!through || compareVatPeriods(p, through) <= 0)) ??
    fromOptions.at(-1) ??
    null
  const inRange =
    from && through
      ? oldestFirst.filter((p) => compareVatPeriods(p, from) >= 0 && compareVatPeriods(p, through) <= 0)
      : []
  const toMark = inRange.filter((p) => p.state === 'unfiled')
  const underWay = inRange.filter((p) => p.state === 'connection').length

  function close() {
    setPickedFrom(null)
    setPickedThrough(null)
    setSubmitError(null)
    onOpenChange(false)
  }

  async function submit() {
    if (!from || !through || toMark.length === 0) return
    setBusy(true)
    setSubmitError(null)
    try {
      const res = await fetch('/api/reports/vat-declaration/filings/earlier', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          period_type: periodType,
          year: through.year,
          period: through.period,
          from: { year: from.year, period: from.period },
        }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        setSubmitError(getErrorMessage(json, { locale: errorLocale, fallback: t('vat_filing_earlier_failed') }))
        // The periods may have moved meanwhile: read them again so the count is current.
        reload()
        return
      }
      close()
      onMarked()
    } catch (err) {
      setSubmitError(getErrorMessage(err, { locale: errorLocale, fallback: t('vat_filing_earlier_failed') }))
    } finally {
      setBusy(false)
    }
  }

  const periodLabel = (p: EarlierVatPeriod) =>
    p.state === 'filed' ? `${p.tax_period} · ${t('vat_filing_earlier_filed_note')}` : p.tax_period

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return
        if (next) onOpenChange(true)
        else close()
      }}
    >
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('vat_filing_earlier_open')}</DialogTitle>
          <DialogDescription>{t('vat_filing_earlier_body')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {earlier.periods === null && !earlier.failure ? (
            <LateReveal className="space-y-2">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-4 w-3/4" />
            </LateReveal>
          ) : earlier.periods === null ? (
            <div className="flex items-center justify-between gap-3">
              <p className="text-[13px] text-destructive">
                {getErrorMessage(earlier.failure, { locale: errorLocale, fallback: t('vat_filing_earlier_load_failed') })}
              </p>
              <Button variant="outline" onClick={reload}>
                {tCommon('retry')}
              </Button>
            </div>
          ) : newestFirst.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{t('vat_filing_earlier_empty')}</p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="vat-earlier-from">{t('vat_filing_earlier_from')}</Label>
                  <Select value={from ? keyOf(from) : undefined} onValueChange={setPickedFrom} disabled={busy}>
                    <SelectTrigger id="vat-earlier-from" className="tabular-nums">
                      <SelectValue placeholder={t('vat_filing_earlier_pick')} />
                    </SelectTrigger>
                    <SelectContent>
                      {fromOptions.map((p) => (
                        <SelectItem key={keyOf(p)} value={keyOf(p)} className="tabular-nums">
                          {periodLabel(p)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="vat-earlier-through">{t('vat_filing_earlier_through')}</Label>
                  <Select value={through ? keyOf(through) : undefined} onValueChange={setPickedThrough} disabled={busy}>
                    <SelectTrigger id="vat-earlier-through" className="tabular-nums">
                      <SelectValue placeholder={t('vat_filing_earlier_pick')} />
                    </SelectTrigger>
                    <SelectContent>
                      {newestFirst.map((p) => (
                        <SelectItem key={keyOf(p)} value={keyOf(p)} className="tabular-nums">
                          {periodLabel(p)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {from && through && toMark.length > 0 && (
                <p className="text-[13px] leading-5 text-foreground tabular-nums">
                  {t('vat_filing_earlier_summary', {
                    count: toMark.length,
                    first: toMark[0].tax_period,
                    last: toMark[toMark.length - 1].tax_period,
                  })}
                </p>
              )}
              {from && through && toMark.length === 0 && underWay === 0 && (
                <p className="text-[13px] leading-5 text-foreground tabular-nums">
                  {t('vat_filing_earlier_none', { from: from.tax_period, through: through.tax_period })}
                </p>
              )}
              {underWay > 0 && (
                <p className="text-[12px] leading-4 text-muted-foreground">
                  {t('vat_filing_earlier_connection', { count: underWay })}
                </p>
              )}
            </>
          )}
        </div>
        <DialogFooter>
          {submitError ? (
            <DialogFailure>{submitError}</DialogFailure>
          ) : (
            <DialogConsequence>{t('vat_filing_earlier_consequence')}</DialogConsequence>
          )}
          <Button variant="ghost" onClick={close} disabled={busy}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={toMark.length === 0} loading={busy}>
            {t('vat_filing_earlier_submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
