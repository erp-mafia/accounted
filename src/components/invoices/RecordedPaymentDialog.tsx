'use client'

import { useRef, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { SamePaymentRefusal } from '@/lib/invoices/same-payment'
import { formatCurrency, formatDate, formatDateTime } from '@/lib/utils'

/** The payment already on the invoice, as the mark-paid doors name it. */
export type PaymentOnFile = SamePaymentRefusal['details']

/** What a person has answered the mark-paid door: a bank row that may be the payment, a payment already on the invoice. */
export interface PaymentAnswers {
  force?: true
  expected_journal_entry_id?: string
}

/** The payment a mark-paid door answered with instead of booking one more, or null. */
export function paymentOnFile(body: unknown): PaymentOnFile | null {
  const error = (body as { error?: { code?: string; details?: PaymentOnFile } } | null)?.error
  return error?.code === 'PAYMENT_ALREADY_RECORDED' ? (error.details ?? null) : null
}

/**
 * The question a payment dialog asks when the invoice holds a payment of the
 * same amount and date already (lib/invoices/same-payment.ts). Most often it
 * is the same one: the answer to the first press never came, and the person
 * pressed again. It takes the payment dialog's place, so nothing is typed
 * over what was sent. It opens on the answer that books nothing: the Enter
 * that sent the payment again would otherwise answer this too.
 */
export function RecordedPaymentDialog({
  payment,
  busy,
  failure,
  onSame,
  onAnother,
}: {
  /** Null while there is nothing to ask. */
  payment: PaymentOnFile | null
  busy: boolean
  failure: string | null
  /** The same payment: nothing more to book, and the invoice is read again. */
  onSame: () => void
  /** Another one: booked beside the first. */
  onAnother: () => void
}) {
  const t = useTranslations('recorded_payment')
  // Kept while the dialog leaves, so its sentence does not go before it does.
  const [shown, setShown] = useState(payment)
  if (payment && payment !== shown) setShown(payment)
  const sameRef = useRef<HTMLButtonElement>(null)

  return (
    <Dialog
      open={payment !== null}
      onOpenChange={(next) => {
        if (!next) onSame()
      }}
    >
      <DialogContent
        size="confirm"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          sameRef.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>
            {shown &&
              t.rich('body', {
                amount: formatCurrency(shown.amount, shown.currency),
                date: formatDate(shown.payment_date),
                time: formatDateTime(shown.recorded_at),
                voucher: shown.voucher,
                link: (chunks) => (
                  <Link
                    href={`/bookkeeping/${shown.journal_entry_id}`}
                    className="underline underline-offset-[3px] hover:text-foreground"
                  >
                    {chunks}
                  </Link>
                ),
              })}{' '}
            {t('another_hint')}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="outline" onClick={onAnother} disabled={busy} loading={busy}>
            {t('another')}
          </Button>
          <Button ref={sameRef} onClick={onSame} disabled={busy}>
            {t('same')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
