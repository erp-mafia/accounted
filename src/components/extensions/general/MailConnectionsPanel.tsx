'use client'

import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { GoogleMark } from '@/components/ui/provider-marks'
import { DoorMark } from '@/components/inkorg/door-icon'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
} from '@/components/settings/SettingsRows'
import { useCapability } from '@/contexts/CompanyContext'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { useFormat } from '@/lib/hooks/use-format'
import { cn, formatDateTime } from '@/lib/utils'
import { ReceiptHuntStatus } from './ReceiptHuntStatus'
import { RequestGmailAccessButton } from './RequestGmailAccessButton'
import {
  disconnectMailbox,
  mailReaderLine,
  mailboxOwnerInitials,
  readsAutomatically,
  reconnectReason,
  setMailReader,
  summarizeMailboxes,
  type MailCallbackCode,
  type MailConnection,
} from './mail-connections'
import { useGmailConnect } from './use-gmail-connect'
import { useMailConnections } from './use-mail-connections'
import { useReceiptHunt } from './use-receipt-hunt'

/**
 * Vägar in, Brevlådor: connect, reconnect and disconnect the company's
 * mailboxes, run the receipt search, and say plainly what the access allows.
 *
 * One row per mailbox: its owner's initials, the address, whose it is
 * ("Gmail · din" or the owner's name), when it was last searched, or, for
 * one that stopped, since when, with Koppla igen. Then "Leta i mejlen", the
 * search that runs only when pressed, and "Koppla en brevlåda till".
 *
 * While the company has the reader (its mail_reader switch), connecting a
 * new mailbox turns on automatic reading of it: the one line beside "Koppla
 * Gmail" says so, and the button opens a dialog that says what is read before
 * Google is opened (use-gmail-connect.tsx). The person who connected a
 * mailbox gets one quiet line under it: "Läs nya kvitton och fakturor
 * automatiskt" with a switch, their consent (reader_consented_at), and when
 * it is on, when it last read or why it stands still. Nobody else sees or
 * sets it. With the company switch off the page is as it was.
 *
 * Everything the page claims is what the backend does: the grant is
 * gmail.readonly and nothing else; a search reads only mails that may be the
 * receipt for a specific purchase without an underlag, and only when it is
 * asked for; a mailbox read automatically is looked at as new mail comes in
 * (Gmail's announcement, or the reader's run every 15 minutes), by sender,
 * subject and attachment names, and only mails that look like receipts or
 * invoices are opened (lib/mail-reader.ts); what is found is filed into
 * Inkommande with the mail it came in; disconnecting revokes the grant at
 * Google as well as deleting it here. A new claim on this page needs the
 * code behind it first.
 */
