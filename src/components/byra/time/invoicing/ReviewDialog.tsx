'use client'

import { useId, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import CustomerCombobox from '@/components/customers/CustomerCombobox'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogConsequence,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import { TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { Label } from '@/components/ui/label'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn, formatAmount } from '@/lib/utils'
import { mapWithConcurrency } from '@/lib/concurrency'
import { dayHeading } from '@/lib/byra/tasks/format'
import { formatHours } from '@/lib/byra/time/hours'
import { LINE_GROUPINGS, rebill, type LineGrouping } from '@/lib/byra/time/invoicing/compute'
import type { InvoicingClient } from '@/lib/byra/time/invoicing/load'
import type { TimeInvoicingReady } from '@/lib/byra/time/invoicing/page'
import { billLineText } from '@/lib/byra/time/invoicing/text'
import { useInvoicingCalls } from './use-invoicing-calls'
import { useAgreementWords } from './words'

/** What becomes of an hour: on this invoice, on the next, or on none. */
const CHOICES = ['now', 'later', 'never'] as const
type Choice = (typeof CHOICES)[number]
/** A column a phone leaves out. */
const WIDE = 'hidden sm:table-cell'

interface ReviewDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  session: number
  client: InvoicingClient | null
  ready: Pick<TimeInvoicingReady, 'prices' | 'customers' | 'personNames'>
  through: string
  companyName: string
  /** Opens the client's agreement, where a missing price is set. */
  onAgreement: (client: InvoicingClient) => void
  /** The page reads again: a draft was made, or hours were taken off. */
  onDone: (message: string | null) => void
}

