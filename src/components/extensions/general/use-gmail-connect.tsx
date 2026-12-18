'use client'

import dynamic from 'next/dynamic'
import { useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { useLeavingRelease } from '@/components/connect/leaving'
import { requestMailConnect, type MailConnectRefusal } from './mail-connections'

// Loaded on the first press: the pages that offer Gmail carry only the button.
const GmailConnectDialog = dynamic(() => import('./GmailConnectDialog').then((mod) => mod.GmailConnectDialog), {
  ssr: false,
})

export interface GmailConnect {
  /**
   * "Koppla Gmail": opens the dialog that says what connecting means, and
   * Google's consent screen opens from there. Every press that may connect a
   * NEW mailbox goes this way, since connecting one can turn on automatic
   * reading of it.
   */
  ask: () => void
  /**
   * "Koppla igen" on a mailbox that stopped: straight to Google. The mailbox
   * keeps the reading choice it had, so there is nothing new to say first.
   */
  reconnect: () => void
  /** Google's consent URL is on its way; the page leaves for Google when it comes. */
  connecting: boolean
  /** The dialog, rendered once by the surface that offers the connect. */
  dialog: ReactNode
}

/**
 * Starting a Gmail connection from any surface that offers one (Vägar in,
 * the Inkorg's Saknar underlag). One flow, so every surface explains the same
 * thing before Google opens and fails the same way.
 *
 * `automatic` is readsAutomatically for the company's mailboxes. `onRefused`
 * runs when the route said no for a reason a new try cannot fix (Gmail is
 * closed for the company, or not set up here): the surface reads its
 * mailboxes again and stops offering the connect.
 */
export function useGmailConnect({ automatic, onRefused }: { automatic: boolean; onRefused?: () => void }): GmailConnect {
  const t = useTranslations('mail')
  const { toast } = useToast()
  // Mounted from the first press on, so closing it can play its way out.
  const [mounted, setMounted] = useState(false)
  const [open, setOpen] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [refusal, setRefusal] = useState<MailConnectRefusal | null>(null)
  // Google's URL is assigned; until the browser has left, the button stays busy.
  const [leaving, setLeaving] = useState(false)

  // Back from Google's consent screen without finishing: a page restored
  // from the back-forward cache still holds the busy button.
  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) setConnecting(false)
    }
    window.addEventListener('pageshow', reset)
    return () => window.removeEventListener('pageshow', reset)
  }, [])

  // A navigation to Google that never happens gives the dialog back (the shared rule, components/connect/leaving.ts).
  useLeavingRelease(leaving, () => {
    setConnecting(false)
    setLeaving(false)
  })

  /** Ask the route for Google's URL and go there, the same tab: Google sends the browser back to Vägar in with ?mail=<code>. */
  async function start(): Promise<MailConnectRefusal | null> {
    setConnecting(true)
    const result = await requestMailConnect()
    if (result.ok) {
      setLeaving(true)
      window.location.assign(result.url)
      return null
    }
    setConnecting(false)
    // The route knows better than the page did: show what it says now.
    if (result.reason !== 'failed') onRefused?.()
    return result.reason
  }

  function ask() {
    setRefusal(null)
    setMounted(true)
    setOpen(true)
  }

  async function proceed() {
    if (connecting) return
    setRefusal(null)
    // A refusal is said in the dialog's footer, where the press was.
    setRefusal(await start())
  }

  async function reconnect() {
    if (connecting) return
    const reason = await start()
    if (!reason) return
    toast({
      title: reason === 'connect_disabled' ? t('connect_closed') : reason === 'not_configured' ? t('not_configured') : t('connect_failed'),
      variant: 'destructive',
    })
  }

  const dialog = mounted ? (
    <GmailConnectDialog
      open={open}
      onOpenChange={setOpen}
      automatic={automatic}
      connecting={connecting}
      refusal={refusal}
      onContinue={() => void proceed()}
    />
  ) : null

  return { ask, reconnect: () => void reconnect(), connecting, dialog }
}