export function MailConnectionsPanel({
  notice,
  callbackConnectionId = null,
  justConnected = false,
}: {
  /** How the OAuth callback came back when it did not connect anything new. */
  notice: Exclude<MailCallbackCode, 'connected'> | null
  /** With `already_connected`: the mailbox Google answered with. */
  callbackConnectionId?: string | null
  /** The OAuth callback came back with a new mailbox: say so once the list is read. */
  justConnected?: boolean
}) {
  const t = useTranslations('mail')
  const { toast } = useToast()
  // Connecting a mailbox and the receipt search are writes; disconnecting one's own mailbox is not locked.
  const { canWrite, lockedTitle } = useViewerLock()
  const { formatDateLong } = useFormat()
  const hasAi = useCapability(CAPABILITY.ai)
  const { dialogProps, confirm } = useDestructiveConfirm()
  const readerSwitchId = useId()
  // The mailbox whose reading consent is being changed, while it is.
  const [readerBusy, setReaderBusy] = useState<string | null>(null)
  // A build without the mail extension has no route to ask.
  const mailExtension = ENABLED_EXTENSION_IDS.has('mail')
  const mail = useMailConnections(mailExtension)
  // A pass moves lastSearchedAt, so the list is read again after each one.
  const hunt = useReceiptHunt(() => void mail.reload())

  const view = mail.view
  const summary = summarizeMailboxes(view)
  const connections = view?.connections ?? []
  const automatic = readsAutomatically(view)
  // Same tab: Google's consent screen sends the browser back here, to Vägar in with ?mail=<code>.
  const gmail = useGmailConnect({ automatic, onRefused: () => void mail.reload() })

  // Back with a new mailbox: the toast says what now happens, once the list
  // says whether its reading came on (it does where the company has the
  // reader, and the consent was recorded on the callback).
  const connectedToast = useRef(false)
  useEffect(() => {
    if (!justConnected || connectedToast.current || mail.loading) return
    connectedToast.current = true
    const readsYours =
      readsAutomatically(mail.view) &&
      (mail.view?.connections ?? []).some((c) => c.ownedByYou && c.status === 'active' && c.reader?.consented)
    toast({
      title: t('callback_connected_title'),
      description: t(readsYours ? 'callback_connected_body_auto' : 'callback_connected_body'),
    })
  }, [justConnected, mail.loading, mail.view, t, toast])

  async function disconnect(connection: MailConnection) {
    await confirm(
      {
        title: t('disconnect_title', { address: connection.emailAddress }),
        description: t('disconnect_body'),
        confirmLabel: t('disconnect'),
      },
      async () => {
        const result = await disconnectMailbox(connection.id)
        if (!result.ok) {
          toast({
            title: t(result.reason === 'not_allowed' ? 'disconnect_not_allowed' : 'disconnect_failed'),
            variant: 'destructive',
          })
          throw new Error('disconnect failed')
        }
        toast({ title: t('disconnected_toast', { address: connection.emailAddress }) })
        await mail.reload()
      },
    )
  }

  async function toggleReader(connection: MailConnection, on: boolean) {
    setReaderBusy(connection.id)
    const result = await setMailReader(connection.id, on)
    if (!result.ok) toast({ title: t('reader_toggle_failed'), variant: 'destructive' })
    await mail.reload()
    setReaderBusy(null)
  }

  /** Whether a mailbox gets the reader line: the company has the reader, and the person looking connected this working mailbox. */
  const showsReader = (connection: MailConnection) =>
    !!view?.readerAvailable && connection.ownedByYou && connection.status === 'active'

  function readerText(connection: MailConnection): { text: string; attn: boolean; reconnect: boolean } | null {
    const line = mailReaderLine(connection.reader)
    switch (line.kind) {
      case 'off':
        return null
      case 'read':
        return { text: t('reader_read', { date: formatDateTime(line.at) }), attn: false, reconnect: false }
      case 'not_yet':
        return { text: t('reader_not_yet'), attn: false, reconnect: false }
      case 'reconnect':
        return { text: t('reader_reconnect'), attn: true, reconnect: true }
      case 'no_mailbox':
        return { text: t('reader_no_mailbox'), attn: true, reconnect: false }
      case 'retrying':
        return { text: t('reader_retrying'), attn: false, reconnect: false }
    }
  }

  function statusText(connection: MailConnection): string {
    switch (reconnectReason(connection)) {
      case 'scope_missing':
        return t('stopped_scope')
      case 'access_ended':
      case 'other':
        return connection.lastErrorAt ? t('stopped_since', { date: formatDateLong(connection.lastErrorAt) }) : t('stopped')
      default:
        return connection.lastSearchedAt
          ? t('last_searched', { date: formatDateLong(connection.lastSearchedAt) })
          : t('never_searched')
    }
  }

  // A new mailbox: the dialog first. A mailbox that stopped: straight back to Google (gmail.reconnect).
  const connectButton = (label: string, onClick: () => void, ariaLabel?: string) => (
    <Button
      type="button"
      variant="outline"
      loading={gmail.connecting}
      disabled={!canWrite}
      title={lockedTitle}
      onClick={onClick}
      aria-label={ariaLabel}
    >
      {!gmail.connecting && <GoogleMark className="mr-2 h-3.5 w-3.5" />}
      {label}
    </Button>
  )

  // Google answered with a mailbox this company already reads: named from
  // the list, once it is read, and the way to pick another account beside it.
  const already = notice === 'already_connected' ? (connections.find((c) => c.id === callbackConnectionId) ?? null) : null
  const noticeText = notice
    ? {
        already_connected: already
          ? t('callback_already_connected', { address: already.emailAddress })
          : t('callback_already_connected_unnamed'),
        denied: t('callback_denied'),
        invalid: t('callback_invalid'),
        expired: t('callback_expired'),
        mismatch: t('callback_mismatch'),
        no_refresh_token: t('callback_no_refresh_token'),
        no_address: t('callback_no_address'),
        failed: t('callback_failed'),
        scope_missing: t('callback_scope_missing'),
      }[notice]
    : null
  const noticeAction =
    notice === 'already_connected'
      ? t('connect_other_account')
      : notice === 'denied'
        ? t('connect')
        : t('reconnect')

  return (
    <>
      {noticeText && (notice !== 'already_connected' || view) ? (
        // One sentence, until the next attempt replaces it: the callback
        // parameter is already gone from the URL.
        <div role={notice === 'already_connected' ? 'status' : 'alert'} className="px-1 pt-6">
          <AttnLine
            tone={notice === 'already_connected' ? 'info' : 'warning'}
            // Each of these may connect a new mailbox (another account, or the first one again), so the dialog comes first.
            action={summary.canConnect ? { label: noticeAction, onClick: gmail.ask } : undefined}
          >
            <span data-ph-mask="">{noticeText}</span>
          </AttnLine>
        </div>
      ) : null}

      <SettingsGroup
        label={t('group_mailboxes')}
        help={
          <>
            <p>{t('group_mailboxes_help')}</p>
            <MailAccessFacts className="mt-3" automatic={automatic} />
          </>
        }
      >
        {!mailExtension ? (
          <SettingsRow label={t('none_label')} borderless>
            <SettingsRowNote>{t('not_configured')}</SettingsRowNote>
          </SettingsRow>
        ) : mail.loading ? (
          <LateReveal className="flex items-center justify-between gap-8 py-6">
            <Skeleton className="h-4 w-56" />
            <Skeleton className="h-8 w-28 rounded-md" />
          </LateReveal>
        ) : !view ? (
          <LoadError title={t('load_failed')} onRetry={() => void mail.reload()} />
        ) : connections.length === 0 ? (
          <SettingsRow label={t('none_label')} borderless>
            {summary.canConnect ? (
              <>
                {automatic ? <SettingsRowNote fill>{t('connect_line_auto')}</SettingsRowNote> : null}
                <SettingsRowEnd>{connectButton(t('connect'), gmail.ask)}</SettingsRowEnd>
              </>
            ) : view.configured ? (
              <>
                <SettingsRowNote>{t('request_access')}</SettingsRowNote>
                <SettingsRowEnd>
                  <RequestGmailAccessButton />
                </SettingsRowEnd>
              </>
            ) : (
              <SettingsRowNote>{t('not_configured')}</SettingsRowNote>
            )}
          </SettingsRow>
        ) : (
          <>
            {connections.map((connection, index) => {
              const reason = reconnectReason(connection)
              // The group's last row draws no hairline: the search and the connect rows follow when shown.
              const last = index === connections.length - 1 && summary.active.length === 0 && !summary.canConnect
              const reader = showsReader(connection)
              const readerState = reader ? readerText(connection) : null
              const consented = connection.reader?.consented === true
              const switchId = `${readerSwitchId}-${connection.id}`
              return (
                <Fragment key={connection.id}>
                  <SettingsRow borderless={last || reader} label={<MailboxLabel connection={connection} />}>
                    <SettingsRowNote fill className={cn(reason && 'text-attn')}>
                      {statusText(connection)}
                    </SettingsRowNote>
                    <SettingsRowEnd>
                      {reason && summary.canConnect
                        ? connectButton(t('reconnect'), gmail.reconnect, t('reconnect_aria', { address: connection.emailAddress }))
                        : null}
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => void disconnect(connection)}
                        aria-label={t('disconnect_aria', { address: connection.emailAddress })}
                      >
                        {t('disconnect')}
                      </Button>
                    </SettingsRowEnd>
                  </SettingsRow>
                  {reader ? (
                    // One quiet line under the owner's own mailbox: the consent to scheduled reading, and its state.
                    <SettingsRow
                      borderless={last}
                      htmlFor={switchId}
                      className="pt-0 @min-[640px]:min-h-0"
                      label={<span className="pl-10 text-muted-foreground">{t('reader_label')}</span>}
                    >
                      {readerState ? (
                        <SettingsRowNote fill className={cn(readerState.attn && 'text-attn')}>
                          {readerState.text}
                        </SettingsRowNote>
                      ) : null}
                      <SettingsRowEnd>
                        {readerState?.reconnect && summary.canConnect
                          ? connectButton(t('reconnect'), gmail.reconnect, t('reconnect_aria', { address: connection.emailAddress }))
                          : null}
                        <Switch
                          id={switchId}
                          checked={consented}
                          onCheckedChange={(on) => void toggleReader(connection, on)}
                          // Turning it off is always the owner's; turning it on is a write.
                          disabled={readerBusy === connection.id || (!consented && !canWrite)}
                          title={!consented ? lockedTitle : undefined}
                          aria-label={t('reader_switch_aria', { address: connection.emailAddress })}
                        />
                      </SettingsRowEnd>
                    </SettingsRow>
                  ) : null}
                </Fragment>
              )
            })}
            {/* Leta i mejlen: today's search, run only when pressed, over every mailbox that answers. */}
            {summary.active.length > 0 ? (
              <SettingsRow label={t('hunt_row')} help={t('hunt_help')} borderless={!summary.canConnect}>
                <ReceiptHuntStatus hunt={hunt} blocked={!hasAi} className="min-w-0 flex-1 basis-0 text-xs text-muted-foreground" />
                <SettingsRowEnd>
                  {hunt.hunting && !hunt.stopping ? (
                    <Button type="button" variant="ghost" onClick={hunt.stop}>
                      {t('hunt_stop')}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="outline"
                    loading={hunt.hunting}
                    disabled={!canWrite || !hasAi}
                    title={lockedTitle}
                    onClick={() => void hunt.hunt()}
                  >
                    {hunt.hunting ? t('hunt_running') : t('hunt_action')}
                  </Button>
                </SettingsRowEnd>
              </SettingsRow>
            ) : null}
            {summary.canConnect ? (
              <SettingsRow label={t('connect_another')} borderless>
                {automatic ? <SettingsRowNote fill>{t('connect_line_auto')}</SettingsRowNote> : null}
                <SettingsRowEnd>{connectButton(t('connect'), gmail.ask)}</SettingsRowEnd>
              </SettingsRow>
            ) : null}
          </>
        )}
      </SettingsGroup>

      <DestructiveConfirmDialog {...dialogProps} />
      {gmail.dialog}
    </>
  )
}

/**
 * A mailbox's label: Gmail's mark, as every other way in on Vägar in wears
 * its own, the address, and under it whose it is. A mailbox of another
 * provider keeps its owner's initials on the round avatar.
 */
function MailboxLabel({ connection }: { connection: MailConnection }) {
  const t = useTranslations('mail')
  const owner = connection.ownedByYou
    ? t('owner_you')
    : connection.ownerName
      ? t('owner_named', { name: connection.ownerName })
      : t('owner_unknown')
  return (
    <span className="flex min-w-0 items-center gap-3">
      {connection.provider === 'gmail' ? (
        <DoorMark door="mailbox" size={28} />
      ) : (
        <span
          aria-hidden="true"
          data-ph-mask=""
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-control text-[11px] font-semibold text-foreground/80 shadow-raised"
        >
          {mailboxOwnerInitials(connection)}
        </span>
      )}
      <span className="flex min-w-0 flex-col">
        <span data-ph-mask="" className="truncate">
          {connection.emailAddress}
        </span>
        <span data-ph-mask="" className="truncate text-xs text-muted-foreground">
          {owner}
        </span>
      </span>
    </span>
  )
}

/**
 * What the grant allows, stated before and after connecting: the consent
 * screen itself only says "read your email". Prose with no control, so it
 * lives behind the Brevlådor group's "?" on Vägar in, not as rows.
 */
export function MailAccessFacts({ className, automatic = false }: { className?: string; automatic?: boolean }) {
  const t = useTranslations('mail')
  // Where the company has automatic reading, what is read and kept says so.
  const facts = [
    ['access_read_label', 'access_read'],
    ['access_scope_label', automatic ? 'access_scope_auto' : 'access_scope'],
    ['access_kept_label', automatic ? 'access_kept_auto' : 'access_kept'],
    ['access_revoke_label', 'access_revoke'],
  ] as const
  return (
    <div className={className}>
      <p className="font-medium">{t('access_group')}</p>
      <dl className="mt-2 space-y-2">
        {facts.map(([label, text]) => (
          <div key={label}>
            <dt className="font-medium">{t(label)}</dt>
            <dd className="m-0 text-muted-foreground">{t(text)}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}
