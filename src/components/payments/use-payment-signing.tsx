'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { refreshWorklistBadges } from '@/lib/hooks/use-worklist-badges'
import { PAYMENTS_PAGE_PATH } from '@/lib/payments/orders/page-path'
import { ApprovePaymentOrdersDialog } from './ApprovePaymentOrdersDialog'
import { followSigning, type PaymentSigningRequest, type ShownSigning } from './payment-signing-step'
import { ownerMustSignFor, PaymentsClientError, signerKnownFor } from './payments-client'
import { SignPaymentOrdersDialog } from './SignPaymentOrdersDialog'

/**
 * Payments signed where the person said yes to them (Godkänn och signera on a
 * proposal, Signera on the salary run's tax payment), instead of as a second
 * round on Betalningar: the account confirmed when it is new, then the
 * BankID. Closed before it is signed, the payments wait under Betalningar as
 * any other.
 *
 * One request at a time: a second one, approved while the first is being
 * signed, opens when that dialog closes. A request runs from the press, never
 * from an effect, so nothing is approved twice. `onSettled` is called when a
 * request is over, whatever became of it.
 */
export function usePaymentSigning({ onSettled }: { onSettled?: () => void } = {}): {
  signPayments: (request: PaymentSigningRequest) => void
  dialog: ReactNode
} {
  const router = useRouter()
  const [shown, setShown] = useState<ShownSigning | null>(null)
  const queue = useRef<Promise<void>>(Promise.resolve())
  const settled = useRef(onSettled)
  useEffect(() => {
    settled.current = onSettled
  })

  const signPayments = useCallback(
    (request: PaymentSigningRequest) => {
      queue.current = queue.current
        .then(() => followSigning(request, setShown))
        .then(() => {
          // Hem and the menu count the payments that wait: they have moved.
          router.refresh()
          refreshWorklistBadges()
          settled.current?.()
        })
    },
    [router],
  )

  return { signPayments, dialog: shown ? <PaymentSigningDialog {...shown} /> : null }
}

function PaymentSigningDialog({ request, step, close, confirmed }: ShownSigning) {
  const t = useTranslations('bank_payments')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const onOpenChange = (open: boolean) => {
    if (!open) close()
  }

  if (step.kind === 'confirm') {
    return <ApprovePaymentOrdersDialog orders={step.orders} thenSign={!request.approveOnly} onApproved={confirmed} onOpenChange={onOpenChange} />
  }

  if (step.kind === 'sign') {
    const { orders, availability, autoStart } = step
    const accountId = orders[0].cash_account_id
    return (
      <SignPaymentOrdersDialog
        orders={orders}
        signerKnown={signerKnownFor(availability, accountId)}
        signerRemembered={availability.signer_remembered}
        ownerMustSign={ownerMustSignFor(availability, accountId)}
        bankName={availability.accounts.find((account) => account.id === accountId)?.bank_name ?? null}
        autoStart={autoStart}
        what={request.title}
        paymentsLink
        onOpenChange={onOpenChange}
      />
    )
  }

  const reading = step.kind === 'reading'
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent size={reading ? undefined : 'confirm'}>
        <DialogHeader>
          <DialogTitle>{t('title_sign')}</DialogTitle>
          <DialogDescription data-ph-mask="">{request.title}</DialogDescription>
        </DialogHeader>
        {reading ? (
          <div className="flex justify-center py-6" role="status">
            <span className="sr-only">{tCommon('loading')}</span>
            <Skeleton className="size-48" />
          </div>
        ) : (
          <p className="text-[13px]">
            {step.kind === 'elsewhere'
              ? t(`sign_elsewhere_${step.reason}`)
              : `${t('sign_elsewhere_failed')} ${getErrorMessage(step.kind === 'failed' && step.error instanceof PaymentsClientError ? step.error.body : null, { locale })}`}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            {t('close')}
          </Button>
          {!reading && (
            <Button
              onClick={() => {
                close()
                router.push(PAYMENTS_PAGE_PATH)
              }}
            >
              {t('open_payments_page')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
