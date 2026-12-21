'use client'

import { useState, useMemo } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { computeSuggestedPeriod, fiscalYearName } from '@/lib/bookkeeping/suggest-fiscal-period'
import { fiscalPeriodAdvisoryText } from '@/lib/bookkeeping/fiscal-period-warnings'
import type { FiscalPeriod } from '@/types'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { getErrorMessage } from '@/lib/errors/get-error-message'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  entryDate: string
  periods: FiscalPeriod[]
  onCreated: () => void
}

/** A räkenskapsår that was just created, together with the non-blocking
 *  advisory the route attached to the 200. Only set when there is one. */
interface CreatedWithAdvisory {
  name: string
  periodStart: string
  periodEnd: string
  advisory: string
}

export default function CreatePeriodDialog({ open, onOpenChange, entryDate, periods, onCreated }: Props) {
  const { toast } = useToast()
  // The advisory is not keyed: the route emits one Swedish sentence and no
  // English twin.
  const t = useTranslations('bookkeeping')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const tCommon = useTranslations('common')
  const suggested = useMemo(() => computeSuggestedPeriod(entryDate, periods), [entryDate, periods])

  const [name, setName] = useState(suggested.name)
  // The name follows the dates until the user types a name of their own.
  // Without this the seed suggestion (the next forward year, e.g.
  // "Räkenskapsår 2027") survived the user re-dating the form to a backfilled
  // first year and was saved verbatim.
  const [nameEdited, setNameEdited] = useState(false)
  const [periodStart, setPeriodStart] = useState(suggested.period_start)
  const [periodEnd, setPeriodEnd] = useState(suggested.period_end)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)
  // Set when the period was created AND the route attached an advisory. The
  // dialog then holds on a done-state so the sentence is actually read.
  const [created, setCreated] = useState<CreatedWithAdvisory | null>(null)

  // Reset form when suggested values change (dialog reopened with new date).
  // Never while the done-state is up: creating the year refreshes `periods`, so
  // the suggestion moves on to the year after, and the reset would replace
  // "created" with a form offering one more year.
  const [lastSuggested, setLastSuggested] = useState(suggested)
  if (
    !created &&
    (suggested.name !== lastSuggested.name || suggested.period_start !== lastSuggested.period_start)
  ) {
    setName(suggested.name)
    setNameEdited(false)
    setPeriodStart(suggested.period_start)
    setPeriodEnd(suggested.period_end)
    setLastSuggested(suggested)
  }

  // A date input yields '' while incomplete and a full YYYY-MM-DD otherwise:
  // only derive a name once both ends are known.
  const updateDates = (start: string, end: string) => {
    setPeriodStart(start)
    setPeriodEnd(end)
    if (!nameEdited && start && end) setName(fiscalYearName(start, end))
  }

  // Close, and tell the parent if this session created a period.
  const handleClose = () => {
    const didCreate = created !== null
    setCreated(null)
    onOpenChange(false)
    if (didCreate) onCreated()
  }

  const handleCreate = async () => {
    setFailure(null)
    setIsSubmitting(true)
    try {
      const res = await fetch('/api/bookkeeping/fiscal-periods', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, period_start: periodStart, period_end: periodEnd }),
      })

      const result = await res.json()

      if (!res.ok) {
        setFailure(`${t('create_period_failed')}: ${getErrorMessage(result, {
            locale,
            statusCode: res.status,
            fallback: t('create_period_failed_unexpected'),
          })}`)
        return
      }

      // Every picker and form reads periods from the session cache
      // (lib/reference-data): refresh it now so the new year is selectable
      // everywhere at once, not only in the caller that gets onCreated.
      void invalidateReferenceData('ref:fiscal-periods')

      // The 200 may carry non-blocking advisories (today: a prior räkenskapsår
      // still open, which is the normal state while the bokslut runs). The
      // period WAS created, so this is information, never a failure: show the
      // done-state with one ochre sentence rather than flashing a toast past.
      const advisory = fiscalPeriodAdvisoryText(result)
      if (advisory) {
        setCreated({ name, periodStart, periodEnd, advisory })
        return
      }

      toast({ title: t('period_created_title'), description: t('create_period_created_description', { name }) })
      onOpenChange(false)
      onCreated()
    } catch {
      setFailure(`${t('create_period_failed')}: ${t('create_period_failed_network')}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : handleClose())}>
      <DialogContent>
        {created ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('period_created_title')}</DialogTitle>
              <DialogDescription className="tabular-nums">
                {t('period_created_range', {
                  name: created.name,
                  start: created.periodStart,
                  end: created.periodEnd,
                })}
              </DialogDescription>
            </DialogHeader>

            {/* Attention is one ochre sentence, not a banner (UI-migration
                convention 6). The text is the route's own Swedish domain copy,
                which stays Swedish in both locales. */}
            <AttnLine>{created.advisory}</AttnLine>

            <DialogFooter>
              {failure && <DialogFailure>{failure}</DialogFailure>}
              <Button onClick={handleClose}>{tCommon('close')}</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t('create_period_title')}</DialogTitle>
              <DialogDescription>{t('create_period_description', { date: entryDate })}</DialogDescription>
            </DialogHeader>

            <div className="space-y-3">
              <div>
                <Label>{t('create_period_name')}</Label>
                <Input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value)
                    setNameEdited(true)
                  }}
                  className="mt-1"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>{t('create_period_start')}</Label>
                  <Input type="date" value={periodStart} onChange={(e) => updateDates(e.target.value, periodEnd)} className="mt-1" />
                </div>
                <div>
                  <Label>{t('create_period_end')}</Label>
                  <Input type="date" value={periodEnd} onChange={(e) => updateDates(periodStart, e.target.value)} className="mt-1" />
                </div>
              </div>
            </div>

            <DialogFooter>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
                {tCommon('cancel')}
              </Button>
              <Button onClick={handleCreate} disabled={!name || !periodStart || !periodEnd} loading={isSubmitting}>
                {t('create_period_submit')}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
