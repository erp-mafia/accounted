'use client'

import { useMemo, useState, type MouseEvent } from 'react'
import useSWR from 'swr'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { useCompany } from '@/contexts/CompanyContext'
import { useCompanySettings } from '@/components/settings/useSettings'
import type { UnderlagFetch } from '@/lib/providers/underlag-fetch'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { closableImportedYears, closeYearsInOrder, latestEndedYearToProve } from '@/lib/onboarding/closable-imported-years'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { cn } from '@/lib/utils'

/** GET closable-earlier-years. */
interface ClosableYears {
  /** The years the server lets one press close. */
  fiscal_period_ids: string[]
  /** The fetch of the previous program's underlag, when one has not reached its end. */
  underlag_fetch: UnderlagFetch | null
}

async function readClosableYears(): Promise<ClosableYears> {
  const res = await fetch('/api/bookkeeping/fiscal-periods/closable-earlier-years')
  if (!res.ok) throw new Error(`HTTP ${res.status} for closable-earlier-years`)
  return (await res.json()).data
}

/** The years are not offered while files are on their way to them; a fetch that stopped waits for a person. */
function waitsForUnderlag(closable: ClosableYears | undefined): boolean {
  return closable?.underlag_fetch != null && closable.underlag_fetch.state !== 'stopped'
}

/**
 * "Klarmarkera åren": the explicit, user-initiated close of imported
 * historical years, offered after a migration instead of closing them
 * automatically. A klarmarkerat year is closed and locked, and the
 * period-lock triggers then refuse linking further underlag to its
 * verifikat, so the offer says to link the old system's underlag first. While
 * they are being fetched it says how far that has come and has no button: the
 * close is refused then anyway (lib/bookkeeping/underlag-fetch-hold.ts).
 *
 * Reuses the existing klarmarkera path (close-external, the same route the
 * Årsbokslut page calls) one year at a time, oldest first, and stops at the
 * first refusal. The server reads the books and answers which years are among
 * them (yearsClosableTogether): never one with a result booked here, and the
 * latest ended year only when it is proven closed in the previous system. It
 * holds the close to the same rule. Renders nothing when no earlier year is
 * still open.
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
  onOpenLink,
  className,
}: {
  showUnderlagLink?: boolean
  /** Render only from this many open earlier years (the Bokslut page marks a single one itself). */
  minYears?: number
  onClosed?: () => void
  /** Follows the offer's links where a plain link does not lead there: the onboarding's books act (BooksCtx.leaveTo). */
  onOpenLink?: (href: string) => void
  className?: string
}) {
  const t = useTranslations('import')
  const { toast } = useToast()
  const { company, role } = useCompany()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const { periods, refresh } = useFiscalPeriods()
  const { settings } = useCompanySettings()
  const [running, setRunning] = useState(false)

  const today = todayIsoStockholm()
  // The years that can be in the offer by their dates, oldest first.
  const candidates = useMemo(() => {
    const latest = latestEndedYearToProve(periods, today)
    return [...closableImportedYears(periods, today), ...(latest ? [latest] : [])]
  }, [periods, today])
  // Asked only when there are years enough to offer, and again when they change.
  const asks = role !== 'member' && candidates.length > 0 && candidates.length >= minYears
  const { data: closable, mutate: askAgain } = useSWR(
    asks ? ['closable-earlier-years', company?.id, candidates.map((p) => p.id).join()] : null,
    readClosableYears,
    // Asked again while the underlag are on their way, so the button is there when they are in.
    { revalidateOnFocus: false, refreshInterval: (latest) => (waitsForUnderlag(latest) ? 60_000 : 0) },
  )
  const targets = asks ? candidates.filter((p) => closable?.fiscal_period_ids.includes(p.id)) : []
  const underlag = closable?.underlag_fetch ?? null
  const waits = waitsForUnderlag(closable)

  if (targets.length === 0 || targets.length < minYears) return null

  const names = targets.map((p) => p.name).join(', ')
  const followed = onOpenLink && ((event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    onOpenLink(event.currentTarget.getAttribute('href') ?? '/')
  })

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
        void askAgain()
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
      <p className="text-muted-foreground">
        {underlag
          ? t(`close_years_fetch_${underlag.state}`, {
              provider: underlag.providerName,
              scanned: underlag.scanned,
              total: underlag.total,
            })
          : t('close_years_body')}
      </p>
      <div className="flex flex-wrap items-center gap-3 pt-1 empty:hidden">
        {waits ? null : (
          <Button variant="outline" loading={running} onClick={() => void run()}>
            {t('close_years_action')}
          </Button>
        )}
        {underlag?.state === 'stopped' ? (
          <a href="/import?mode=migration" onClick={followed} className="text-muted-foreground underline underline-offset-[3px] hover:text-foreground">
            {t('close_years_fetch_link')}
          </a>
        ) : showUnderlagLink && !waits ? (
          <a href="/import?mode=underlag" onClick={followed} className="text-muted-foreground underline underline-offset-[3px] hover:text-foreground">
            {t('close_years_underlag_link')}
          </a>
        ) : null}
        {settings?.vat_registered ? (
          <Link
            href="/reports/vat-declaration?mark_earlier_filed=1"
            onClick={followed}
            className="text-muted-foreground underline underline-offset-[3px] hover:text-foreground"
          >
            {t('close_years_vat_link')}
          </Link>
        ) : null}
      </div>
      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}
