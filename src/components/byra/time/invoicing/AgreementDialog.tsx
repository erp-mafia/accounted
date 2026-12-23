'use client'

import { useId, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import CustomerCombobox from '@/components/customers/CustomerCombobox'
import { TrashIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogConsequence,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  holdEscapeWhileUnsaved,
  useDialogFailure,
  useEditedSinceOpen,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { activityChoices } from '@/lib/byra/time/activities'
import { AGREEMENT_MODELS, BILLING_INTERVALS, activityKey, type AgreementModel, type BillingInterval } from '@/lib/byra/time/invoicing/compute'
import type { AgreementListRow, TimeInvoicingReady } from '@/lib/byra/time/invoicing/page'
import { TextCombobox } from '../TextCombobox'
import { numberText, priceText, typedNumber } from './price-text'
import { useInvoicingCalls } from './use-invoicing-calls'

interface AgreementDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Which open of the dialog this is: the host counts them. */
  session: number
  /** The client the dialog is about; kept while it closes. */
  row: AgreementListRow | null
  firm: Pick<TimeInvoicingReady, 'prices' | 'customers'>
  /** The firm's own company, whose customers these are. */
  companyName: string
}

/** What a client pays: hourly, a fixed price, or a fixed price up to a number of hours. */
export function AgreementDialog(props: AgreementDialogProps) {
  const t = useTranslations('byra_time_invoicing')
  const { edited, editProps } = useEditedSinceOpen()
  const { row } = props
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent size="form" onEscapeKeyDown={(e) => holdEscapeWhileUnsaved(e, edited())} onPointerDownOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle data-ph-mask="">{t('agreement_title', { client: row?.client_name ?? '' })}</DialogTitle>
        </DialogHeader>
        <div key={props.session} className="contents" {...editProps}>
          {row && <AgreementForm {...props} row={row} />}
        </div>
      </DialogContent>
    </Dialog>
  )
}

interface PriceRow {
  activity: string
  rate: string
}

