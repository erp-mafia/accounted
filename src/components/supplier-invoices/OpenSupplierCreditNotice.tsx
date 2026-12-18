'use client'

import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { creditSetoffHref } from '@/lib/invoices/supplier-credit-setoff/href'
import type { OpenSupplierCredit } from '@/lib/supplier-invoices/open-credits'
import { formatCurrency } from '@/lib/utils'

/**
 * A payment's preview (the payment file, Betala via banken) when a supplier
 * it pays has a credit still open (lib/supplier-invoices/open-credits.ts):
 * one line saying so, and the way to set it off first. Paying goes on as
 * before; the person decides. The dialog closes on the way to the credit.
 */
export function OpenSupplierCreditNotice({
  credits,
  onLeave,
  disabled = false,
}: {
  credits: readonly OpenSupplierCredit[] | null | undefined
  /** Closes the payment dialog before the credit's page opens. */
  onLeave: () => void
  /** While the payment is being made: the line stays, its way out does not. */
  disabled?: boolean
}) {
  const t = useTranslations('supplier_invoice_detail')
  const router = useRouter()
  const first = credits?.[0]
  if (!first) return null
  const values = {
    supplier: first.supplier_name ?? t('open_credit_supplier_fallback'),
    amount: formatCurrency(first.remaining_amount, first.currency),
    count: credits.length,
  }
  return (
    <AttnLine
      action={
        disabled
          ? undefined
          : {
              label: t('open_credit_action'),
              onClick: () => {
                onLeave()
                router.push(creditSetoffHref(first.supplier_invoice_id))
              },
            }
      }
    >
      {credits.length === 1 ? t('open_credit_notice', values) : t('open_credit_notice_many', values)}
    </AttnLine>
  )
}
