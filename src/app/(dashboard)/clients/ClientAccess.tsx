'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useToast } from '@/components/ui/use-toast'
import { PLAN_PRICES } from '@/components/settings/billing-plans'
import type { ClientAccessState } from '@/lib/byra-billing/access-state'
import type { ByraPriceView, ClientsAccessView } from '@/lib/byra-billing/view'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { cn, formatKronor } from '@/lib/utils'

/** Kronor from öre, as the price lines write them. */
function kronor(ore: number): string {
  return formatKronor(ore / 100)
}

interface AccessCellProps {
  state: ClientAccessState
  /** The byrå's owners and admins choose; members see the state only. */
  canManage: boolean
  disabled: boolean
  clientName: string
  onChoose: () => void
}

/**
 * One client's full access in the Åtkomst column. A normal state is muted
 * text; the two the byrå acts on carry the action: nothing chosen yet
 * (Testperiod, or the outline Gratis chip) opens the choice with Aktivera,
 * and an ask the company has not answered opens it with Påminn, where the
 * byrå sends the reminder or pays instead. The action stops the row's
 * click-through.
 */
export function AccessCell({ state, canManage, disabled, clientName, onChoose }: AccessCellProps) {
  const t = useTranslations('clients')
  const { formatDateLong } = useFormat()

  const action = (label: string) =>
    canManage ? (
      <Button
        variant="outline"
        className="ml-auto"
        disabled={disabled}
        aria-label={t('access_activate_aria', { client: clientName })}
        onClick={(e) => {
          e.stopPropagation()
          onChoose()
        }}
      >
        {label}
      </Button>
    ) : null

  switch (state.kind) {
    case 'test':
      return (
        <span className="flex items-center gap-2 whitespace-nowrap">
          <span className="text-muted-foreground">{t('access_test')}</span>
          {action(t('access_activate'))}
        </span>
      )
    case 'free':
      return (
        <span className="flex items-center gap-2 whitespace-nowrap">
          <Badge variant="outline">{t('access_free')}</Badge>
          {action(t('access_activate'))}
        </span>
      )
    case 'requested':
      return (
        <span className="flex items-center gap-2 whitespace-nowrap">
          <span className="text-muted-foreground">{t('access_requested')}</span>
          {canManage && (
            <Button
              variant="ghost"
              className="ml-auto text-muted-foreground hover:text-foreground"
              disabled={disabled}
              aria-label={t('access_remind_aria', { client: clientName })}
              onClick={(e) => {
                e.stopPropagation()
                onChoose()
              }}
            >
              {t('access_remind')}
            </Button>
          )}
        </span>
      )
    case 'byra':
      return (
        <span className="whitespace-nowrap text-muted-foreground">
          {state.from ? t('access_byra_from', { date: formatDateLong(state.from) }) : t('access_byra')}
        </span>
      )
    case 'company':
      return <span className="whitespace-nowrap text-muted-foreground">{t('access_company')}</span>
    case 'agreement':
      return <span className="whitespace-nowrap text-muted-foreground">{t('access_agreement')}</span>
  }
}

type Payer = 'byra' | 'company'

interface AccessDialogProps {
  target: { companyId: string; name: string; state: ClientAccessState; clientContacts: number } | null
  access: ClientsAccessView
  onOpenChange: (open: boolean) => void
}

/**
 * Who pays for one client company's full access: the byrå, on its own
 * subscription (at once when it has one, through Stripe Checkout for its
 * first company), or the company itself, whose own owners and admins are
 * mailed the way to Abonnemang. Opened again on an unanswered ask, the
 * company is preselected and the primary sends the reminder.
 */
export function AccessDialog({ target, access, onOpenChange }: AccessDialogProps) {
  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      {target && (
        <DialogContent size="form">
          {/* Keyed on the company so each opening starts from its own state. */}
          <AccessChoice key={target.companyId} target={target} access={access} onDone={() => onOpenChange(false)} />
        </DialogContent>
      )}
    </Dialog>
  )
}

