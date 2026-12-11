'use client'

import dynamic from 'next/dynamic'
import { use, type ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import type { Locale } from '@/i18n/config'

const Nothing = () => null

/**
 * The catalog of each language, a script file of its own. `Preload` draws
 * nothing: next/dynamic is what names a file for preloading in the document,
 * so it is fetched beside the page's other scripts and not after them.
 */
const CATALOGS = {
  sv: {
    load: () => import('@/messages/sv.json').then((file) => file.default),
    Preload: dynamic(() => import('@/messages/sv.json').then(() => Nothing)),
  },
  en: {
    load: () => import('@/messages/en.json').then((file) => file.default),
    Preload: dynamic(() => import('@/messages/en.json').then(() => Nothing)),
  },
} satisfies Record<Locale, unknown>

type Messages = Record<string, unknown>

const loading = new Map<Locale, Promise<Messages>>()

/** The catalog, fetched once per tab. A fetch that failed is tried again by the next render. */
function catalogOf(locale: Locale): Promise<Messages> {
  const started = loading.get(locale)
  if (started) return started
  const catalog: Promise<Messages> = CATALOGS[locale].load()
  catalog.catch(() => loading.delete(locale))
  loading.set(locale, catalog)
  return catalog
}

/**
 * Gives every client component below it the full message catalog of one
 * language. Rendered on the server too, so the document arrives translated.
 *
 * No Suspense boundary on purpose: in the browser the page waits for its texts
 * as it waits for its other scripts, and nothing is shown without them.
 */
export function MessageCatalog({ locale, children }: { locale: Locale; children: ReactNode }) {
  const messages = use(catalogOf(locale))
  const { Preload } = CATALOGS[locale]
  // A copy, so that every answer from the server (a page load, a
  // router.refresh()) brings new messages, as it does when they come with the
  // page: `t` then changes, and the pages that read their data again when it
  // does (Tillgångar and Nyckeltal, on a click on their own menu row) still do.
  return (
    <NextIntlClientProvider locale={locale} messages={{ ...messages }}>
      {typeof window === 'undefined' ? <Preload /> : null}
      {children}
    </NextIntlClientProvider>
  )
}
