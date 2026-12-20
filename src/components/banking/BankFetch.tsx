'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { SpinnerIcon } from '@/components/icons'
import { PORTAL_NAMES, type PortalId } from '@/lib/bank-browser/portals'
import { FETCH_BANKS, isFetchBank, type FetchBank } from '@/lib/cash-accounts/fetch-banks'

interface Session {
  id: string
  state: 'starting' | 'login' | 'accounts' | 'exporting' | 'listing' | 'choose' | 'ready' | 'failed'
  expiresAt: string
  error?: string
  actions?: { id: string; label: string }[]
  canExport?: boolean
  launchUrl?: string
  /** Adding an account: the accounts the login holds, then the exported statement's own account. */
  choices?: { id: string; label: string; type: string; name?: string; number?: string }[]
  statementAccount?: { clearing: string | null; number: string } | null
}


// The worker rebuilds this from the BankID token alone; anything else is not opened.
const BANKID_LAUNCH = /^bankid:\/\/\/\?autostarttoken=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}&redirect=null$/

/**
 * One card for every site the private browser worker serves (lib/cash-accounts/fetch-banks.ts, plus
 * Hallon's receipts): BankID login (QR or this device), the worker's read-only navigation, the
 * export, and then either the caller's onReady (Synka, Hallon) or the file (onFile). Texts are the
 * generic import.bank_fetch_* with {bank}; a bank overrides one with import.<bank>_<key>.
 */
/**
 * Why a start was refused. 409 is the worker's "this person already has a bank login open"
 * (SESSION_ACTIVE, or BUSY while one is still opening): the status says it, no body to read.
 */
class FetchStartRefusal extends Error {
  constructor(readonly code: string) { super('Bank fetch start refused') }
}

function startRefusal(response: Response): string {
  return response.status === 409 ? 'SESSION_ACTIVE' : 'start'
}

