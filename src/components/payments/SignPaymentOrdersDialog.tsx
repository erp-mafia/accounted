'use client'

import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { BankIdSigningFlow, type SigningFlowStage } from './BankIdSigningFlow'
import { basketPaymentFromOrder, PaymentBasketList } from './PaymentBasketList'
import { LooksPaidLines } from './LooksPaidLines'
import type { PaymentOrder } from './payments-client'
import { SkattekontoDuplicateLines } from './SkattekontoDuplicateLines'
import type { PaymentSigningReturn } from '@/lib/payments/orders/return-url'
import { todayIsoStockholm } from '@/lib/dates/iso'

interface SignPaymentOrdersDialogProps {
  /** Approved orders from one account in one currency, or the orders of the signing to sign again (pendingBatchId). */
  orders: PaymentOrder[]
  signerKnown: boolean
  /** The number on file was typed in this company before (availability.signer_remembered). */
  signerRemembered?: boolean
  /** Payments from the paying account are signed by the company's owner alone (ownerMustSignFor). */
  ownerMustSign?: boolean
  /** The bank the payments leave from, for its mark and the bank-page texts. */
  bankName?: string | null
  /** Back from the bank's own page: reopen at the signing's poll instead of the method choice. */
  resume?: PaymentSigningReturn | null
  /** Signera igen: the signing these orders wait unsigned in, signed again instead of a new one. */
  pendingBatchId?: string | null
  /** Kontrasignera: the signing the bank holds for another signatory, who signs it here. */
  secondSignatureBatchId?: string | null
  /** The person has just approved these payments as they are: BankID starts at once where it can (BankIdSigningFlow). */
  autoStart?: boolean
  /** What is signed, in the words the person approved it by: said under the title, as the QR code may be the first thing shown. */
  what?: string
  /** Opened away from Betalningar: the lines about a payment that may be paid already lead there. */
  paymentsLink?: boolean
  onOpenChange: (open: boolean) => void
  /** Called on close when payments were sent to the bank, or a signing link went out from the dialog. */
  onDone?: () => void
}

/**
 * Signera from the Betalningar page (and Hem's Signera row, which leads
 * there), and where a proposal's payments have just been approved
 * (usePaymentSigning): one BankID for the approved payments, each listed with
 * its account, day, reference and amount before the BankID starts: who signs
 * may not be who approved, or prepared, them. Only for the person who has
 * just approved them does it start at once (autoStart). A payment to the
 * skattekonto names, before it is signed, the other payments of the same
 * amount that may already pay what it pays (possible_duplicates, as the
 * payment dialog names them), also one signed in the same BankID. A salary, a
 * supplier invoice or a tax payment that looks paid already is named with its
 * amount and why (looks_paid).
 */
export function SignPaymentOrdersDialog({
  orders,
  signerKnown,
  signerRemembered = false,
  ownerMustSign = false,
  bankName = null,
  resume = null,
  pendingBatchId = null,
  secondSignatureBatchId = null,
  autoStart = false,
  what,
  paymentsLink = false,
  onOpenChange,
  onDone,
}: SignPaymentOrdersDialogProps) {
  const t = useTranslations('bank_payments')
  const [stage, setStage] = useState<SigningFlowStage>(resume ? 'signing' : 'method')
  // A resumed signing was sent to the bank before the page reloaded: the list reloads on close.
  const sent = useRef(resume !== null)
  // Two of the selection of the same amount name each other: signed together, they are the double payment.
  const named = orders.flatMap((o) => o.possible_duplicates ?? [])
  const duplicates = named.filter((w, i) => named.findIndex((other) => other.payment_order_id === w.payment_order_id) === i)

  function close(nextOpen: boolean) {
    if (!nextOpen && sent.current) onDone?.()
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{stage === 'done' ? t('title_done') : t('title_sign')}</DialogTitle>
          <DialogDescription className={what ? undefined : 'sr-only'} data-ph-mask="">
            {what ?? t('title_sign')}
          </DialogDescription>
        </DialogHeader>
        {stage !== 'done' && (duplicates.length > 0 || orders.some((o) => o.looks_paid)) && (
          <div className="space-y-2">
            <SkattekontoDuplicateLines warnings={duplicates} paymentsLink={paymentsLink} />
            <LooksPaidLines payments={orders} />
          </div>
        )}
        {/* What is about to be signed. Gone once BankID runs: the QR code takes its place. */}
        {stage === 'method' && (
          <PaymentBasketList payments={orders.map((o) => basketPaymentFromOrder(o, todayIsoStockholm()))} className="max-h-80 overflow-y-auto text-[13px]" />
        )}
        <BankIdSigningFlow
          orders={orders.map((o) => ({ id: o.id, payee_name: o.payee_name, amount: Number(o.amount), currency: o.currency }))}
          signerKnown={signerKnown}
          signerRemembered={signerRemembered}
          ownerMustSign={ownerMustSign}
          bankName={bankName}
          resume={resume}
          pendingBatchId={pendingBatchId}
          secondSignatureBatchId={secondSignatureBatchId}
          autoStart={autoStart}
          closeButton={
            <Button variant="outline" onClick={() => close(false)}>
              {t('close')}
            </Button>
          }
          onSentToBank={() => {
            sent.current = true
          }}
          onLinkIssued={() => {
            sent.current = true
          }}
          onStageChange={setStage}
        />
      </DialogContent>
    </Dialog>
  )
}