function AccessChoice({
  target,
  access,
  onDone,
}: {
  target: NonNullable<AccessDialogProps['target']>
  access: ClientsAccessView
  onDone: () => void
}) {
  const t = useTranslations('clients')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const { toast } = useToast()
  const { formatDateLong } = useFormat()
  const requested = target.state.kind === 'requested'
  const companyPossible = target.clientContacts > 0
  const byraPossible = access.price !== null
  const [payer, setPayer] = useState<Payer>(requested || !byraPossible ? 'company' : 'byra')
  const [pending, setPending] = useState(false)

  const price = access.price
  const testEnd = access.licence.kind === 'test' ? access.licence.endsAt : null
  const per = (p: ByraPriceView, ore: number) => (p.interval === 'year' ? t('per_year', { amount: kronor(ore) }) : t('per_month', { amount: kronor(ore) }))

  async function submit() {
    if (pending) return
    setPending(true)
    try {
      const res = await fetch(`/api/clients/${target.companyId}/access`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payer }),
      })
      const body = (await res.json().catch(() => ({}))) as { data?: { kind?: string; url?: string }; error?: unknown }
      if (!res.ok || !body.data) {
        toast({ title: t('access_failed'), description: getErrorMessage(body, { locale, statusCode: res.status }), variant: 'destructive' })
        setPending(false)
        return
      }
      if (body.data.kind === 'checkout' && body.data.url) {
        // Stripe Checkout takes the byrå's card; the page stays pending while it leaves.
        window.location.assign(body.data.url)
        return
      }
      toast({
        title: body.data.kind === 'requested' ? t('access_requested_sent', { client: target.name }) : t('access_activated', { client: target.name }),
      })
      onDone()
      router.refresh()
    } catch (error) {
      toast({ title: t('access_failed'), description: getErrorMessage(error, { locale }), variant: 'destructive' })
    }
    setPending(false)
  }

  const option = (value: Payer, title: string, amount: string | null, help: React.ReactNode, available: boolean) => (
    <button
      type="button"
      role="radio"
      aria-checked={payer === value}
      disabled={!available || pending}
      onClick={() => setPayer(value)}
      className={cn(
        'flex w-full items-start gap-3 rounded-lg bg-control px-4 py-3 text-left shadow-raised transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-60',
        payer === value ? 'bg-secondary' : 'hover:bg-secondary/60',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full shadow-[inset_0_0_0_1.25px_hsl(var(--line-strong))]',
          payer === value && 'shadow-[inset_0_0_0_1.25px_hsl(var(--foreground))]',
        )}
      >
        {payer === value && <span className="h-1.5 w-1.5 rounded-full bg-foreground" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-strong">{title}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{help}</span>
      </span>
      {amount && <span className="shrink-0 text-[13px] font-medium tabular-nums text-strong">{amount}</span>}
    </button>
  )

  const byraHelp = !price ? (
    t('access_price_unknown')
  ) : (
    <>
      {access.subscriptionLive
        ? t('access_option_byra_live', { total: per(price, price.totalNextOre), count: access.paidCount + 1 })
        : t('access_option_byra_first')}
      {!price.flat && <> {t('access_option_byra_tiered', { amount: kronor(price.unitOre), count: access.paidCount + 1 })}.</>}
      {testEnd && <> {t('access_first_charge', { date: formatDateLong(testEnd) })}</>}
    </>
  )
  const companyHelp = companyPossible ? (
    <>
      {t('access_option_company_help')}{' '}
      {t('access_option_company_yearly', { amount: formatKronor(PLAN_PRICES.yearly.perMonthEquivalent) })}.
    </>
  ) : (
    t('access_option_company_none')
  )

  const cta =
    payer === 'byra'
      ? access.subscriptionLive
        ? t('access_cta_activate')
        : t('access_cta_checkout')
      : requested
        ? t('access_cta_remind')
        : t('access_cta_request')

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('access_dialog_title', { client: target.name })}</DialogTitle>
        <DialogDescription>{t('access_dialog_description')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <p id="access-who-pays" className="text-xs font-medium text-muted-foreground">
          {t('access_who_pays')}
        </p>
        <div role="radiogroup" aria-labelledby="access-who-pays" className="space-y-2">
          {option('byra', t('access_option_byra'), price ? per(price, price.flat ? price.unitOre : price.totalNextOre) : null, byraHelp, byraPossible)}
          {option('company', t('access_option_company'), t('per_month', { amount: formatKronor(PLAN_PRICES.monthly.exVat) }), companyHelp, companyPossible)}
        </div>
        <p className="pt-1 text-xs text-muted-foreground">{t('access_terms')}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={pending} onClick={onDone}>
          {t('cancel')}
        </Button>
        <Button
          loading={pending}
          disabled={pending || (payer === 'byra' ? !byraPossible : !companyPossible)}
          onClick={() => void submit()}
        >
          {cta}
        </Button>
      </DialogFooter>
    </>
  )
}