/** The hours behind a client's invoice, which of them it takes, and the lines it gets. */
export function ReviewDialog(props: ReviewDialogProps) {
  const wordsOf = useAgreementWords()
  const { client } = props
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle data-ph-mask="">{client?.client_name}</DialogTitle>
          <DialogDescription>{client && wordsOf(client.agreement, props.ready.prices.default_hourly_rate)}</DialogDescription>
        </DialogHeader>
        <div key={props.session} className="contents">
          {client && <Review {...props} client={client} />}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function Review({ client, ready, through, companyName, onOpenChange, onAgreement, onDone }: ReviewDialogProps & { client: InvoicingClient }) {
  const t = useTranslations('byra_time_invoicing')
  const locale = useLocale()
  const id = useId()
  const { createDrafts, neverBill, refusalOf } = useInvoicingCalls()
  const [choices, setChoices] = useState<ReadonlyMap<string, Choice>>(new Map())
  const [groupBy, setGroupBy] = useState<LineGrouping>('activity')
  const [customerId, setCustomerId] = useState(client.customer?.id ?? '')
  const [working, setWorking] = useState(false)
  const [failure, setFailure] = useDialogFailure()

  const choiceOf = (entryId: string): Choice => choices.get(entryId) ?? 'now'
  const billable = new Set(client.bill.entry_ids)
  const entries = client.entries.filter((entry) => billable.has(entry.id))
  const now = entries.filter((entry) => choiceOf(entry.id) === 'now').map((entry) => entry.id)
  const never = entries.filter((entry) => choiceOf(entry.id) === 'never').map((entry) => entry.id)
  const bill = rebill(client, ready.prices, { through, entryIds: new Set(now), groupBy })
  const needsCustomer = !customerId && !client.customer_can_be_created
  const canCreate = bill.lines.length > 0 && bill.unpriced.length === 0 && !needsCustomer

  async function submit() {
    setFailure(null)
    setWorking(true)
    const refused = (await mapWithConcurrency(never, 4, neverBill)).find((answer) => answer.failure)?.failure
    if (refused) {
      setWorking(false)
      setFailure(refused)
      return onDone(null)
    }
    if (!canCreate) {
      setWorking(false)
      onDone(null)
      return onOpenChange(false)
    }
    const answer = await createDrafts(through, [
      {
        ...(client.company_id ? { company_id: client.company_id } : { client_name: client.client_name }),
        time_entry_ids: now,
        expected_amount: bill.amount,
        group_by: groupBy,
        ...(customerId ? { customer_id: customerId } : {}),
      },
    ])
    setWorking(false)
    const [made] = answer.data?.clients ?? []
    const reason = answer.failure ?? (made ? refusalOf(made) : t('error'))
    if (reason) {
      setFailure(reason)
      return onDone(null)
    }
    onDone(t('created_toast', { count: 1 }))
    onOpenChange(false)
  }

  return (
    <div className="space-y-5">
      {entries.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={VTH_CLASS} scope="col">{t('col_day')}</th>
                <th className={cn(VTH_CLASS, WIDE)} scope="col">{t('col_who')}</th>
                <th className={cn(VTH_CLASS, WIDE)} scope="col">{t('col_what')}</th>
                <th className={cn(VTH_CLASS, 'text-right')} scope="col">{t('col_hours')}</th>
                <th className={cn(VTH_CLASS, 'w-32 pr-0 sm:w-40')} scope="col">{t('col_choice')}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const choice = choiceOf(entry.id)
                const muted = choice !== 'now' && 'text-muted-foreground'
                const who = (entry.user_id && ready.personNames.get(entry.user_id)) || t('person_unknown')
                const what = [entry.activity ?? t('no_activity'), entry.note].filter(Boolean).join(' · ')
                return (
                  <tr key={entry.id}>
                    <td className={cn(VTD_CLASS, 'max-w-32 align-middle sm:max-w-none sm:whitespace-nowrap', muted)}>
                      {dayHeading(entry.worked_on, locale)}
                      {/* On a phone the person and the work stand under the day, so the choice is on screen. */}
                      <span className="block truncate text-xs text-muted-foreground sm:hidden" data-ph-mask="">
                        {who} · {what}
                      </span>
                    </td>
                    <td className={cn(VTD_CLASS, WIDE, 'max-w-32 truncate align-middle', muted)} data-ph-mask="">{who}</td>
                    <td className={cn(VTD_CLASS, WIDE, 'max-w-56 truncate align-middle', muted)} data-ph-mask="" title={entry.note ?? undefined}>{what}</td>
                    <td className={cn(VTD_CLASS, 'text-right align-middle tabular-nums', muted)}>{formatHours(entry.billable_hours, locale)}</td>
                    <td className={cn(VTD_CLASS, 'py-0.5 pr-0 align-middle')}>
                      <Select value={choice} onValueChange={(value) => setChoices((prev) => new Map(prev).set(entry.id, value as Choice))}>
                        <SelectTrigger className="h-7" aria-label={t('choice_label', { day: dayHeading(entry.worked_on, locale), hours: formatHours(entry.billable_hours, locale) })}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {CHOICES.map((value) => (
                            <SelectItem key={value} value={value}>
                              {t(`choice_${value}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {client.bill.waiting && (
        <p className="text-sm text-muted-foreground">{t('waiting_line', { hours: formatHours(client.bill.waiting.hours, locale), day: dayHeading(client.bill.waiting.until, locale) })}</p>
      )}

      {bill.unpriced.length > 0 ? (
        <p className="text-sm">
          {t('price_missing_line', { activities: bill.unpriced.map((activity) => activity ?? t('hours_no_activity')).join(', ') })}{' '}
          <button type="button" className="font-medium text-foreground underline underline-offset-[3px]" onClick={() => onAgreement(client)}>
            {t('set_price')}
          </button>
        </p>
      ) : (
        <section className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-strong">{t('lines_title')}</h3>
            <SegmentedControl<LineGrouping> value={groupBy} onChange={setGroupBy} options={LINE_GROUPINGS.map((value) => ({ value, label: t(`group_${value}`) }))} aria-label={t('group_label')} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className={VTH_CLASS} scope="col">{t('col_line')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')} scope="col">{t('col_hours')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')} scope="col">{t('col_price')}</th>
                  <th className={cn(VTH_CLASS, 'pr-0 text-right')} scope="col">{t('col_amount')}</th>
                </tr>
              </thead>
              <tbody>
                {bill.lines.map((line, i) => (
                  <tr key={i}>
                    <td className={VTD_CLASS} data-ph-mask="">{billLineText(line, { groupBy, language: client.customer?.language ?? 'sv', personNames: ready.personNames })}</td>
                    <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{line.kind === 'fixed' ? '' : formatHours(line.hours, locale)}</td>
                    <td className={cn(VTD_CLASS, 'text-right tabular-nums')}>{formatAmount(line.unit_price)}</td>
                    <td className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums')}>{formatAmount(line.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colSpan={3} className={cn(TOTAL_TD_CLASS, 'text-left')}>{t('total_excl_vat')}</th>
                  <td className={cn(TOTAL_TD_CLASS, 'pr-0 text-right')}>{formatAmount(bill.amount)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      )}

      <div className="space-y-2">
        <Label htmlFor={`${id}-customer`}>{t('field_customer', { company: companyName })}</Label>
        <CustomerCombobox
          id={`${id}-customer`}
          value={customerId}
          customers={ready.customers}
          onChange={setCustomerId}
          placeholder={client.customer_can_be_created ? t('customer_created') : t('customer_choose')}
          noneLabel={client.customer_can_be_created ? t('customer_created') : undefined}
        />
      </div>

      <DialogFooter>
        {failure ? <DialogFailure>{failure}</DialogFailure> : <DialogConsequence>{t('nothing_sent')}</DialogConsequence>}
        <Button type="button" variant="ghost" disabled={working} onClick={() => onOpenChange(false)}>
          {t('cancel')}
        </Button>
        <Button type="button" loading={working} disabled={!canCreate && never.length === 0} onClick={() => void submit()}>
          {canCreate || never.length === 0 ? t('create_one') : t('save')}
        </Button>
      </DialogFooter>
    </div>
  )
}
