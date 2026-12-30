'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import JournalEntryForm, { type FormLine } from '@/components/bookkeeping/JournalEntryForm'
import {
  bookingBreakdown,
  buildOrderBooking,
  orderDialogVoucherSeries,
  resolveBookingWarnings,
  resolvePaymentAccount,
} from '@/lib/webshop-orders/booking-lines'
import { saveRememberedPaymentAccount } from '@/lib/webshop-orders/payment-method-map'
import { derivationFingerprint } from '@/lib/webshop-orders/derivation-fingerprint'
import { orderVatAbroad } from '@/lib/webshop-orders/order-vat-abroad'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { formatCurrency, formatDate } from '@/lib/utils'
import { getCountryName } from '@/lib/vat/country-codes'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'
import type { WebshopOrder, WebshopStoreSettings } from '@/types'
import { formatAmountInput } from '@/lib/money'

interface OrderBookingDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  order: WebshopOrder
  storeSettings: WebshopStoreSettings | null
  onBooked: () => void
  onSettingsSaved: (settings: WebshopStoreSettings) => void
}

/**
 * Books one order/refund row: prefilled lines from the per-store payment-
 * method mapping, fully editable in the shared JournalEntryForm (manual-base
 * doctrine: prefill never auto-books). The "remember" opt-in writes the
 * chosen counter-account back to the store mapping AFTER a successful
 * booking, mirroring the prefill-plus-explicit-override editor pattern.
 *
 * Booking archives the orderunderlag PDF on the verifikat; the dialog says so
 * up front with a preview. Archiving never fails a booking, so when the
 * answer reports underlag_archived false the dialog stays open on a retry
 * instead of closing over a verifikat that silently lacks its underlag.
 */
