import { cookies } from 'next/headers'
import { getRequestConfig } from 'next-intl/server'
import { IntlErrorCode } from 'next-intl'
import { createLogger } from '@/lib/logger'
import { missingMessageKey } from './report-missing-message'
import { APP_TIME_ZONE, DEFAULT_LOCALE, LOCALE_COOKIE, isLocale, type Locale } from './config'

const log = createLogger('i18n')

export default getRequestConfig(async () => {
  const cookieStore = await cookies()
  const fromCookie = cookieStore.get(LOCALE_COOKIE)?.value
  const locale: Locale = isLocale(fromCookie) ? fromCookie : DEFAULT_LOCALE

  const messages = (await import(`../messages/${locale}.json`)).default

  return {
    locale, messages, timeZone: APP_TIME_ZONE,
    // Server-rendered translations: a missing key is a warning in the server log, not a silent "ns.key".
    onError(error) {
      if (error.code === IntlErrorCode.MISSING_MESSAGE) log.warn('missing message', { key: missingMessageKey(error), locale })
      else log.error('intl error', error)
    },
  }
})
