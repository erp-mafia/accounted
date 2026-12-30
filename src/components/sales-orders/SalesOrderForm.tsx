'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import { InvoiceDesignField } from '@/components/invoices/InvoiceDesignField'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { HashtagIcon, PlusIcon, TrashIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { DialogFailure } from '@/components/ui/dialog'
import { RowFailure } from '@/components/ui/row-failure'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { DetailSection } from '@/components/ui/detail-section'
import { TH_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import ArticleCombobox from '@/components/invoices/ArticleCombobox'
import {
  articleLineRate,
  lineArticleFacts,
  resolveLineVatRates,
  planVatPlanSnap,
  FALLBACK_VAT_RATE,
} from '@/components/invoices/line-vat-rates'
import { useArticles, useCompanySettings, useCustomers } from '@/lib/reference-data/hooks'
import CustomerCombobox from '@/components/customers/CustomerCombobox'
import { GoodsDestinationField } from '@/components/invoices/GoodsDestinationField'
import type { GoodsDestinationChoice } from '@/lib/invoices/copy-invoice'
import { salesOrderVat, sellsGoodsAbroad } from '@/lib/sales-orders/vat-statement'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { hasDimensionValues } from '@/lib/invoices/editor-payload'
import { sortArticles } from '@/lib/articles/sort'
import { articleLineName, documentLanguageOf, planArticleNameSwap } from '@/lib/articles/line-name'
import { articleLinePrice, articlePriceOnCurrencyChange, savedPriceOrigin, type LinePriceOrigin } from '@/lib/articles/line-price'
import { ArticlePriceNote } from '@/components/articles/ArticlePriceNote'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import UnitPicker from '@/components/invoices/UnitPicker'
import { roundOre, parseDecimalInput } from '@/lib/money'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatCurrency, formatRowAmount } from '@/lib/utils'
import { formatQty } from '@/components/sales-orders/labels'
import { CURRENCIES, type Article, type SalesOrder, type SalesOrderItem, type SalesOrderItemInput } from '@/types'
import { todayIsoStockholm } from '@/lib/dates/iso'

// The invoice editor's currency set (CurrencySchema in lib/api/schemas.ts).

// Dense-row cell controls: same vocabulary as the invoice editor's line grid
// (rounded-sm leaves inside the table surface, hairline-free until focus).
const CELL_INPUT_CLASS =
  'h-8 rounded-sm border border-transparent bg-transparent px-2 py-1 text-[13px] transition-colors duration-150 hover:bg-secondary/60 focus-visible:bg-background focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring placeholder:text-muted-foreground/60'
const CELL_SELECT_TRIGGER_CLASS =
  'h-8 w-auto gap-1 rounded-sm border-transparent bg-transparent px-2 py-1 text-[13px] shadow-none hover:bg-secondary/60 tabular-nums'

interface LineState {
  key: string
  id?: string
  line_type: 'product' | 'text'
  description: string
  // Numeric fields are held as strings so the inputs stay controlled while
  // the user types ("1." or "" are valid intermediate states).
  quantity: string
  unit: string
  unit_price: string
  // Where that price comes from: decides what a change of currency does to it.
  price_origin?: LinePriceOrigin
  // An article or a change of currency left the line without a price: one is
  // asked for, also when no article is on it any more.
  price_owed?: boolean
  discount_percent: string
  vat_rate: number
  article_id: string | null
  revenue_account: string | null
  // Per-line dims override ({sie_dim_no: code}); a defined bag (possibly
  // empty) means the row's panel is open. Converting the order to an invoice
  // copies it onto the invoice item, merged over the order default.
  dimensions?: Record<string, string>
  // Edit mode: what has already been invoiced on this line (read-only hint).
  invoiced_qty?: number
}

// Compact display of a dimensions bag, e.g. "KS01 · P001" (dim-number order).
function compactDims(dims: Record<string, string>): string {
  return Object.entries(dims)
    .filter(([, v]) => v)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, v]) => v)
    .join(' · ')
}

