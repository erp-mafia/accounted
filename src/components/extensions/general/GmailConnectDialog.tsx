'use client'

import { useId, useRef } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { EyeIcon, InboxArrowDownIcon, LockClosedIcon, MagnifyingGlassIcon, type Icon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { GoogleMark } from '@/components/ui/provider-marks'
import { useBranding } from '@/lib/branding/brand-context'
import { DEFAULT_LOGO_PATH } from '@/lib/branding/service'
import { vendorLook } from '@/lib/vendor-marks'
import { cn } from '@/lib/utils'
import type { MailConnectRefusal } from './mail-connections'
import styles from './GmailConnectDialog.module.css'

/**
 * What connecting Gmail means, said before Google's consent screen opens:
 * every "Koppla Gmail" that may connect a new mailbox opens this first
 * (use-gmail-connect.tsx), so the line beside the button stays one line.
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
  const tCommon = useTranslations('common')
  const { appName } = useBranding()
  const linesId = useId()
  const continueRef = useRef<HTMLButtonElement>(null)

  const lines: ReadonlyArray<readonly [Icon, string]> = automatic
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
    // Held open while Google's URL is on its way: closing then would still leave for Google.
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!connecting) onOpenChange(next)
      }}
    >
      <DialogContent
        size="confirm"
        aria-describedby={linesId}
        onOpenAutoFocus={(event) => {
          // The step forward is the default; the privacy link comes first in reading order only.
          event.preventDefault()
          continueRef.current?.focus()
        }}
      >
        <GmailToInkommande />
        <DialogHeader>
          <DialogTitle>{t('connect_dialog_title', { app: appName })}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <ul id={linesId} className="space-y-3">
            {lines.map(([LineIcon, text]) => (
              <li key={text} className="flex gap-3 text-sm">
                <LineIcon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <span>{text}</span>
              </li>
            ))}
          </ul>
          {/* Under the lines' text, past the icon column. */}
          <div className="flex gap-3">
            <span aria-hidden="true" className="w-4 shrink-0" />
            <Link href="/privacy" target="_blank" rel="noopener noreferrer" className={QUIET_LINK_CLASS}>
              {t('connect_dialog_privacy')}
            </Link>
          </div>
        </div>
        <DialogFooter>
          {refusal ? (
            // A failed start in red with what to do; a company Gmail is closed for is a state, said calmly.
            <DialogConsequence role="alert" className={blocked ? 'text-foreground' : 'text-destructive'}>
              {t(refusal === 'connect_disabled' ? 'connect_closed' : refusal === 'not_configured' ? 'not_configured' : 'connect_failed')}
            </DialogConsequence>
          ) : null}
          <Button type="button" variant="ghost" disabled={connecting} onClick={() => onOpenChange(false)}>
            {tCommon('cancel')}
          </Button>
          <Button ref={continueRef} type="button" loading={connecting} disabled={blocked} onClick={onContinue}>
            {!connecting && <GoogleMark className="h-3.5 w-3.5" />}
            {t('connect_dialog_continue')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const GMAIL = vendorLook('gmail')

/**
 * Gmail's mark, the app's mark, and a receipt travelling from one into the
 * other's Inkommande (GmailConnectDialog.module.css). Decorative: the lines
 * under it say the same in words.
 */
function GmailToInkommande() {
  const t = useTranslations('mail')
  const { logoUrl, logoPath } = useBranding()
  return (
    <div aria-hidden="true" className={styles.stage}>
      <div className={styles.end}>
        <span className={styles.slot}>
          <span className={styles.plate}>
            {GMAIL?.kind === 'mark' ? (
              <svg viewBox="0 0 24 24" focusable="false">
                <path d={GMAIL.path} fill={GMAIL.fill} />
              </svg>
            ) : null}
          </span>
        </span>
        <span className={styles.name}>{t('connect_dialog_from')}</span>
      </div>
      <div className={styles.track}>
        <svg className={styles.arc} viewBox="0 0 128 48" width="128" height="48" focusable="false">
          <path d="M -8 30 Q 64 -6 136 30" />
        </svg>
        <span className={styles.receipt}>
          <Receipt />
        </span>
      </div>
      <div className={styles.end}>
        <span className={cn(styles.slot, styles.landing)}>
          {logoUrl ? (
            // A byrå's own logo, usually a wordmark: on the white plate, contained.
            <span className={styles.plate}>
              {/* eslint-disable-next-line @next/next/no-img-element -- the brand's uploaded logo, already sized; the optimizer's host list is fixed at build time */}
              <img src={logoUrl} alt="" width={32} height={32} />
            </span>
          ) : (
            // The app's own icon is a tile of its own, drawn with its corners and margin.
            // eslint-disable-next-line @next/next/no-img-element -- a small file from public/, nothing for the optimizer to do
            <img src={logoPath} alt="" width={48} height={48} className={cn('h-12 w-12', logoPath === DEFAULT_LOGO_PATH && 'dark:invert')} />
          )}
        </span>
        <span className={styles.name}>{t('connect_dialog_to')}</span>
      </div>
    </div>
  )
}

/** A paper receipt: a few lines of text and a torn edge. */
function Receipt() {
  return (
    <svg viewBox="0 0 18 22" width="18" height="22" focusable="false">
      <path d="M1.5 1.5h15v18l-2.5-1.5-2.5 1.5-2.5-1.5-2.5 1.5-2.5-1.5-2.5 1.5z" fill="#fff" stroke="rgb(28 24 18 / 0.32)" strokeWidth="1" strokeLinejoin="round" />
      <path d="M4.5 6h6M4.5 9h9M4.5 12h7" stroke="rgb(28 24 18 / 0.28)" strokeWidth="1.2" strokeLinecap="round" />
      <path d="M10 15.2h3.5" stroke="rgb(28 24 18 / 0.55)" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}
