'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { Button } from '@/components/ui/button'
import { ExclamationCircleIcon } from '@/components/icons'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

const SKV_ENABLED = ENABLED_EXTENSION_IDS.has('skatteverket')
const ROUTES = '/api/extensions/ext/skatteverket/income-tax'

/** Skatteverket's row for the year (Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04 avsnitt 4.3). */
interface StatusRow {
  raTom: string
  deklarationstyp: string
  status: string
  statusDatum: string | null
}

interface Stored {
  current: StatusRow | null
  checkedAt: string
}

/** Skatteverket's three statuses, by the key of their words in each language. */
const STATUS_KEYS: Record<string, 'status_sent_out' | 'status_filed' | 'status_final_tax'> = {
  'Deklaration utskickad': 'status_sent_out',
  'Deklaration inlämnad': 'status_filed',
  'Slutlig skatt fastställd': 'status_final_tax',
}

/** Answers that mean: connect to Skatteverket with BankID before the status can be read. */
const CONNECT_CODES = new Set([
  'NOT_CONNECTED',
  'SESSION_EXPIRED',
  'REFRESH_EXHAUSTED',
  'TOKEN_REVOKED',
  'TOKEN_CORRUPTED',
  'MISSING_SCOPE',
])

/**
 * What Skatteverket has registered for the year's income tax return, read
 * through the Inkomstdeklaration 2-4 API: the last status the company read,
 * and a button to read it again with the person's own BankID connection.
 * Renders nothing while the API is off here (the overview route's 404), for
 * a year or form it does not cover, and when the read fails: the SRU file
 * and its download are untouched either way.
 */
export function IncomeTaxSkatteverketStatus({ periodId }: { periodId: string }) {
  const t = useTranslations('income_tax_filing')
  const locale = useLocale()
  const [loaded, setLoaded] = useState<{ periodId: string; stored: Stored | null } | null>(null)
  const [checking, setChecking] = useState(false)
  const [failure, setFailure] = useState<{ message: string; connect: boolean } | null>(null)

  useEffect(() => {
    if (!SKV_ENABLED || !periodId) return
    let cancelled = false
    fetch(`${ROUTES}/overview?fiscal_period_id=${periodId}`)
      .then(async (res) => {
        // 404 while the API is off, 422 for a form it does not take: nothing to show.
        if (!res.ok) return
        const json = (await res.json().catch(() => null)) as { data?: { stored?: Stored | null } } | null
        if (!cancelled && json?.data) setLoaded({ periodId, stored: json.data.stored ?? null })
      })
      .catch(() => {
        // The step is extra: without its overview the page shows what it
        // showed before, and the SRU download is unaffected.
      })
    return () => {
      cancelled = true
    }
  }, [periodId])

  if (!loaded || loaded.periodId !== periodId) return null
  const stored = loaded.stored

  const check = async () => {
    setChecking(true)
    setFailure(null)
    try {
      const res = await fetch(`${ROUTES}/status?fiscal_period_id=${periodId}`)
      const json = (await res.json().catch(() => null)) as
        | { data?: { current: StatusRow | null; checkedAt: string }; code?: string }
        | null
      if (res.ok && json?.data) {
        setLoaded({ periodId, stored: { current: json.data.current, checkedAt: json.data.checkedAt } })
        return
      }
      setFailure({
        message: getErrorMessage(json, { locale: locale as ErrorLocale, fallback: t('check_failed') }),
        connect: CONNECT_CODES.has(json?.code ?? ''),
      })
    } catch {
      setFailure({ message: t('check_failed'), connect: false })
    } finally {
      setChecking(false)
    }
  }

  const statusWords = (row: StatusRow) => {
    const key = STATUS_KEYS[row.status]
    const status = key ? t(key) : row.status
    return row.statusDatum ? t('status_with_date', { status, date: row.statusDatum }) : status
  }

  const checkedAt = stored
    ? new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'sv-SE', {
        timeZone: 'Europe/Stockholm',
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date(stored.checkedAt))
    : null

  return (
    <section>
      <div className="mb-1 flex items-center gap-2 px-1">
        <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('title')}</h3>
        <div className="h-px flex-1 bg-border/60" />
      </div>
      <div className="space-y-2 px-1 pt-2 text-sm">
        <p className="font-medium">
          {stored === null ? t('never_checked') : stored.current ? statusWords(stored.current) : t('none_listed')}
        </p>
        {checkedAt && <p className="text-muted-foreground">{t('checked_at', { time: checkedAt })}</p>}
        <p className="text-muted-foreground">{t('intro')}</p>
        <p className="text-muted-foreground">{t('roles')}</p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button variant="outline" onClick={check} loading={checking}>
            {t('check_action')}
          </Button>
          {failure?.connect && (
            <Button variant="ghost" asChild>
              <Link href="/settings/skatteverket">{t('connect_action')}</Link>
            </Button>
          )}
        </div>
        {failure && (
          <div role="alert" className="flex items-start gap-2 text-destructive">
            <ExclamationCircleIcon className="mt-1 h-4 w-4 shrink-0" />
            {failure.message}
          </div>
        )}
      </div>
    </section>
  )
}
