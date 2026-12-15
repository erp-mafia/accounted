'use client'

import { useMemo, useState } from 'react'
import useSWR from 'swr'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { useCompany } from '@/contexts/CompanyContext'
import { useCompanySettings } from '@/components/settings/useSettings'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { closableImportedYears, closeYearsInOrder, latestEndedYearToProve } from '@/lib/onboarding/closable-imported-years'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { cn } from '@/lib/utils'

/** The server's answer for the latest ended year; anything but a yes leaves the year out. */
async function readOffered(url: string): Promise<boolean> {
  const res = await fetch(url)
  if (!res.ok) return false
  const body = await res.json()
  return body?.data?.offered === true
}

/**
 * "Klarmarkera åren": the explicit, user-initiated close of imported
 * historical years, offered after a migration instead of closing them
 * automatically. A klarmarkerat year is closed and locked, and the
 * period-lock triggers then refuse linking further underlag to its
 * verifikat, so the offer says to link the old system's underlag first.
 *
 * Reuses the existing klarmarkera path (close-external, the same route the
 * Årsbokslut page calls) one year at a time, oldest first, and stops at the
 * first refusal. The latest ended year is among them only when the server
 * answers that the books prove it was closed in the previous system, and the
 * server holds the close to the same rule. Renders nothing when no earlier
 * year is still open.
 *
 * For a VAT-registered company it also links to marking the earlier moms
 * periods as filed: the Moms page opens its dialog for that, and the person
 * picks the last period there. Never done here on its own: an import does not
 * show that the moms was declared.
 */
export function CloseImportedYearsOffer({
  showUnderlagLink = false,
  minYears = 1,
  onClosed,
  className,
}: {
  showUnderlagLink?: boolean
  /** Render only from this many open earlier years (the Bokslut page marks a single one itself). */
  minYears?: number
  onClosed?: () => void
  className?: string
}) {
  const t = useTranslations('import')
  const { toast } = useToast()
  const { role } = useCompany()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const { periods, refresh } = useFiscalPeriods()
  const { settings } = useCompanySettings()
  const [running, setRunning] = useState(false)

  const today = todayIsoStockholm()
  const earlier = useMemo(() => closableImportedYears(periods, today), [periods, today])
  const latest = useMemo(() => latestEndedYearToProve(periods, today), [periods, today])
  // Asked only when the offer would be shown with the year in it.
  const askAbout = role !== 'member' && earlier.length + 1 >= minYears ? latest : null
  const { data: latestOffered, isLoading } = useSWR(
    askAbout ? `/api/bookkeeping/fiscal-periods/${askAbout.id}/close-external` : null,
    readOffered,
    // A request that failed has no answer, which leaves the year out too.
    { revalidateOnFocus: false, shouldRetryOnError: false },
  )
  const targets = askAbout && latestOffered ? [...earlier, askAbout] : earlier

  if (role === 'member' || isLoading || targets.length < minYears) return null

  const names = targets.map((p) => p.name).join(', ')

  async function run() {
    const ok = await confirm({
      title: t('close_years_confirm_title'),
      description: t('close_years_confirm_body', { years: names }),
      confirmLabel: t('close_years_action'),
      cancelLabel: t('close_years_cancel'),
      variant: 'warning',
    })
    if (!ok) return
    setRunning(true)
    try {
      const result = await closeYearsInOrder(targets, async (id) => {
        const res = await fetch(`/api/bookkeeping/fiscal-periods/${id}/close-external?earlier_years=1`, { method: 'POST' })
        if (res.ok) return null
        // The route answers with the { error: { code, message } } envelope;
        // the refusal (for example unbooked bank transactions) is the useful part.
        const body = await res.json().catch(() => null)
        return body ? getErrorMessage(body, { statusCode: res.status }) : t('close_years_error_generic')
      })
      if (result.closed.length > 0) {
        void refresh()
        // Waited for, so onClosed runs when the cached list knows the years are closed.
        await invalidateReferenceData('ref:fiscal-periods')
        onClosed?.()
      }
      if (result.failed) {
        toast({
          title: t('close_years_failed_title', { name: result.failed.name }),
          description: result.failed.message,
          variant: 'destructive',
        })
      } else {
        toast({ title: t('close_years_done', { years: result.closed.join(', ') }) })
      }
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className={cn('space-y-2 rounded-lg bg-control p-4 text-sm shadow-raised', className)}>
      <p className="font-medium">{t('close_years_title', { count: targets.length, years: names })}</p>
      <p className="text-muted-foreground">{t('close_years_body')}</p>
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <Button variant="outline" loading={running} onClick={() => void run()}>
          {t('close_years_action')}
        </Button>
        {showUnderlagLink ? (
          <a href="/import?mode=underlag" className="text-muted-foreground underline underline-offset-4 hover:text-foreground">
            {t('close_years_underlag_link')}
          </a>
        ) : null}
        {settings?.vat_registered ? (
          <Link
            href="/reports/vat-declaration?mark_earlier_filed=1"
            className="text-muted-foreground underline underline-offset-4 hover:text-foreground"
          >
            {t('close_years_vat_link')}
          </Link>
        ) : null}
      </div>
      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}
