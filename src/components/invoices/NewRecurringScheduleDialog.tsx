'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { InvoiceDesignField } from '@/components/invoices/InvoiceDesignField'
import { useTranslations, useLocale } from 'next-intl'
import { useForm, useFieldArray, Controller } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  holdEscapeWhileUnsaved,
  useEditedSinceOpen,
  DialogFailure,
  useDialogFailure,
} from '@/components/ui/dialog'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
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
import { useToast } from '@/components/ui/use-toast'
import { useFreeEmails } from '@/contexts/CompanyContext'
import { UpgradeNote } from '@/components/billing/UpgradeNote'
import { Bars3BottomLeftIcon, HashtagIcon, PlusIcon, TrashIcon } from '@/components/icons'
import { CURRENCIES, type Currency, type RecurringInvoiceSchedule } from '@/types'
import CustomerCombobox from '@/components/customers/CustomerCombobox'
import { formatCurrency, formatDate } from '@/lib/utils'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { ISO_DATE_RE } from '@/lib/invariants'
import {
  alignRunDateToDay,
  firstRunDateOnOrAfter,
  MAX_INTERVAL_MONTHS,
  parseIsoDate,
  projectRunDates,
  runDateAfterEnd,
  runDateMatchesDayOfMonth,
} from '@/lib/invoices/recurring-run-date'
import {
  RECURRING_PLACEHOLDER_KEYS,
  mentionsPeriodPlaceholder,
} from '@/lib/invoices/recurring-placeholders'
import {
  accrualPeriodProblem,
  periodBeganBeforeInvoiceMonth,
  recurringLineAccrual,
} from '@/lib/invoices/recurring-accrual'
import { getVatRules } from '@/lib/invoices/vat-rules'
import { isZeroRatedInvoiceTreatment } from '@/lib/bookkeeping/invoice-line-vat-treatment'
import { invoiceLineAccrualRefusals } from '@/lib/bookkeeping/accruals/line-eligibility'
import UnitPicker from '@/components/invoices/UnitPicker'
import ArticleCombobox from '@/components/invoices/ArticleCombobox'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { useArticles, useCompanySettings, useCustomers } from '@/lib/reference-data/hooks'
import { sortArticles } from '@/lib/articles/sort'
import { articleLineName, documentLanguageOf } from '@/lib/articles/line-name'
import { articleLinePrice, articlePriceOnCurrencyChange, savedPriceOrigin, type LinePriceOrigin } from '@/lib/articles/line-price'
import { ArticlePriceNote } from '@/components/articles/ArticlePriceNote'
import { hasDimensionValues } from '@/lib/invoices/editor-payload'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { Checkbox } from '@/components/ui/checkbox'

const currencies: readonly Currency[] = CURRENCIES

// Compact display of a dimensions bag, e.g. "KS01 · P001" (dim-number order).
function compactDims(dims: Record<string, string>): string {
  return Object.entries(dims)
    .filter(([, v]) => v)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, v]) => v)
    .join(' · ')
}

/**
 * The create dialog's first run date for a day of the month: the shared rule
 * (firstRunDateOnOrAfter, what the server picks when start_date is omitted)
 * from Stockholm's today, or from the start of a later month the user picked
 * in the date field, so a yearly schedule billed in February keeps February
 * when the day changes. Never in the past.
 */
function createRunDate(dayOfMonth: number, pickedMonth: string | null): string {
  const today = todayIsoStockholm()
  const monthStart = pickedMonth ? `${pickedMonth}-01` : ''
  return firstRunDateOnOrAfter(monthStart > today ? monthStart : today, dayOfMonth)
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Fired after a successful create or edit. Hosts close the dialog and refresh their list. */
  onSaved: () => void
  /** When provided, the dialog edits this schedule (PATCH) instead of creating a new one. */
  schedule?: RecurringInvoiceSchedule
}

/**
 * "Nytt schema" / "Redigera schema" as a modal: mirrors NewInvoiceDialog now
 * that regular invoice creation opens in one. Passing `schedule` switches it to
 * edit mode (prefilled form, PATCH on save).
 */
export default function NewRecurringScheduleDialog({ open, onOpenChange, onSaved, schedule }: Props) {
  const t = useTranslations('invoice_recurring_new')
  const { edited, editProps } = useEditedSinceOpen()

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="document"

 // Escape closes an untouched dialog, like every other overlay, but a
 // half-typed schedule must survive a stray Escape (the customer and
 // currency selects portal outside the dialog): then closing is
 // explicit, the header X or Avbryt. Edit mode opens filled and the
 // default dimensions live outside the form state, so "changed since
 // open" decides (useEditedSinceOpen). A backdrop click never closes it.
 onEscapeKeyDown={(e) => holdEscapeWhileUnsaved(e, edited())}
 onPointerDownOutside={(e) => e.preventDefault()}
 onInteractOutside={(e) => e.preventDefault()}
>
        <DialogHeader>
          <DialogTitle>{schedule ? t('edit_title') : t('title')}</DialogTitle>
          {/* What the schedule's last run left for the person, in full: the
              list shows it only as a mark, and a schedule held for a person
              says here which of its two cases calls for which action. */}
          {schedule?.last_run_warning && (
            <div data-ph-mask="">
              <AttnLine>{schedule.last_run_warning}</AttnLine>
            </div>
          )}
        </DialogHeader>
        <div className="contents" {...editProps}>
          <NewRecurringScheduleForm
            schedule={schedule}
            onSaved={onSaved}
            onCancel={() => onOpenChange(false)}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}

