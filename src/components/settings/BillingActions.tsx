'use client'

import { useState } from 'react'
import { useTranslations, useLocale } from 'next-intl'
import { ChevronRightIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import type { BillingPlan } from '@/lib/stripe/client'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency } from '@/lib/utils'
import { PLAN_PRICES } from '@/components/settings/billing-plans'

/**
 * The billing call to action. Paying companies get the Stripe Customer
 * Portal (manage/cancel) as a quiet row action; everyone else gets the
 * Checkout button for the plan chosen in the offer rows above it. Both POST
 * to a route that returns a hosted Stripe URL we redirect to.
 *
 * `firstChargeDeferred`: the checkout route will defer the first charge to
 * the trial's end (see billing/checkout), so the CTA can truthfully say
 * "0 kr idag" instead of quoting a price.
 */
export function BillingActions({
  isPaying,
  configured,
  plan = 'yearly',
  firstChargeDeferred = false,
  priceExVat,
  className,
}: {
  isPaying: boolean
  configured: boolean
  plan?: BillingPlan
  firstChargeDeferred?: boolean
  /** The price checkout charges when it is not the plan's list price: a byrå client's byrå price. */
  priceExVat?: number
  /** Width for the checkout button (e.g. full width inside a plan card). */
  className?: string
}) {
  const t = useTranslations('settings_billing')
  const errorLocale = useLocale() as ErrorLocale
  const [loading, setLoading] = useState(false)
  // A checkout or portal that could not open says so under its button (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)

  async function go(endpoint: string, payload?: Record<string, unknown>) {
    setFailure(null)
    setLoading(true)
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      })
      const data = (await res.json().catch(() => ({}))) as {
        url?: string
        error?: string | { message?: string }
      }
      if (!res.ok || !data.url) throw new Error(getUserErrorMessage(data, { locale: errorLocale, fallback: t('checkout_failed') }))
      window.location.href = data.url
    } catch (e) {
      setFailure(e instanceof Error ? `${t('checkout_failed')}: ${getUserErrorMessage(e)}` : t('checkout_failed'))
      setLoading(false)
    }
  }

  if (isPaying) {
    return (
      <div className="space-y-1">
        <Button variant="outline" onClick={() => go('/api/billing/portal')} disabled={loading}>
          {t('manage_cta')}
        </Button>
        <RowFailure>{failure}</RowFailure>
      </div>
    )
  }

  if (!configured) {
    return (
      <Button size="lg" disabled className={cn('w-full sm:w-auto', className)}>
        {t('cta_coming_soon')}
      </Button>
    )
  }

  const label = loading
    ? t('cta_opening')
    : firstChargeDeferred
      ? t('cta_start_deferred')
      : t('cta_start_now', { price: formatCurrency(priceExVat ?? PLAN_PRICES[plan].exVat), period: t(`period_${plan}`) })

  return (
    <div className="space-y-1">
      <Button
        size="lg"
        onClick={() => go('/api/billing/checkout', { plan })}
        disabled={loading}
        className={cn('w-full sm:w-auto', className)}
      >
        {label}
        {!loading && <ChevronRightIcon className="h-4 w-4" />}
      </Button>
      <RowFailure>{failure}</RowFailure>
    </div>
  )
}
