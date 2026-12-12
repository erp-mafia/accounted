'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { USAGE_GAUGE_KINDS, type UsageKind } from '@/lib/usage/kinds'
import { formatCurrency } from '@/lib/utils'

/**
 * Where a paid service stops at what is included: the dialog states what
 * each unit above that costs, and the press opens the charge at once
 * (POST /api/billing/usage/requests; the server checks the payer again).
 * `onOpened` hears that the charge is open. With `onContinue` the dialog
 * then offers what the person was doing when the service stopped (a send),
 * runs it and closes, so nobody leaves the page to go on; what the send did
 * is said by the screen that owns it. A company the server finds without a
 * payer has its request mailed to support instead, and the dialog says so.
 * Bank payments open through their own dialog (RequestMorePaymentsDialog).
 * `waiting` is the refusal's details.waiting: documents out for signature
 * that hold places in what is included. `reached` false is the usage tab,
 * where the charge can be opened before what is included is used up.
 */
export function UsageLimitDialog({
  kind,
  included,
  unitPriceOre,
  waiting = 0,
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
  reached?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpened?: () => void
  onContinue?: () => void | Promise<void>
}) {
  const t = useTranslations('usage_limit')
  const tKind = useTranslations('settings_billing')
  const locale = useLocale() as ErrorLocale
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<'opened' | 'asked' | null>(null)
  const [continuing, setContinuing] = useState(false)
  const numbers = {
    service: tKind(`usage_kind_${kind}`),
    included,
    price: formatCurrency(unitPriceOre / 100),
    // A kind counted as a state (a live bank account) costs its price every month.
    monthly: USAGE_GAUGE_KINDS.has(kind) ? 'yes' : 'no',
  }

  async function openCharge() {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/billing/usage/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      })
      const body = (await res.json().catch(() => null)) as { data?: { opened?: boolean } } | null
      if (!res.ok) {
        setError(getErrorMessage(body, { locale, fallback: t('failed') }))
        return
      }
      if (body?.data?.opened === true) {
        setDone('opened')
        onOpened?.()
      } else {
        setDone('asked')
      }
    } catch {
      setError(t('failed'))
    } finally {
      setBusy(false)
    }
  }

  async function goOn() {
    if (!onContinue) return
    setContinuing(true)
    try {
      await onContinue()
    } finally {
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{reached ? t('title', numbers) : t('title_ahead', numbers)}</DialogTitle>
          <DialogDescription>
            {waiting > 0 && `${t('waiting', { waiting })} `}
            {t('body', numbers)}
          </DialogDescription>
        </DialogHeader>
        {done ? (
          <div className="space-y-4">
            <p className="text-[13px] leading-relaxed">{done === 'opened' ? t('opened', numbers) : t('sent', numbers)}</p>
            <DialogFooter>
              {done === 'opened' && onContinue ? (
                <>
                  <Button variant="outline" onClick={() => onOpenChange(false)} disabled={continuing}>
                    {t('close')}
                  </Button>
                  <Button onClick={() => void goOn()} loading={continuing} disabled={continuing}>
                    {t('continue')}
                  </Button>
                </>
              ) : (
                <Button onClick={() => onOpenChange(false)}>{t('close')}</Button>
              )}
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4">
            {error && <AttnLine>{error}</AttnLine>}
            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button onClick={() => void openCharge()} loading={busy} disabled={busy}>
                {t('open', numbers)}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
