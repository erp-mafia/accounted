'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { ArrowUpTrayIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { MailConnectionsPanel } from '@/components/extensions/general/MailConnectionsPanel'
import { parseMailCallback, type MailCallbackCode } from '@/components/extensions/general/mail-connections'
import {
  BilloRow,
  IntakeAddressRow,
  KivraRow,
  WhatsAppRow,
  useDigitalMailboxes,
  type DoorRowFrameProps,
} from '@/components/inkorg/AddMailboxDialog'
import { DoorMark, useDoorName } from '@/components/inkorg/door-icon'
import { useInboxUpload } from '@/components/inkorg/UploadButton'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
  SettingsSectionHeader,
} from '@/components/settings/SettingsRows'
import { useCompany } from '@/contexts/CompanyContext'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { peppolConnectionState } from '@/lib/invoices/peppol-access'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'
import { cn } from '@/lib/utils'

/**
 * Vägar in: every way a document comes into the company, on one page, in
 * three groups. Brevlådor, the mailboxes connected to search for receipts
 * (MailConnectionsPanel, with the search itself as one row). Mejla in, the
 * company's own intake address. Andra vägar: Kivra and Billo, WhatsApp,
 * Peppol and upload, each with its state and the action it has elsewhere.
 *
 * Every row is the row the app already has for that door (the Inkorg's
 * door rows, laid out here as settings rows through their `Row` frame), so
 * a door behaves the same wherever it shows. Gmail's OAuth callback lands
 * here with ?mail=<code>; /settings/mail, where Gmail lived before, sends
 * the browser here with its query.
 */
export function WaysInSettingsContent() {
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const t = useTranslations('ways_in')
  const tMail = useTranslations('mail')
  const searchParams = useSearchParams()
  const router = useRouter()
  const { toast } = useToast()
  const { isSandbox } = useCompany()

  // Read once, at mount: the parameters leave the URL right below, and a
  // notice such as "tick the Gmail box" has to outlive that.
  const [callback] = useState<MailCallbackCode | null>(() => parseMailCallback(searchParams.get('mail')))
  const [callbackConnectionId] = useState<string | null>(() => searchParams.get('connection'))
  const handled = useRef(false)
  useEffect(() => {
    if (handled.current || !searchParams.has('mail')) return
    handled.current = true
    if (callback === 'connected') {
      toast({ title: tMail('callback_connected_title'), description: tMail('callback_connected_body') })
    }
    router.replace(WAYS_IN_HREF)
  }, [callback, router, searchParams, tMail, toast])

  // The same gates as the rows on Kopplingar: a demo company connects nothing.
  const hasMail = ENABLED_EXTENSION_IDS.has('mail') && !isSandbox
  const hasInbox = ENABLED_EXTENSION_IDS.has('invoice-inbox') && !isSandbox
  const hasWhatsApp = ENABLED_EXTENSION_IDS.has('whatsapp-inbox') && !isSandbox
  // Kivra and Billo deliver into the inbox, so they follow its gate, and show
  // once the read says this deployment receives from them for this company.
  const digital = useDigitalMailboxes(hasInbox, { companyMailbox: true })
  const offers = (provider: 'kivra' | 'billo') =>
    digital.state.status === 'ready' && digital.state.providers[provider].available.receive

  return (
    <div>
      <SettingsSectionHeader title={tNav('ways_in')} intro={tIntro('ways_in')} />

      {hasMail ? (
        <MailConnectionsPanel
          notice={callback && callback !== 'connected' ? callback : null}
          callbackConnectionId={callbackConnectionId}
        />
      ) : null}

      {hasInbox ? (
        <SettingsGroup label={t('group_mail_in')}>
          <IntakeAddressRow Row={WayRow} line={t('mail_in_line')} />
        </SettingsGroup>
      ) : null}

      <SettingsGroup label={t('group_other')}>
        {offers('kivra') && <KivraRow {...digital.rowProps('kivra')} Row={WayRow} connectVariant="outline" refusalInRow />}
        {offers('billo') && <BilloRow {...digital.rowProps('billo')} Row={WayRow} connectVariant="outline" />}
        {hasWhatsApp && <WhatsAppRow Row={WayRow} />}
        <PeppolRow />
        {hasInbox && <UploadRow />}
      </SettingsGroup>
    </div>
  )
}