export default function BankFetch({ onFile, onReady, disabled, bank = 'northmill', discover = false, cashAccountId, autoStart: startAtOnce = false, autoContinue = false, bare = false, children, onDeliveringChange }: {
  onFile?: (file: File) => void
  /** Instead of handing over a CSV file: the caller takes the ready session (Hallon registers receipts). */
  onReady?: (sessionId: string, choice?: { label: string; type: string; name?: string }) => Promise<void>
  disabled: boolean
  bank?: FetchBank | PortalId
  /** Adding an account (Northmill): list the accounts after login and export the one picked. */
  discover?: boolean
  /** Synka one known account: fetch that one, no picker. */
  cashAccountId?: string
  /** Start the BankID login on mount (Synka). */
  autoStart?: boolean
  /** Hand the ready session to onReady at once instead of offering "Granska". */
  autoContinue?: boolean
  /** Inside a dialog that already says what it does: no card frame, title or description. */
  bare?: boolean
  /** Extra fields shown inside the card, below the description. */
  children?: ReactNode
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
  const bankName = isFetchBank(bank) ? FETCH_BANKS[bank].name : PORTAL_NAMES[bank]
  const tx = (key: string) => t(key, { bank: bankName })
  const expiredKey = k('expired'), failedKey = k('failed')
  const [enabled, setEnabled] = useState(false)
  const [setupError, setSetupError] = useState<string | null>(null)
  const [launchUrl, setLaunchUrl] = useState<string | null>(null)
  // Synka starts the login once, on mount.
  const autoStart = startAtOnce
  const autoStarted = useRef(false)
  const [session, setSession] = useState<Session | null>(null)
  const [image, setImage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A fetched statement with nothing new: said in the card, the session closed, no review offered.
  const [notice, setNotice] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  // The fetched file, read once when the session turns ready (reused by "Granska").
  const fetched = useRef<{ id: string; blob: Blob } | null>(null)
  // Adding an account: the listed account the person picked.
  const picked = useRef<{ label: string; type: string; name?: string } | undefined>(undefined)
  const currentId = useRef<string | null>(null)
  const mounted = useRef(true)
  const imageUrl = useRef<string | null>(null)

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void fetch(ROOT, { signal: controller.signal, cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (!controller.signal.aborted) { setEnabled(data?.enabled === true); const code: unknown = data?.error; setSetupError(typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : null) } }).catch(() => { /* Optional availability or best-effort cleanup; worker TTL closes abandoned sessions. */ })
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
        if (next.state !== 'starting') {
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
  }, [ROOT, bank, sessionId, sessionState, expiredKey, failedKey])

  // A statement (not Hallon's receipts) is reviewed only when it holds something not imported yet:
  // parse it and ask the duplicate check before offering "Granska".
  const readyId = session?.state === 'ready' && !onReady ? session.id : null
  useEffect(() => {
    if (!readyId) return
    let stopped = false
    setChecking(true)
    void (async () => {
      try {
        const response = await fetch(`${ROOT}/${readyId}/file`, { cache: 'no-store' })
        if (!response.ok) return
        const blob = await response.blob()
        fetched.current = { id: readyId, blob }
        const form = new FormData()
        form.append('file', new File([blob], `${bank}.csv`, { type: 'text/csv' }))
        form.append('format', bank)
        const parsed = await fetch('/api/import/bank-file/parse', { method: 'POST', body: form })
        const body = await parsed.json().catch(() => null)
        let nothingNew = false
        if (!parsed.ok) {
          nothingNew = body?.error?.code === 'BANK_FILE_DUPLICATE'
        } else {
          const transactions = body?.data?.parse_result?.transactions ?? []
          if (transactions.length === 0) nothingNew = true
          else {
            const check = await fetch('/api/import/bank-file/check-duplicates', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ transactions, format: body.data.parse_result.format, settlement_account: body.data.account_match?.ledger_account }),
            })
            const duplicates = check.ok ? (await check.json())?.data?.duplicate_count : null
            nothingNew = typeof duplicates === 'number' && duplicates >= transactions.length
          }
        }
        if (stopped || !mounted.current || currentId.current !== readyId) return
        if (nothingNew) {
          await cancel()
          setNotice(k('no_new_rows'))
        }
      } catch { /* Unknown: the review stays offered, and the import checks duplicates itself. */ }
      finally { if (!stopped) setChecking(false) }
    })()
    return () => { stopped = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per ready session
  }, [readyId])

  // A portal (Hallon, Tele2) with every document fetched before: said in the card, the session closed, no review offered.
  const sessionError = session?.error
  useEffect(() => {
    if (sessionError !== 'NO_NEW_RECEIPTS') return
    void cancel().then(() => { if (mounted.current) setNotice(k('no_new_receipts')) })
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per refused session
  }, [sessionError])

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
    setBusy(true); setError(null); setNotice(null)
    try {
      if (discover) {
        const response = await fetch(ROOT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ discover: true }) })
        if (!response.ok) throw new FetchStartRefusal(startRefusal(response))
        const data = await response.json() as Session
        if (!mounted.current) { void fetch(`${ROOT}/${data.id}`, { method: 'DELETE', keepalive: true }); return }
        currentId.current = data.id
        setSession(data)
        return
      }
      const chosen = cashAccountId
      const response = await fetch(ROOT, chosen ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cash_account_id: chosen }) } : { method: 'POST' })
      if (!response.ok) throw new FetchStartRefusal(startRefusal(response))
      const data = await response.json() as Session
      if (!mounted.current) { void fetch(`${ROOT}/${data.id}`, { method: 'DELETE', keepalive: true }); return }
      currentId.current = data.id
      setSession(data)
    } catch (error) {
      // The worker keeps one bank login per person: a Northmill payment sync stays open for a
      // while after it is done, and "Avanza kunde inte nås" sent people looking for an outage.
      if (mounted.current) setError(error instanceof FetchStartRefusal && error.code === 'SESSION_ACTIVE' ? 'bank_fetch_session_active' : k('start_failed'))
    }
    finally { if (mounted.current) setBusy(false) }
  }
  async function act(body: { type: 'navigate'; id: string } | { type: 'export' } | { type: 'same_device' } | { type: 'choose'; id: string }) {
    const id = currentId.current
    if (!id) return
    setBusy(true); setError(null)
    try {
      const response = await fetch(`${ROOT}/${id}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      if (!response.ok) {
        const failure = await response.json().catch(() => null)
        if (currentId.current === id && mounted.current) {
          setError(failure?.error === 'COMPANY_MISMATCH' ? k('company') : failure?.error === 'ACCOUNT_MISMATCH' ? 'fetch_account_mismatch' : failure?.error === 'SAVINGS_ROWS_UNSUPPORTED' ? k('savings_rows') : failure?.error === 'NO_RECEIPTS' ? k('no_receipts') : failure?.error === 'NO_NEW_ROWS' ? k('no_new_rows') : k('layout'))
        }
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
      if (onReady) {
        // The caller owns the worker session from here (review, then register or cancel): forget it
        // first, so this card unmounting while the caller shows its review does not close it.
        currentId.current = null
        setSession(null); setImage(null); setLaunchUrl(null)
        await onReady(id, picked.current)
        return
      }
      let blob = fetched.current?.id === id ? fetched.current.blob : null
      if (!blob) {
        const response = await fetch(`${ROOT}/${id}/file`, { cache: 'no-store' })
        if (!response.ok) throw new Error('file')
        blob = await response.blob()
      }
      if (currentId.current !== id || !mounted.current) return
      await cancel()
      // Cancelling waits on the worker: the step may have gone meanwhile (a card target chosen).
      if (!mounted.current) return
      onFile?.(new File([blob], `${bank}.csv`, { type: 'text/csv' }))
    } catch { if (mounted.current) setError(k('failed')) }
    finally {
      if (mounted.current) setBusy(false)
      onDeliveringChange?.(false)
    }
  }
  // Synka: a ready statement goes on at once (once per session).
  const continued = useRef<string | null>(null)
  useEffect(() => {
    if (!autoContinue || !onReady || session?.state !== 'ready' || continued.current === session.id) return
    continued.current = session.id
    void preview()
  })
  useEffect(() => {
    if (!autoStart || autoStarted.current || !enabled || setupError || disabled || session) return
    autoStarted.current = true
    void start()
  })

  if (!enabled) return null
  return <section className={bare ? 'space-y-3' : 'space-y-3 rounded-lg border p-4'} aria-label={tx(k('title'))}>
    {!bare && <p className="font-medium">{tx(k('title'))}</p>}
    {!bare && <p className="text-sm text-muted-foreground">{tx(k('description'))}</p>}
    {children}
    {setupError?.endsWith('_ACCOUNT_REQUIRED') && !session ? <p className="text-sm text-muted-foreground">{tx(k('account_required'))}</p> : !session ? <Button variant="outline" onClick={() => void start()} disabled={disabled || busy} loading={busy}>{tx(k('start'))}</Button> : <>
      <div role="status" className="flex items-center gap-2 text-sm">
        {(session.state === 'exporting' || session.state === 'starting' || session.state === 'listing') && <SpinnerIcon className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />}
        {tx(k(`state_${session.state}`))}
      </div>
      {session.state === 'choose' && session.choices && <ul className="space-y-2">
        {session.choices.map(choice => <li key={choice.id}>
          <Button variant="outline" size="lg" className="h-auto w-full justify-start whitespace-normal text-left" disabled={disabled || busy} loading={busy}
            onClick={() => { picked.current = { label: choice.label, type: choice.type, ...(choice.name ? { name: choice.name } : {}) }; void act({ type: 'choose', id: choice.id }) }}>{choice.label}</Button>
        </li>)}
      </ul>}
      {image && session.state !== 'ready' && session.state !== 'exporting' && session.state !== 'listing' && session.state !== 'choose' && <div className="overflow-auto rounded-md border bg-white">
        {/* Bank screenshots are short-lived authenticated blobs and cannot use the image optimizer. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image} alt={tx(k('screen'))} className="mx-auto h-auto max-w-full" />
      </div>}
      <div className="flex flex-wrap gap-2">
        {session.state === 'login' && !launchUrl && <Button variant="outline" disabled={disabled || busy} loading={busy} onClick={() => void act({ type: 'same_device' })}>{tx(k('same_device'))}</Button>}
        {launchUrl && session.state === 'login' && <Button asChild><a href={launchUrl}>{tx(k('open_bankid'))}</a></Button>}
        {/* The labels are the bank's own text (company names): masked in session replay. */}
        {session.actions?.map(action => <Button key={action.id} variant="outline" data-ph-mask className="max-w-full" disabled={disabled || busy} onClick={() => void act({ type: 'navigate', id: action.id })}><span className="truncate">{action.label}</span></Button>)}
        {session.canExport && <Button disabled={disabled || busy} loading={busy} onClick={() => void act({ type: 'export' })}>{tx(k('export'))}</Button>}
        {session.state === 'ready' && (checking ? <span className="flex items-center gap-2 text-sm text-muted-foreground"><SpinnerIcon className="h-4 w-4 animate-spin" aria-hidden="true" />{tx(k('checking'))}</span> : <Button disabled={disabled || busy} loading={busy} onClick={() => void preview()}>{tx(k('preview'))}</Button>)}
        <Button variant="ghost" disabled={busy} onClick={() => void cancel()}>{tx(k('cancel'))}</Button>
      </div>
    </>}
    {notice && !session && <p role="status" className="text-sm">{tx(notice)}</p>}
    {(error || session?.error) && <p role="alert" className="text-sm text-destructive">{tx(error || (session?.error === 'NO_RECEIPTS' ? k('no_receipts') : session?.error === 'NO_NEW_ROWS' ? k('no_new_rows') : session?.error === 'COMPANY_MISMATCH' ? k('company') : session?.error === 'ACCOUNT_MISMATCH' ? 'fetch_account_mismatch' : session?.error === 'SAVINGS_ROWS_UNSUPPORTED' ? k('savings_rows') : session?.error === 'NO_ACCOUNTS' ? k('no_accounts') : session?.error === 'NO_COMPANY_ACCOUNTS' ? k('no_company_accounts') : session?.error === 'NO_NEW_COMPANY_ACCOUNTS' ? k('no_new_company_accounts') : k('failed')))}</p>}
  </section>
}
