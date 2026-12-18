'use client'

import { useTranslations } from 'next-intl'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { offersGmailConnect, readsAutomatically } from '@/components/extensions/general/mail-connections'
import { useGmailConnect } from '@/components/extensions/general/use-gmail-connect'
import { useMailConnections } from '@/components/extensions/general/use-mail-connections'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { cn } from '@/lib/utils'

/**
 * One quiet line in Saknar underlag, where receipts are missing: the
 * company may connect Gmail and has no mailbox yet (offersGmailConnect), so
 * "Koppla Gmail" connects from here. Nothing else changes on the page. The
 * line stays one short sentence; the link opens the dialog that says what
 * connecting means (use-gmail-connect.tsx), automatic reading of new
 * receipts and invoices where the company has it (readsAutomatically), and
 * Google's consent screen opens from there. After the consent Google returns
 * to Vägar in, where the mailbox is listed with its switch.
 *
 * Says nothing while the mailboxes are read, when they could not be read,
 * and in a build without the mail extension.
 */
export function GmailConnectLine({ className }: { className?: string }) {
  const t = useTranslations('inkorg')
  const tMail = useTranslations('mail')
  const mail = useMailConnections(ENABLED_EXTENSION_IDS.has('mail'))
  const gmail = useGmailConnect({ automatic: readsAutomatically(mail.view), onRefused: () => void mail.reload() })

  // The dialog outlives the line: a refusal reads the mailboxes again, the
  // line then goes, and the dialog still says why in its footer.
  if (!offersGmailConnect(mail.view)) return <>{gmail.dialog}</>

  return (
    <>
      <p className={cn('text-xs leading-5 text-muted-foreground', className)}>
        {t('missing_gmail_line')}{' '}
        <button type="button" onClick={gmail.ask} className={QUIET_LINK_CLASS}>
          {tMail('connect')}
        </button>
      </p>
      {gmail.dialog}
    </>
  )
}
