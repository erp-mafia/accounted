'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { offersGmailConnect, readsAutomatically, requestMailConnect } from '@/components/extensions/general/mail-connections'
import { useMailConnections } from '@/components/extensions/general/use-mail-connections'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { cn } from '@/lib/utils'

/**
 * One quiet line in Saknar underlag, where receipts are missing: the
 * company may connect Gmail and has no mailbox yet (offersGmailConnect), so
 * "Koppla Gmail" starts Google's consent from here. Nothing else changes on
 * the page. Where the company has automatic reading (readsAutomatically),
 * connecting turns it on for the new mailbox and the line says so first;
 * elsewhere nothing is read until someone asks for a search (Leta nu, on
 * Vägar in or in Underlag). After the consent Google returns to Vägar in,
 * where the mailbox is listed with its switch.
 *
 * Says nothing while the mailboxes are read, when they could not be read,
 * and in a build without the mail extension.
 */
export function GmailConnectLine({ className }: { className?: string }) {
  const t = useTranslations('inkorg')
  const tMail = useTranslations('mail')
  const { toast } = useToast()
  const mail = useMailConnections(ENABLED_EXTENSION_IDS.has('mail'))
  const [connecting, setConnecting] = useState(false)

  // Back from Google's screen without finishing: a page restored from the
  // back-forward cache still holds the busy link.
  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) setConnecting(false)
    }
    window.addEventListener('pageshow', reset)
    return () => window.removeEventListener('pageshow', reset)
  }, [])

  if (!offersGmailConnect(mail.view)) return null

  async function connect() {
    if (connecting) return
    setConnecting(true)
    const start = await requestMailConnect()
    if (start.ok) {
      window.location.assign(start.url)
      return
    }
    setConnecting(false)
    toast({
      title: start.reason === 'connect_disabled' ? tMail('connect_closed') : start.reason === 'not_configured' ? tMail('not_configured') : tMail('connect_failed'),
      variant: 'destructive',
    })
    if (start.reason !== 'failed') void mail.reload()
  }

  return (
    <p className={cn('text-xs leading-5 text-muted-foreground', className)}>
      {t(readsAutomatically(mail.view) ? 'missing_gmail_line_auto' : 'missing_gmail_line')}{' '}
      <button type="button" onClick={() => void connect()} disabled={connecting} aria-busy={connecting} className={QUIET_LINK_CLASS}>
        {connecting ? tMail('connecting') : tMail('connect')}
      </button>
    </p>
  )
}
