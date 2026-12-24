'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { offersGmailConnect, readsAutomatically } from '@/components/extensions/general/mail-connections'
import { useGmailConnect } from '@/components/extensions/general/use-gmail-connect'
import { useMailConnections } from '@/components/extensions/general/use-mail-connections'
import { AttnLine } from '@/components/ui/attn-line'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useCompany } from '@/contexts/CompanyContext'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { KALLOR_HREF } from '@/lib/navigation/came-from'
import { persistUiState } from '@/lib/ui-state/client'

/**
 * Over Hitta's rows, while the company has no mailbox connected
 * (offersGmailConnect, the rule the old Inkommande's GmailConnectLine reads): the
 * receipts the bank's purchases lack are most often in someone's mail, so
 * the press that fetches them is offered where they are missed, with the
 * reason. Gmail's own connect (its dialog, Google's consent); "Andra sätt"
 * leads to Källor for the inbox address and the rest, "Inte nu" puts the
 * line away for this person and company (ui_state.hitta_mail_hint_closed).
 *
 * One quiet line, never a dialog. Says nothing while it reads, where this
 * build connects no mailbox, in a sandbox, for someone who may not connect,
 * where a mailbox is connected already, or where Gmail cannot be connected
 * now.
 */
export function HittaMailLine({ closed }: { closed: boolean }) {
  const [gone, setGone] = useState(closed)
  if (gone) return null
  return <HittaMailLineGate onClose={() => setGone(true)} />
}

function HittaMailLineGate({ onClose }: { onClose: () => void }) {
  const t = useTranslations('att_gora_list')
  const { company, isSandbox, role } = useCompany()
  const offered = ENABLED_EXTENSION_IDS.has('mail') && !isSandbox && role !== 'viewer'
  const mail = useMailConnections(offered)
  const gmail = useGmailConnect({ automatic: readsAutomatically(mail.view), onRefused: () => void mail.reload() })
  // The dialog outlives the line: a refusal reads the mailboxes again, the line then goes, and the
  // dialog still says why (as components/inkorg/GmailConnectLine.tsx, the old Inkommande's line).
  if (!offered || mail.loading || !offersGmailConnect(mail.view)) return <>{gmail.dialog}</>

  function notNow() {
    onClose()
    if (company?.id) persistUiState({ hitta_mail_hint_closed: { [company.id]: new Date().toISOString() } })
  }

  return (
    <>
      <AttnLine
        tone="info"
        action={{ label: t('hitta_mail_connect'), onClick: gmail.ask }}
        trailing={
          <span className="print:hidden">
            {' · '}
            <Link href={KALLOR_HREF} className={QUIET_LINK_CLASS}>
              {t('hitta_mail_other')}
            </Link>
            {' · '}
            <button type="button" onClick={notNow} className={QUIET_LINK_CLASS}>
              {t('hitta_mail_not_now')}
            </button>
          </span>
        }
      >
        {t('hitta_mail_line')}
      </AttnLine>
      {gmail.dialog}
    </>
  )
}
