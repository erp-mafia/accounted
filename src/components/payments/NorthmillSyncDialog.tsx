'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import type { NorthmillSyncSummary } from '@/lib/payments/northmill/sync'
import type { NorthmillStatementSummary } from '@/lib/payments/northmill/sync-statements'
import type { NorthmillDetailsSummary } from '@/lib/payments/northmill/sync-details'
import { refreshAccountLists } from '@/lib/bank-browser/refresh-account-lists'
import { NorthmillSessionActive } from './NorthmillSessionActive'
import { bankIdAutostartHref, northmillFailureCode, PaymentsClientError, providerCodeText } from './payments-client'

type Session = { id: string; state: string; ready?: boolean; error?: string }
type Summary = NorthmillSyncSummary & { statement?: NorthmillStatementSummary; documents?: NorthmillDetailsSummary }
const ROOT = '/api/payments/northmill/sync'
const COUNTS = ['added', 'cancelled', 'changed', 'refused', 'missing', 'skipped'] as const

async function send(url: string, init: RequestInit = {}) {
  const response = await fetch(url, { cache: 'no-store', ...init, headers: init.body ? { 'Content-Type': 'application/json' } : undefined })
  const body = await response.json()
  if (!response.ok) throw new PaymentsClientError(body, response.status)
  return body
}

/**
 * Synka: log in at Northmill (or continue in an open login), read the bank's payments and the accounts' rows, show what is new.
 * cashAccountId: the account it was opened from; onUnavailable when that account's rows cannot come in this way.
 * cancelOrderId: a payment made at the bank, already confirmed by the person, is cancelled there in the same step.
 */
