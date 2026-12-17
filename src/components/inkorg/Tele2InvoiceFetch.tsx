'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import Link from 'next/link'
import BankFetch from '@/components/banking/BankFetch'
import { INKORG_FOCUS_QUERY, INKORG_HREF } from '@/lib/inkorg/flag'
import { formatCurrency } from '@/lib/utils'

interface ReviewRow {
  key: string
  number: string | null
  date: string | null
  dueDate: string | null
  total: number | null
  vat: number | null
  fileName: string
  filed: boolean
}

interface Filing {
  key: string
  number: string | null
  date: string | null
  total: number | null
  fileName: string
  outcome: 'filed' | 'already' | 'failed'
  inboxItemId?: string
}

/**
 * Hämta fakturor från Tele2: BankID login on Mitt Tele2 through the private browser worker, then a
 * review of the fetched invoices before the chosen ones are filed in the Inkorg (supplier
 * invoices from Tele2; nothing is booked). Each filed invoice links to its Inkorg item, where it is
 * registered for payment. Hidden when the worker is off.
 */
export default function Tele2InvoiceFetch({ disabled = false, onFiled, onOpenItem }: {
  disabled?: boolean
  onFiled: () => void
  /** Open a filed invoice's Inkorg item in place; without it the link goes to the Inkorg page. */
  onOpenItem?: (inboxItemId: string) => void
}) {
  const t = useTranslations('import')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [review, setReview] = useState<ReviewRow[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<Filing[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function openReview(id: string) {
    setError(null); setResults(null)
    const response = await fetch(`/api/import/tele2/${id}/invoices`, { cache: 'no-store' })
    const body = await response.json().catch(() => null)
    if (!response.ok) { setError(t('tele2_review_failed')); return }
    const rows = body.data as ReviewRow[]
    setSessionId(id)
    setReview(rows)
    setChosen(new Set(rows.filter(r => !r.filed).map(r => r.key)))
  }

  async function close() {
    const id = sessionId
    setSessionId(null); setReview(null); setChosen(new Set())
    if (id) await fetch(`/api/import/tele2/${id}`, { method: 'DELETE', keepalive: true }).catch(() => { /* The worker's TTL closes it anyway. */ })
  }

  async function fileChosen() {
    if (!sessionId || chosen.size === 0) return
    setBusy(true); setError(null)
    try {
      const response = await fetch(`/api/import/tele2/${sessionId}/file-invoices`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: [...chosen] }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) { setError(t('tele2_file_failed')); return }
      setResults(body.data as Filing[])
      setSessionId(null); setReview(null)
      onFiled()
    } catch { setError(t('tele2_file_failed')) } finally { setBusy(false) }
  }

  const toggle = (key: string, on: boolean) => setChosen(prev => {
    const next = new Set(prev)
    if (on) next.add(key); else next.delete(key)
    return next
  })
  const label = (r: Pick<ReviewRow, 'date' | 'number' | 'total'>) =>
    [r.date ?? t('tele2_review_no_date'), r.number ?? t('tele2_review_no_number'), r.total === null ? null : formatCurrency(r.total)].filter(Boolean).join(' · ')

  return <div className="space-y-3 text-left">
    {!review && <BankFetch bank="tele2" disabled={disabled || busy} onReady={openReview} />}
    {review && <section className="space-y-3 rounded-lg border p-4" aria-label={t('tele2_review_title')}>
      <div className="font-medium">{t('tele2_review_title')}</div>
      {review.length === 0 ? <div className="text-sm text-muted-foreground">{t('tele2_review_none')}</div> : <>
        <div className="text-sm text-muted-foreground">{t('tele2_review_description')}</div>
        <ul className="space-y-1.5 text-sm">
          {review.map(r => <li key={r.key} className="flex items-start gap-2">
            <Checkbox checked={chosen.has(r.key)} disabled={busy} aria-label={r.number ?? r.fileName}
              onCheckedChange={v => toggle(r.key, v === true)} />
            <span className="tabular-nums">
              {label(r)}{r.filed ? ` · ${t('tele2_outcome_already')}` : ''}
              {' · '}<a className="underline" href={`/api/import/tele2/${sessionId}/invoices?key=${encodeURIComponent(r.key)}`} target="_blank" rel="noreferrer">{t('tele2_review_open')}</a>
            </span>
          </li>)}
        </ul>
      </>}
      <div className="flex flex-wrap gap-2">
        {review.length > 0 && <Button disabled={busy || chosen.size === 0} loading={busy} onClick={() => void fileChosen()}>{t('tele2_file', { count: chosen.size })}</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => void close()}>{t('tele2_review_cancel')}</Button>
      </div>
    </section>}
    {error && <div role="alert" className="text-sm text-destructive">{error}</div>}
    {results && <div role="status" className="space-y-1 text-sm">
      <div className="font-medium">{t('tele2_summary', {
        filed: results.filter(r => r.outcome === 'filed').length,
        already: results.filter(r => r.outcome === 'already').length,
        failed: results.filter(r => r.outcome === 'failed').length,
      })}</div>
      <ul className="space-y-0.5">
        {results.map(r => <li key={r.key} className="tabular-nums">
          {label(r)} · {t(`tele2_outcome_${r.outcome}`)}
          {r.inboxItemId && <>{' · '}{onOpenItem
            ? <button type="button" className="underline" onClick={() => onOpenItem(r.inboxItemId!)}>{t('tele2_register')}</button>
            : <Link className="underline" href={`${INKORG_HREF}?${new URLSearchParams({ [INKORG_FOCUS_QUERY]: r.inboxItemId })}`}>{t('tele2_register')}</Link>}</>}
        </li>)}
      </ul>
    </div>}
  </div>
}
