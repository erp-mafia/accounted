import type { useTranslations } from 'next-intl'
import type { SIEVoucherMonths } from '@/lib/import/types'

type Translate = ReturnType<typeof useTranslations<'import'>>

/** Where the rows dated in another month than their verifikat are booked, as chosen (lib/import/sie-voucher-months.ts). */
export function rowMonthsText(t: Translate, months: SIEVoucherMonths, byMonth: boolean): string {
  const onTheirDate = months.vouchers - months.outside
  if (!byMonth) return onTheirDate ? t('rows_by_month_off', { count: onTheirDate }) : ''
  const whole = months.movable - months.split
  return [
    months.split ? t('rows_by_month_split', { count: months.split }) : '',
    whole ? t('rows_by_month_whole', { count: whole }) : '',
    months.kept ? t('rows_by_month_kept', { count: months.kept }) : '',
  ].filter(Boolean).join(' ')
}

/** What the import is refused for unless the rows are booked in their own month: verifikat that fall in the year only by them. */
export function rowMonthsStop(t: Translate, months: SIEVoucherMonths, byMonth: boolean): string | null {
  return !byMonth && months.outside ? t('rows_by_month_outside', { count: months.outside }) : null
}
