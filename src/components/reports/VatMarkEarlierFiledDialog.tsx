'use client'

import { useEffect, useState } from 'react'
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
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { compareVatPeriods } from '@/lib/vat/period-defaults'
import type { VatFilingPeriodType, VatPeriodKey } from '@/lib/vat/filing-record'
import type { EarlierVatPeriod } from '@/lib/vat/filing-record-store'

interface VatMarkEarlierFiledDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  periodType: VatFilingPeriodType
  /** The last period picked when the dialog opens: the newest listed period not after it. */
  defaultThrough: VatPeriodKey
  /** Called after periods were marked: the owner refetches the filing records. */
  onMarked: () => void
}

const keyOf = (period: VatPeriodKey) => `${period.year}:${period.period}`

/**
 * "Markera tidigare perioder som inlämnade": every earlier VAT period that is
 * not on record as filed, up to and including the one the person picks, is
 * marked in one step (POST /api/reports/vat-declaration/filings/earlier), for
 * a company that declared them in its previous program or on
 * skatteverket.se. The person picks the last period and sees how many
 * periods, from which to which, before anything is written; filed periods and
 * declarations started through the Skatteverket connection are left alone.
 * The list comes from the server (GET on the same path), so the count is the
 * one the write will act on.
 */
export function VatMarkEarlierFiledDialog({
  open,
  onOpenChange,
  periodType,
  defaultThrough,
  onMarked,
}: VatMarkEarlierFiledDialogProps) {
  const t = useTranslations('reports')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale
  const [reloadKey, setReloadKey] = useState(0)
  // The list as last loaded, tagged with the load it answers, so a reopen or
  // a reload never shows the previous answer as current.
  const [loaded, setLoaded] = useState<{ key: string; periods?: EarlierVatPeriod[]; failure?: unknown } | null>(null)
  const [pickedId, setPickedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const loadKey = open ? `${periodType}:${reloadKey}` : null
  useEffect(() => {
    if (loadKey === null) return
    let cancelled = false
    fetch(`/api/reports/vat-declaration/filings/earlier?period_type=${periodType}`)
      .then(async (res) => {
        const json = await res.json().catch(() => null)
        if (cancelled) return
        if (res.ok && Array.isArray(json?.data?.periods)) setLoaded({ key: loadKey, periods: json.data.periods })
        else setLoaded({ key: loadKey, failure: json })
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoaded({ key: loadKey, failure: err })
      })
    return () => {
      cancelled = true
    }
  }, [loadKey, periodType])

  const current = loaded !== null && loaded.key === loadKey ? loaded : null
  const newestFirst = current?.periods ? [...current.periods].reverse() : []
  const defaultPick = newestFirst.find((p) => compareVatPeriods(p, defaultThrough) <= 0) ?? newestFirst[0] ?? null
  const through = newestFirst.find((p) => keyOf(p) === pickedId) ?? defaultPick
  const inRange = through ? newestFirst.filter((p) => compareVatPeriods(p, through) <= 0).reverse() : []
  const toMark = inRange.filter((p) => p.state === 'unfiled')
  const underWay = inRange.filter((p) => p.state === 'connection').length

  function close() {
    setPickedId(null)
    setSubmitError(null)
    // A reopen loads afresh rather than showing this list as current.
    setReloadKey((k) => k + 1)
    onOpenChange(false)
  }

  async function submit() {
    if (!through || toMark.length === 0) return
    setBusy(true)
    setSubmitError(null)
    try {
      const res = await fetch('/api/reports/vat-declaration/filings/earlier', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ period_type: periodType, year: through.year, period: through.period }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        setSubmitError(getErrorMessage(json, { locale: errorLocale, fallback: t('vat_filing_earlier_failed') }))
        // The periods may have moved meanwhile (a mark in another tab, a
        // kvittens): read them again so the count is current.
        setReloadKey((k) => k + 1)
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
          {current === null ? (
            <LateReveal className="space-y-2">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-4 w-3/4" />
            </LateReveal>
          ) : !current.periods ? (
            <div className="flex items-center justify-between gap-3">
              <p className="text-[13px] text-destructive">
                {getErrorMessage(current.failure, { locale: errorLocale, fallback: t('vat_filing_earlier_load_failed') })}
              </p>
              <Button variant="outline" onClick={() => setReloadKey((k) => k + 1)}>
                {tCommon('retry')}
              </Button>
            </div>
          ) : newestFirst.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{t('vat_filing_earlier_empty')}</p>
          ) : (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="vat-earlier-through">{t('vat_filing_earlier_through')}</Label>
                <Select value={through ? keyOf(through) : undefined} onValueChange={setPickedId} disabled={busy}>
                  <SelectTrigger id="vat-earlier-through" className="tabular-nums">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {newestFirst.map((p) => (
                      <SelectItem key={keyOf(p)} value={keyOf(p)} className="tabular-nums">
                        {p.state === 'filed' ? `${p.tax_period} · ${t('vat_filing_earlier_filed_note')}` : p.tax_period}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <p className="text-[13px] leading-5 text-foreground tabular-nums">
                {toMark.length > 0
                  ? t('vat_filing_earlier_summary', {
                      count: toMark.length,
                      first: toMark[0].tax_period,
                      last: toMark[toMark.length - 1].tax_period,
                    })
                  : t('vat_filing_earlier_none', { period: through?.tax_period ?? '' })}
              </p>
              {underWay > 0 && (
                <p className="text-[12px] leading-4 text-muted-foreground">
                  {t('vat_filing_earlier_connection', { count: underWay })}
                </p>
              )}
            </>
          )}
          {submitError && <p className="text-[13px] text-destructive">{submitError}</p>}
        </div>
        <DialogFooter>
          <DialogConsequence>{t('vat_filing_earlier_consequence')}</DialogConsequence>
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
