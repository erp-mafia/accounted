'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { ReportExportMenu } from '@/components/reports/ReportExportMenu'
import { VatRegistrationFigures } from '@/components/reports/VatRegistrationFigures'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { TOOLBAR_FIELD_CLASS } from '@/components/ui/toolbar-search'
import { stockholmYearMonth } from '@/lib/dates/iso'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { useVatRegistrations } from '@/lib/reference-data/hooks'
import { PERIODS_PER_YEAR, registrationPeriodType } from '@/lib/vat/registration-report/period'
import type { VatRegistrationReport } from '@/lib/vat/registration-report/types'
import { cn } from '@/lib/utils'
import { getCountryName } from '@/lib/vat/country-codes'
import { lastEndedCalendarPeriod } from '@/lib/vat/period-defaults'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'
import type { MomsPeriod } from '@/types'

/**
 * Moms i andra länder: the figures one VAT registration has to declare for a
 * period (lib/vat/registration-report/), to type into that country's own
 * return. `?registration=` opens on one, as the link in Inställningar does.
 */

const PERIOD_TYPES: readonly MomsPeriod[] = ['monthly', 'quarterly', 'yearly']

function Picker<T extends string>({ label, value, options, onPick }: {
  label: string
  value: T
  options: ReadonlyArray<{ value: T; text: string }>
  onPick: (value: T) => void
}) {
  return (
    <Select value={value} onValueChange={(picked) => onPick(picked as T)}>
      <SelectTrigger className={cn(TOOLBAR_FIELD_CLASS, 'w-auto gap-1.5')} aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function FiguresLoading() {
  return (
    <LateReveal className="space-y-3">
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-40 w-full" />
    </LateReveal>
  )
}

export function VatRegistrationReportView() {
  const t = useTranslations('vat_registration_report')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const linked = useSearchParams().get('registration')
  const [picked, setPicked] = useState<string | null>(null)
  const { registrations, isLoading, error, refresh } = useVatRegistrations()

  if (isLoading) return <FiguresLoading />
  if (error && registrations.length === 0) return <LoadError title={t('load_failed')} onRetry={() => void refresh()} />

  const byId = (id: string | null) => registrations.find((row) => row.vat_registration_id === id)
  const registration = byId(picked) ?? byId(linked) ?? registrations.find((row) => !row.archived) ?? registrations[0]
  if (!registration) {
    return <EmptyState title={t('none_title')} description={t('none_text')} actionLabel={t('none_action')} actionHref="/settings/tax" />
  }

  const name = ({ country, vat_number, archived }: VatRegistrationDto) =>
    t(archived ? 'registration_archived' : 'registration_name', { country: getCountryName(country, locale), number: vat_number })
  return (
    // Keyed: another country starts on its own period length.
    <PeriodFigures key={registration.vat_registration_id} registration={registration}>
      <Picker
        label={t('registration_label')}
        value={registration.vat_registration_id}
        options={registrations.map((row) => ({ value: row.vat_registration_id, text: name(row) }))}
        onPick={setPicked}
      />
    </PeriodFigures>
  )
}

/** The period that ended most recently: the one a return is due for. */
function lastEnded(type: MomsPeriod): { type: MomsPeriod; year: number; period: number } {
  if (type === 'yearly') return { type, year: stockholmYearMonth().year - 1, period: 1 }
  return { type, ...lastEndedCalendarPeriod(type) }
}

function PeriodFigures({ registration, children }: { registration: VatRegistrationDto; children: ReactNode }) {
  const t = useTranslations('vat_registration_report')
  const errorLocale = useLocale() as ErrorLocale
  const { dateTime } = useFormat()
  const [{ type, year, period }, setChoice] = useState(() => lastEnded(registrationPeriodType(registration.country)))

  // Outcome tagged with the key it was requested under, so a late answer
  // never paints over the period picked since.
  const [result, setResult] = useState<{ key: string; report?: VatRegistrationReport; failure?: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const query = new URLSearchParams({
    vat_registration_id: registration.vat_registration_id,
    period_type: type,
    year: String(year),
    period: String(period),
  }).toString()
  const requestKey = `${query}#${attempt}`
  useEffect(() => {
    let cancelled = false
    fetch(`/api/reports/vat-registration?${query}`)
      .then(async (response) => {
        const json = await response.json().catch(() => ({}))
        if (cancelled) return
        setResult(
          response.ok
            ? { key: requestKey, report: json.data as VatRegistrationReport }
            : { key: requestKey, failure: getErrorMessage(json, { statusCode: response.status, locale: errorLocale }) },
        )
      })
      .catch(() => {
        if (!cancelled) setResult({ key: requestKey, failure: t('load_failed') })
      })
    return () => {
      cancelled = true
    }
  }, [query, requestKey, errorLocale, t])

  const periodName = (number: number) => {
    if (type === 'quarterly') return t(`quarter_${number}`)
    const month = dateTime(new Date(Date.UTC(year, number - 1, 15)), { month: 'long' })
    return month.charAt(0).toUpperCase() + month.slice(1)
  }
  const numbers = Array.from({ length: PERIODS_PER_YEAR[type] }, (_, index) => index + 1)
  const thisYear = stockholmYearMonth().year
  const shown = result?.key === requestKey ? result : null

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {children}
        <Picker
          label={t('period_type_label')}
          value={type}
          options={PERIOD_TYPES.map((value) => ({ value, text: t(`period_type_${value}`) }))}
          onPick={(value) => setChoice(lastEnded(value))}
        />
        <Picker
          label={t('year_label')}
          value={String(year)}
          options={Array.from({ length: 5 }, (_, index) => String(thisYear - index)).map((value) => ({ value, text: value }))}
          onPick={(value) => setChoice({ type, year: Number(value), period })}
        />
        {numbers.length > 1 && (
          <Picker
            label={t('period_label')}
            value={String(period)}
            options={numbers.map((number) => ({ value: String(number), text: periodName(number) }))}
            onPick={(value) => setChoice({ type, year, period: Number(value) })}
          />
        )}
        <ReportExportMenu items={[{ format: 'xlsx', href: `/api/reports/vat-registration/xlsx?${query}` }]} />
      </div>

      {!shown ? (
        <FiguresLoading />
      ) : shown.report ? (
        <VatRegistrationFigures report={shown.report} />
      ) : (
        <LoadError title={shown.failure ?? t('load_failed')} onRetry={() => setAttempt((count) => count + 1)} />
      )}
    </div>
  )
}
