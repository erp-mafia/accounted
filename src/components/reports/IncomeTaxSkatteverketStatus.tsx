'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { SkatteverketMark } from '@/components/skatteverket/SkatteverketMark'
import { ArrowTopRightOnSquareIcon, ExclamationCircleIcon } from '@/components/icons'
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

/** An upload attempt as the overview route answers it. */
interface Attempt {
  outcome: string
  createdAt: string
  signingUrl: string | null
  errors: string[] | null
  opensOn: string | null
}

interface Upload {
  latest: Attempt | null
  latestSaved: Attempt | null
  /** The books have moved on since the saved underlag was built; null when unknown. */
  stale: boolean | null
}

interface Overview {
  periodId: string
  form: 'INK2' | 'INK3'
  stored: Stored | null
  upload: Upload | null
}

/** Skatteverket's three statuses, by the key of their words in each language. */
const STATUS_KEYS: Record<string, 'status_sent_out' | 'status_filed' | 'status_final_tax'> = {
  'Deklaration utskickad': 'status_sent_out',
  'Deklaration inlämnad': 'status_filed',
  'Slutlig skatt fastställd': 'status_final_tax',
}

/** Answers that mean: connect to Skatteverket with BankID before the call can succeed. */
const CONNECT_CODES = new Set([
  'NOT_CONNECTED',
  'SESSION_EXPIRED',
  'REFRESH_EXHAUSTED',
  'TOKEN_REVOKED',
  'TOKEN_CORRUPTED',
  'MISSING_SCOPE',
])

interface Failure {
  message: string
  connect: boolean
  /** Skatteverket's own findings, when it refused the underlag. */
  errors?: string[]
}

/**
 * The year's income tax return at Skatteverket, through the Inkomstdeklaration
 * 2-4 API: what Skatteverket has registered (read again with a button on the
 * person's own BankID connection) and the send step that puts the INK2 or
 * INK3 in the company's eget utrymme with the deep link to sign it on
 * Mina sidor. Its wording covers what the terms require the product to say
 * (Allmänna villkor Inkomstdeklaration 2-4 avsnitt 8): that sending is not
 * filing, that the return is reviewed and filed with e-legitimation on Mina
 * sidor, whether the underlag was saved and why not, what the deep link is
 * for, and that Skatteverket keeps audit logs for five years. Renders nothing
 * while the API is off here (the overview's 404), for a year or form it does
 * not cover, and when the overview cannot be read: the SRU file and its
 * download are untouched either way.
 */