function AgreementForm({ row, firm, companyName, onOpenChange }: AgreementDialogProps & { row: AgreementListRow }) {
  const t = useTranslations('byra_time_invoicing')
  const locale = useLocale()
  const router = useRouter()
  const id = useId()
  const { saveAgreement } = useInvoicingCalls()
  const { agreement } = row
  const text = (value: number | null | undefined) => numberText(value, locale)

  const [model, setModel] = useState<AgreementModel>(agreement?.model ?? 'hourly')
  const [rate, setRate] = useState(text(agreement?.hourly_rate))
  const [fixed, setFixed] = useState(text(agreement?.fixed_price))
  const [interval, setInterval] = useState<BillingInterval>(agreement?.billing_interval ?? 'month')
  const [included, setIncluded] = useState(text(agreement?.included_hours))
  const [prices, setPrices] = useState<PriceRow[]>(agreement?.activity_prices.map((price) => ({ activity: price.activity, rate: text(price.hourly_rate) })) ?? [])
  const [customerId, setCustomerId] = useState(agreement?.customer_id ?? '')
  const [tried, setTried] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useDialogFailure()

  const hourly = typedNumber(rate, locale)
  const fixedPrice = model === 'hourly' ? null : typedNumber(fixed, locale)
  const hours = model === 'capped' ? typedNumber(included, locale) : null
  const taken = new Set(prices.map((price) => activityKey(price.activity)))
  const choices = activityChoices('client', [...firm.prices.articles.values()].map((article) => article.name), locale).filter((name) => !taken.has(activityKey(name)))
  const firmPriceOf = (activity: string) => firm.prices.articles.get(activityKey(activity))?.hourly_rate ?? firm.prices.default_hourly_rate

  async function save() {
    setFailure(null)
    const activityPrices = prices.map((price) => ({ activity: price.activity, hourly_rate: typedNumber(price.rate, locale) }))
    if (hourly === undefined || fixedPrice === undefined || (model !== 'hourly' && fixedPrice === null) || hours === undefined || (model === 'capped' && hours === null) || activityPrices.some((price) => price.hourly_rate === undefined)) {
      setTried(true)
      return
    }
    setSaving(true)
    const { failure: refused } = await saveAgreement({
      ...(row.company_id ? { company_id: row.company_id } : { client_name: row.client_name }),
      model,
      hourly_rate: hourly,
      fixed_price: fixedPrice,
      billing_interval: model === 'hourly' ? null : interval,
      included_hours: hours,
      activity_prices: activityPrices as Array<{ activity: string; hourly_rate: number | null }>,
      customer_id: customerId || null,
    })
    setSaving(false)
    if (refused) return setFailure(refused)
    router.refresh()
    onOpenChange(false)
  }

  const priceField = (name: string, label: string, value: string, set: (text: string) => void, bad: boolean, placeholder?: string) => (
    <div className="space-y-2">
      <Label htmlFor={`${id}-${name}`}>{label}</Label>
      <Input id={`${id}-${name}`} value={value} inputMode="decimal" autoComplete="off" className="tabular-nums" placeholder={placeholder} aria-invalid={tried && bad} onChange={(e) => set(e.target.value)} />
    </div>
  )
  const ratePlaceholder = firm.prices.default_hourly_rate ? t('firm_price', { rate: priceText(firm.prices.default_hourly_rate) }) : undefined

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <SegmentedControl<AgreementModel>
        value={model}
        onChange={setModel}
        options={AGREEMENT_MODELS.map((value) => ({ value, label: t(`model_${value}`) }))}
        aria-label={t('model_label')}
      />

      <div className="grid gap-4 sm:grid-cols-2">
        {model !== 'hourly' && (
          <>
            {priceField('fixed', t('field_fixed'), fixed, setFixed, !fixedPrice)}
            <div className="space-y-2">
              <Label htmlFor={`${id}-interval`}>{t('field_interval')}</Label>
              <Select value={interval} onValueChange={(value) => setInterval(value as BillingInterval)}>
                <SelectTrigger id={`${id}-interval`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {BILLING_INTERVALS.map((value) => (
                    <SelectItem key={value} value={value}>
                      {t(`interval_${value}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </>
        )}
        {model === 'capped' && priceField('included', t('field_included'), included, setIncluded, !hours)}
        {model !== 'fixed' && priceField('rate', model === 'capped' ? t('field_rate_above') : t('field_rate'), rate, setRate, hourly === undefined, ratePlaceholder)}
      </div>

      <fieldset className="space-y-2">
        <legend className="text-[12px] font-medium leading-4 text-foreground">{model === 'hourly' ? t('activities_hourly') : t('activities_fixed')}</legend>
        {prices.map((price, i) => {
          const fallback = firmPriceOf(price.activity)
          return (
            <div key={price.activity} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm">{price.activity}</span>
              <Input
                value={price.rate}
                inputMode="decimal"
                autoComplete="off"
                className="w-32 text-right tabular-nums"
                placeholder={fallback ? priceText(fallback) : undefined}
                aria-label={t('activity_price_label', { activity: price.activity })}
                aria-invalid={tried && typedNumber(price.rate, locale) === undefined}
                onChange={(e) => setPrices((rows) => rows.map((other, j) => (j === i ? { ...other, rate: e.target.value } : other)))}
              />
              <Button type="button" size="icon" variant="ghost" aria-label={t('activity_remove', { activity: price.activity })} onClick={() => setPrices((rows) => rows.filter((_, j) => j !== i))}>
                <TrashIcon className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          )
        })}
        <TextCombobox
          text=""
          options={choices.map((name) => ({ id: name, label: name }))}
          onPick={(option) => setPrices((rows) => [...rows, { activity: option.label, rate: '' }])}
          onFreeText={(name) => name && !taken.has(activityKey(name)) && setPrices((rows) => [...rows, { activity: name.slice(0, 120), rate: '' }])}
          freeLabel={(name) => t('activity_own', { name })}
          placeholder={t('activity_add')}
          aria-label={t('activity_add')}
        />
      </fieldset>

      <div className="space-y-2">
        <Label htmlFor={`${id}-customer`}>{t('field_customer', { company: companyName })}</Label>
        <CustomerCombobox id={`${id}-customer`} value={customerId} customers={firm.customers} onChange={setCustomerId} placeholder={t('customer_auto')} noneLabel={t('customer_auto')} />
      </div>

      <DialogFooter>
        {failure ? <DialogFailure>{failure}</DialogFailure> : <DialogConsequence>{tried ? t('check_fields') : t('agreement_consequence')}</DialogConsequence>}
        <Button type="button" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
          {t('cancel')}
        </Button>
        <Button type="submit" loading={saving}>
          {t('agreement_save')}
        </Button>
      </DialogFooter>
    </form>
  )
}
