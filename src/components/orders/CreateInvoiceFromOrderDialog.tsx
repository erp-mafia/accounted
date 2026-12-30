'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import CustomerCombobox from '@/components/customers/CustomerCombobox'
import OrderVatAbroadDialog from '@/components/orders/OrderVatAbroadDialog'
import { useCustomers } from '@/lib/reference-data/hooks'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { defaultEntryDate } from '@/lib/webshop-orders/booking-lines'
import { orderVatNumberForCard } from '@/lib/webshop-orders/invoice-buyer-vat'
import { orderVatAbroad } from '@/lib/webshop-orders/order-vat-abroad'
import type { WebshopOrder, WebshopStoreSettings } from '@/types'

interface CreateInvoiceFromOrderDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  order: WebshopOrder
  /** The order's store, whose accounts per country say whether its VAT is Swedish. */
  storeSettings: WebshopStoreSettings | null
  onCreated: () => void
  /** Granska och bokför for the same order: the way for one that cannot become an invoice. */
  onBook: () => void
  /**
   * Skapa kontantfaktura (crm#2322): the draft is dated the day the order was
   * paid and opens with the kontantfaktura confirm, where the account the
   * store books the payment method to is chosen (crm#2323).
   */
  paidAtIssue?: boolean
}

/** The new customer as typed or prefilled in the dialog. */
interface CustomerDraft {
  name: string
  company: string
  email: string
}

/**
 * The Shopify contact lookup: idle until it runs, `withheld` when the store
 * did not share the customer's name, `unavailable` when it could not answer
 * (extension off, store disconnected, Shopify down).
 */
type ContactLookup = 'idle' | 'loading' | 'ready' | 'withheld' | 'unavailable'

/** The Shopify extension's on-demand answer (GET .../orders/:id/customer). */
interface ShopifyContactAnswer {
  name: string | null
  company: string | null
  email: string | null
  withheld: string[]
}

const EMPTY_DRAFT: CustomerDraft = { name: '', company: '', email: '' }
// Light client check; the route validates the address properly.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * A Shopify order row carries no names by design (crm#1032), so the
 * customer is confirmed here instead of taken from the row.
 */
function needsCustomerInput(order: WebshopOrder): boolean {
  return (
    order.platform === 'shopify' &&
    !order.customer_company &&
    !order.customer_name &&
    !order.customer_email
  )
}

/**
 * Order -> DRAFT kundfaktura (confirm up front, convention 10): the dialog
 * states exactly what will happen, the user confirms, and lands in the draft
 * to review before sending. The customer is matched by e-mail or created from
 * the order's billing snapshot server-side; the scraped orgnr is shown here
 * for the user to eyeball since it never auto-lands on legal invoice fields.
 * An EU buyer's VAT number goes on the customer only with the box ticked: the
 * route then fills an empty one, once VIES confirms it.
 *
 * For a Shopify order the billing contact is fetched from the store when the
 * dialog opens (core calls the extension route by URL, never by import; with
 * the extension off the fetch simply fails and the fields start empty). The
 * user confirms or edits it, or picks an existing customer; the contact is
 * only ever stored on the customer the invoice is created for.
 *
 * An order with another country's VAT cannot become an invoice
 * (orderVatAbroad, which the route refuses on too): the dialog says so and
 * opens Granska och bokför instead, before any customer is asked for. An
 * order without a company does not say that the buyer is no business, which
 * must get an invoice: the person can say so there, and then has to name the
 * company.
 */