// Inner component so form state resets whenever the dialog reopens (Radix
// unmounts DialogContent children on close). This is also what makes edit mode
// work: each open re-mounts with the current schedule's values as defaults.
function NewRecurringScheduleForm({
  schedule,
  onSaved,
  onCancel,
}: {
  schedule?: RecurringInvoiceSchedule
  onSaved: () => void
  onCancel: () => void
}) {
  const { toast } = useToast()
  const t = useTranslations('invoice_recurring_new')
  const errorLocale = useLocale() as ErrorLocale
  // The per-row dimension affordances share the invoice editor's wording: a
  // schedule's default bag becomes each generated invoice's default.
  const tInvoice = useTranslations('invoice_editor')
  // The shared customer cache (/api/customers, personnummer masked); a
  // schedule being edited keeps its customer even when it was archived.
  const { customers } = useCustomers({ keepId: schedule?.customer_id })
  const [isSubmitting, setIsSubmitting] = useState(false)
  // Why the save did not go through (invalid fields or a refusal), beside the buttons (DialogFailure).
  const [submitFailure, setSubmitFailure] = useDialogFailure()
  // Dimension tagging (kostnadsställe/projekt). The pickers render only when
  // company_settings.dimensions_enabled, but the stored bags always round-trip:
  // PATCH replaces the item list wholesale, so an item sent without its bag
  // would lose it. defaultDims is the schedule's default_dimensions (copied
  // onto every generated invoice); per-item bags live on the form items, and a
  // defined bag (possibly empty) means that row's panel is open.
  const { settings: companySettings } = useCompanySettings()
  const dimensionsEnabled = companySettings?.dimensions_enabled === true
  const [defaultDims, setDefaultDims] = useState<Record<string, string>>(
    () => ({ ...(schedule?.default_dimensions ?? {}) }),
  )
  // The article register (accounted#52), numeric-aware order like the
  // invoice editor's picker.
  const { articles: articleRows } = useArticles()
  const articles = useMemo(() => sortArticles(articleRows), [articleRows])

  const schema = useMemo(() => {
    const itemSchema = z
      .object({
        line_type: z.enum(['product', 'text']),
        description: z.string(),
        quantity: z.number(),
        unit: z.string(),
        unit_price: z.number(),
        // The dialog has no Moms field: new lines carry null, which follows
        // the customer's VAT treatment at spawn (25 % domestic, 0 % export or
        // reverse charge). A stored rate round-trips untouched (crm#1285).
        vat_rate: z
          .union([z.literal(0), z.literal(6), z.literal(12), z.literal(25)])
          .nullable()
          .optional(),
        // Must be declared: the resolver strips undeclared keys, and a bag
        // dropped here is erased by the wholesale item replace on save. The
        // server validates the codes (DimensionsBagSchema).
        dimensions: z.record(z.string(), z.string()).optional(),
        // The article the line was picked from; declared for the same reason
        // as dimensions (the save replaces every line).
        article_id: z.string().uuid().nullable().optional(),
        accrue_to_period: z.boolean().optional(),
      })
      .superRefine((item, ctx) => {
        // Mirrors the API: only a line with a positive amount can be deferred.
        if (item.accrue_to_period && invoiceLineAccrualRefusals(item).length > 0) {
          ctx.addIssue({ code: 'custom', path: ['accrue_to_period'], message: t('validation_accrue_positive') })
        }
        // A text row is description-only (may be blank for a spacer).
        if (item.line_type === 'text') return
        if (item.description.trim().length === 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['description'], message: t('validation_description_required') })
        }
        if (!(item.quantity >= 0.01)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['quantity'], message: t('validation_quantity_min') })
        }
        if (item.unit.trim().length === 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['unit'], message: t('validation_unit_required') })
        }
      })
    return z
      .object({
        customer_id: z.string().uuid(t('validation_customer_required')),
        name: z.string().min(1, t('validation_name_required')),
        day_of_month: z.number().int().min(1).max(31),
        interval_months: z.number().int().min(1).max(MAX_INTERVAL_MONTHS),
        // First run (create) or next run (edit). The month is what the user
        // is really choosing: it fixes the phase of a quarterly/yearly
        // schedule ("bill in February"). Sent as start_date / next_run_date.
        run_date: z.string().regex(ISO_DATE_RE, t('validation_run_date_required')),
        send_hour: z.number().int().min(0).max(23),
        payment_terms_days: z.number().int().min(0).max(90),
        currency: z.enum(CURRENCIES),
        auto_send: z.boolean(),
        your_reference: z.string().optional(),
        our_reference: z.string().optional(),
        invoice_design_id: z.string().nullable().optional(),
        notes: z.string().optional(),
        // '' = no period (the date input's empty value).
        period_start: z.union([z.literal(''), z.string().regex(ISO_DATE_RE)]),
        // '' = no end. The last day a run may create an invoice.
        end_date: z.union([z.literal(''), z.string().regex(ISO_DATE_RE)]),
        items: z.array(itemSchema).min(1, t('validation_min_one_row')),
      })
      .superRefine((data, ctx) => {
        if (!data.items.some((item) => item.line_type !== 'text')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['items'],
            message: t('validation_min_one_product_row'),
          })
        }
        if (
          !data.period_start
          && mentionsPeriodPlaceholder([data.notes, ...data.items.map((item) => item.description)])
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['period_start'],
            message: t('validation_period_placeholder_needs_start'),
          })
        } else if (accrualPeriodProblem({ items: data.items, periodStart: data.period_start })) {
          ctx.addIssue({
            code: 'custom',
            path: ['period_start'],
            message: t('validation_accrue_needs_start'),
          })
        }
        if (!ISO_DATE_RE.test(data.run_date)) return
        // Mirrors the API: an active schedule may not end before its next
        // run, a new one not before its first (a paused one may keep a past
        // end date: it is not running).
        if ((!schedule || schedule.status === 'active') && runDateAfterEnd(data.run_date, data.end_date)) {
          ctx.addIssue({
            code: 'custom',
            path: ['end_date'],
            message: t('validation_end_date_before_run'),
          })
        }
        // Mirrors the API: the date must sit on the schedule grid for the
        // chosen day (the field syncs with day_of_month, so this only fires
        // on a hand-typed mismatch), and it may not be in the past. An edit
        // that keeps the stored date is not re-validated: a paused schedule
        // with a stale date is reactivated by the server's roll-forward.
        if (!runDateMatchesDayOfMonth(data.run_date, data.day_of_month)) {
          ctx.addIssue({
            code: 'custom',
            path: ['run_date'],
            message: t('validation_run_date_grid', { day: data.day_of_month }),
          })
          return
        }
        const today = todayIsoStockholm()
        if (schedule) {
          // The stored date, moved onto the grid for the (possibly edited)
          // day, is the "unchanged" reference: a day-only edit keeps the
          // server's own recompute and is not a re-phase.
          const unchanged = alignRunDateToDay(schedule.next_run_date, data.day_of_month)
          if (data.run_date !== unchanged && data.run_date <= today) {
            ctx.addIssue({
              code: 'custom',
              path: ['run_date'],
              message: t('validation_run_date_not_future'),
            })
          }
        } else if (data.run_date < today) {
          ctx.addIssue({
            code: 'custom',
            path: ['run_date'],
            message: t('validation_run_date_past'),
          })
        }
      })
  }, [t, schedule])

  type FormData = z.infer<typeof schema>

  const {
    register,
    control,
    handleSubmit,
    watch,
    setValue,
    formState: { errors },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: schedule
      ? {
          customer_id: schedule.customer_id,
          name: schedule.name,
          day_of_month: schedule.day_of_month,
          interval_months: schedule.interval_months ?? 1,
          run_date: schedule.next_run_date,
          send_hour: schedule.send_hour ?? 8,
          payment_terms_days: schedule.payment_terms_days,
          currency: schedule.currency,
          auto_send: schedule.auto_send,
          your_reference: schedule.your_reference ?? undefined,
          our_reference: schedule.our_reference ?? undefined,
          invoice_design_id: schedule.invoice_design_id ?? null,
          notes: schedule.notes ?? undefined,
          period_start: schedule.period_start ?? '',
          end_date: schedule.end_date ?? '',
          items:
            schedule.items && schedule.items.length > 0
              ? [...schedule.items]
                  .sort((a, b) => a.sort_order - b.sort_order)
                  .map((it) => ({
                    line_type: (it.line_type ?? 'product') as 'product' | 'text',
                    description: it.description,
                    quantity: it.quantity,
                    unit: it.unit,
                    unit_price: it.unit_price,
                    vat_rate: (it.vat_rate as 0 | 6 | 12 | 25 | null) ?? null,
                    // Carried whether or not the pickers show: the save sends
                    // the full item list back and would otherwise erase it.
                    dimensions: hasDimensionValues(it.dimensions) ? { ...it.dimensions } : undefined,
                    article_id: it.article_id ?? null,
                    accrue_to_period: it.accrue_to_period ?? false,
                  }))
              : [{ line_type: 'product' as const, description: '', quantity: 1, unit: 'st', unit_price: 0, vat_rate: null }],
        }
      : {
          customer_id: '',
          name: '',
          day_of_month: 15,
          interval_months: 1,
          run_date: createRunDate(15, null),
          send_hour: 8,
          payment_terms_days: 30,
          currency: 'SEK',
          auto_send: false,
          period_start: '',
          end_date: '',
          items: [{ line_type: 'product' as const, description: '', quantity: 1, unit: 'st', unit_price: 0, vat_rate: null }],
        },
  })

  const { fields, append, remove } = useFieldArray({ control, name: 'items' })
  // A saved schedule's currency is chosen; a new one's is until then only the default.
  const [currencyChosen, setCurrencyChosen] = useState(!!schedule)

  async function onSubmit(data: FormData) {
    setSubmitFailure(null)
    setIsSubmitting(true)
    const failedTitle = schedule ? t('update_failed_title') : t('create_failed_title')
    try {
      const { run_date, period_start, end_date, ...restFields } = data
      // default_dimensions replaces the stored bag, so it is always sent (the
      // state starts from the stored one, making an untouched save a no-op).
      const rest = {
        ...restFields,
        period_start: period_start || null,
        end_date: end_date || null,
        default_dimensions: defaultDims,
      }
      // Create: the chosen date is the first run. Edit: only send it when the
      // user re-phased the schedule (a different month/year than the stored
      // date aligned to the chosen day), so an unrelated edit, a day-only
      // edit or a reactivation keeps the server's own recompute and never
      // re-sends a stale date.
      const rePhased =
        !!schedule && run_date !== alignRunDateToDay(schedule.next_run_date, rest.day_of_month)
      const body = schedule
        ? { ...rest, ...(rePhased ? { next_run_date: run_date } : {}) }
        : { ...rest, start_date: run_date }
      const res = await fetch(
        schedule ? `/api/invoices/recurring/${schedule.id}` : '/api/invoices/recurring',
        {
          method: schedule ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string | { message?: string }
        }
        setSubmitFailure(`${failedTitle}: ${getUserErrorMessage(body, { locale: errorLocale, fallback: t('create_failed_fallback') })}`)
        return
      }
      toast({ title: schedule ? t('updated_title') : t('created_title') })
      onSaved()
    } catch (err) {
      setSubmitFailure(err instanceof Error ? `${failedTitle}: ${getUserErrorMessage(err, { locale: errorLocale })}` : failedTitle)
    } finally {
      setIsSubmitting(false)
    }
  }

  // A failed validation must never look like a dead button: the line beside
  // the buttons says so, then the first inline error scrolls into view once rendered.
  function onInvalidSubmit(_errors: unknown, event?: React.BaseSyntheticEvent) {
    setSubmitFailure(`${t('validation_toast_title')}: ${t('validation_toast_description')}`)
    const root = (event?.target as HTMLElement | null)?.closest('form')
    setTimeout(() => {
      const firstError = (root ?? document).querySelector('p.text-destructive')
      firstError?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 100)
  }

  const items = watch('items')
  const watchCurrency = watch('currency')
  // Where each row's price comes from, by its field id: decides what a change
  // of currency does to it.
  const priceOriginsRef = useRef<Map<string, LinePriceOrigin> | null>(null)
  if (priceOriginsRef.current === null) {
    priceOriginsRef.current = new Map(fields.map((row) => [row.id, savedPriceOrigin(row, watchCurrency)]))
  }
  const watchDay = watch('day_of_month')
  const watchInterval = watch('interval_months')
  const watchRunDate = watch('run_date')
  const watchEndDate = watch('end_date')
  const watchPeriodStart = watch('period_start')
  // The month (yyyy-mm) last picked in the date field. Create mode derives
  // the date from it rather than from the current date value, so typing
  // "25" one digit at a time cannot ratchet the month forward via day 2.
  const pickedMonthRef = useRef<string | null>(null)
  // Keep the date on the schedule grid when the day field changes. Edit:
  // same month, day moved to the new day_of_month (clamped); the stored month
  // is the schedule's phase and the server recomputes a day-only edit.
  // Create: the first occurrence of the new day on or after today (or the
  // picked later month), so a day that already passed this month moves to
  // next month instead of leaving a past date the validation refuses. A date
  // the user just picked (the date field synced the day from it) is kept.
  // The reverse sync (date -> day) lives in the date field's onChange.
  useEffect(() => {
    if (!Number.isInteger(watchDay) || watchDay < 1 || watchDay > 31) return
    if (
      !schedule &&
      watchRunDate.slice(0, 7) === pickedMonthRef.current &&
      runDateMatchesDayOfMonth(watchRunDate, watchDay)
    ) {
      return
    }
    const next = schedule
      ? alignRunDateToDay(watchRunDate, watchDay)
      : createRunDate(watchDay, pickedMonthRef.current)
    if (next !== watchRunDate) setValue('run_date', next, { shouldValidate: true })
    // watchRunDate is deliberately not a dependency: the effect exists to
    // react to the day, not to re-run on every date keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchDay, setValue])
  const upcomingRuns =
    Number.isInteger(watchDay) && watchInterval >= 1
      ? projectRunDates(watchRunDate, watchDay, watchInterval, 4)
          .slice(1)
          .filter((run) => !runDateAfterEnd(run, watchEndDate))
      : []
  // Automatic sending requires a customer email; without one the cron would
  // just produce a monthly draft + warning. Block it at the source.
  const watchCustomerId = watch('customer_id')
  const selectedCustomer = customers.find((c) => c.id === watchCustomerId)
  const customerMissingEmail = !!selectedCustomer && !selectedCustomer.email
  // Every plan sends automatically: without email_send within the month's
  // free emails, past them the invoice is created as a draft (the cron asks).
  const freeEmails = useFreeEmails()
  const autoSendBlocked = customerMissingEmail

  // The onValueChange guard on the customer select only fires on a manual
  // change. In edit mode a schedule can load with auto_send=true against a
  // customer who has since lost their email (customers load async, after the
  // form's defaultValues). Force auto_send off whenever the effective customer
  // has no email (or email sending isn't entitled) so a disabled-but-checked
  // box can't PATCH auto_send=true.
  useEffect(() => {
    if (autoSendBlocked) setValue('auto_send', false)
  }, [autoSendBlocked, setValue])
  const subtotalRaw = items.reduce(
    (sum, it) => sum + (it.line_type === 'text' ? 0 : (it.quantity || 0) * (it.unit_price || 0)),
    0,
  )
  // Round to öre using the project monetary rule, then format.
  const subtotal = roundOre(subtotalRaw)

  // --- Dimension tagging (same model as the supplier-invoice form) ---
  // Closing a row's panel clears its bag so the item inherits the default.
  function isDimOpen(index: number): boolean {
    return items[index]?.dimensions != null
  }

  function toggleItemDimensions(index: number) {
    setValue(`items.${index}.dimensions`, isDimOpen(index) ? undefined : {}, { shouldDirty: true })
  }

  // A line picked from an article keeps the link: every generated invoice
  // books it to the article's revenue account and, since the dialog has no
  // Moms field, at the article's rate when the customer may carry it (both
  // read at each run). Picking fills text, unit and price like the invoice
  // editor; "Egen rad" drops the link and keeps what was typed.
  function applyArticle(index: number, value: string) {
    if (value === 'none') {
      if (items[index]?.article_id) setValue(`items.${index}.vat_rate`, null, { shouldDirty: true })
      setValue(`items.${index}.article_id`, null, { shouldDirty: true })
      return
    }
    const article = articles.find((a) => a.id === value)
    if (!article) return
    setValue(`items.${index}.article_id`, article.id, { shouldDirty: true })
    setValue(`items.${index}.description`, articleLineName(article, documentLanguageOf(selectedCustomer)), {
      shouldValidate: true,
      shouldDirty: true,
    })
    if (article.unit) setValue(`items.${index}.unit`, article.unit, { shouldDirty: true })
    const articlePrice = articleLinePrice(article, {
      price: items[index]?.unit_price,
      currency: watchCurrency,
      currencyChosen,
      otherLines: items.filter((_, i) => i !== index),
    })
    if (articlePrice.kind === 'price') {
      changeCurrency(articlePrice.currency as Currency)
      setValue(`items.${index}.unit_price`, articlePrice.price, { shouldValidate: true, shouldDirty: true })
    } else if (articlePrice.kind === 'other_currency') {
      // Empty, which the schema refuses until a price is typed.
      setValue(`items.${index}.unit_price`, Number.NaN, { shouldDirty: true })
    }
    if (articlePrice.kind !== 'keep') priceOriginsRef.current?.delete(fields[index]?.id)
    // A stored rate would win over the article's at each run.
    setValue(`items.${index}.vat_rate`, null, { shouldDirty: true })
  }

  // Every change of the currency, a person's or an article's: the article
  // prices on all rows go by it.
  function changeCurrency(next: Currency) {
    items.forEach((item, index) => {
      const rowId = fields[index]?.id
      const origin = priceOriginsRef.current?.get(rowId)
      const price = articlePriceOnCurrencyChange(articles.find((a) => a.id === item.article_id), {
        price: item.unit_price,
        from: watchCurrency,
        to: next,
        origin,
      })
      if (price === null) return
      setValue(`items.${index}.unit_price`, price, { shouldDirty: true })
      priceOriginsRef.current?.set(rowId, { ...origin, typed: false })
    })
    setValue('currency', next, { shouldDirty: true })
  }

  function handleCurrencyChange(next: Currency) {
    changeCurrency(next)
    setCurrencyChosen(true)
  }

  function markPriceTyped(rowId: string) {
    priceOriginsRef.current?.set(rowId, { ...priceOriginsRef.current.get(rowId), typed: true })
  }

  function updateItemDimension(index: number, dimNo: string, code: string | null) {
    const current = { ...(items[index]?.dimensions ?? {}) }
    const trimmed = code?.trim()
    if (trimmed) current[dimNo] = trimmed
    else delete current[dimNo]
    setValue(`items.${index}.dimensions`, current, { shouldDirty: true })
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

  // --- Periodisering ---
  // Offered where the run can do it (executeRecurringSchedule):
  // faktureringsmetoden, and a customer invoiced without reverse charge or
  // export. A line that already has it keeps the box when the customer no
  // longer allows it, so it can be turned off.
  const accrualUnavailable =
    companySettings?.accounting_method === 'cash' ||
    (!!selectedCustomer &&
      isZeroRatedInvoiceTreatment(
        getVatRules(
          selectedCustomer.customer_type,
          selectedCustomer.vat_number_validated,
          selectedCustomer.country,
          selectedCustomer.services_supplied_abroad,
        ).treatment,
      ))
  const accrualOffered = !accrualUnavailable && companySettings?.accounting_method === 'accrual'

  // What the box does to the next invoice, in one line.
  function accrualHint(): string {
    if (accrualUnavailable) return t('accrue_hint_unavailable')
    if (!watchPeriodStart || !parseIsoDate(watchPeriodStart)) return t('accrue_hint_needs_start')
    if (!parseIsoDate(watchRunDate)) return ''
    if (periodBeganBeforeInvoiceMonth(watchPeriodStart, watchRunDate)) return t('accrue_hint_period_began')
    const accrual = recurringLineAccrual(watchPeriodStart, watchInterval, watchRunDate)
    if (!accrual) return t('accrue_hint_same_month')
    return t('accrue_hint_period', {
      start: formatDate(accrual.accrual_period_start),
      end: formatDate(accrual.accrual_period_end),
    })
  }

  return (
    <form onSubmit={handleSubmit(onSubmit, onInvalidSubmit)} className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('schedule_card_title')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <Label htmlFor="name">{t('name_label')}</Label>
            <Input
              id="name"
              placeholder={t('name_placeholder')}
              {...register('name')}
            />
            {errors.name && (
              <p className="text-sm text-destructive mt-1">{errors.name.message}</p>
            )}
          </div>

          <div>
            <Label htmlFor="customer_id">{t('customer_label')}</Label>
            <Controller
              control={control}
              name="customer_id"
              render={({ field }) => (
                <CustomerCombobox
                  id="customer_id"
                  value={field.value}
                  customers={customers}
                  keepId={schedule?.customer_id}
                  onChange={(v) => {
                    field.onChange(v)
                    // Switching to a customer without email while auto-send is
                    // checked would create an unsendable schedule.
                    const c = customers.find((x) => x.id === v)
                    if (!c?.email) setValue('auto_send', false)
                  }}
                />
              )}
            />
            {/* Same confirmation block as the one-off invoice editor: a
                schedule runs unattended for months, so the address, org
                number and email must be visible at the moment of choosing,
                or two customers with the same name are indistinguishable. */}
            {selectedCustomer && (
              <div className="mt-2 text-[13px] leading-5 text-muted-foreground" data-ph-mask="">
                {[
                  [selectedCustomer.address_line1, selectedCustomer.postal_code, selectedCustomer.city]
                    .filter(Boolean)
                    .join(', '),
                  selectedCustomer.org_number ? `Org.nr ${selectedCustomer.org_number}` : '',
                  selectedCustomer.email ?? '',
                ]
                  .filter(Boolean)
                  .map((line) => (
                    <div key={line}>{line}</div>
                  ))}
              </div>
            )}
            {errors.customer_id && (
              <p className="text-sm text-destructive mt-1">{errors.customer_id.message}</p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <Label htmlFor="interval_months">{t('interval_label')}</Label>
              <Controller
                control={control}
                name="interval_months"
                render={({ field }) => (
                  <Select
                    value={String(field.value)}
                    onValueChange={(v) => field.onChange(Number(v))}
                  >
                    <SelectTrigger id="interval_months">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="1">{t('interval_monthly')}</SelectItem>
                      <SelectItem value="3">{t('interval_quarterly')}</SelectItem>
                      <SelectItem value="6">{t('interval_semiannual')}</SelectItem>
                      <SelectItem value="12">{t('interval_yearly')}</SelectItem>
                      <SelectItem value="24">{t('interval_biennial')}</SelectItem>
                      {/* A non-preset interval (set via API/MCP, e.g. every 2
                          months) must stay selectable so an edit doesn't
                          silently coerce it to a preset. */}
                      {![1, 3, 6, 12, 24].includes(field.value) && (
                        <SelectItem value={String(field.value)}>
                          {t('interval_every_n', { n: field.value })}
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                )}
              />
            </div>
            <div>
              <Label htmlFor="day_of_month">{t('day_label')}</Label>
              <Input
                id="day_of_month"
                type="number"
                min={1}
                max={31}
                className="tabular-nums"
                {...register('day_of_month', { valueAsNumber: true })}
              />
              <p className="text-xs text-muted-foreground mt-1">
                {t('day_hint')}
              </p>
            </div>
            <div>
              <Label htmlFor="run_date">
                {schedule ? t('run_date_edit_label') : t('run_date_label')}
              </Label>
              <Controller
                control={control}
                name="run_date"
                render={({ field }) => (
                  <Input
                    id="run_date"
                    type="date"
                    className="tabular-nums"
                    value={field.value}
                    onBlur={field.onBlur}
                    onChange={(e) => {
                      const next = e.target.value
                      field.onChange(next)
                      // Picking a day that is not where day_of_month lands in
                      // that month means the user changed the day too, so
                      // follow it. Feb 28 with day 31 stays 31 (clamped hit).
                      const parsed = parseIsoDate(next)
                      pickedMonthRef.current = parsed ? next.slice(0, 7) : null
                      if (parsed && !runDateMatchesDayOfMonth(next, watchDay)) {
                        setValue('day_of_month', parsed.day, { shouldValidate: true })
                      }
                    }}
                  />
                )}
              />
              {errors.run_date ? (
                <p className="text-sm text-destructive mt-1">{errors.run_date.message}</p>
              ) : (
                <p className="text-xs text-muted-foreground mt-1">
                  {upcomingRuns.length > 0
                    ? t('upcoming_runs', { dates: upcomingRuns.map((d) => formatDate(d)).join(', ') })
                    : t('run_date_hint')}
                </p>
              )}
            </div>
            <div>
              <Label htmlFor="end_date">{t('end_date_label')}</Label>
              <Input
                id="end_date"
                type="date"
                className="tabular-nums"
                min={!schedule || schedule.status === 'active' ? watchRunDate || undefined : undefined}
                {...register('end_date')}
              />
              {errors.end_date ? (
                <p className="text-sm text-destructive mt-1">{errors.end_date.message}</p>
              ) : (
                <p className="text-xs text-muted-foreground mt-1">{t('end_date_hint')}</p>
              )}
            </div>
            <div>
              <Label htmlFor="send_hour">{t('send_hour_label')}</Label>
              <Controller
                control={control}
                name="send_hour"
                render={({ field }) => (
                  <Select
                    value={String(field.value)}
                    onValueChange={(v) => field.onChange(Number(v))}
                  >
                    <SelectTrigger id="send_hour" className="tabular-nums">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from({ length: 24 }, (_, h) => h).map((h) => (
                        <SelectItem key={h} value={String(h)} className="tabular-nums">
                          {`${String(h).padStart(2, '0')}:00`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
              <p className="text-xs text-muted-foreground mt-1">
                {t('send_hour_hint')}
              </p>
            </div>
            <div>
              <Label htmlFor="payment_terms_days">{t('payment_terms_label')}</Label>
              <Input
                id="payment_terms_days"
                type="number"
                min={0}
                max={90}
                className="tabular-nums"
                {...register('payment_terms_days', { valueAsNumber: true })}
              />
            </div>
            <div>
              <Label htmlFor="currency">{t('currency_label')}</Label>
              <Controller
                control={control}
                name="currency"
                render={({ field }) => (
                  <Select value={field.value} onValueChange={(next) => handleCurrencyChange(next as Currency)}>
                    <SelectTrigger id="currency">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {currencies.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </div>
          </div>

          <div className="rounded-lg p-4 bg-control shadow-raised">
            <div className="flex items-start gap-3">
              <Controller
                control={control}
                name="auto_send"
                render={({ field }) => (
                  <Checkbox
                    id="auto_send"
                    checked={field.value}
                    onCheckedChange={(value) => field.onChange(value === true)}
                    disabled={autoSendBlocked}
                    className="mt-1"
                  />
                )}
              />
              <div className="flex-1">
                <Label htmlFor="auto_send" className="font-medium">
                  {t('auto_send_label')}
                </Label>
                <p className="text-sm text-muted-foreground mt-1">
                  {t('auto_send_description')}
                </p>
                {customerMissingEmail && (
                  <p className="text-sm text-attn mt-1">
                    {t('auto_send_missing_email')}
                  </p>
                )}
                {freeEmails && (
                  <UpgradeNote className="mt-2">
                    {t('auto_send_free_emails', { included: freeEmails.included })}
                  </UpgradeNote>
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('items_card_title')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {fields.map((field, index) => items[index]?.line_type === 'text' ? (
            <div
              key={field.id}
              className="grid grid-cols-12 gap-2 items-start"
            >
              <div className="col-span-10 sm:col-span-11 flex items-center gap-2">
                <Bars3BottomLeftIcon className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden="true" />
                <Input
                  placeholder={t('text_row_placeholder')}
                  aria-label={t('text_row_label')}
                  {...register(`items.${index}.description`)}
                />
              </div>
              <div className="col-span-2 sm:col-span-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => remove(index)}
                  aria-label={t('remove_row')}
                >
                  <TrashIcon className="h-4 w-4" />
                </Button>
              </div>
            </div>
          ) : (
            <div
              key={field.id}
              className="grid grid-cols-12 gap-2 items-start"
            >
              <div className="col-span-12 sm:col-span-4">
                <Input
                  placeholder={t('description_placeholder')}
                  {...register(`items.${index}.description`)}
                />
                {errors.items?.[index]?.description && (
                  <p className="text-sm text-destructive mt-1">
                    {errors.items[index].description?.message}
                  </p>
                )}
                {articles.length > 0 && (
                  <div className="mt-1">
                    <ArticleCombobox
                      value={items[index]?.article_id ?? null}
                      articles={articles}
                      onChange={(v) => applyArticle(index, v)}
                      freeTextLabel={tInvoice('article_free_text')}
                      placeholder={tInvoice('article_placeholder')}
                      emptyLabel={tInvoice('article_search_empty')}
                      ariaLabel={tInvoice('article_label')}
                    />
                  </div>
                )}
                {dimensionsEnabled && (
                  <Button
                    type="button"
                    variant="ghost"
                    className="mt-1 -ml-2 text-muted-foreground"
                    onClick={() => toggleItemDimensions(index)}
                    aria-expanded={isDimOpen(index)}
                  >
                    <HashtagIcon className="h-4 w-4" />
                    {isDimOpen(index)
                      ? tInvoice('row_menu_remove_dimensions')
                      : tInvoice('row_menu_set_dimensions')}
                  </Button>
                )}
              </div>
              <div className="col-span-3 sm:col-span-2">
                <Input
                  type="number"
                  step="0.01"
                  placeholder={t('quantity_placeholder')}
                  className="tabular-nums"
                  {...register(`items.${index}.quantity`, { valueAsNumber: true })}
                />
                {errors.items?.[index]?.quantity && (
                  <p className="text-sm text-destructive mt-1">
                    {errors.items[index].quantity?.message}
                  </p>
                )}
              </div>
              {/* Two columns, not one: the picker shows the unit beside its
                  chevron, and "månad" did not fit in one. */}
              <div className="col-span-3 sm:col-span-2">
                {/* Every suggested unit plus free text under "Annan enhet":
                    the API stores any unit, so an item copied from an article
                    with an unlisted unit keeps it instead of rendering blank. */}
                <Controller
                  name={`items.${index}.unit`}
                  control={control}
                  render={({ field: unitField }) => (
                    <UnitPicker
                      ref={unitField.ref}
                      name={unitField.name}
                      value={unitField.value}
                      onChange={unitField.onChange}
                      onBlur={unitField.onBlur}
                      variant="field"
                      aria-label={t('unit_placeholder')}
                      invalid={Boolean(errors.items?.[index]?.unit)}
                      className="gap-1 px-3"
                    />
                  )}
                />
                {errors.items?.[index]?.unit && (
                  <p className="text-sm text-destructive mt-1">
                    {errors.items[index].unit?.message}
                  </p>
                )}
              </div>
              <div className="col-span-4 sm:col-span-3">
                <Input
                  type="number"
                  step="0.01"
                  placeholder={t('unit_price_placeholder')}
                  className="tabular-nums"
                  aria-describedby={`recurring-line-${index}-price-note`}
                  {...register(`items.${index}.unit_price`, {
                    valueAsNumber: true,
                    onChange: () => markPriceTyped(field.id),
                  })}
                />
                <ArticlePriceNote
                  id={`recurring-line-${index}-price-note`}
                  article={articles.find((a) => a.id === items[index]?.article_id)}
                  price={items[index]?.unit_price}
                  currency={watchCurrency}
                  className="mt-1"
                />
              </div>
              <div className="col-span-2 sm:col-span-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => fields.length > 1 && remove(index)}
                  aria-label={t('remove_row')}
                >
                  <TrashIcon className="h-4 w-4" />
                </Button>
              </div>
              {(accrualOffered || items[index]?.accrue_to_period) && (
                <div className="col-span-12">
                  <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
                    <Controller
                      control={control}
                      name={`items.${index}.accrue_to_period`}
                      render={({ field }) => (
                        <Checkbox
                          checked={field.value === true}
                          onCheckedChange={(value) => field.onChange(value === true)}
                          onBlur={field.onBlur}
                          ref={field.ref}
                        />
                      )}
                    />
                    {t('accrue_label')}
                  </label>
                  {errors.items?.[index]?.accrue_to_period ? (
                    <p className="text-sm text-destructive mt-1">
                      {errors.items[index].accrue_to_period?.message}
                    </p>
                  ) : (
                    items[index]?.accrue_to_period && (
                      <p className="text-xs text-muted-foreground mt-1">{accrualHint()}</p>
                    )
                  )}
                </div>
              )}
              {/* Per-item dims override: merged over the schedule default on
                  the revenue line this item books to. */}
              {dimensionsEnabled && isDimOpen(index) && (
                <div className="col-span-12 space-y-1 rounded-lg p-3 bg-control shadow-raised">
                  <div className="max-w-md">
                    <LineDimensionFields
                      dimensions={items[index]?.dimensions}
                      onChange={(dimNo, code) => updateItemDimension(index, dimNo, code)}
                      inputClassName="h-8"
                    />
                  </div>
                  {defaultDimsSummary && (
                    <p className="text-xs text-muted-foreground">
                      {tInvoice('row_dimensions_inherit_hint', { dims: defaultDimsSummary })}
                    </p>
                  )}
                </div>
              )}
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                append({ line_type: 'product', description: '', quantity: 1, unit: 'st', unit_price: 0, vat_rate: null })
              }
            >
              <PlusIcon className="h-4 w-4" />
              {t('add_row')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() =>
                append({ line_type: 'text', description: '', quantity: 0, unit: '', unit_price: 0, vat_rate: null })
              }
            >
              <Bars3BottomLeftIcon className="h-4 w-4" />
              {t('add_text_row')}
            </Button>
          </div>
          {/* Array-level issues (no billable row): the resolver puts them on
              .root for field arrays, older resolver versions on the node. */}
          {(errors.items?.root?.message ?? (errors.items as { message?: string } | undefined)?.message) && (
            <p className="text-sm text-destructive">
              {errors.items?.root?.message ?? (errors.items as { message?: string } | undefined)?.message}
            </p>
          )}
          <div className="pt-2 text-sm text-muted-foreground tabular-nums">
            {t('subtotal_ex_vat', { amount: formatCurrency(subtotal, watchCurrency) })}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('placeholders_hint')}{' '}
            <span className="font-mono">
              {RECURRING_PLACEHOLDER_KEYS.map((key) => `{${key}}`).join(' ')}
            </span>
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('other_card_title')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <Label htmlFor="your_reference">{t('your_reference_label')}</Label>
              <Input id="your_reference" {...register('your_reference')} />
            </div>
            <div>
              <Label htmlFor="our_reference">{t('our_reference_label')}</Label>
              <Input id="our_reference" {...register('our_reference')} />
            </div>
          </div>
          <InvoiceDesignField
            value={watch('invoice_design_id')}
            onChange={(designId) => setValue('invoice_design_id', designId, { shouldDirty: true })}
          />
          <div>
            <Label htmlFor="notes">{t('notes_label')}</Label>
            <Textarea id="notes" rows={3} {...register('notes')} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <Label htmlFor="period_start">{t('period_start_label')}</Label>
              <Input
                id="period_start"
                type="date"
                className="tabular-nums"
                {...register('period_start')}
              />
              {errors.period_start ? (
                <p className="text-sm text-destructive mt-1">{errors.period_start.message}</p>
              ) : (
                <p className="text-xs text-muted-foreground mt-1">{t('period_start_hint')}</p>
              )}
            </div>
          </div>
          {/* Schedule-level default dims (kostnadsställe/projekt): copied onto
              every generated invoice's default_dimensions. */}
          {dimensionsEnabled && (
            <div className="max-w-md">
              <LineDimensionFields dimensions={defaultDims} onChange={setDefaultDimension} />
            </div>
          )}
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {submitFailure && <DialogFailure>{submitFailure}</DialogFailure>}
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button type="submit" disabled={isSubmitting}>
          {schedule
            ? isSubmitting
              ? t('saving')
              : t('save_changes')
            : isSubmitting
              ? t('creating')
              : t('create_schedule')}
        </Button>
      </div>
    </form>
  )
}
