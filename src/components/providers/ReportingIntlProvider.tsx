'use client'

import type { ComponentProps } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { reportIntlError } from '@/i18n/report-missing-message'

/**
 * NextIntlClientProvider that reports missing messages (src/i18n/report-missing-message.ts).
 * A client component, because the error handler is a function a server component cannot pass.
 */
export function ReportingIntlProvider(props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'onError'>) {
  return <NextIntlClientProvider {...props} onError={reportIntlError} />
}
