'use client'

import { useTranslations } from 'next-intl'
import { EyeIcon, InboxArrowDownIcon, LockClosedIcon, MagnifyingGlassIcon } from '@/components/icons'
import { ConnectDialog, type ConnectLine } from '@/components/connect/ConnectDialog'
import { GoogleMark } from '@/components/ui/provider-marks'
import { useBranding } from '@/lib/branding/brand-context'
import { vendorLook } from '@/lib/vendor-marks'
import type { MailConnectRefusal } from './mail-connections'

const GMAIL = vendorLook('gmail')

/**
 * What connecting Gmail means, said before Google's consent screen opens:
 * every "Koppla Gmail" that may connect a new mailbox opens this first
 * (use-gmail-connect.tsx), so the line beside the button stays one line. The
 * shared connect dialog (components/connect/ConnectDialog.tsx) draws it:
 * Gmail's mark, a receipt travelling into Inkommande, the lines and the
 * footer.
 *
 * Where the company has automatic reading, connecting a new mailbox turns it
 * on (extensions/general/mail, consentToReading), so the lines say what is
 * then read and that it can be turned off; elsewhere they say the search
 * that runs only when asked. Neither claims more than the backend does
 * (MailConnectionsPanel's own list of claims), and the privacy policy has
 * the rest.
 */
export function GmailConnectDialog({
  open,
  onOpenChange,
  automatic,
  connecting,
  refusal,
  onContinue,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Connecting turns on automatic reading of the new mailbox (readsAutomatically). */
  automatic: boolean
  /** Google's consent URL is being asked for; the dialog stays until the browser leaves. */
  connecting: boolean
  /** Why the last try could not open Google, said in the footer. */
  refusal: MailConnectRefusal | null
  onContinue: () => void
}) {
  const t = useTranslations('mail')
  const { appName } = useBranding()

  const lines: ReadonlyArray<ConnectLine> = automatic
    ? [
        [InboxArrowDownIcon, t('connect_line_auto')],
        [EyeIcon, t('connect_dialog_auto_looks')],
        [LockClosedIcon, t('connect_dialog_auto_read_only')],
      ]
    : [
        [MagnifyingGlassIcon, t('connect_dialog_search_finds')],
        [EyeIcon, t('connect_dialog_search_reads')],
        [LockClosedIcon, t('connect_dialog_search_read_only')],
      ]
  // Trying again cannot help while Gmail is closed for the company or not set up here.
  const blocked = refusal === 'connect_disabled' || refusal === 'not_configured'

  return (
    <ConnectDialog
      open={open}
      onOpenChange={onOpenChange}
      picture={{
        service: {
          name: t('connect_dialog_from'),
          mark: GMAIL?.kind === 'mark' ? { kind: 'path', path: GMAIL.path, fill: GMAIL.fill } : { kind: 'node', node: <GoogleMark /> },
        },
        place: t('connect_dialog_to'),
        traveler: 'receipt',
      }}
      title={t('connect_dialog_title', { app: appName })}
      lines={lines}
      privacyLabel={t('connect_dialog_privacy')}
      continueLabel={t('connect_dialog_continue')}
      continueMark={<GoogleMark className="h-3.5 w-3.5" />}
      busy={connecting}
      refusal={
        refusal
          ? {
              text: t(refusal === 'connect_disabled' ? 'connect_closed' : refusal === 'not_configured' ? 'not_configured' : 'connect_failed'),
              blocked,
            }
          : null
      }
      onContinue={onContinue}
    />
  )
}
