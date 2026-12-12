'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { useCompany } from '@/contexts/CompanyContext'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { USAGE_GAUGE_KINDS, type UsageKind } from '@/lib/usage/kinds'
import { formatCurrency } from '@/lib/utils'

const MESSAGE_MAX = 2000

/**
 * Where a paid service stops at what is included
 * (POST /api/billing/usage/requests). An owner or an admin sees what each
 * unit above that costs, and the press opens the charge at once, at the
 * price the dialog states: the price goes with the press, and when it has
 * changed since the screen read it the dialog states the new one and asks
 * again. Any other member asks instead: an optional message, mailed to
 * support, and the dialog says that an owner or an admin can open it
 * directly. The server decides either way (role, payer, price), and a
 * company it finds without a payer has its request mailed to support too.
 *
 * `onOpened` hears that the charge is open. With `onContinue` the dialog
 * then offers what the person was doing when the service stopped (a send):
 * it closes first and the screen that owns the send runs it, so a send that
 * is stopped again opens a fresh dialog. Bank payments open through their
 * own dialog (RequestMorePaymentsDialog). `waiting` is the refusal's
 * details.waiting: documents out for signature that hold places in what is
 * included. `reached` false is the usage tab, where the charge can be opened
 * before what is included is used up.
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
  onContinue?: () => void
}) {
  const t = useTranslations('usage_limit')
  const tKind = useTranslations('settings_billing')
  const locale = useLocale() as ErrorLocale
  const { role } = useCompany()
  // Accepting a price for the company is an owner's or an admin's; the server holds the same rule.
  const opens = role === 'owner' || role === 'admin'
  // The price the dialog states: the caller's, until the server answers that it has changed.
  const [priceOre, setPriceOre] = useState(unitPriceOre)
  const [priceChanged, setPriceChanged] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<'opened' | 'asked' | null>(null)
  const numbers = {
    service: tKind(`usage_kind_${kind}`),
    included,
    price: formatCurrency(priceOre / 100),
    // A kind counted as a state (a live bank account) costs its price every month.
    monthly: USAGE_GAUGE_KINDS.has(kind) ? 'yes' : 'no',
  }

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/billing/usage/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The press that opens states its price; the one that asks needs none.
        body: JSON.stringify(opens ? { kind, unit_price_ore: priceOre } : { kind, message: message.trim() || null }),
      })
      const body = (await res.json().catch(() => null)) as {
        data?: { opened?: boolean }
        error?: { details?: { reason?: string; unit_price_ore?: number } }
      } | null
      if (!res.ok) {
        const details = body?.error?.details
        if (details?.reason === 'price_changed' && typeof details.unit_price_ore === 'number') {
          // Nothing opened: state today's price and let the person accept it or not.
          setPriceOre(details.unit_price_ore)
          setPriceChanged(true)
          return
        }
        setError(getErrorMessage(body, { locale, fallback: t(opens ? 'failed' : 'ask_failed') }))
        return
      }
      if (body?.data?.opened === true) {
        setDone('opened')
        onOpened?.()
      } else {
        setDone('asked')
      }
    } catch {
      setError(t(opens ? 'failed' : 'ask_failed'))
    } finally {
      setBusy(false)
    }
  }

  // Asked by an owner or an admin: the server found nobody paying, so nobody at the company can open it.
  const doneText = done === 'opened' ? t('opened', numbers) : opens ? t('sent_waiting', numbers) : t('sent', numbers)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{reached ? t('title', numbers) : t('title_ahead', numbers)}</DialogTitle>
          <DialogDescription>
            {waiting > 0 && `${t('waiting', { waiting })} `}
            {opens ? t('body', numbers) : t('body_ask', numbers)}
          </DialogDescription>
        </DialogHeader>
        {done ? (
          <div className="space-y-4">
            <p className="text-[13px] leading-relaxed">{doneText}</p>
            <DialogFooter>
              {done === 'opened' && onContinue ? (
                <>
                  <Button variant="outline" onClick={() => onOpenChange(false)}>
                    {t('close')}
                  </Button>
                  <Button
                    onClick={() => {
                      // Closed before the send runs: a send stopped again sets a new charge, which this must not clear.
                      onOpenChange(false)
                      onContinue()
                    }}
                  >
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
            {!opens && (
              <label className="grid gap-1.5 text-[13px]">
                <span className="text-muted-foreground">{t('message_label')}</span>
                <Textarea value={message} maxLength={MESSAGE_MAX} rows={3} onChange={(e) => setMessage(e.target.value)} placeholder={t('message_placeholder')} />
              </label>
            )}
            {priceChanged && !error && <AttnLine>{t('price_changed', numbers)}</AttnLine>}
            {error && <AttnLine>{error}</AttnLine>}
            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button onClick={() => void submit()} loading={busy} disabled={busy}>
                {opens ? t('open', numbers) : t('ask', numbers)}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
