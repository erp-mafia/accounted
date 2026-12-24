'use client'

import { useTranslations } from 'next-intl'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

// '' is the default, the first of the month; then the 2nd to the 28th, and 31
// for the last day of every month.
const DAY_OPTIONS = ['', ...Array.from({ length: 27 }, (_, i) => String(i + 2)), '31']

/** A schedule's release_day as the picker holds it: '' for the first of the month. */
export function releaseDayValue(releaseDay: number | null | undefined): string {
  return releaseDay === null || releaseDay === undefined || releaseDay === 1 ? '' : String(releaseDay)
}

/** The picked day as the server takes it (release_day). */
export function releaseDayOf(value: string): number | null {
  return value === '' ? null : Number(value)
}

/**
 * "Bokförs den": the day of the month a deferral's months book on, for
 * "Ny periodisering" and "Ändra periodisering". An upplupen kostnad or intäkt
 * books on each month's last day and has no day to pick.
 */
export function AccrualReleaseDaySelect({
  value,
  onChange,
  className,
}: {
  value: string
  onChange: (value: string) => void
  className?: string
}) {
  const t = useTranslations('accruals')
  // The API and the agent also set the 29th and 30th: a schedule that has one shows it.
  const options = DAY_OPTIONS.includes(value) ? DAY_OPTIONS : [...DAY_OPTIONS.slice(0, -1), value, '31']
  return (
    <Select value={value === '' ? 'default' : value} onValueChange={(v) => onChange(v === 'default' ? '' : v)}>
      <SelectTrigger className={className} aria-label={t('replan_day_label')}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option || 'default'} value={option || 'default'}>
            {option === ''
              ? t('replan_day_default')
              : option === '31'
                ? t('replan_day_last')
                : t('replan_day_option', { day: option })}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