interface SalesOrderFormProps {
  mode: 'create' | 'edit'
  initial?: SalesOrder
  /**
   * Set by a page that carries Avbryt and the primary in its top bar: the
   * form takes this id and renders no button row of its own; the page's
   * button submits it through the `form` attribute.
   */
  formId?: string
  /** Tells the host while a submit is running, for its button's loading state. */
  onSubmittingChange?: (submitting: boolean) => void
  /**
   * Tells the host why the last submit was refused (null when the next one
   * starts), so a top bar that carries the primary says it under itself.
   * Without formId the form says it beside its own primary.
   */
  onFailureChange?: (failure: string | null) => void
}

let keyCounter = 0
function nextKey(): string {
  keyCounter += 1
  return `line-${keyCounter}`
}

function parseNumber(value: string): number {
  return parseDecimalInput(value) ?? 0
}

function lineFromItem(item: SalesOrderItem, currency: string): LineState {
  return {
    key: nextKey(),
    id: item.id,
    line_type: item.line_type ?? 'product',
    description: item.description,
    quantity: String(item.quantity),
    unit: item.unit,
    unit_price: String(item.unit_price),
    price_origin: savedPriceOrigin(item, currency),
    discount_percent: item.discount_percent > 0 ? String(item.discount_percent) : '',
    vat_rate: item.vat_rate,
    article_id: item.article_id,
    revenue_account: item.revenue_account,
    // Carried whether or not the pickers show: the save replaces every line,
    // so a line sent without its bag would lose it.
    dimensions: hasDimensionValues(item.dimensions) ? { ...item.dimensions } : undefined,
    invoiced_qty: item.invoiced_qty,
  }
}

function blankProductLine(vatRate: number): LineState {
  return {
    key: nextKey(),
    line_type: 'product',
    description: '',
    quantity: '1',
    unit: 'st',
    unit_price: '',
    discount_percent: '',
    vat_rate: vatRate,
    article_id: null,
    revenue_account: null,
  }
}

function blankTextLine(): LineState {
  return {
    key: nextKey(),
    line_type: 'text',
    description: '',
    quantity: '0',
    unit: '',
    unit_price: '0',
    discount_percent: '',
    vat_rate: 0,
    article_id: null,
    revenue_account: null,
  }
}

/**
 * Create/edit form for a kundorder. A lighter sibling of the invoice editor:
 * same customer picker, same article prefill and per-line VAT plan, same
 * line math (computeLineNet), minus everything invoice-only (ROT/RUT,
 * periodisering, payment links). POST on create, PATCH on edit; existing
 * line ids ride along on edit so delivered/invoiced history survives.
 */
