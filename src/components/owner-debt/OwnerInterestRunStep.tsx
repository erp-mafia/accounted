'use client'

// The salary run's step after approval: with Ägarskuld on, the kontoförd
// ränta on the owner's debt credited on the run's payment date, booked before
// the AGI. Its skatteavdrag is declared in the same month's huvuduppgift
// (FK492, FK496), and a declaration can only be corrected whole, IU included,
// so the interest goes in with the pay rather than after it.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { formatCurrency } from '@/lib/utils'
import type { OwnerInterestAgiStep } from '@/lib/owner-debt/agi-step'

interface Props {
  paymentDate: string
  readOnly: boolean
  /** After booking: the run reloads, so its AGI sees the credit. */
  onBooked?: () => void
}

export function OwnerInterestRunStep({ paymentDate, readOnly, onBooked }: Props) {
  const t = useTranslations('salary_agi')
  const { toast } = useToast()
  const [step, setStep] = useState<OwnerInterestAgiStep | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const load = useCallback(async () => {
    const res = await fetch(`/api/owner-debt/step?date=${encodeURIComponent(paymentDate)}`)
    const body = await res.json().catch(() => null)
    setStep(res.ok ? (body?.data ?? null) : null)
  }, [paymentDate])

  useEffect(() => {
    void load()
  }, [load])

  async function book() {
    setBusy(true)
    setFailure(null)
    try {
      const res = await fetch('/api/owner-debt/vouchers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: paymentDate }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setFailure(`${t('owner_interest_step_failed')}. ${getErrorMessage(body, { fallback: t('owner_interest_step_retry') })}`)
        return
      }
      toast({ title: t('owner_interest_step_booked_toast'), description: body?.data?.description })
      await load()
      onBooked?.()
    } catch {
      // The request never reached an answer (offline, aborted): nothing was booked.
      setFailure(`${t('owner_interest_step_failed')}. ${t('owner_interest_step_retry')}`)
    } finally {
      setBusy(false)
    }
  }

  if (!step?.enabled) return null
  const period = paymentDate.slice(0, 7)
  const pending = step.pending
  if (!pending) {
    if (step.booked.length === 0) return null
    return (
      <p className="text-sm text-muted-foreground">
        {t('owner_interest_step_booked', { period, refs: step.booked.join(', ') })}
      </p>
    )
  }
  return (
    <section id="owner-interest" className="scroll-mt-24 space-y-3 rounded-lg border bg-card p-4 sm:p-5">
      <h2 className="text-base font-medium">{t('owner_interest_step_title')}</h2>
      <p className="text-sm text-muted-foreground">
        {t('owner_interest_step_pending', { from: pending.from, through: pending.through, period })}
      </p>
      <dl className="grid grid-cols-3 gap-2 text-sm">
        <div>
          <dt className="text-xs text-muted-foreground">{t('owner_interest_step_gross')}</dt>
          <dd className="font-medium tabular-nums">{formatCurrency(pending.gross)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('owner_interest_step_tax')}</dt>
          <dd className="font-medium tabular-nums">{formatCurrency(pending.tax)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('owner_interest_step_net')}</dt>
          <dd className="font-medium tabular-nums">{formatCurrency(pending.net)}</dd>
        </div>
      </dl>
      {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {!readOnly && (
          <Button onClick={() => void book()} disabled={busy}>
            {t('owner_interest_step_book')}
          </Button>
        )}
        <Button variant="ghost" asChild>
          <Link href={`/bookkeeping/agarskuld?through=${pending.through}`}>{t('owner_interest_step_page')}</Link>
        </Button>
      </div>
    </section>
  )
}
