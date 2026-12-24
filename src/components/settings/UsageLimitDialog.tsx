'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Dialog, DialogConsequence, DialogContent, DialogDescription, DialogFailure, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useDecidesUsageCharge } from '@/components/settings/use-decides-usage-charge'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { USAGE_GAUGE_KINDS, USAGE_PRICES, type UsageKind } from '@/lib/usage/kinds'
import { formatCurrency } from '@/lib/utils'

/**
 * Where a paid service stops at what is included
 * (POST /api/billing/usage/requests). Somebody who decides about the charge
 * (useDecidesUsageCharge) sees the price, and the press turns it on at that
 * price: the price goes with the press, and when it has changed since the
 * screen read it the dialog states the new one and waits for another press.
 * Anyone else sends the question to those who decide. The server decides
 * either way (role, payer, price).
 *
 * Once on, the dialog closes: `onOpened` hears it, and `onContinue` runs
 * what the person was doing when the service stopped (a send). The dialog
 * closes first, so a send that is stopped again opens a fresh one. Bank
 * payments have their own dialog (RequestMorePaymentsDialog). `waiting` and
 * `byraName` are the refusal's details: documents out for signature that
 * hold places in what is included, and the byrå that pays. `reached` false
 * is the usage tab, where the charge can be turned on before what is
 * included is used up.
 */
export function UsageLimitDialog({
  kind,
  included,
  unitPriceOre,
  waiting = 0,
  byraName = null,
  reached = true,
  open,
  onOpenChange,
  onOpened,
  onContinue,
}: {
  kind: UsageKind
  included: number
  unitPriceOre: number
  waiting?: number
  byraName?: string | null
  reached?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpened?: () => void
  onContinue?: () => void
}) {
  const t = useTranslations('usage_limit')
  const locale = useLocale() as ErrorLocale
  const { decides } = useDecidesUsageCharge(byraName)
  // The price the dialog states: the caller's, until the server answers that it has changed.
  const [priceOre, setPriceOre] = useState(unitPriceOre)
  const [priceChanged, setPriceChanged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [asked, setAsked] = useState<'deciders' | 'support' | null>(null)
  // A kind counted as a state (a live bank account) costs its price every month, for as long as it is there.
  const gauge = USAGE_GAUGE_KINDS.has(kind)
  const numbers = {
    included,
    price: formatCurrency(priceOre / 100),
    gauge: gauge ? 'yes' : 'no',
    monthly: !gauge && USAGE_PRICES[kind].includedOnce === undefined ? 'yes' : 'no',
  }

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/billing/usage/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The press that turns it on states its price; a question needs none.
        body: JSON.stringify(decides ? { kind, unit_price_ore: priceOre } : { kind }),
      })
      const body = (await res.json().catch(() => null)) as {
        data?: { opened?: boolean; asked?: 'deciders' | 'support' }
        error?: { details?: { reason?: string; unit_price_ore?: number } }
      } | null
      if (!res.ok) {
        const details = body?.error?.details
        if (details?.reason === 'price_changed' && typeof details.unit_price_ore === 'number') {
          // Nothing is on: state today's price and let the person accept it or not.
          setPriceOre(details.unit_price_ore)
          setPriceChanged(true)
          return
        }
        setError(getErrorMessage(body, { locale, fallback: t(decides ? 'failed' : 'ask_failed') }))
        return
      }
      if (body?.data?.opened === true) {
        onOpenChange(false)
        onOpened?.()
        onContinue?.()
      } else {
        setAsked(body?.data?.asked ?? 'support')
      }
    } catch {
      setError(t(decides ? 'failed' : 'ask_failed'))
    } finally {
      setBusy(false)
    }
  }

  const lines = [
    included > 0 ? t(reached ? 'lead_used' : 'lead_included', numbers) : null,
    waiting > 0 ? t('waiting', { waiting }) : null,
    t(included > 0 ? 'price_more' : 'price', numbers),
    decides ? (gauge ? null : t('off_anytime')) : byraName ? t('byra_decides', { byra: byraName }) : t('admin_decides'),
  ]
  const askedText = asked === 'support' ? t('asked_support') : byraName ? t('asked_byra', { byra: byraName }) : t('asked_admins')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t(`title_${kind}`)}</DialogTitle>
          <DialogDescription>{asked ? askedText : lines.filter(Boolean).join(' ')}</DialogDescription>
        </DialogHeader>
        {priceChanged && !error && !asked && <AttnLine>{t('price_changed', numbers)}</AttnLine>}
        <DialogFooter>
          {error ? (
            <DialogFailure>{error}</DialogFailure>
          ) : !asked ? (
            <DialogConsequence>
              {decides
                ? t(onContinue ? 'turn_on_and_send_consequence' : 'turn_on_consequence')
                : byraName
                  ? t('ask_byra_consequence', { byra: byraName })
                  : t('ask_deciders_consequence')}
            </DialogConsequence>
          ) : null}
          {asked ? (
            <Button onClick={() => onOpenChange(false)}>{t('close')}</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button onClick={() => void submit()} loading={busy} disabled={busy}>
                {decides ? t(onContinue ? 'turn_on_and_send' : 'turn_on') : t('ask')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
