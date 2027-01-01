'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import BankFetch from '@/components/banking/BankFetch'
import { useEmployees } from '@/lib/reference-data/hooks'
import { formatCurrency } from '@/lib/utils'

interface ReviewRow {
  number: string
  kind: 'receipt' | 'invoice'
  date: string
  total: number
  vat: number
  phone: string | null
  periodFrom: string | null
  periodTo: string | null
  fileName: string
  archived: boolean
  description: string
  expense_account: string
  registered: boolean
  hasDetailedSpecification: boolean
  specFileName?: string
}

interface Registration {
  number: string
  date: string
  total: number
  fileName: string
  outcome: 'registered' | 'already_registered' | 'failed'
  error?: string
}

const OWNER = 'owner'

/**
 * Hämta kvitton från Hallon: BankID login through the private browser worker, then a review of the
 * fetched receipts (choose which, and who paid) before any utlägg is created. Hidden when the
 * worker is off.
 */
export default function HallonExpenseFetch({ disabled, onRegistered, ownerName }: { disabled: boolean; onRegistered: () => void; ownerName: string }) {
  const t = useTranslations('expense_claims')
  const { employees } = useEmployees()
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [review, setReview] = useState<ReviewRow[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [payer, setPayer] = useState<string>(OWNER)
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<Registration[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Unnamed, the server stores the noun the other doors use (ownerFallbackName).
  const ownerLabel = ownerName.trim() ? `${ownerName.trim()} (${t('hallon_owner')})` : t('form_claimant_owner')

  async function openReview(id: string) {
    setError(null); setResults(null)
    const response = await fetch(`/api/import/hallon/${id}/receipts`, { cache: 'no-store' })
    const body = await response.json().catch(() => null)
    if (!response.ok) { setError(t('hallon_review_failed')); return }
    const rows = body.data as ReviewRow[]
    setSessionId(id)
    setReview(rows)
    setChosen(new Set(rows.filter(r => !r.registered).map(r => r.number)))
  }

  async function close() {
    const id = sessionId
    setSessionId(null); setReview(null); setChosen(new Set())
    if (id) await fetch(`/api/import/hallon/${id}`, { method: 'DELETE', keepalive: true }).catch(() => { /* The worker's TTL closes it anyway. */ })
  }

  async function register() {
    if (!sessionId || chosen.size === 0) return
    setBusy(true); setError(null)
    try {
      const response = await fetch(`/api/import/hallon/${sessionId}/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          numbers: [...chosen],
          ...(payer === OWNER ? (ownerName.trim() ? { claimant_name: ownerName.trim() } : {}) : { employee_id: payer }),
        }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) { setError(t('hallon_register_failed')); return }
      setResults(body.data as Registration[])
      setSessionId(null); setReview(null)
      onRegistered()
    } catch { setError(t('hallon_register_failed')) } finally { setBusy(false) }
  }

  const toggle = (number: string, on: boolean) => setChosen(prev => {
    const next = new Set(prev)
    if (on) next.add(number); else next.delete(number)
    return next
  })

  return <div className="space-y-3">
    {!review && <BankFetch bank="hallon" disabled={disabled || busy} onReady={openReview} />}
    {review && <section className="space-y-3 rounded-lg border p-4" aria-label={t('hallon_review_title')}>
      <p className="font-medium">{t('hallon_review_title')}</p>
      {review.length === 0 ? <p className="text-sm text-muted-foreground">{t('hallon_none')}</p> : <>
        <p className="text-sm text-muted-foreground">{t('hallon_review_description')}</p>
        <div className="max-w-sm space-y-1">
          <Label htmlFor="hallon-payer">{t('hallon_claimant')}</Label>
          <Select value={payer} onValueChange={setPayer} disabled={busy}>
            <SelectTrigger id="hallon-payer"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={OWNER}>{ownerLabel}</SelectItem>
              {employees.map(e => <SelectItem key={e.id} value={e.id}>{`${e.first_name} ${e.last_name}`.trim()} ({t('hallon_employee')})</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-muted-foreground">
              <th className="p-1" /><th className="p-1">{t('hallon_col_date')}</th><th className="p-1">{t('hallon_col_description')}</th>
              <th className="p-1">{t('hallon_col_period')}</th><th className="p-1 text-right">{t('hallon_col_amount')}</th>
              <th className="p-1 text-right">{t('hallon_col_vat')}</th><th className="p-1">{t('hallon_col_file')}</th>
            </tr></thead>
            <tbody>{review.map(r => <tr key={r.number} className="border-t-hairline">
              <td className="p-1"><Checkbox checked={chosen.has(r.number)} disabled={r.registered || busy} aria-label={r.number}
                onCheckedChange={v => toggle(r.number, v === true)} /></td>
              <td className="p-1 tabular-nums">{r.date}</td>
              <td className="p-1">{r.description} · {r.expense_account}{r.registered ? ` · ${t('hallon_outcome_already_registered')}` : ''}</td>
              <td className="p-1 tabular-nums">{r.periodFrom && r.periodTo ? `${r.periodFrom} – ${r.periodTo}` : ''}</td>
              <td className="p-1 text-right tabular-nums">{formatCurrency(r.total)}</td>
              <td className="p-1 text-right tabular-nums">{formatCurrency(r.vat)}</td>
              <td className="p-1"><a className="underline" href={`/api/import/hallon/${sessionId}/receipts?number=${r.number}`} target="_blank" rel="noreferrer">{r.fileName}</a>
                {r.hasDetailedSpecification && <> · <a className="underline" href={`/api/import/hallon/${sessionId}/receipts?number=${r.number}&spec=1`} target="_blank" rel="noreferrer">{t('hallon_specification')}</a></>}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </>}
      <div className="flex flex-wrap gap-2">
        {review.length > 0 && <Button disabled={busy || chosen.size === 0} loading={busy} onClick={() => void register()}>{t('hallon_register', { count: chosen.size })}</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => void close()}>{t('hallon_review_cancel')}</Button>
      </div>
    </section>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {results && <div role="status" className="space-y-1 text-sm">
      <p className="font-medium">{t('hallon_summary', {
        registered: results.filter(r => r.outcome === 'registered').length,
        skipped: results.filter(r => r.outcome === 'already_registered').length,
        failed: results.filter(r => r.outcome === 'failed').length,
      })}</p>
      <ul className="space-y-0.5">
        {results.map(r => <li key={r.number} className="tabular-nums">
          {r.date} · {formatCurrency(r.total)} · {r.fileName} · {t(`hallon_outcome_${r.outcome}`)}{r.error ? ` (${r.error})` : ''}
        </li>)}
      </ul>
    </div>}
  </div>
}
