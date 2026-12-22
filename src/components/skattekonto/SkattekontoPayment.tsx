'use client'

import { useCallback, useEffect, useState } from 'react'
import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { AttnLine } from '@/components/ui/attn-line'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { DialogLoadingSkeleton } from '@/components/ui/dialog-loading-skeleton'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Square2StackIcon } from '@/components/icons'
import { BankAppQrDisclosure } from '@/components/payments/BankAppQr'
import { fetchPaymentsAvailability } from '@/components/payments/payments-client'
import { formatCurrency } from '@/lib/utils'
import { useFormat } from '@/lib/hooks/use-format'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { skattekontoBankAppQr, skattekontoBankAppQrDay } from '@/lib/payments/bank-app-qr'
import type { SkattekontoPaymentDue } from '@/lib/worklist/types'

const PaySkattekontoViaBankDialog = dynamic(
  () => import('@/components/payments/PaySkattekontoViaBankDialog'),
  { loading: DialogLoadingSkeleton },
)

/**
 * Open/closed state of the two payment dialogs and whether Betala via banken
 * is offered (GET /api/payments/availability: bank payments switched on for
 * the company). `asked` opens the payment at once, through the bank where it
 * is switched on, else the details to pay by hand (/skattekonto?betala=1,
 * the Hem row Betala in till Skatteverket); `onAsked` runs once after that.
 */
export function useSkattekontoPaymentDialogs({
  asked = false,
  onAsked,
  enabled = true,
}: { asked?: boolean; onAsked?: () => void; enabled?: boolean } = {}) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [bankOpen, setBankOpen] = useState(false)
  const [bankAvailable, setBankAvailable] = useState(false)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    fetchPaymentsAvailability()
      .then((data) => {
        if (cancelled) return
        setBankAvailable(data.available)
        if (asked) {
          if (data.available) setBankOpen(true)
          else setDetailsOpen(true)
          onAsked?.()
        }
      })
      .catch(() => {
        if (cancelled) return
        setBankAvailable(false)
        if (asked) {
          setDetailsOpen(true)
          onAsked?.()
        }
      })
    return () => {
      cancelled = true
    }
    // onAsked is a one-shot callback: re-running on a new closure would ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, enabled])
  return { detailsOpen, setDetailsOpen, bankOpen, setBankOpen, bankAvailable }
}

interface SaldoSnapshot {
  data: { ocrNummer: string } | null
  /** What has to be paid in, the answer Hem shows (listSkattekontoPaymentDue); null when nothing has. */
  payment_due?: SkattekontoPaymentDue | null
}

/**
 * What to pay in to the skattekonto, for a page that does not load the
 * skattekonto itself (/transactions filtered to Skatteverket): the server's
 * answer on the saldo route, the one the Skattekonto page and Hem show, read
 * only while `enabled`. Not connected or a failed read: nothing to pay, no line.
 */
export function useSkattekontoPaymentDue(enabled: boolean) {
  const [saldo, setSaldo] = useState<SaldoSnapshot | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch('/api/extensions/ext/skatteverket/skattekonto/saldo')
        const next = res.ok ? ((await res.json()) as SaldoSnapshot) : null
        if (!cancelled) setSaldo(next)
      } catch {
        if (!cancelled) setSaldo(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [enabled, reloadKey])
  const ocr = saldo?.data?.ocrNummer ?? null
  // Stable, so a realtime subscription can list it without resubscribing.
  const reload = useCallback(() => setReloadKey((k) => k + 1), [])
  return {
    due: enabled && ocr ? (saldo?.payment_due ?? null) : null,
    ocr: enabled ? ocr : null,
    reload,
  }
}

/**
 * The ochre line asking for money to the skattekonto: what the next charge
 * lacks, or a saldo below zero. Null when nothing is to pay in.
 */
