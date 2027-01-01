'use client'

import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { getCountryName } from '@/lib/vat/country-codes'
import { WEBSHOP_ORDER_HELD_STATUS } from '@/lib/webshop-orders/booking-status'
import { isBusinessOrder, type OrderVatAbroad } from '@/lib/webshop-orders/order-vat-abroad'
import type { WebshopOrder } from '@/types'

interface OrderVatAbroadDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  order: WebshopOrder
  vatAbroad: OrderVatAbroad
  /** Skapa kontantfaktura was asked for, not Skapa faktura. */
  paidAtIssue: boolean
  /** Opens Granska och bokför for the order. */
  onBook: () => void
  /** Goes on to the invoice for a business buyer; only where one can be made for a business. */
  onBusinessBuyer?: () => void
}

/**
 * What Skapa faktura and Skapa kontantfaktura show for an order with another
 * country's VAT (orderVatAbroad): why it cannot become an invoice, and the
 * way that takes its VAT, Granska och bokför. An unpaid order books once it
 * is paid (WEBSHOP_ORDER_NOT_PAID), so it gets no button, and one the sync
 * holds (paid, but stored as unpaid) is booked by hand.
 */
export default function OrderVatAbroadDialog({
  open,
  onOpenChange,
  order,
  vatAbroad,
  paidAtIssue,
  onBook,
  onBusinessBuyer,
}: OrderVatAbroadDialogProps) {
  const t = useTranslations('webshop_orders')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { country, rates, oss } = vatAbroad
  // A sale to a business is seldom one to report in OSS, so nothing says that it should be.
  const countsInOss = oss && !isBusinessOrder(order)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm">
        <DialogHeader>
          {/* data-ph-mask: the order number is user data */}
          <DialogTitle data-ph-mask="">
            {t(paidAtIssue ? 'cash_invoice_title' : 'invoice_title', { number: order.order_number })}
          </DialogTitle>
          <DialogDescription>
            {rates.length === 0 && country
              ? t('invoice_vat_abroad_country', { country: getCountryName(country, locale) })
              : t('invoice_vat_abroad_rate', {
                  rates: new Intl.ListFormat(locale, { type: 'conjunction' }).format(
                    rates.map((rate) => rate.toLocaleString(locale)),
                  ),
                })}
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm">
          {t(
            !order.is_paid
              ? order.status === WEBSHOP_ORDER_HELD_STATUS
                ? 'invoice_vat_abroad_held'
                : 'invoice_vat_abroad_unpaid'
              : countsInOss
                ? 'invoice_vat_abroad_book_oss'
                : 'invoice_vat_abroad_book',
          )}
        </p>
        {onBusinessBuyer && (
          <Button variant="link" className="justify-self-start" onClick={onBusinessBuyer}>
            {t('invoice_vat_abroad_business')}
          </Button>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t(order.is_paid ? 'cancel' : 'close')}
          </Button>
          {order.is_paid && <Button onClick={onBook}>{t('action_review_and_book')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
