'use client'

import { useLocale } from 'next-intl'
import { APP_TIME_ZONE } from '@/i18n/config'
import { formatDateLong as formatDateLongRaw, formatFileSize as formatFileSizeRaw, intlDateLocale } from '@/lib/utils'

/**
 * Client-side hook returning locale-aware formatters.
 *
 * Currency stays SEK with sv-SE conventions (1 234,56 kr) regardless of UI
 * language: that's the Swedish accounting standard, not a UI string.
 * formatDate (ISO yyyy-MM-dd) is locale-independent and exported directly
 * from lib/utils.
 */
export function useFormat() {
  const locale = useLocale()
  return {
    locale,
    formatDateLong: (date: Date | string) => formatDateLongRaw(date, locale),
    formatFileSize: (bytes: number) => formatFileSizeRaw(bytes, locale),
    /**
     * A moment in the UI language with the given parts, day first in both
     * (intlDateLocale) and in Swedish time wherever it is written: the server
     * runs in UTC and a reader can be in any zone. Options may name another.
     */
    dateTime: (date: Date, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(intlDateLocale(locale), { timeZone: APP_TIME_ZONE, ...options }).format(date),
  }
}