export function NorthmillSyncDialog({ cancelOrderId = null, cashAccountId, onUnavailable, onClose, onDone }: { cancelOrderId?: string | null; cashAccountId?: string; onUnavailable?: () => void; onClose: () => void; onDone: () => void }) {
  const t = useTranslations('northmill_signing')
  const [session, setSession] = useState<Session | null>(null), [summary, setSummary] = useState<Summary | null>(null)
  const [error, setError] = useState(''), [screen, setScreen] = useState<string | null>(null), [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  /** Another login is open: the person decides whether to close it. */
  const [taken, setTaken] = useState(false)
  const image = useRef<string | null>(null), done = useRef(onDone)
  useEffect(() => { done.current = onDone }, [onDone])
  const failureText = (code: string | null | undefined) => providerCodeText(t, code ?? null) ?? t('sync_failed')

  useEffect(() => {
    let stopped = false, finished = false, id: string | null = null, timer: ReturnType<typeof setTimeout>
    const showScreen = (next: string | null) => {
      if (image.current) URL.revokeObjectURL(image.current)
      image.current = next; setScreen(next)
    }
    const fail = (code: string | null | undefined) => { finished = true; showScreen(null); setSession(null); setTaken(code === 'SESSION_ACTIVE'); setError(failureText(code)) }
    const poll = async () => {
      try {
        const next = await send(`${ROOT}/${id}`) as Session
        if (stopped) return
        setSession(next)
        if (next.state === 'failed') { void fetch(`${ROOT}/${id}`, { method: 'DELETE' }); fail(next.error); return }
        if (next.ready) {
          showScreen(null)
          const result = await send(`${ROOT}/${id}`, { method: 'POST' })
          finished = true
          refreshAccountLists()
          done.current()
          if (!stopped) setSummary(result.data as Summary)
          return
        }
        if (['starting', 'exporting'].includes(next.state)) showScreen(null)
        else {
          const picture = await fetch(`${ROOT}/${id}/screen`, { cache: 'no-store' })
          if (picture.ok) {
            const blob = await picture.blob()
            if (stopped) return
            showScreen(URL.createObjectURL(blob))
          }
        }
      } catch (failure) {
        if (stopped) return
        // The worker is busy with the previous read: ask again.
        const busyNow = failure instanceof PaymentsClientError && northmillFailureCode(failure) === 'BUSY'
        if (!busyNow) { fail(northmillFailureCode(failure)); return }
      }
      if (!stopped) timer = setTimeout(poll, 1500)
    }
    // A short wait, so a dialog that is mounted twice in development opens one login.
    timer = setTimeout(async () => {
      try {
        const started = await send(ROOT, { method: 'POST', body: JSON.stringify({ ...(cancelOrderId ? { cancel_order_id: cancelOrderId } : {}), ...(cashAccountId ? { cash_account_id: cashAccountId } : {}) }) }) as Session
        id = started.id
        if (stopped) { void fetch(`${ROOT}/${id}`, { method: 'DELETE' }); return }
        setSession(started)
        void poll()
      } catch (failure) {
        if (stopped) return
        const code = northmillFailureCode(failure)
        if (onUnavailable && code === 'ACCOUNT_MISMATCH') onUnavailable()
        else fail(code)
      }
    }, 50)
    return () => {
      stopped = true; clearTimeout(timer)
      if (image.current) URL.revokeObjectURL(image.current)
      image.current = null
      // An unfinished login is ended; after a sync it stays open for the next payment.
      if (id && !finished) void fetch(`${ROOT}/${id}`, { method: 'DELETE' })
    }
  }, [attempt]) // eslint-disable-line react-hooks/exhaustive-deps

  async function sameDeviceLogin() {
    if (!session) return
    setBusy(true); setError('')
    try {
      const report = await send(`${ROOT}/${session.id}/action`, { method: 'POST', body: JSON.stringify({ type: 'same_device' }) })
      const url = new URL(report.launchUrl), token = url.searchParams.get('autostarttoken')
      if (url.protocol === 'bankid:' && token) window.location.href = bankIdAutostartHref(token)
    } catch (failure) { setError(failureText(northmillFailureCode(failure))) } finally { setBusy(false) }
  }
  const retry = () => { setTaken(false); setError(''); setSummary(null); setAttempt(value => value + 1) }
  const count = (key: typeof COUNTS[number]) => summary ? summary[key] - (cancelOrderId && key === 'cancelled' ? 1 : 0) : 0
  const lines = COUNTS.filter(key => count(key) > 0)
  const statement = summary?.statement, unchanged = lines.length === 0 && !statement?.imported && !statement?.unread && !statement?.failed.length && !summary?.documents?.counterparties && !summary?.documents?.receipts && !summary?.documents?.transfers
  const working = !summary && !error && !screen

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}><DialogContent>
    <DialogHeader><DialogTitle>{t(cancelOrderId ? 'cancel_at_bank' : 'sync')}</DialogTitle>
      <DialogDescription>{t(cancelOrderId ? 'cancel_at_bank_help' : 'sync_description')}</DialogDescription></DialogHeader>
    <div className="space-y-4">
      {working && <p role="status" className="text-sm">{t(session?.state === 'exporting' ? 'sync_reading' : 'sync_starting')}</p>}
      {!summary && screen && <>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={screen} alt={t('login_screen')} className="mx-auto max-h-96 max-w-full rounded-lg border object-contain" />
        <Button variant="outline" disabled={busy} loading={busy} onClick={() => void sameDeviceLogin()}>{t('same_device_login')}</Button>
      </>}
      {summary && <div role="status" className="space-y-1 text-sm">
        {cancelOrderId ? <p>{t('cancel_at_bank_done')}</p> : unchanged && <p>{t('sync_unchanged')}</p>}
        {lines.map(key => <p key={key}>{t(`sync_${key}`, { count: count(key) })}</p>)}
        {statement && statement.imported > 0 && <p>{t('sync_rows', { count: statement.imported })}</p>}
        {statement && statement.unread > 0 && <p>{t('sync_rows_unread', { count: statement.unread })}</p>}
        {(summary?.documents?.counterparties ?? 0) > 0 && <p>{t('sync_counterparties', { count: summary?.documents?.counterparties ?? 0 })}</p>}
        {(summary?.documents?.receipts ?? 0) > 0 && <p>{t('sync_receipts', { count: summary?.documents?.receipts ?? 0 })}</p>}
        {(summary?.documents?.transfers ?? 0) > 0 && <p>{t('sync_transfers', { count: summary?.documents?.transfers ?? 0 })}</p>}
        {statement && statement.failed.length > 0 && <p className="text-destructive">{t('sync_rows_failed', { accounts: statement.failed.join(', ') })}</p>}
      </div>}
      {taken && <NorthmillSessionActive onClosed={retry} />}
      {error && !taken && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {error && !session && !taken && <Button onClick={retry}>{t('sync_retry')}</Button>}
        <Button variant="outline" onClick={onClose}>{t('close')}</Button>
      </div>
    </div>
  </DialogContent></Dialog>
}