export function IncomeTaxSkatteverketStatus({ periodId }: { periodId: string }) {
  const t = useTranslations('income_tax_filing')
  const locale = useLocale()
  const { canWrite, lockedTitle } = useViewerLock()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [overview, setOverview] = useState<Overview | null>(null)
  const [checking, setChecking] = useState(false)
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)

  useEffect(() => {
    if (!SKV_ENABLED || !periodId) return
    let cancelled = false
    fetch(`${ROUTES}/overview?fiscal_period_id=${periodId}`)
      .then(async (res) => {
        // 404 while the API is off, 422 for a form it does not take: nothing to show.
        if (!res.ok) return
        const json = (await res.json().catch(() => null)) as {
          data?: { form: 'INK2' | 'INK3'; stored?: Stored | null; upload?: Upload | null }
        } | null
        if (!cancelled && json?.data) {
          setOverview({ periodId, form: json.data.form, stored: json.data.stored ?? null, upload: json.data.upload ?? null })
        }
      })
      .catch(() => {
        // The step is extra: without its overview the page shows what it
        // showed before, and the SRU download is unaffected.
      })
    return () => {
      cancelled = true
    }
  }, [periodId])

  if (!overview || overview.periodId !== periodId) return null
  const { stored, upload } = overview

  const failureOf = (json: { code?: string; errors?: string[] } | null, fallback: string): Failure => ({
    message: getErrorMessage(json, { locale: locale as ErrorLocale, fallback }),
    connect: CONNECT_CODES.has(json?.code ?? ''),
    ...(Array.isArray(json?.errors) && json.errors.length > 0 ? { errors: json.errors } : {}),
  })

  const check = async () => {
    setChecking(true)
    setFailure(null)
    try {
      const res = await fetch(`${ROUTES}/status?fiscal_period_id=${periodId}`)
      const json = (await res.json().catch(() => null)) as
        | { data?: { current: StatusRow | null; checkedAt: string }; code?: string }
        | null
      if (res.ok && json?.data) {
        const checked = { current: json.data.current, checkedAt: json.data.checkedAt }
        setOverview((prev) => (prev ? { ...prev, stored: checked } : prev))
        return
      }
      setFailure(failureOf(json, t('check_failed')))
    } catch {
      setFailure({ message: t('check_failed'), connect: false })
    } finally {
      setChecking(false)
    }
  }

  const post = async (replaceFiled: boolean) => {
    const res = await fetch(`${ROUTES}/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fiscal_period_id: periodId, ...(replaceFiled ? { replace_filed: true } : {}) }),
    })
    const json = (await res.json().catch(() => null)) as
      | {
          data?: { signingUrl: string | null; savedAt: string }
          code?: string
          errors?: string[]
          outcome?: string
          opensOn?: string | null
        }
      | null
    return { res, json }
  }

  const send = async () => {
    setSending(true)
    setFailure(null)
    try {
      let { res, json } = await post(false)
      if (res.status === 409 && json?.code === 'INCOME_TAX_ALREADY_FILED') {
        setSending(false)
        const ok = await confirm({
          title: t('confirm_title'),
          description: getErrorMessage(json, { locale: locale as ErrorLocale, fallback: t('confirm_title') }),
          confirmLabel: t('confirm_action'),
          variant: 'warning',
        })
        if (!ok) return
        setSending(true)
        ;({ res, json } = await post(true))
      }
      if (res.ok && json?.data) {
        const saved: Attempt = {
          outcome: 'saved',
          createdAt: json.data.savedAt,
          signingUrl: json.data.signingUrl,
          errors: null,
          opensOn: null,
        }
        setOverview((prev) => (prev ? { ...prev, upload: { latest: saved, latestSaved: saved, stale: false } } : prev))
        return
      }
      setFailure(failureOf(json, t('send_failed')))
    } catch {
      setFailure({ message: t('send_failed'), connect: false })
    } finally {
      setSending(false)
    }
  }

  const statusWords = (row: StatusRow) => {
    const key = STATUS_KEYS[row.status]
    const status = key ? t(key) : row.status
    return row.statusDatum ? t('status_with_date', { status, date: row.statusDatum }) : status
  }

  const timeOf = (iso: string) =>
    new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'sv-SE', {
      timeZone: 'Europe/Stockholm',
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(iso))

  const saved = upload?.latestSaved ?? null
  const lastNotSaved = upload?.latest && upload.latest.outcome !== 'saved' ? upload.latest : null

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
        {stored && <p className="text-muted-foreground">{t('checked_at', { time: timeOf(stored.checkedAt) })}</p>}
        <p className="text-muted-foreground">{t('intro')}</p>
        <p className="text-muted-foreground">{t('roles')}</p>

        <div className="space-y-2 pt-2">
          <p className="text-muted-foreground">{t('send_intro')}</p>
          <p className="text-muted-foreground">{t('send_signers')}</p>
          {overview.form === 'INK3' && <p className="text-muted-foreground">{t('send_signers_ink3')}</p>}
          <p className="text-muted-foreground">{t('send_audit')}</p>
          {saved && (
            <div className="space-y-2 rounded-lg bg-secondary/25 px-3 py-2 bg-control shadow-raised">
              <p className="text-[13px] font-medium">{t('saved_at', { time: timeOf(saved.createdAt) })}</p>
              {saved.signingUrl ? (
                <>
                  <p className="text-xs leading-snug text-muted-foreground">{t('sign_purpose')}</p>
                  <Button asChild className="gap-2">
                    <a href={saved.signingUrl} target="_blank" rel="noopener noreferrer">
                      <ArrowTopRightOnSquareIcon className="h-4 w-4" />
                      {t('sign_action')}
                    </a>
                  </Button>
                </>
              ) : (
                <p className="text-xs leading-snug text-muted-foreground">{t('no_link')}</p>
              )}
              {upload?.stale === true && <p className="text-xs leading-snug text-foreground">{t('stale')}</p>}
            </div>
          )}
          {lastNotSaved && !failure && (
            <p className="text-muted-foreground">{t('last_attempt_not_saved', { time: timeOf(lastNotSaved.createdAt) })}</p>
          )}
          <p className="text-muted-foreground">{t('send_replace')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button onClick={send} loading={sending} disabled={!canWrite || checking} title={lockedTitle}>
            {t('send_action')}
          </Button>
          <Button variant="outline" onClick={check} loading={checking} disabled={sending}>
            {t('check_action')}
          </Button>
          {failure?.connect && (
            <Button variant="ghost" asChild>
              <Link href="/settings/skatteverket">
                <SkatteverketMark />
                {t('connect_action')}
              </Link>
            </Button>
          )}
        </div>
        {failure && (
          <div role="alert" className="space-y-1 text-destructive">
            <div className="flex items-start gap-2">
              <ExclamationCircleIcon className="mt-1 h-4 w-4 shrink-0" />
              {failure.message}
            </div>
            {failure.errors && (
              <ul className="list-disc space-y-1 pl-10">
                {failure.errors.map((error) => (
                  <li key={error}>{error}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      <DestructiveConfirmDialog {...dialogProps} />
    </section>
  )
}
