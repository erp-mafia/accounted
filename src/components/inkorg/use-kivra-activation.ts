'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SyncResult } from '@/lib/digital-mailboxes/receive'
import type { DigitalMailboxReceive } from '@/lib/inkorg/digital-mailbox-row'
import { kivraJustActivated, kivraReturnAskDue, kivraWatchDelay } from '@/lib/inkorg/kivra-activation-watch'

/** How long the connect moment stays before the row settles into its connected state. */
const MOMENT_HOLD_MS = 6_000

/** The connect moment: Kivra confirmed, the documents are on their way, then how many came. */
export type KivraMoment = { phase: 'fetching' } | { phase: 'fetched'; filed: number; more: boolean }

/** What a page around the row may follow (the onboarding step draws its own stage from it). */
export type KivraActivationEvent =
  | { type: 'away' }
  | { type: 'arrived' }
  | { type: 'fetched'; filed: number; more: boolean }

/** One question to Kivra through the sync route: the run's counts once active, else whether it is still waiting. */
export type KivraAsk = () => Promise<{ ok: true; result: SyncResult } | { ok: false; waiting: boolean; code: string | null; message: string }>

/** What a question to Kivra came to: confirmed (the moment plays), still waiting, or refused with the server's code and sentence. */
export type KivraAskOutcome = { status: 'arrived' } | { status: 'waiting' } | { status: 'failed'; code: string | null; message: string }

/**
 * The watch behind a Kivra row (lib/inkorg/kivra-activation-watch.ts has the
 * rules): armed when the person opens Kivra's activation page, it reads the
 * row's own state on a schedule and asks Kivra once per return to the tab.
 * When the row turns from waiting to read, or the connect answers that Kivra
 * already had the company, the moment plays: Kivra confirmed, the first run
 * fetches the mailbox, and the count of documents filed is shown.
 */
export function useKivraActivation({
  receive,
  reload,
  ask,
  onEvent,
}: {
  /** The row's state; null while it is not read yet. */
  receive: DigitalMailboxReceive | null
  reload: () => void
  ask: KivraAsk
  onEvent?: (event: KivraActivationEvent) => void
}) {
  const [moment, setMoment] = useState<KivraMoment | null>(null)
  const [armedAt, setArmedAt] = useState<number | null>(null)
  // The state last seen, to tell the turn from waiting to read (derived during render, not in an effect).
  const [seen, setSeen] = useState<DigitalMailboxReceive | null>(receive)
  // The moment already ran from a question to Kivra: the read that follows must not run it again.
  const [playedByAsk, setPlayedByAsk] = useState(false)
  const lastAskAt = useRef<number | null>(null)
  const receiveRef = useRef(receive)
  const askRef = useRef(ask)
  const eventRef = useRef(onEvent)
  useEffect(() => {
    receiveRef.current = receive
    askRef.current = ask
    eventRef.current = onEvent
  })

  const finish = useCallback((result: SyncResult | null) => {
    const fetched = result
      ? { phase: 'fetched' as const, filed: result.filed, more: result.more || result.failed > 0 }
      : // The first run failed: the cron fetches the documents shortly.
        { phase: 'fetched' as const, filed: 0, more: true }
    setMoment(fetched)
    eventRef.current?.({ type: 'fetched', filed: fetched.filed, more: fetched.more })
  }, [])

  /** Plays the moment for a row that is read now (the effect below makes the first run). */
  const celebrate = useCallback(() => {
    setArmedAt(null)
    setMoment({ phase: 'fetching' })
  }, [])

  // The row turned from waiting to read while on screen (the webhook, the cron's lookup).
  if (receive !== seen) {
    setSeen(receive)
    if (kivraJustActivated(seen, receive)) {
      if (playedByAsk) setPlayedByAsk(false)
      else celebrate()
    }
  }

  // A moment that started without a run of its own fetches the mailbox once.
  const fetching = moment?.phase === 'fetching'
  useEffect(() => {
    if (!fetching) return
    let cancelled = false
    eventRef.current?.({ type: 'arrived' })
    void askRef.current().then((answer) => {
      if (!cancelled) finish(answer.ok ? answer.result : null)
    })
    return () => {
      cancelled = true
    }
  }, [fetching, finish])

  /** The activation page is open: start watching. */
  const arm = useCallback(() => {
    setArmedAt(Date.now())
    eventRef.current?.({ type: 'away' })
  }, [])

  /**
   * One question to Kivra now: still waiting while Kivra has not confirmed;
   * once it has, the moment plays from the run the question made.
   */
  const askNow = useCallback(async (): Promise<KivraAskOutcome> => {
    lastAskAt.current = Date.now()
    const answer = await askRef.current()
    if (!answer.ok) return answer.waiting ? { status: 'waiting' } : { status: 'failed', code: answer.code, message: answer.message }
    setPlayedByAsk(true)
    setArmedAt(null)
    eventRef.current?.({ type: 'arrived' })
    finish(answer.result)
    reload()
    return { status: 'arrived' }
  }, [finish, reload])

  // The schedule of reads while armed and waiting: quick at first, then slower, then over.
  useEffect(() => {
    if (armedAt === null || receive !== 'pending') return
    let timer: number | undefined
    const schedule = () => {
      const delay = kivraWatchDelay(Date.now() - armedAt)
      if (delay === null) return
      timer = window.setTimeout(() => {
        reload()
        schedule()
      }, delay)
    }
    schedule()
    return () => window.clearTimeout(timer)
  }, [armedAt, receive, reload])

  // Back in this tab from Kivra's: ask Kivra once, paced.
  useEffect(() => {
    if (armedAt === null) return
    const onReturn = () => {
      if (document.visibilityState !== 'visible' || receiveRef.current !== 'pending') return
      if (!kivraReturnAskDue(lastAskAt.current, Date.now())) return
      void askNow()
    }
    document.addEventListener('visibilitychange', onReturn)
    window.addEventListener('focus', onReturn)
    return () => {
      document.removeEventListener('visibilitychange', onReturn)
      window.removeEventListener('focus', onReturn)
    }
  }, [armedAt, askNow])

  // The moment gives way to the connected row.
  useEffect(() => {
    if (moment?.phase !== 'fetched') return
    const timer = window.setTimeout(() => setMoment(null), MOMENT_HOLD_MS)
    return () => window.clearTimeout(timer)
  }, [moment])

  return { moment, arm, askNow, celebrate, watching: armedAt !== null }
}
