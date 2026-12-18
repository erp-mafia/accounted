'use client'

import dynamic from 'next/dynamic'
import { useEffect, useRef, useState } from 'react'
import type { ConnectRefusal } from './ConnectDialog'
import { useLeavingRelease } from './leaving'
import type { ConnectServiceAsk } from './connect-services'

// Loaded on the first press: the pages that offer a connection carry only its button.
const ConnectServiceDialog = dynamic(() => import('./ConnectServiceDialog').then((mod) => mod.ConnectServiceDialog), {
  ssr: false,
})

/**
 * What a press of the dialog's main button came to: the browser is leaving
 * for the service (the dialog stays, busy, until it has), the connection is
 * made or opened in a tab of its own (the dialog closes), or why it was not,
 * said in the footer.
 */
export type ConnectStep = 'leaving' | 'done' | ConnectRefusal

export interface ConnectDialogHandle {
  /** The press that offers the connection: opens the dialog. */
  ask: () => void
  /** Closes the dialog. */
  close: () => void
  /** The main button's press is running. */
  busy: boolean
  /** The dialog's state, for ConnectDialogSlot. */
  state: {
    mounted: boolean
    open: boolean
    busy: boolean
    refusal: ConnectRefusal | null
    setOpen: (open: boolean) => void
    run: (step: () => ConnectStep | Promise<ConnectStep>) => void
  }
}

/**
 * The dialog in front of a connection to an outside service: every surface
 * that connects one (Kopplingar's rows, the pages behind them, Vägar in)
 * opens it on its connect press (`ask`), renders ConnectDialogSlot once, and
 * the service is connected from the dialog's main button
 * (ConnectServiceDialog, connect-services.tsx). Gmail has its own flow
 * (use-gmail-connect.tsx) on the same dialog.
 */
export function useConnectDialog(): ConnectDialogHandle {
  // Mounted from the first press on, so closing it can play its way out.
  const [mounted, setMounted] = useState(false)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<ConnectRefusal | null>(null)
  // The browser was asked to leave for the service; until it has, the dialog stays busy.
  const [leaving, setLeaving] = useState(false)
  const running = useRef(false)

  // Back from the service's page without finishing: a page restored from the
  // back-forward cache still holds the busy button.
  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      running.current = false
      setBusy(false)
    }
    window.addEventListener('pageshow', reset)
    return () => window.removeEventListener('pageshow', reset)
  }, [])

  // A navigation that never happens (the tab is shown again, or the page is
  // still here after a while) gives the dialog back, so Avbryt and Esc work.
  useLeavingRelease(leaving, () => {
    running.current = false
    setBusy(false)
    setLeaving(false)
  })

  function ask() {
    setRefusal(null)
    setMounted(true)
    setOpen(true)
  }

  async function run(step: () => ConnectStep | Promise<ConnectStep>) {
    if (running.current) return
    running.current = true
    setRefusal(null)
    setBusy(true)
    let result: ConnectStep
    try {
      result = await step()
    } catch {
      result = { text: '' }
    }
    // Leaving for the service: busy until the browser has gone, or useLeavingRelease says it will not.
    if (result === 'leaving') {
      setLeaving(true)
      return
    }
    running.current = false
    setBusy(false)
    if (result === 'done') setOpen(false)
    else setRefusal(result)
  }

  return {
    ask,
    close: () => setOpen(false),
    busy,
    state: { mounted, open, busy, refusal, setOpen, run: (step) => void run(step) },
  }
}

/**
 * Where a surface renders its connect dialog: nothing before the first
 * press. `onContinue` runs the surface's own connect on the main button's
 * press, inside the press itself (a tab the service opens in is allowed).
 */
export function ConnectDialogSlot({
  dialog,
  onContinue,
  ...service
}: ConnectServiceAsk & { dialog: ConnectDialogHandle; onContinue: () => ConnectStep | Promise<ConnectStep> }) {
  const { mounted, open, busy, refusal, setOpen, run } = dialog.state
  if (!mounted) return null
  return (
    <ConnectServiceDialog
      {...service}
      open={open}
      onOpenChange={setOpen}
      busy={busy}
      refusal={refusal}
      onContinue={() => run(onContinue)}
    />
  )
}
