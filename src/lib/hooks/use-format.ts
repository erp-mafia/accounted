'use client'

import { useLocale } from 'next-intl'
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
    /** A date (and time) in the UI language with the given parts, day first in both (intlDateLocale). */
    dateTime: (date: Date, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(intlDateLocale(locale), options).format(date),
  }
}