/** A door's name on its mark, as the Inkorg names it. */
function DoorLabel({ door, name }: { door: DoorRowFrameProps['door'] | 'upload'; name: string }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <DoorMark door={door} size={28} />
      <span className="truncate">{name}</span>
    </span>
  )
}

/**
 * A door's row laid out as a settings row: the state beside the buttons, and
 * what only some doors have (an earlier address, Billo's scanning address, a
 * failed read, the sending switch) on lines of their own under them.
 */
function WayRow({ door, status, connected, notes, extra, children }: DoorRowFrameProps) {
  const doorName = useDoorName()
  const t = useTranslations('ways_in')
  const state = status ?? (connected === false ? t('not_connected') : null)
  return (
    <SettingsRow label={<DoorLabel door={door} name={doorName(door)} />}>
      <div className={cn('min-w-0 flex-1 basis-0 text-xs', connected ? 'text-foreground' : 'text-muted-foreground')}>{state}</div>
      <SettingsRowEnd>{children}</SettingsRowEnd>
      {notes ? <div className="basis-full space-y-1 text-xs text-muted-foreground">{notes}</div> : null}
      {extra ? <div className="basis-full">{extra}</div> : null}
    </SettingsRow>
  )
}

type PeppolState = 'receiving' | 'sending' | 'off'

/** Peppol: whether e-invoices are received, as the Peppol page and Kopplingar read it, and that page. */
function PeppolRow() {
  const tInkorg = useTranslations('inkorg')
  const tConn = useTranslations('settings_connections')
  const [state, setState] = useState<PeppolState | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch('/api/settings/peppol')
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { data?: { access?: { send_enabled: boolean } | null; registration?: { status?: string } | null } } | null) => {
        if (!cancelled && body?.data) setState(peppolConnectionState(body.data.access, body.data.registration?.status))
      })
      .catch(() => {
        // Safe to ignore: a failed read says nothing about the state, so the
        // row shows none and keeps its link to the Peppol page, which reads
        // it again and says what went wrong.
      })
    return () => {
      cancelled = true
    }
  }, [])

  const label: Record<PeppolState, string> = {
    receiving: tConn('peppol_on'),
    sending: tConn('peppol_sending'),
    off: tConn('not_connected'),
  }
  return (
    <WayRow door="peppol" status={state ? label[state] : undefined} connected={state !== null && state !== 'off'}>
      <Button asChild variant="outline">
        <Link href="/settings/peppol">{state === 'off' ? tInkorg('connect') : tInkorg('open')}</Link>
      </Button>
    </WayRow>
  )
}

/** Uppladdning: the Inkorg's own upload, from here, named as the door's rows name it; the button says Ladda upp. */
function UploadRow() {
  const tInkorg = useTranslations('inkorg')
  const doorName = useDoorName()
  const t = useTranslations('ways_in')
  const { canWrite, lockedTitle } = useViewerLock()
  const upload = useInboxUpload(async () => {})
  return (
    <SettingsRow label={<DoorLabel door="upload" name={doorName('upload')} />} borderless>
      <SettingsRowNote fill>{t('upload_state')}</SettingsRowNote>
      <SettingsRowEnd>
        {upload.input}
        <Button type="button" variant="outline" onClick={upload.pick} loading={upload.progress !== null} disabled={!canWrite} title={lockedTitle}>
          {upload.progress === null && <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />}
          {upload.label ?? tInkorg('action_upload')}
        </Button>
      </SettingsRowEnd>
    </SettingsRow>
  )
}

