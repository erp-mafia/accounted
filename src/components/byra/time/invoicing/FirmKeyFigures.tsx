'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { KpiViewSwitch } from '@/components/byra/KpiViewSwitch'
import { ContextPicker } from '@/components/common/ContextPicker'
import { ChartBarIcon, ClockIcon } from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { LIST_BLEED_CLASS, QUIET_LINK_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { EmptyState } from '@/components/ui/empty-state'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { formatHours } from '@/lib/byra/time/hours'
import { EARNED_PRESETS, type Earned, type EarnedPreset, type MonthPeriod } from '@/lib/byra/time/invoicing/earned'
import type { ByraKeyFigures } from '@/lib/byra/time/invoicing/key-figures'
import type { ByraEarnings } from '@/lib/byra/time/invoicing/load-earned'
import { monthSpan } from '@/lib/byra/time/invoicing/text'
import { cn, formatCurrency, formatMonth, formatRowAmount } from '@/lib/utils'
import { useAgreementWords } from './words'

const WHOLE_KRONOR = { maximumFractionDigits: 0 } as const
const NUMBER = 'text-right tabular-nums'
const INVOICING = '/byra/time/invoicing'

/** Nyckeltal for the firm itself: what its clients give for the hours worked. */
export function FirmKeyFigures({ data }: { data: ByraKeyFigures }) {
  const t = useTranslations('byra_key_figures')
  const locale = useLocale()
  const router = useRouter()
  const [navigating, startNavigation] = useTransition()
  const { earnings, refusal, preset, periods } = data

  const periodName = (id: EarnedPreset, period: MonthPeriod) =>
    id === 'quarter' ? t('quarter', { quarter: Math.ceil(Number(period.to.slice(5, 7)) / 3), year: period.to.slice(0, 4) }) : monthSpan(period.from, period.to, locale)

  return (
    <div className={cn('space-y-8 transition-opacity duration-150', navigating && 'opacity-60')}>
      <div className="flex flex-wrap items-center gap-2">
        <KpiViewSwitch view="firm" />
        {earnings && (
          <div className="ml-auto">
            <ContextPicker
              items={EARNED_PRESETS.map((id) => ({ id, label: t(`period_${id}`), annotation: periodName(id, periods[id]) }))}
              value={preset}
              onChange={(id) => startNavigation(() => router.replace(`/byra/kpi?view=firm&period=${id}`, { scroll: false }))}
              triggerLabel={<span className="inline-block first-letter:uppercase">{periodName(preset, periods[preset])}</span>}
              ariaLabel={t('period_picker')}
            />
          </div>
        )}
      </div>

      {refusal ? (
        <AttnLine>{locale === 'en' ? refusal.messageEn : refusal.messageSv}</AttnLine>
      ) : !earnings ? (
        <EmptyState icon={ChartBarIcon} title={t('setup_title')} description={t('setup_description')} actionLabel={t('setup_action')} actionHref={INVOICING} />
      ) : (
        <Figures earnings={earnings} firmRate={data.firmRate} began={earnings.period.from > periods[preset].from} />
      )}
    </div>
  )
}

type Split = 'client' | 'activity'

function Figures({ earnings, firmRate, began }: { earnings: ByraEarnings; firmRate: number | null; began: boolean }) {
  const t = useTranslations('byra_key_figures')
  const locale = useLocale()
  const agreementWords = useAgreementWords()
  const [split, setSplit] = useState<Split>('client')
  const { total, time, to_invoice: open, clients, activities } = earnings
  const kronor = (amount: number) => formatCurrency(amount, 'SEK', WHOLE_KRONOR)
  const hours = (value: number) => formatHours(value, locale)
  const withoutPrice = clients.filter((client) => client.unpriced.length > 0).length

  const tiles = [
    {
      label: t('earned_label'),
      value: total.per_hour === null ? '-' : kronor(total.per_hour),
      detail: total.per_hour === null ? null : t('earned_detail', { amount: kronor(total.amount), hours: hours(total.hours) }),
    },
    {
      label: t('billable_label'),
      value: time.billable_share === null ? '-' : t('percent', { share: time.billable_share }),
      detail: time.billable_share === null ? null : t('billable_detail', { billable: hours(time.billable_hours), worked: hours(time.worked_hours) }),
    },
    {
      label: t('open_label'),
      value: kronor(open.amount),
      detail:
        open.clients === 0 ? (
          t('open_none', { month: formatMonth(open.through, locale) })
        ) : (
          <Link href={INVOICING} className={QUIET_LINK_CLASS}>
            {t('open_detail', { hours: hours(open.hours), month: formatMonth(open.through, locale), count: open.clients })}
          </Link>
        ),
    },
  ]
  const figures = (row: Earned) => (
    <>
      <td className={cn(TD_CLASS, NUMBER)}>{hours(row.hours)}</td>
      <td className={cn(TD_CLASS, NUMBER)}>{row.per_hour === null ? '-' : formatRowAmount(row.amount, 'SEK', WHOLE_KRONOR)}</td>
      <td className={cn(TD_CLASS, NUMBER, 'font-medium text-foreground')}>
        {row.per_hour === null ? <span className="font-normal text-muted-foreground">{t('no_price')}</span> : formatRowAmount(row.per_hour, 'SEK', WHOLE_KRONOR)}
      </td>
    </>
  )

  return (
    <>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-4 border-t-hairline border-b-hairline py-4 sm:grid-cols-3">
        {tiles.map((tile) => (
          <div key={tile.label} className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">{tile.label}</dt>
            <dd className="mt-1 font-display text-2xl tabular-nums text-strong">{tile.value}</dd>
            {tile.detail && <dd className="mt-1 text-xs tabular-nums text-muted-foreground">{tile.detail}</dd>}
          </div>
        ))}
      </dl>

      {clients.length === 0 ? (
        <EmptyState icon={ClockIcon} title={t('empty_title')} description={t('empty_description')} actionLabel={t('empty_action')} actionHref="/byra/time" />
      ) : (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-foreground">{t(split === 'client' ? 'by_client_title' : 'by_activity_title')}</h2>
            <SegmentedControl<Split>
              value={split}
              onChange={setSplit}
              options={[
                { value: 'client', label: t('by_client') },
                { value: 'activity', label: t('by_activity') },
              ]}
              aria-label={t('split_label')}
            />
          </div>
          {withoutPrice > 0 && <AttnLine action={{ label: t('set_price'), href: `${INVOICING}?tab=agreements` }}>{t('without_price', { count: withoutPrice })}</AttnLine>}
          <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={TH_CLASS}>{t(split === 'client' ? 'col_client' : 'col_activity')}</th>
                  {split === 'client' && <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_agreement')}</th>}
                  <th className={cn(TH_CLASS, 'text-right')}>{t('col_hours')}</th>
                  <th className={cn(TH_CLASS, 'text-right')}>{t('col_earned')}</th>
                  <th className={cn(TH_CLASS, 'text-right')}>{t('col_per_hour')}</th>
                </tr>
              </thead>
              <tbody>
                {split === 'client'
                  ? clients.map((client) => (
                      <tr key={client.key}>
                        <td className={cn(TD_CLASS, 'max-w-36 truncate font-medium text-foreground sm:max-w-none')} title={client.client_name} data-ph-mask="">
                          {client.client_name}
                        </td>
                        <td className={cn(TD_CLASS, 'hidden text-muted-foreground sm:table-cell')}>{agreementWords(client.agreement, firmRate)}</td>
                        {figures(client)}
                      </tr>
                    ))
                  : activities.map((row) => (
                      <tr key={row.activity ?? ''}>
                        <td className={cn(TD_CLASS, 'max-w-36 truncate sm:max-w-none', row.activity === null ? 'text-muted-foreground' : 'font-medium text-foreground')}>
                          {row.activity ?? t('no_activity')}
                        </td>
                        {figures(row)}
                      </tr>
                    ))}
              </tbody>
            </table>
          </div>
          <p className="text-sm text-muted-foreground">
            {began && `${t('began', { month: formatMonth(earnings.period.from, locale, { year: true }) })} `}
            <Link href={`${INVOICING}?tab=agreements`} className={QUIET_LINK_CLASS}>
              {t('change_agreements')}
            </Link>
          </p>
        </section>
      )}
    </>
  )
}