export function SkattekontoPaymentAttnLine({ due, onShow }: { due: SkattekontoPaymentDue | null; onShow: () => void }) {
  const t = useTranslations('skattekonto')
  const { formatDateLong } = useFormat()
  if (!due) return null
  return (
    <AttnLine action={{ label: t('attn_show_payment'), onClick: onShow }}>
      {due.kind === 'negative_balance'
        ? t('attn_negative_balance', { missing: formatCurrency(due.amount) })
        : t('attn_shortfall', {
            date: formatDateLong(due.due),
            charge: formatCurrency(due.charge),
            missing: formatCurrency(due.amount),
          })}
    </AttnLine>
  )
}

/**
 * Betalningsuppgifter (bankgiro, OCR, the amount and the bank-app code) and,
 * where bank payments are switched on, Betala via banken.
 */
export function SkattekontoPaymentDialogs({
  dialogs,
  due,
  nextCharge,
  ocr,
  onDone,
}: {
  dialogs: ReturnType<typeof useSkattekontoPaymentDialogs>
  due: SkattekontoPaymentDue | null
  /** The next charge the rows show, for the description when nothing is missing for it. */
  nextCharge?: { due: string; amount: number } | null
  /** The company's OCR at Skatteverket; null before the saldo loads. */
  ocr: string | null
  onDone: () => void
}) {
  const t = useTranslations('skattekonto')
  const { formatDateLong } = useFormat()
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const { detailsOpen, setDetailsOpen, bankOpen, setBankOpen, bankAvailable } = dialogs
  const belowZero = due?.kind === 'negative_balance'
  const charge = due && !belowZero ? { due: due.due, amount: due.charge } : (nextCharge ?? null)

  // Betalningsuppgifter's bank-app code: what is missing, with the company's
  // OCR, today for a saldo below zero, else on the banking day before
  // Skatteverket draws. Nothing missing, no code.
  const bankAppQr =
    ocr && due
      ? skattekontoBankAppQr({
          ocr,
          amount: due.amount,
          date: belowZero ? due.due : skattekontoBankAppQrDay(due.due, todayIsoStockholm()),
        })
      : null

  function copyOcr(value: string) {
    navigator.clipboard
      .writeText(value)
      .then(() => toast({ title: 'OCR kopierat' }))
      .catch(() => {
        // No clipboard (permission denied, insecure context): the OCR stays on screen to copy by hand.
      })
  }

  return (
    <>
      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>
              {t('payment_title')}
            </DialogTitle>
            {belowZero ? (
              <DialogDescription className="text-[13px] leading-relaxed">
                {t('payment_description_negative')}
              </DialogDescription>
            ) : charge ? (
              <DialogDescription className="text-[13px] leading-relaxed">
                {t('payment_description', {
                  date: formatDateLong(charge.due),
                  charge: formatCurrency(charge.amount),
                })}
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <dl className="space-y-3 text-sm">
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">{t('payment_bankgiro_label')}</dt>
              <dd className="font-medium tabular-nums">5050-1055</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">OCR</dt>
              <dd className="flex items-center gap-2 font-medium tabular-nums">
                {ocr}
                {ocr && (
                  <button
                    type="button"
                    onClick={() => copyOcr(ocr)}
                    className="text-muted-foreground transition-colors hover:text-foreground"
                    aria-label="Kopiera OCR"
                  >
                    <Square2StackIcon className="h-3.5 w-3.5" />
                  </button>
                )}
              </dd>
            </div>
            {due && (
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-muted-foreground">{t('payment_shortfall_label')}</dt>
                <dd className="font-medium tabular-nums">{formatCurrency(due.amount)}</dd>
              </div>
            )}
          </dl>
          <BankAppQrDisclosure qr={bankAppQr} />
          {bankAvailable && (
            <DialogFooter>
              <Button
                disabled={!canWrite}
                title={lockedTitle}
                onClick={() => {
                  setDetailsOpen(false)
                  setBankOpen(true)
                }}
              >
                {t('payment_pay_via_bank')}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>

      {bankOpen && (
        <PaySkattekontoViaBankDialog
          open
          onOpenChange={(open) => {
            if (!open) setBankOpen(false)
          }}
          onDone={onDone}
        />
      )}
    </>
  )
}
