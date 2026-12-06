'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { bankPaymentQrSymbol, type BankPaymentQrSymbol } from '@/lib/bankgiro/using-qr'
import { BANK_APP_QR_FIXABLE, type BankAppQr, type BankAppQrPayment } from '@/lib/payments/bank-app-qr'
import { formatCurrency, formatDate } from '@/lib/utils'

/**
 * "Visa QR-kod för bankappen" in a payment dialog (a supplier invoice, the
 * skattekonto): the way to the bank that needs no bank connection. The
 * button opens the UsingQR code the person scans with their own bank app,
 * with what it fills in beside it, so they check it against the app before
 * approving. A code that cannot be made for a reason the person can fix
 * (no giro or organisation number on the supplier card) says why; one that
 * must not be offered (nothing to pay, another currency, a payment already
 * on its way) hides the button. lib/payments/bank-app-qr.ts decides.
 */
export function BankAppQrDisclosure({ qr }: { qr: BankAppQr | null }) {
  const t = useTranslations('bank_app_qr')
  const [open, setOpen] = useState(false)
  if (!qr || (!qr.ok && !BANK_APP_QR_FIXABLE.has(qr.reason))) return null
  return (
    <div className="space-y-3">
      <Button variant="outline" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        {open ? t('hide') : t('show')}
      </Button>
      {open && (qr.ok ? <BankAppQrCode payment={qr} /> : <p className="text-xs text-muted-foreground">{t(`reason_${qr.reason}`)}</p>)}
    </div>
  )
}

/** The code drawn as vector paths (the same symbol as on the invoice PDF), and what it fills in. */
function BankAppQrCode({ payment }: { payment: BankAppQrPayment }) {
  const t = useTranslations('bank_app_qr')
  const [symbol, setSymbol] = useState<BankPaymentQrSymbol | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    // qrcode loads with the first code shown, not with every payment dialog.
    bankPaymentQrSymbol(payment.payload)
      .then((drawn) => {
        if (cancelled) return
        setSymbol(drawn)
        setFailed(drawn === null)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [payment.payload])

  if (failed) return <p className="text-xs text-muted-foreground">{t('failed')}</p>

  return (
    <div className="flex flex-wrap items-start gap-4">
      <div role="img" aria-label={t('aria')} className="h-[160px] w-[160px] shrink-0 rounded-lg bg-white p-1 shadow-raised">
        {symbol && (
          <svg viewBox={`0 0 ${symbol.size} ${symbol.size}`} className="h-full w-full" shapeRendering="crispEdges" aria-hidden>
            <rect width={symbol.size} height={symbol.size} fill="#ffffff" />
            <path d={symbol.path} fill="#141414" />
          </svg>
        )}
      </div>
      <div className="min-w-[180px] flex-1 space-y-2 text-xs">
        <dl className="space-y-1">
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">{t('payee')}</dt>
            <dd className="text-right" data-ph-mask="">{payment.payee}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">{t('account')}</dt>
            <dd className="tabular-nums">{payment.account}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">{t('reference')}</dt>
            <dd className="tabular-nums" data-ph-mask="">{payment.reference}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">{t('amount')}</dt>
            <dd className="tabular-nums">{formatCurrency(payment.amount)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">{t('date')}</dt>
            <dd className="tabular-nums">{formatDate(payment.date)}</dd>
          </div>
        </dl>
        <p className="text-muted-foreground">{t('hint')}</p>
      </div>
    </div>
  )
}