export default function OrderBookingDialog({
  open,
  onOpenChange,
  order,
  storeSettings,
  onBooked,
  onSettingsSaved,
}: OrderBookingDialogProps) {
  const t = useTranslations('webshop_orders')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { toast } = useToast()
  const resolved = useMemo(
    () => resolvePaymentAccount(order, storeSettings),
    [order, storeSettings],
  )
  // The store's series for the payment method, as the bulk sweep, the day
  // booking and the kontantfaktura take it; undefined keeps the company's.
  const storeSeries = orderDialogVoucherSeries(order, storeSettings)
  const [paymentAccount, setPaymentAccount] = useState(resolved.account)
  const [remember, setRemember] = useState(false)
  // The verifikat of a booking whose orderunderlag could not be archived.
  const [underlagMissingEntryId, setUnderlagMissingEntryId] = useState<string | null>(null)
  const [retryingUnderlag, setRetryingUnderlag] = useState(false)
  const [underlagRetryError, setUnderlagRetryError] = useState<string | null>(null)

  const isRefund = order.row_type === 'refund'
  const fxUnresolved = order.currency.toUpperCase() !== 'SEK' && order.total_sek === null
  const accountValid = ACCOUNT_NUMBER_RE.test(paymentAccount)

  const prefill = useMemo(() => {
    if (fxUnresolved || !accountValid) return null
    try {
      const booking = buildOrderBooking({
        order,
        settings: storeSettings,
        paymentAccount,
      })
      const lines: FormLine[] = booking.lines.map((line) => ({
        account_number: line.account_number,
        debit_amount: line.debit_amount ? formatAmountInput(line.debit_amount, '.') : '',
        credit_amount: line.credit_amount ? formatAmountInput(line.credit_amount, '.') : '',
        line_description: line.line_description ?? '',
        ...(line.currency
          ? {
              currency: line.currency,
              amount_in_currency: line.amount_in_currency,
              exchange_rate: line.exchange_rate,
            }
          : {}),
      }))
      // No split at all (no breakdown from the store, no lines that name
      // the rates): the person chooses the rate, the lines hold the gross.
      return {
        lines,
        gapUnbooked: booking.gap?.booked === null,
        rateUnknown: bookingBreakdown(order).length === 0,
      }
    } catch {
      // no prefill: the person fills the lines; nothing is ever booked from a prefill
      return null
    }
  }, [order, storeSettings, paymentAccount, fxUnresolved, accountValid])
  const initialLines = prefill?.lines ?? null
  // Which order the lines were made from: a store sync may change it while
  // the dialog is open, and the route then refuses them.
  const madeFrom = useMemo(() => ({ order_fingerprint: derivationFingerprint(order) }), [order])

  const methodLabel = order.payment_method_title || order.payment_method || ''

  // Best-effort: the booking itself already succeeded.
  async function persistMapping() {
    const stored = await saveRememberedPaymentAccount(order, paymentAccount)
    if (stored) onSettingsSaved(stored)
  }

  // Once the order is booked, every way out (Stäng, Esc, the X) refreshes
  // the list: the row is no longer bookable.
  function handleOpenChange(next: boolean) {
    if (!next && underlagMissingEntryId) {
      onBooked()
      return
    }
    onOpenChange(next)
  }

  async function retryUnderlag() {
    if (retryingUnderlag) return
    setRetryingUnderlag(true)
    setUnderlagRetryError(null)
    try {
      const res = await fetch(`/api/webshop-orders/${order.id}/underlag`, { method: 'POST' })
      const json: unknown = await res.json().catch(() => null)
      if (!res.ok) {
        setUnderlagRetryError(
          getErrorMessage(json, { context: 'transaction', statusCode: res.status, locale }),
        )
        return
      }
      toast({ title: t('underlag_attached') })
      onBooked()
    } catch {
      setUnderlagRetryError(t('underlag_retry_failed'))
    } finally {
      setRetryingUnderlag(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent size="wide">
        <DialogHeader>
          {/* data-ph-mask: the order number is user data */}
          <DialogTitle data-ph-mask="">
            {isRefund
              ? t('book_refund_title', { number: order.order_number })
              : t('book_title', { number: order.order_number })}
          </DialogTitle>
          <DialogDescription>
            {formatDate(order.paid_date ?? order.order_date)}
            {' · '}
            {formatCurrency(order.total, order.currency)}
            {methodLabel ? ` · ${methodLabel}` : ''}
            {order.customer_country
              ? ` · ${t('country_label', { country: getCountryName(order.customer_country, locale) })}`
              : ''}
          </DialogDescription>
        </DialogHeader>

        {underlagMissingEntryId ? (
          // Booked, but the verifikat lacks its orderunderlag: the retry
          // lives here, where the user just booked.
          <div className="space-y-4">
            <p className="text-sm">{t('underlag_booked')}</p>
            <AttnLine
              action={{
                label: retryingUnderlag ? t('underlag_retrying') : t('retry'),
                onClick: () => void retryUnderlag(),
              }}
            >
              {t('underlag_missing')}
            </AttnLine>
            {underlagRetryError && (
              <p className="text-xs text-destructive" role="alert">
                {underlagRetryError}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              {t('underlag_attach_by_hand')}{' '}
              <Link
                href={`/bookkeeping/${underlagMissingEntryId}`}
                className="underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
              >
                {t('action_open_entry')}
              </Link>
            </p>
            <DialogFooter>
              <Button onClick={() => handleOpenChange(false)}>
                {t('close')}
              </Button>
            </DialogFooter>
          </div>
        ) : fxUnresolved ? (
          <p className="text-sm text-muted-foreground">{t('fx_unresolved')}</p>
        ) : (
          <div className="space-y-4">
            {/* Whether to book it at all comes before how: its own line, so
                the VAT line below is never left out for it, or it for that. */}
            {resolved.notBookedHere && (
              <p className="attn text-xs">
                {t(isRefund ? 'not_booked_here_refund_hint' : 'not_booked_here_hint')}
              </p>
            )}
            {/* One attn line (convention 6), priority order: a VAT compliance
                warning always outranks the invoice-mode convenience hint
                (Swedish review: the hint must never suppress a real
                cross-border VAT advisory). */}
            {(() => {
              // A gap the prefill leaves out first: the lines do not balance.
              if (prefill?.gapUnbooked) {
                return (
                  <p className="attn text-xs">
                    {t(prefill.rateUnknown ? 'warning_vat_rate_unknown' : 'warning_vat_breakdown_gap')}
                  </p>
                )
              }
              const warnings = resolveBookingWarnings(order, storeSettings)
              if (warnings.length > 0) {
                return (
                  <p className="attn text-xs">{t(`warning_${warnings[0]}`, { platform: order.platform })}</p>
                )
              }
              if (resolved.invoiceMode && !isRefund && !orderVatAbroad(order, storeSettings)) {
                return <p className="attn text-xs">{t('invoice_mode_hint')}</p>
              }
              return null
            })()}
            {/* What lands on the verifikat besides the lines: the
                orderunderlag PDF, previewed from the same renderer. */}
            <p className="text-xs text-muted-foreground">
              {t('underlag_note')}{' '}
              <a
                href={`/api/webshop-orders/${order.id}/underlag`}
                target="_blank"
                rel="noopener noreferrer"
                className="underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
              >
                {t('underlag_preview')}
              </a>
            </p>
            <div className="flex flex-wrap items-end gap-4">
              <div className="space-y-1">
                <Label htmlFor="order-payment-account" className="text-xs">
                  {t('payment_account_label')}
                </Label>
                <Input
                  id="order-payment-account"
                  value={paymentAccount}
                  onChange={(e) => setPaymentAccount(e.target.value.trim())}
                  inputMode="numeric"
                  maxLength={4}
                  className="w-28 tabular-nums"
                  aria-invalid={!accountValid}
                  aria-describedby={!accountValid ? 'order-payment-account-error' : undefined}
                />
                {!accountValid && (
                  <p
                    id="order-payment-account-error"
                    className="text-xs text-destructive"
                    role="alert"
                  >
                    {t('invalid_account')}
                  </p>
                )}
              </div>
              {/* Not for a method set to Bokförs inte här: remembering an
                  account would show every order the setting hides. */}
              {order.payment_method && !resolved.notBookedHere && (
                <label className="flex items-center gap-2 pb-2 text-xs text-muted-foreground">
                  <Checkbox
                    checked={remember}
                    onCheckedChange={(v) => setRemember(v === true)}
                  />
                  {t('remember_account', { method: methodLabel })}
                </label>
              )}
            </div>

            {initialLines && (
              <JournalEntryForm
                key={`${order.id}-${paymentAccount}`}
                bare
                initialLines={initialLines}
                initialDate={order.paid_date ?? order.order_date}
                initialVoucherSeries={storeSeries}
                initialDescription={
                  isRefund
                    ? `Återbetalning order ${order.order_number}`
                    : methodLabel
                      ? `Order ${order.order_number} (${methodLabel})`
                      : `Order ${order.order_number}`
                }
                sourceType="webshop_order"
                sourceId={order.id}
                submitUrl={`/api/webshop-orders/${order.id}/book`}
                extraBody={madeFrom}
                onEntryCreated={(entryId, booked) => {
                  if (remember) void persistMapping()
                  if (booked.underlag_archived === false) {
                    setUnderlagMissingEntryId(entryId)
                    return
                  }
                  onBooked()
                }}
              />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
