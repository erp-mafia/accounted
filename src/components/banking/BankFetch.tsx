'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { SpinnerIcon } from '@/components/icons'
import { FETCH_BANKS, type FetchBank } from '@/lib/cash-accounts/fetch-banks'

interface Session {
  id: string
  state: 'starting' | 'login' | 'accounts' | 'exporting' | 'ready' | 'failed'
  expiresAt: string
  error?: string
  actions?: { id: string; label: string }[]
  canExport?: boolean
  launchUrl?: string
}

// The worker rebuilds this from the BankID token alone; anything else is not opened.
const BANKID_LAUNCH = /^bankid:\/\/\/\?autostarttoken=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}&redirect=null$/

/**
 * One card for every bank the private browser worker serves (lib/cash-accounts/fetch-banks.ts):
 * BankID login (QR or this device), the worker's automatic export or its read-only navigation,
 * then the file for the existing wizard, which owns preview, account matching and import
 * confirmation. Texts are the generic import.bank_fetch_* with {bank}; a bank overrides one with
 * import.<bank>_<key>.
 */
export default function BankFetch({ bank, onFile, disabled, onDeliveringChange }: {
  bank: FetchBank
  onFile: (file: File) => void
  disabled: boolean
  /**
   * True while a fetched file is on its way into the wizard (read, session closed, handed over):
   * the step keeps its own file picker shut meanwhile, so two files never race into one preview.
   */
  onDeliveringChange?: (delivering: boolean) => void
}) {
  const t = useTranslations('import')
  const ROOT = `/api/import/${bank}`
  // The bank's own wording when it has one, else the generic text.
  const k = (key: string) => (t.has(`${bank}_${key}`) ? `${bank}_${key}` : `bank_fetch_${key}`)
  const tx = (key: string) => t(key, { bank: FETCH_BANKS[bank].name })
  const expiredKey = k('expired'), failedKey = k('failed')
  const [enabled, setEnabled] = useState(false)
  const [launchUrl, setLaunchUrl] = useState<string | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [image, setImage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const currentId = useRef<string | null>(null)
  const mounted = useRef(true)
  const imageUrl = useRef<string | null>(null)

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void fetch(ROOT, { signal: controller.signal, cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (!controller.signal.aborted) setEnabled(data?.enabled === true) }).catch(() => { /* Optional availability or best-effort cleanup; worker TTL closes abandoned sessions. */ })
    return () => {
      mounted.current = false
      controller.abort()
      if (currentId.current) void fetch(`${ROOT}/${currentId.current}`, { method: 'DELETE', keepalive: true }).catch(() => { /* Optional availability or best-effort cleanup; worker TTL closes abandoned sessions. */ })
      if (imageUrl.current) URL.revokeObjectURL(imageUrl.current)
    }
  }, [ROOT])

  const sessionId = session?.id
  const sessionState = session?.state
  useEffect(() => {
    if (!sessionId || sessionState === 'ready' || sessionState === 'failed') return
    const id = sessionId
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let failures = 0
    async function poll() {
      try {
        const response = await fetch(`${ROOT}/${id}`, { cache: 'no-store', signal: controller.signal })
        if (response.status === 409) { timer = setTimeout(() => void poll(), 1000); return }
        if (!response.ok) throw new Error(response.status === 410 || response.status === 404 ? 'expired' : 'failed')
        const next = await response.json() as Session
        if (controller.signal.aborted) return
        setSession(next)
        failures = 0
        if (next.state === 'ready' || next.state === 'failed') return
        if (next.state !== 'starting' && next.state !== 'exporting') {
          const screen = await fetch(`${ROOT}/${id}/screen`, { cache: 'no-store', signal: controller.signal })
          if (screen.ok) {
            const blob = await screen.blob()
            if (controller.signal.aborted) return
            const url = URL.createObjectURL(blob)
            const old = imageUrl.current
            imageUrl.current = url
            setImage(url)
            if (old) URL.revokeObjectURL(old)
          }
        }
      } catch (failure) {
        if (controller.signal.aborted) return
        failures++
        if (failure instanceof Error && failure.message === 'expired') { setError(expiredKey); return }
        if (failures >= 3) { setError(failedKey); return }
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1000)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [ROOT, sessionId, sessionState, expiredKey, failedKey])

  async function cancel() {
    const id = currentId.current
    currentId.current = null
    setSession(null)
    setImage(null)
    setError(null)
    setLaunchUrl(null)
    if (imageUrl.current) { URL.revokeObjectURL(imageUrl.current); imageUrl.current = null }
    if (id) await fetch(`${ROOT}/${id}`, { method: 'DELETE', keepalive: true }).catch(() => { /* Optional availability or best-effort cleanup; worker TTL closes abandoned sessions. */ })
  }
  async function start() {
    setBusy(true); setError(null)
    try {
      const response = await fetch(ROOT, { method: 'POST' })
      if (!response.ok) throw new Error('start')
      const data = await response.json() as Session
      if (!mounted.current) { void fetch(`${ROOT}/${data.id}`, { method: 'DELETE', keepalive: true }); return }
      currentId.current = data.id
      setSession(data)
    } catch { if (mounted.current) setError(k('start_failed')) }
    finally { if (mounted.current) setBusy(false) }
  }
  async function act(body: { type: 'navigate'; id: string } | { type: 'export' } | { type: 'same_device' }) {
    const id = currentId.current
    if (!id) return
    setBusy(true); setError(null)
    try {
      const response = await fetch(`${ROOT}/${id}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      if (!response.ok) {
        const failure = await response.json().catch(() => null)
        if (currentId.current === id && mounted.current) setError(failure?.error === 'COMPANY_MISMATCH' ? k('company') : k('layout'))
        return
      }
      const next = await response.json() as Session
      if (currentId.current === id && mounted.current) {
        setSession(next)
        if (next.launchUrl && BANKID_LAUNCH.test(next.launchUrl)) {
          setLaunchUrl(next.launchUrl)
          // Still inside the tap's user activation on most phones; the link below covers the rest.
          window.location.href = next.launchUrl
        }
      }
    } catch { if (currentId.current === id && mounted.current) setError(k('layout')) }
    finally { if (mounted.current) setBusy(false) }
  }
  async function preview() {
    const id = currentId.current
    if (!id) return
    setBusy(true)
    onDeliveringChange?.(true)
    try {
      const response = await fetch(`${ROOT}/${id}/file`, { cache: 'no-store' })
      if (!response.ok) throw new Error('file')
      const blob = await response.blob()
      if (currentId.current !== id || !mounted.current) return
      await cancel()
      // Cancelling waits on the worker: the step may have gone meanwhile (a card target chosen).
      if (!mounted.current) return
      onFile(new File([blob], `${bank}.csv`, { type: 'text/csv' }))
    } catch { if (mounted.current) setError(k('failed')) }
    finally {
      if (mounted.current) setBusy(false)
      onDeliveringChange?.(false)
    }
  }

  if (!enabled) return null
  return <section className="space-y-3 rounded-lg border p-4" aria-label={tx(k('title'))}>
    <p className="font-medium">{tx(k('title'))}</p>
    <p className="text-sm text-muted-foreground">{tx(k('description'))}</p>
    {!session ? <Button variant="outline" onClick={() => void start()} disabled={disabled || busy} loading={busy}>{tx(k('start'))}</Button> : <>
      <div role="status" className="flex items-center gap-2 text-sm">
        {(session.state === 'exporting' || session.state === 'starting') && <SpinnerIcon className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />}
        {tx(k(`state_${session.state}`))}
      </div>
      {image && session.state !== 'ready' && session.state !== 'exporting' && <div className="overflow-auto rounded-md border bg-white">
        {/* Bank screenshots are short-lived authenticated blobs and cannot use the image optimizer. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image} alt={tx(k('screen'))} className="mx-auto h-auto max-w-full" />
      </div>}
      <div className="flex flex-wrap gap-2">
        {session.state === 'login' && !launchUrl && <Button variant="outline" disabled={disabled || busy} loading={busy} onClick={() => void act({ type: 'same_device' })}>{tx(k('same_device'))}</Button>}
        {launchUrl && session.state === 'login' && <Button asChild><a href={launchUrl}>{tx(k('open_bankid'))}</a></Button>}
        {/* The labels are the bank's own text (company names): masked in session replay. */}
        {session.actions?.map(action => <Button key={action.id} variant="outline" data-ph-mask disabled={disabled || busy} onClick={() => void act({ type: 'navigate', id: action.id })}>{action.label}</Button>)}
        {session.canExport && <Button disabled={disabled || busy} loading={busy} onClick={() => void act({ type: 'export' })}>{tx(k('export'))}</Button>}
        {session.state === 'ready' && <Button disabled={disabled || busy} loading={busy} onClick={() => void preview()}>{tx(k('preview'))}</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => void cancel()}>{tx(k('cancel'))}</Button>
      </div>
    </>}
    {(error || session?.error) && <p role="alert" className="text-sm text-destructive">{tx(error || (session?.error === 'COMPANY_MISMATCH' ? k('company') : k('failed')))}</p>}
  </section>
}