export default function SalesOrderForm({ mode, initial, formId, onSubmittingChange, onFailureChange }: SalesOrderFormProps) {
  const t = useTranslations('sales_order_form')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale
  const router = useRouter()
  const { toast } = useToast()

  const { customers, isLoading: customersLoading } = useCustomers({ keepId: initial?.customer_id })
  const { articles: articleRows, isLoading: articlesLoading } = useArticles()
  const articles = useMemo(
    () => sortArticles(articleRows.filter((a) => a.active !== false)),
    [articleRows],
  )

  const [customerId, setCustomerId] = useState<string>(initial?.customer_id ?? '')
  const [orderDate, setOrderDate] = useState<string>(initial?.order_date ?? todayIsoStockholm())
  const [requestedDeliveryDate, setRequestedDeliveryDate] = useState<string>(
    initial?.requested_delivery_date ?? '',
  )
  const [currency, setCurrency] = useState<string>(initial?.currency ?? 'SEK')
  // A saved order's currency is chosen; a new one's is until then only the default.
  const [currencyChosen, setCurrencyChosen] = useState(mode === 'edit')
  const [yourReference, setYourReference] = useState<string>(initial?.your_reference ?? '')
  const [ourReference, setOurReference] = useState<string>(initial?.our_reference ?? '')
  const [designId, setDesignId] = useState<string | null>(initial?.invoice_design_id ?? null)
  // The order's own Märkning. Left empty, each invoice from the order takes
  // the customer card's when it is created.
  const [invoiceMarking, setInvoiceMarking] = useState<string>(initial?.invoice_marking ?? '')
  const [notes, setNotes] = useState<string>(initial?.notes ?? '')
  const [lines, setLines] = useState<LineState[]>(() => {
    const items = [...(initial?.items ?? [])].sort((a, b) => a.sort_order - b.sort_order)
    return items.length > 0 ? items.map((item) => lineFromItem(item, currency)) : [blankProductLine(FALLBACK_VAT_RATE)]
  })
  const [errors, setErrors] = useState<{ customer?: string; goodsDestination?: string; lines?: string }>({})
  // An order for goods sold abroad: where they go for the customer picked now.
  const [goodsDestination, setGoodsDestination] = useState<GoodsDestinationChoice | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  // A refused save is said where its primary is: the host's top bar (formId), or beside this form's own.
  const [failure, setFailure] = useState<string | null>(null)
  const sayFailure = (next: string | null) => {
    setFailure(next)
    onFailureChange?.(next)
  }
  useEffect(() => {
    onSubmittingChange?.(isSubmitting)
  }, [isSubmitting, onSubmittingChange])
  // Dimension tagging (kostnadsställe/projekt): the pickers render only when
  // company_settings.dimensions_enabled; stored bags round-trip either way.
  // defaultDims is the order's default_dimensions, copied onto the invoice.
  const { settings: companySettings } = useCompanySettings()
  const dimensionsEnabled = companySettings?.dimensions_enabled === true
  const [defaultDims, setDefaultDims] = useState<Record<string, string>>(
    () => ({ ...(initial?.default_dimensions ?? {}) }),
  )

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === customerId) ?? null,
    [customers, customerId],
  )
  // The lawful VAT set for the picked customer (0% first for a foreign
  // business), or the set of what the order states about its own VAT; before
  // a customer is picked, the domestic set.
  const orderVat = orderVatFor(customerId, goodsDestination)
  const vatPlan = resolveLineVatRates(selectedCustomer, orderVat.kind === 'stated' ? orderVat.pair : null)
  const vatOptions = vatPlan.options.length > 0
    ? vatPlan.options
    : resolveLineVatRates({ customer_type: 'swedish_business', vat_number_validated: false }).options

  function orderVatFor(forCustomerId: string, choice: GoodsDestinationChoice | null) {
    return initial ? salesOrderVat(initial, forCustomerId, choice) : ({ kind: 'customer' } as const)
  }

  function updateLine(key: string, patch: Partial<LineState>) {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  }

  function removeLine(key: string) {
    setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.key !== key) : prev))
  }

  // Closing a line's panel clears its bag so the line inherits the default.
  function toggleLineDimensions(key: string) {
    setLines((prev) =>
      prev.map((l) => (l.key === key ? { ...l, dimensions: l.dimensions ? undefined : {} } : l)),
    )
  }

  function updateLineDimension(key: string, dimNo: string, code: string | null) {
    setLines((prev) =>
      prev.map((l) => {
        if (l.key !== key) return l
        const dims = { ...(l.dimensions ?? {}) }
        const trimmed = code?.trim()
        if (trimmed) dims[dimNo] = trimmed
        else delete dims[dimNo]
        return { ...l, dimensions: dims }
      }),
    )
  }

  function setDefaultDimension(dimNo: string, code: string | null) {
    setDefaultDims((prev) => {
      const next = { ...prev }
      const trimmed = code?.trim()
      if (trimmed) next[dimNo] = trimmed
      else delete next[dimNo]
      return next
    })
  }

  const defaultDimsSummary = compactDims(defaultDims)

  function applyArticle(key: string, value: string) {
    const line = lines.find((l) => l.key === key)
    if (value === 'none') {
      const price_owed = line?.price_owed || (line?.article_id != null && !line.unit_price.trim())
      updateLine(key, { article_id: null, revenue_account: null, price_owed })
      return
    }
    const article = articles.find((a) => a.id === value) as Article | undefined
    if (!article) return
    const rateAllowed = vatOptions.some((o) => o.rate === article.vat_rate)
    // To a customer whose services are supplied abroad (ML 6 kap. 58-59 §§),
    // the invoice editor's per-line rule: a goods article takes its own rate,
    // a service article 0 % (articleLineRate). The order lines become the
    // invoice's lines as they stand.
    const vatRate = vatPlan.servicesAbroad
      ? articleLineRate(selectedCustomer, null, { article_type: article.type ?? null, vat_rate: article.vat_rate })
      : rateAllowed ? article.vat_rate : vatPlan.defaultRate
    const articlePrice = articleLinePrice(article, {
      price: parseNumber(line?.unit_price ?? ''),
      currency,
      currencyChosen,
      otherLines: lines
        .filter((l) => l.key !== key)
        .map((l) => ({ unit_price: parseNumber(l.unit_price) })),
    })
    if (articlePrice.kind === 'price') changeCurrency(articlePrice.currency)
    updateLine(key, {
      article_id: article.id,
      // The order lines become the invoice lines: the English benämning for
      // an English-language customer, like the invoice editor (crm#1084).
      description: articleLineName(article, documentLanguageOf(selectedCustomer)),
      unit: article.unit,
      ...(articlePrice.kind === 'keep'
        ? {}
        : { unit_price: articlePrice.kind === 'price' ? String(articlePrice.price) : '', price_origin: undefined }),
      vat_rate: vatRate,
      revenue_account: article.revenue_account,
    })
  }

  // Every change of the currency, a person's or an article's: the article
  // prices on all lines go by it.
  function changeCurrency(next: string) {
    setLines((prev) =>
      prev.map((l) => {
        const price = articlePriceOnCurrencyChange(articles.find((a) => a.id === l.article_id), {
          price: parseDecimalInput(l.unit_price),
          from: currency,
          to: next,
          origin: l.price_origin,
        })
        if (price === null) return l
        const emptied = Number.isNaN(price)
        return {
          ...l,
          unit_price: emptied ? '' : String(price),
          price_origin: { ...l.price_origin, typed: false },
          price_owed: l.price_owed || emptied,
        }
      }),
    )
    setCurrency(next)
  }

  function handleCurrencyChange(next: string) {
    changeCurrency(next)
    setCurrencyChosen(true)
  }

  function handleCustomerChange(nextId: string) {
    setCustomerId(nextId)
    const nextCustomer = customers.find((c) => c.id === nextId) ?? null
    // Article lines whose text is still the article's name follow the new
    // customer's language (same rule as the invoice editor).
    const nameSwaps = planArticleNameSwap({
      items: lines,
      articles,
      from: documentLanguageOf(selectedCustomer),
      to: documentLanguageOf(nextCustomer),
    })
    if (nameSwaps.length > 0) {
      const byIndex = new Map(nameSwaps.map((swap) => [swap.index, swap.description]))
      setLines((prev) => prev.map((l, i) => (byIndex.has(i) ? { ...l, description: byIndex.get(i) as string } : l)))
    }
    moveLinesToPlan(nextCustomer, orderVatFor(nextId, goodsDestination))
  }

  // Answered for the picked customer: the lines move to the answer's rates
  // like on a customer switch.
  function handleGoodsDestinationAnswer(deliveryCountry: string | null) {
    const choice: GoodsDestinationChoice = { customer_id: customerId, delivery_country: deliveryCountry }
    setGoodsDestination(choice)
    setErrors((prev) => ({ ...prev, goodsDestination: undefined }))
    moveLinesToPlan(selectedCustomer, orderVatFor(customerId, choice))
  }

  function moveLinesToPlan(customer: typeof selectedCustomer, vat: ReturnType<typeof orderVatFor>) {
    const nextPlan = resolveLineVatRates(customer, vat.kind === 'stated' ? vat.pair : null)
    // Only lines still on the previous default follow the customer switch;
    // an explicitly chosen rate is left alone (same rule as the invoice
    // editor, planVatPlanSnap), and each line is judged on the default for
    // its kind: to a customer whose services are supplied
    // abroad, a goods article's line has the domestic default. An article
    // the list does not hold counts as goods (lineArticleType).
    setLines((prev) => {
      const snaps = planVatPlanSnap({
        items: prev.map((l) => ({
          vat_rate: l.vat_rate,
          line_type: l.line_type,
          ...lineArticleFacts(l.article_id, articles),
        })),
        previousDefaultRate: vatPlan.defaultRate,
        previous: vatPlan,
        next: nextPlan,
      })
      if (snaps.length === 0) return prev
      const byIndex = new Map(snaps.map((snap) => [snap.index, snap.rate]))
      return prev.map((l, i) => (byIndex.has(i) ? { ...l, vat_rate: byIndex.get(i) as number } : l))
    })
  }

  // Client-side totals, same öre-exact formulas as the server.
  const totals = useMemo(() => {
    let subtotal = 0
    let vat = 0
    for (const l of lines) {
      if (l.line_type === 'text') continue
      const net = computeLineNet(
        parseNumber(l.quantity),
        parseNumber(l.unit_price),
        l.discount_percent ? parseNumber(l.discount_percent) : null,
      )
      subtotal = roundOre(subtotal + net)
      vat = roundOre(vat + computeLineVat(net, l.vat_rate))
    }
    return { subtotal, vat, total: roundOre(subtotal + vat) }
  }, [lines])

  function lineNet(l: LineState): number {
    if (l.line_type === 'text') return 0
    return computeLineNet(
      parseNumber(l.quantity),
      parseNumber(l.unit_price),
      l.discount_percent ? parseNumber(l.discount_percent) : null,
    )
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const nextErrors: typeof errors = {}
    if (!customerId) nextErrors.customer = t('validation_customer_required')
    else if (orderVat.kind === 'choose') nextErrors.goodsDestination = t('validation_goods_destination_required')
    const productLines = lines.filter((l) => l.line_type === 'product')
    if (productLines.length === 0 || productLines.some((l) => !l.description.trim())) {
      nextErrors.lines = t('validation_lines_required')
    } else if (productLines.some((l) => (l.article_id || l.price_owed) && !l.unit_price.trim())) {
      // An empty price is saved as 0, and an article's is left empty when it
      // is in another currency: saved so, it would be sold for nothing.
      nextErrors.lines = t('validation_article_price_required')
    }
    setErrors(nextErrors)
    if (nextErrors.customer || nextErrors.goodsDestination || nextErrors.lines) return

    const items: SalesOrderItemInput[] = lines.map((l) => ({
      ...(l.id ? { id: l.id } : {}),
      line_type: l.line_type,
      description: l.description,
      quantity: l.line_type === 'text' ? 0 : parseNumber(l.quantity),
      unit: l.line_type === 'text' ? '' : l.unit,
      unit_price: l.line_type === 'text' ? 0 : parseNumber(l.unit_price),
      discount_percent:
        l.line_type === 'text' || !l.discount_percent ? null : parseNumber(l.discount_percent),
      vat_rate: l.line_type === 'text' ? 0 : l.vat_rate,
      article_id: l.article_id,
      revenue_account: l.revenue_account,
      // Every save replaces each line's stored bag: an absent one clears it.
      ...(l.line_type === 'product' && hasDimensionValues(l.dimensions)
        ? { dimensions: l.dimensions }
        : {}),
    }))

    const body = {
      customer_id: customerId,
      ...(goodsDestination?.customer_id === customerId
        ? { delivery_country: goodsDestination.delivery_country }
        : {}),
      order_date: orderDate,
      requested_delivery_date: requestedDeliveryDate || null,
      // Replaces the stored bag; starts from it, so an untouched save is a no-op.
      default_dimensions: defaultDims,
      currency,
      your_reference: yourReference.trim() || null,
      our_reference: ourReference.trim() || null,
      invoice_marking: invoiceMarking.trim() || null,
      invoice_design_id: designId,
      notes: notes.trim() || null,
      items,
    }

    setIsSubmitting(true)
    sayFailure(null)
    const failedTitle = mode === 'edit' ? t('update_failed_title') : t('create_failed_title')
    try {
      const url = mode === 'edit' && initial ? `/api/sales-orders/${initial.id}` : '/api/sales-orders'
      const response = await fetch(url, {
        method: mode === 'edit' ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await response.json().catch(() => null)
      if (!response.ok) {
        sayFailure(`${failedTitle}: ${getErrorMessage(json, { locale: errorLocale, statusCode: response.status })}`)
        return
      }
      const order = json?.data as SalesOrder
      toast({
        title:
          mode === 'edit'
            ? t('updated_title')
            : t('created_title', { number: order.order_number ?? '' }),
      })
      router.push(`/sales-orders/${order.id}`)
    } catch (err) {
      sayFailure(`${failedTitle}: ${getErrorMessage(err, { locale: errorLocale })}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <form id={formId} onSubmit={handleSubmit} className="space-y-8" noValidate>
      <DetailSection kicker={t('section_customer')} className="max-w-[760px]">
        <div className="max-w-md">
          <CustomerCombobox
            value={customerId}
            customers={customers}
            keepId={initial?.customer_id}
            onChange={handleCustomerChange}
            aria-required
            aria-invalid={errors.customer ? true : undefined}
            loading={customersLoading}
            loadingLabel={t('loading_customers')}
            emptyLabel={t('no_customers_yet')}
          />
          <RowFailure className="mt-2">{errors.customer}</RowFailure>
          {initial && customerId && orderVat.kind !== 'customer_bound' && sellsGoodsAbroad(initial) && (
            <div className="mt-4 space-y-2">
              <GoodsDestinationField
                id="so-goods-destination"
                carried={orderVat}
                onAnswer={handleGoodsDestinationAnswer}
                // The lines follow the answer by the customer's card, so it waits for the list.
                disabled={!selectedCustomer || customersLoading}
              />
              <RowFailure>{errors.goodsDestination}</RowFailure>
            </div>
          )}
        </div>
      </DetailSection>

      <DetailSection kicker={t('section_details')} className="max-w-[760px]">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="so-order-date">{t('order_date_label')}</Label>
            <Input
              id="so-order-date"
              type="date"
              value={orderDate}
              onChange={(e) => setOrderDate(e.target.value)}
              className="tabular-nums"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="so-delivery-date" optional>{t('requested_delivery_date_label')}</Label>
            <Input
              id="so-delivery-date"
              type="date"
              value={requestedDeliveryDate}
              onChange={(e) => setRequestedDeliveryDate(e.target.value)}
              className="tabular-nums"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="so-currency">{t('currency_label')}</Label>
            <Select
              value={currency}
              onValueChange={handleCurrencyChange}
            >
              <SelectTrigger id="so-currency">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CURRENCIES.map((code) => (
                  <SelectItem key={code} value={code}>
                    {code}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="so-your-ref" optional>{t('your_reference_label')}</Label>
            <Input
              id="so-your-ref"
              value={yourReference}
              onChange={(e) => setYourReference(e.target.value)}
              maxLength={200}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="so-our-ref" optional>{t('our_reference_label')}</Label>
            <Input
              id="so-our-ref"
              value={ourReference}
              onChange={(e) => setOurReference(e.target.value)}
              maxLength={200}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="so-invoice-marking" optional>{t('invoice_marking_label')}</Label>
            <Input
              id="so-invoice-marking"
              value={invoiceMarking}
              onChange={(e) => setInvoiceMarking(e.target.value)}
              placeholder={t('invoice_marking_placeholder')}
              maxLength={200}
            />
          </div>
          <InvoiceDesignField value={designId} onChange={setDesignId} />
          <div className="space-y-2 sm:col-span-2 lg:col-span-3">
            <Label htmlFor="so-notes" optional>{t('notes_label')}</Label>
            <Textarea
              id="so-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={3}
              maxLength={4000}
            />
          </div>
          {/* Order-level default dims (kostnadsställe/projekt): copied onto
              the invoice's default_dimensions when the order is invoiced. */}
          {dimensionsEnabled && (
            <div className="max-w-md sm:col-span-2 lg:col-span-3">
              <LineDimensionFields dimensions={defaultDims} onChange={setDefaultDimension} />
            </div>
          )}
        </div>
      </DetailSection>

      <DetailSection kicker={t('section_lines')}>
        {/* relative: the cells' absolutely placed helpers (sr-only text, a
            select's hidden native element) stay inside the scroller instead of
            widening the page on a phone. */}
        <div className="relative overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={cn(TH_CLASS, 'pl-0')}>{t('th_description')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_quantity')}</th>
                <th className={TH_CLASS}>{t('th_unit')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_unit_price')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_discount')}</th>
                <th className={TH_CLASS}>{t('th_vat')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_amount')}</th>
                <th className={cn(TH_CLASS, 'pr-0')}>
                  <span className="sr-only">{t('remove_row')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, index) => {
                const isText = line.line_type === 'text'
                const dimsOpen = dimensionsEnabled && !isText && line.dimensions != null
                return (
                  <Fragment key={line.key}>
                  <tr className="align-top">
                    <td className={cn(TD_CLASS, 'pl-0')}>
                      {isText ? (
                        <Input
                          value={line.description}
                          onChange={(e) => updateLine(line.key, { description: e.target.value })}
                          placeholder={t('text_row_placeholder')}
                          aria-label={t('th_description')}
                          className={cn(CELL_INPUT_CLASS, 'w-full min-w-[16rem] text-muted-foreground')}
                          maxLength={2000}
                        />
                      ) : (
                        <div className="min-w-[16rem] space-y-1">
                          <Input
                            value={line.description}
                            onChange={(e) => updateLine(line.key, { description: e.target.value })}
                            placeholder={t('description_placeholder')}
                            aria-label={t('th_description')}
                            className={cn(CELL_INPUT_CLASS, 'w-full')}
                            maxLength={2000}
                          />
                          {/* The picker's place while the register is read: it
                              came late and pushed "Lägg till rad" down. */}
                          {(articlesLoading || articles.length > 0) && (
                            <div className={cn('max-w-xs', articles.length === 0 && 'invisible')}>
                              <ArticleCombobox
                                value={line.article_id}
                                articles={articles}
                                onChange={(v) => applyArticle(line.key, v)}
                                freeTextLabel={t('article_free_text')}
                                placeholder={t('article_placeholder')}
                                emptyLabel={t('article_search_empty')}
                                ariaLabel={t('article_label')}
                              />
                            </div>
                          )}
                          {typeof line.invoiced_qty === 'number' && line.invoiced_qty > 0 && (
                            <p className="px-2 text-xs text-muted-foreground tabular-nums">
                              {t('invoiced_hint', { qty: formatQty(line.invoiced_qty) })}
                            </p>
                          )}
                        </div>
                      )}
                    </td>
                    <td className={cn(TD_CLASS, 'text-right')}>
                      {!isText && (
                        <Input
                          type="number"
                          inputMode="decimal"
                          step="any"
                          min={0}
                          value={line.quantity}
                          onChange={(e) => updateLine(line.key, { quantity: e.target.value })}
                          aria-label={t('th_quantity')}
                          className={cn(CELL_INPUT_CLASS, 'w-20 text-right tabular-nums')}
                        />
                      )}
                    </td>
                    <td className={TD_CLASS}>
                      {!isText && (
                        <UnitPicker
                          value={line.unit}
                          onChange={(unit) => updateLine(line.key, { unit })}
                          aria-label={t('th_unit')}
                          className="h-8 px-2"
                        />
                      )}
                    </td>
                    <td className={cn(TD_CLASS, 'text-right')}>
                      {!isText && (
                        <Input
                          type="number"
                          inputMode="decimal"
                          step="any"
                          value={line.unit_price}
                          onChange={(e) =>
                            updateLine(line.key, { unit_price: e.target.value, price_origin: { ...line.price_origin, typed: true } })
                          }
                          aria-label={t('th_unit_price')}
                          aria-describedby={`order-line-${index}-price-note`}
                          className={cn(CELL_INPUT_CLASS, 'ml-auto w-28 text-right tabular-nums')}
                        />
                      )}
                      {!isText && (
                        <ArticlePriceNote
                          id={`order-line-${index}-price-note`}
                          article={articles.find((a) => a.id === line.article_id)}
                          price={parseDecimalInput(line.unit_price)}
                          currency={currency}
                          className="ml-auto max-w-[11rem] px-2 pt-1"
                        />
                      )}
                    </td>
                    <td className={cn(TD_CLASS, 'text-right')}>
                      {!isText && (
                        <Input
                          type="number"
                          inputMode="decimal"
                          step="any"
                          min={0}
                          max={100}
                          value={line.discount_percent}
                          onChange={(e) => updateLine(line.key, { discount_percent: e.target.value })}
                          aria-label={t('th_discount')}
                          className={cn(CELL_INPUT_CLASS, 'w-20 text-right tabular-nums')}
                        />
                      )}
                    </td>
                    <td className={TD_CLASS}>
                      {!isText && (
                        <Select
                          value={String(line.vat_rate)}
                          onValueChange={(v) => updateLine(line.key, { vat_rate: Number(v) })}
                          disabled={vatPlan.isPickerLocked}
                        >
                          <SelectTrigger className={CELL_SELECT_TRIGGER_CLASS} aria-label={t('th_vat')}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {vatOptions.map((opt) => (
                              <SelectItem key={opt.rate} value={String(opt.rate)}>
                                {opt.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                      {!isText && formatRowAmount(lineNet(line), currency)}
                    </td>
                    <td className={cn(TD_CLASS, 'pr-0 text-right')}>
                      <span className="inline-flex items-center gap-1">
                        {dimensionsEnabled && !isText && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            onClick={() => toggleLineDimensions(line.key)}
                            aria-label={t('row_dimensions_aria', { index: index + 1 })}
                            aria-pressed={dimsOpen}
                            title={t('row_dimensions_title')}
                            className={dimsOpen ? 'text-foreground' : 'text-muted-foreground'}
                          >
                            <HashtagIcon className="h-4 w-4" />
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => removeLine(line.key)}
                          disabled={lines.length <= 1}
                          aria-label={t('remove_row')}
                          className="text-muted-foreground hover:text-destructive"
                        >
                          <TrashIcon className="h-4 w-4" />
                        </Button>
                      </span>
                    </td>
                  </tr>
                  {/* Per-line dims override: merged over the order default on
                      the invoice line this order line becomes. */}
                  {dimsOpen && (
                    <tr>
                      <td colSpan={8} className={cn(TD_CLASS, 'pl-0 pr-0')}>
                        <div className="space-y-1 rounded-lg p-3 bg-control shadow-raised">
                          <div className="max-w-md">
                            <LineDimensionFields
                              dimensions={line.dimensions}
                              onChange={(dimNo, code) => updateLineDimension(line.key, dimNo, code)}
                              inputClassName="h-8"
                            />
                          </div>
                          {defaultDimsSummary && (
                            <p className="text-xs text-muted-foreground">
                              {t('row_dimensions_inherit_hint', { dims: defaultDimsSummary })}
                            </p>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
        <RowFailure className="mt-2">{errors.lines}</RowFailure>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => setLines((prev) => [...prev, blankProductLine(vatPlan.defaultRate)])}
          >
            <PlusIcon className="h-4 w-4" />
            {t('add_row')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setLines((prev) => [...prev, blankTextLine()])}
            className="text-muted-foreground"
          >
            {t('add_text_row')}
          </Button>
        </div>

        <div className="mt-6 ml-auto w-full max-w-xs space-y-1 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t('subtotal')}</span>
            <span className="tabular-nums">{formatCurrency(totals.subtotal, currency)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t('vat')}</span>
            <span className="tabular-nums">{formatCurrency(totals.vat, currency)}</span>
          </div>
          <div className="flex justify-between border-t-hairline pt-2">
            <span>{t('total')}</span>
            <span className="font-display text-xl tabular-nums">{formatCurrency(totals.total, currency)}</span>
          </div>
        </div>
      </DetailSection>

      {/* The page's top bar carries the buttons when the form has an id. */}
      {!formId && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button type="button" variant="ghost" onClick={() => router.back()} disabled={isSubmitting}>
            {tCommon('cancel')}
          </Button>
          <Button type="submit" loading={isSubmitting}>
            {mode === 'edit' ? t('submit_edit') : t('submit_create')}
          </Button>
        </div>
      )}
    </form>
  )
}