export default function CreateInvoiceFromOrderDialog({
  open,
  onOpenChange,
  order,
  storeSettings,
  onCreated,
  onBook,
  paidAtIssue = false,
}: CreateInvoiceFromOrderDialogProps) {
  const t = useTranslations('webshop_orders')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const { toast } = useToast()
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)

  const [businessBuyer, setBusinessBuyer] = useState(false)
  const foreignVat = orderVatAbroad(order, storeSettings)
  // Whether the same order can be invoiced to a business: the rule says, asked with a company on it.
  const mayBeBusiness = foreignVat !== null && !orderVatAbroad({ ...order, customer_company: 'AB' }, storeSettings)
  const vatAbroad = mayBeBusiness && businessBuyer ? null : foreignVat
  // No customer is asked for, or fetched from the store, without an invoice.
  const fetchCustomer = !vatAbroad && needsCustomerInput(order)
  const confirmCustomer = fetchCustomer || (!vatAbroad && businessBuyer)
  // '' = a new customer from the fields below.
  const [customerId, setCustomerId] = useState('')
  const [draft, setDraft] = useState<CustomerDraft>(EMPTY_DRAFT)
  const [lookup, setLookup] = useState<ContactLookup>('idle')
  // Bumped by the retry action after a failed lookup: fetches again without
  // clearing what the user typed meanwhile.
  const [lookupAttempt, setLookupAttempt] = useState(0)

  useEffect(() => {
    if (!open || !confirmCustomer) return
    setCustomerId('')
    setDraft({ name: order.customer_name ?? '', company: order.customer_company ?? '', email: order.customer_email ?? '' })
  }, [open, confirmCustomer, order.id, order.customer_name, order.customer_company, order.customer_email])

  useEffect(() => {
    if (!open || !fetchCustomer) return
    let cancelled = false
    setLookup('loading')
    fetch(`/api/extensions/ext/shopify/orders/${order.id}/customer`)
      .then(async (res) => (res.ok ? ((await res.json()) as ShopifyContactAnswer) : null))
      .then((answer) => {
        if (cancelled) return
        if (!answer) {
          setLookup('unavailable')
          return
        }
        // On a retry, a field the store leaves empty keeps what the user typed.
        setDraft((typed) => ({
          name: answer.name ?? typed.name,
          company: answer.company ?? typed.company,
          email: answer.email ?? typed.email,
        }))
        setLookup(answer.withheld.includes('name') && !answer.name && !answer.company ? 'withheld' : 'ready')
      })
      .catch(() => {
        if (!cancelled) setLookup('unavailable')
      })
    return () => {
      cancelled = true
    }
  }, [open, fetchCustomer, order.id, lookupAttempt])

  const vatNumberForCard = orderVatNumberForCard(order)
  const [fillVatNumber, setFillVatNumber] = useState(true)
  useEffect(() => {
    if (open) setFillVatNumber(true)
  }, [open, order.id])

  const customerLabel =
    order.customer_company || order.customer_name || t('invoice_no_customer')

  const newCustomer = confirmCustomer && customerId === ''
  const draftMissingName = newCustomer && !draft.company.trim() && (businessBuyer || !draft.name.trim())
  const draftEmailInvalid = newCustomer && draft.email.trim() !== '' && !EMAIL_RE.test(draft.email.trim())
  const blocked = (newCustomer && lookup === 'loading') || draftMissingName || draftEmailInvalid

  function requestBody(): Record<string, unknown> {
    const kind = {
      ...(paidAtIssue ? { paid_at_issue: true } : {}),
      ...(vatNumberForCard ? { fill_customer_vat_number: fillVatNumber } : {}),
    }
    if (!confirmCustomer) return kind
    if (customerId) return { ...kind, customer_id: customerId }
    return {
      ...kind,
      customer: {
        name: draft.name.trim() || null,
        company: draft.company.trim() || null,
        email: draft.email.trim() || null,
      },
    }
  }
  // The kontantfaktura's date, the day Bokför books the same order.
  const paidDay = formatDate(defaultEntryDate(order))

  async function handleCreate() {
    setFailure(null)
    setSubmitting(true)
    try {
      const res = await fetch(`/api/webshop-orders/${order.id}/create-invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody()),
      })
      const json = (await res.json()) as { invoice_id?: string; customer_vat_number_filled?: boolean; customer_has_vat_number?: boolean }
      if (!res.ok || !json.invoice_id) {
        setFailure(`${t('invoice_create_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale })}`)
        return
      }
      onCreated()
      // What became of the ticked box; a card that had a number, or got it when created, needs no word.
      const vatNumberNote = !vatNumberForCard || !fillVatNumber
        ? undefined
        : json.customer_vat_number_filled
          ? t('invoice_vat_number_filled', { vatNumber: vatNumberForCard })
          : json.customer_has_vat_number === false
            ? t('invoice_vat_number_not_filled')
            : undefined
      if (paidAtIssue) {
        if (vatNumberNote) toast({ title: vatNumberNote })
        // The draft with the kontantfaktura confirm open: nothing is issued
        // or booked until the user confirms there.
        router.push(`/invoices/${json.invoice_id}/edit?intent=issue_paid`)
        return
      }
      toast({ title: t('invoice_created'), description: vatNumberNote })
      router.push(`/invoices/${json.invoice_id}`)
    } catch {
      setFailure(t('invoice_create_failed'))
    } finally {
      setSubmitting(false)
    }
  }

  if (vatAbroad) {
    return (
      <OrderVatAbroadDialog
        open={open}
        onOpenChange={onOpenChange}
        order={order}
        vatAbroad={vatAbroad}
        paidAtIssue={paidAtIssue}
        onBook={onBook}
        onBusinessBuyer={mayBeBusiness ? () => setBusinessBuyer(true) : undefined}
      />
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="form">
        <DialogHeader>
          {/* data-ph-mask: order number and customer name are user data */}
          <DialogTitle data-ph-mask="">
            {t(paidAtIssue ? 'cash_invoice_title' : 'invoice_title', { number: order.order_number })}
          </DialogTitle>
          <DialogDescription data-ph-mask="">
            {paidAtIssue
              ? confirmCustomer
                ? t('cash_invoice_description_confirm', { date: paidDay })
                : t('cash_invoice_description', { customer: customerLabel, date: paidDay })
              : confirmCustomer
                ? t('invoice_description_confirm')
                : t('invoice_description', { customer: customerLabel })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-sm">
          {confirmCustomer ? (
            <OrderInvoiceCustomerFields
              customerId={customerId}
              onCustomerIdChange={setCustomerId}
              draft={draft}
              onDraftChange={setDraft}
              lookup={lookup}
              onRetryLookup={() => setLookupAttempt((n) => n + 1)}
              missingName={draftMissingName}
              companyOnly={businessBuyer}
              invalidEmail={draftEmailInvalid}
            />
          ) : (
            <div className="space-y-1">
              <div>{customerLabel}</div>
              {order.customer_email && (
                <div className="text-muted-foreground">{order.customer_email}</div>
              )}
              {order.customer_orgnr && (
                <div className="text-muted-foreground">
                  {t('invoice_orgnr_hint', { orgnr: order.customer_orgnr })}
                </div>
              )}
              {order.customer_vat_number && (
                <div className="text-muted-foreground">
                  {t('invoice_vat_number_hint', { vatNumber: order.customer_vat_number })}
                </div>
              )}
              {vatNumberForCard && (
                <label className="flex cursor-pointer items-start gap-2 pt-2">
                  <Checkbox checked={fillVatNumber} onCheckedChange={(checked) => setFillVatNumber(checked === true)} className="mt-0.5" />
                  <span>{t('invoice_vat_number_fill')}</span>
                </label>
              )}
            </div>
          )}

          {order.line_items.length > 0 && (
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={VTH_CLASS}>{t('invoice_col_item')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('invoice_col_amount')}</th>
                </tr>
              </thead>
              <tbody>
                {order.line_items.map((item, index) => (
                  <tr key={index}>
                    <td className={VTD_CLASS}>
                      {item.quantity} × {item.name}
                    </td>
                    <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>
                      {formatRowAmount(item.total + item.total_tax, order.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <div className="flex justify-between text-[13px]">
            <span className="text-muted-foreground">{t('invoice_total')}</span>
            <span className="tabular-nums">{formatCurrency(order.total, order.currency)}</span>
          </div>
        </div>

        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
            {t('cancel')}
          </Button>
          <Button loading={submitting} onClick={handleCreate} disabled={submitting || blocked}>
            {submitting ? t('invoice_creating') : t(paidAtIssue ? 'cash_invoice_confirm' : 'invoice_confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface OrderInvoiceCustomerFieldsProps {
  customerId: string
  onCustomerIdChange: (id: string) => void
  draft: CustomerDraft
  onDraftChange: (draft: CustomerDraft) => void
  lookup: ContactLookup
  onRetryLookup: () => void
  missingName: boolean
  /** The buyer was said to be a business: the company is what is missing. */
  companyOnly: boolean
  invalidEmail: boolean
}

/**
 * Pick an existing customer, or confirm the new one prefilled from the
 * store. Its own component so only these orders load the customer register.
 */
function OrderInvoiceCustomerFields({
  customerId,
  onCustomerIdChange,
  draft,
  onDraftChange,
  lookup,
  onRetryLookup,
  missingName,
  companyOnly,
  invalidEmail,
}: OrderInvoiceCustomerFieldsProps) {
  const t = useTranslations('webshop_orders')
  const tc = useTranslations('common')
  const { customers, isLoading } = useCustomers()
  const fetching = lookup === 'loading'
  // The withheld and unavailable lines already ask for the customer; no
  // second hint then, but they do not say that the company is needed.
  const showRequired = missingName && !fetching && (companyOnly || (lookup !== 'withheld' && lookup !== 'unavailable'))
  const set = (field: keyof CustomerDraft) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onDraftChange({ ...draft, [field]: e.target.value })

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label htmlFor="order-invoice-customer" className="text-xs">
          {t('invoice_customer_label')}
        </Label>
        <CustomerCombobox
          id="order-invoice-customer"
          value={customerId}
          customers={customers}
          onChange={onCustomerIdChange}
          loading={isLoading}
          placeholder={t('invoice_customer_search')}
          noneLabel={t('invoice_customer_new')}
        />
      </div>

      {customerId === '' && (
        <div className="space-y-3">
          {fetching && (
            <p className="text-xs text-muted-foreground">{t('invoice_customer_fetching')}</p>
          )}
          {lookup === 'withheld' && <AttnLine>{t('invoice_customer_withheld')}</AttnLine>}
          {lookup === 'unavailable' && (
            <AttnLine action={{ label: tc('retry'), onClick: onRetryLookup }}>
              {t('invoice_customer_unavailable')}
            </AttnLine>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="min-w-0 space-y-1">
              <Label htmlFor="order-invoice-customer-name" className="text-xs">
                {t('invoice_customer_name')}
              </Label>
              <Input
                id="order-invoice-customer-name"
                data-ph-mask=""
                autoComplete="off"
                value={draft.name}
                onChange={set('name')}
                disabled={fetching}
                aria-describedby={showRequired ? 'order-invoice-customer-name-hint' : undefined}
              />
            </div>
            <div className="min-w-0 space-y-1">
              <Label htmlFor="order-invoice-customer-company" className="text-xs">
                {t(companyOnly ? 'invoice_customer_company_needed' : 'invoice_customer_company')}
              </Label>
              <Input
                id="order-invoice-customer-company"
                data-ph-mask=""
                autoComplete="off"
                value={draft.company}
                onChange={set('company')}
                disabled={fetching}
              />
            </div>
          </div>
          {showRequired && (
            <p id="order-invoice-customer-name-hint" className="text-xs text-muted-foreground">
              {t(companyOnly ? 'invoice_customer_company_required' : 'invoice_customer_required')}
            </p>
          )}
          <div className="space-y-1">
            <Label htmlFor="order-invoice-customer-email" className="text-xs">
              {t('invoice_customer_email')}
            </Label>
            <Input
              id="order-invoice-customer-email"
              type="email"
              data-ph-mask=""
              autoComplete="off"
              value={draft.email}
              onChange={set('email')}
              disabled={fetching}
              aria-invalid={invalidEmail}
              aria-describedby={invalidEmail ? 'order-invoice-customer-email-error' : undefined}
            />
            {invalidEmail && (
              <p id="order-invoice-customer-email-error" className="text-xs text-destructive" role="alert">
                {t('invoice_customer_email_invalid')}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
