'use client'

import { useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DialogLoadingSkeleton } from '@/components/ui/dialog-loading-skeleton'
import type { SkattekontoPaymentSourceInput } from './payments-client'
import { useBankPaymentsAvailable } from './use-bank-payments-available'

const PaySkattekontoViaBankDialog = dynamic(() => import('./PaySkattekontoViaBankDialog'), { loading: DialogLoadingSkeleton })

interface PayDeclarationViaBankButtonProps {
  /** The declaration to pay: a momsdeklaration by its period, or the AGI of a month. Null opens a payment of the next charge. */
  source: SkattekontoPaymentSourceInput | null
  /** How the page names the declaration's period, for the dialog's line about what it pays. */
  sourceLabel?: string
  label?: string
  /** Whether bank payments are switched on, where the page has read it (useBankPaymentsAvailable); read here otherwise. */
  available?: boolean
  /** A line beside the button (what is to pay), shown only with it. */
  prompt?: ReactNode
  variant?: 'default' | 'outline'
  size?: 'default' | 'toolbar'
  /** Called when the dialog closes after a payment was made, approved or sent to the bank. */
  onDone?: () => void
}

/**
 * Betala via banken for a payment in to the skattekonto, where a filed
 * declaration shows its amount to pay (the momsdeklaration's step 4, the
 * salary run's tax payment) and on Betalningar. Rendered only where bank
 * payments are switched on for the company (GET /api/payments/availability),
 * like the button on Skattekonto; the dialog does the rest.
 */
export function PayDeclarationViaBankButton({
  source,
  sourceLabel,
  label,
  available: known,
  prompt,
  variant = 'default',
  size = 'default',
  onDone,
}: PayDeclarationViaBankButtonProps) {
  const t = useTranslations('skattekonto_bank_payment')
  const read = useBankPaymentsAvailable(known === undefined)
  const [open, setOpen] = useState(false)

  if (!(known ?? read)) return null
  const button = (
    <Button variant={variant} size={size} onClick={() => setOpen(true)}>
      {label ?? t('pay_via_bank')}
    </Button>
  )
  return (
    <>
      {prompt ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] leading-6 text-muted-foreground">{prompt}</p>
          {button}
        </div>
      ) : (
        button
      )}
      {open && (
        <PaySkattekontoViaBankDialog
          open
          onOpenChange={(next) => {
            if (!next) setOpen(false)
          }}
          onDone={onDone}
          source={source}
          sourceLabel={sourceLabel}
        />
      )}
    </>
  )
}
