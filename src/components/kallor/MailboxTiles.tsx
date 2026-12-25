'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { EnvelopeIcon } from '@/components/icons'
import { MailAccessFacts } from '@/components/extensions/general/MailAccessFacts'
import { ReceiptHuntStatus } from '@/components/extensions/general/ReceiptHuntStatus'
import { RequestGmailAccessButton } from '@/components/extensions/general/RequestGmailAccessButton'
import {
  disconnectMailbox,
  mailboxStateLine,
  readsAutomatically,
  setMailReader,
  summarizeMailboxes,
  type MailCallbackCode,
  type MailConnection,
  type MailboxStateLine,
} from '@/components/extensions/general/mail-connections'
import { useDoorName } from '@/components/inkorg/door-icon'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { HelpPopover } from '@/components/ui/help-popover'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/use-toast'
import { useCapability } from '@/contexts/CompanyContext'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { useFormat } from '@/lib/hooks/use-format'
import { shortDateTime } from '@/lib/inkorg/dates'
import { useKallorSources } from './KallorSources'
import { SourceTile } from './SourceTile'

/** A mailbox's one state as a sentence: the reader's while it is on, the search's otherwise (mailboxStateLine). */
function useMailboxStateText(): (line: MailboxStateLine) => { text: string; attention: boolean } {
  const tMail = useTranslations('mail')
  const { formatDateLong, locale } = useFormat()
  return (line) => {
    switch (line.kind) {
      case 'stopped':
        if (line.reason === 'scope_missing') return { text: tMail('stopped_scope'), attention: true }
        return { text: line.since ? tMail('stopped_since', { date: formatDateLong(line.since) }) : tMail('stopped'), attention: true }
      case 'reader':
        switch (line.line.kind) {
          case 'read':
            // The day and time as the Inkorg says when an underlag came in ("21 dec. 09:07"), not the ledger's ISO date.
            return { text: tMail('reader_read', { date: shortDateTime(line.line.at, locale) }), attention: false }
          case 'not_yet':
            return { text: tMail('reader_not_yet'), attention: false }
          case 'reconnect':
            return { text: tMail('reader_reconnect'), attention: true }
          case 'no_mailbox':
            return { text: tMail('reader_no_mailbox'), attention: true }
          case 'retrying':
            return { text: tMail('reader_retrying'), attention: false }
          case 'catching_up':
            return { text: tMail('reader_catching_up', { date: formatDateLong(line.line.since) }), attention: false }
        }
        break
      case 'searched':
        return { text: tMail('last_searched', { date: formatDateLong(line.at) }), attention: false }
      case 'never_searched':
        return { text: tMail('never_searched'), attention: false }
    }
    return { text: '', attention: false }
  }
}

/**
 * One connected mailbox: its address, its one state, and Hantera, which opens
 * what its row on Vägar in had: the owner's switch for reading new receipts
 * automatically, the receipt search, Koppla igen for one that stopped (also
 * on the tile itself), and Koppla från.
 */
export function MailboxTile({ connectionId, compact = false }: { connectionId: string; compact?: boolean }) {
  const t = useTranslations('kallor')
  const tMail = useTranslations('mail')
  const { mail, gmail, hunt, canWrite } = useKallorSources()
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const stateText = useMailboxStateText()
  const hasAi = useCapability(CAPABILITY.ai)
  const switchId = useId()
  const [open, setOpen] = useState(false)
  const [readerBusy, setReaderBusy] = useState(false)
  const view = mail.view
  const connection = view?.connections.find((c) => c.id === connectionId) ?? null
  if (!connection) return null

  const summary = summarizeMailboxes(view)
  const line = mailboxStateLine(connection)
  const state = stateText(line)
  const stopped = line.kind === 'stopped' || (line.kind === 'reader' && line.line.kind === 'reconnect')
  // The reading consent is its owner's: only they see the switch (the route refuses anyone else).
  const showsReader = !!view?.readerAvailable && connection.ownedByYou && connection.status === 'active'
  const consented = connection.reader?.consented === true
  const owner = connection.ownedByYou
    ? tMail('owner_you')
    : connection.ownerName
      ? tMail('owner_named', { name: connection.ownerName })
      : tMail('owner_unknown')

  async function toggleReader(on: boolean) {
    setReaderBusy(true)
    const result = await setMailReader(connection!.id, on)
    if (!result.ok) toast({ title: tMail('reader_toggle_failed'), variant: 'destructive' })
    await mail.reload()
    setReaderBusy(false)
  }

  async function disconnect() {
    const mailbox: MailConnection = connection!
    await confirm(
      { title: tMail('disconnect_title', { address: mailbox.emailAddress }), description: tMail('disconnect_body'), confirmLabel: tMail('disconnect') },
      async () => {
        const result = await disconnectMailbox(mailbox.id)
        // Refused: the confirm stays open and says why in its footer.
        if (!result.ok) return tMail(result.reason === 'not_allowed' ? 'disconnect_not_allowed' : 'disconnect_failed')
        setOpen(false)
        toast({ title: tMail('disconnected_toast', { address: mailbox.emailAddress }) })
        await mail.reload()
      },
    )
  }

  // A mailbox that stopped goes straight back to Google: it keeps its reading choice, so there is nothing new to say first.
  const reconnect =
    stopped && summary.canConnect ? (
      <Button
        type="button"
        variant="outline"
        loading={gmail.connecting}
        disabled={!canWrite}
        onClick={gmail.reconnect}
        aria-label={tMail('reconnect_aria', { address: connection.emailAddress })}
      >
        {tMail('reconnect')}
      </Button>
    ) : null

  return (
    <>
      <SourceTile
        logo={connection.provider === 'gmail' ? { door: 'mailbox' } : { glyph: EnvelopeIcon }}
        name={connection.emailAddress}
        maskName
        line={state.text}
        attention={state.attention}
        connected={connection.status === 'active' && !state.attention}
        compact={compact}
        actions={
          <>
            {reconnect}
            <Button type="button" variant="row" onClick={() => setOpen(true)}>
              {t('manage')}
            </Button>
          </>
        }
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>
              <span data-ph-mask="">{connection.emailAddress}</span>
            </DialogTitle>
            <DialogDescription>
              <span data-ph-mask="">{owner}</span>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-5 text-[13px]">
            {state.attention ? <AttnLine>{state.text}</AttnLine> : <p className="text-foreground">{state.text}</p>}
            {showsReader ? (
              <div className="flex items-center justify-between gap-4 border-t-hairline pt-4">
                <label htmlFor={switchId} className="text-foreground">
                  {tMail('reader_label')}
                </label>
                <Switch
                  id={switchId}
                  checked={consented}
                  onCheckedChange={(on) => void toggleReader(on)}
                  // Turning it off is always the owner's; turning it on is a write.
                  disabled={readerBusy || (!consented && !canWrite)}
                  aria-label={tMail('reader_switch_aria', { address: connection.emailAddress })}
                />
              </div>
            ) : null}
            {hunt && summary.active.length > 0 && connection.status === 'active' ? (
              <div className="space-y-2 border-t-hairline pt-4">
                <div className="flex items-center justify-between gap-4">
                  <span className="flex items-center gap-2 text-foreground">
                    {tMail('hunt_row')}
                    <HelpPopover className="shrink-0">{tMail('hunt_help')}</HelpPopover>
                  </span>
                  <span className="flex items-center gap-2">
                    {hunt.hunting && !hunt.stopping ? (
                      <Button type="button" variant="ghost" onClick={hunt.stop}>
                        {tMail('hunt_stop')}
                      </Button>
                    ) : null}
                    <Button type="button" variant="outline" loading={hunt.hunting} disabled={!canWrite || !hasAi} onClick={() => void hunt.hunt()}>
                      {hunt.hunting ? tMail('hunt_running') : tMail('hunt_action')}
                    </Button>
                  </span>
                </div>
                <ReceiptHuntStatus hunt={hunt} blocked={!hasAi} className="text-xs text-muted-foreground" />
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => void disconnect()} aria-label={tMail('disconnect_aria', { address: connection.emailAddress })}>
              {tMail('disconnect')}
            </Button>
            {reconnect}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DestructiveConfirmDialog {...dialogProps} />
    </>
  )
}

/**
 * Gmail before a mailbox is in: Koppla Gmail (no mailbox yet) or Lägg till
 * brevlåda (beside the connected ones). Both open the dialog that says what
 * connecting means before Google's screen opens (use-gmail-connect.tsx),
 * since connecting a new mailbox can turn on automatic reading of it.
 */
export function GmailConnectTile({ another = false, compact = false }: { another?: boolean; compact?: boolean }) {
  const t = useTranslations('kallor')
  const tMail = useTranslations('mail')
  const doorName = useDoorName()
  const { mail, gmail, canWrite } = useKallorSources()
  const automatic = readsAutomatically(mail.view)
  return (
    <SourceTile
      logo={{ door: 'mailbox' }}
      name={another ? t('mailbox_add_name') : doorName('mailbox')}
      line={automatic ? tMail('connect_line_auto') : another ? t('mailbox_add_line') : t('gmail_line')}
      compact={compact}
      actions={
        <Button type="button" variant="row" loading={gmail.connecting} disabled={!canWrite} onClick={gmail.ask}>
          {t('connect')}
        </Button>
      }
    />
  )
}

/** Gmail is closed for this company: the mail that asks us to open it, from the person's own mail program. */
export function GmailRequestTile({ compact = false }: { compact?: boolean }) {
  const tMail = useTranslations('mail')
  const doorName = useDoorName()
  return <SourceTile logo={{ door: 'mailbox' }} name={doorName('mailbox')} line={tMail('request_access')} compact={compact} actions={<RequestGmailAccessButton variant="row" />} />
}

/** The mailboxes could not be read: say so and read them again, never "not connected". */
export function GmailUnreadTile() {
  const t = useTranslations('kallor')
  const doorName = useDoorName()
  const { mail } = useKallorSources()
  return (
    <SourceTile
      logo={{ door: 'mailbox' }}
      name={doorName('mailbox')}
      line={t('gmail_unread')}
      attention
      actions={
        <Button type="button" variant="row" onClick={() => void mail.reload()}>
          {t('try_again')}
        </Button>
      }
    />
  )
}

/** What the Underlag group's "?" says about the mailboxes: what the access allows. */
export function MailboxesHelp() {
  const tMail = useTranslations('mail')
  const { mail } = useKallorSources()
  return (
    <HelpPopover className="shrink-0">
      <p>{tMail('group_mailboxes_help')}</p>
      <MailAccessFacts className="mt-3" automatic={readsAutomatically(mail.view)} />
    </HelpPopover>
  )
}

/**
 * How Google's consent screen sent the browser back (?mail=<code>, read once
 * by the page): one sentence when it connected nothing new, with the way to
 * try again, and the toast for a new mailbox once the list says whether its
 * reading came on.
 */
export function MailCallbackLine({
  notice,
  callbackConnectionId,
  justConnected,
}: {
  notice: Exclude<MailCallbackCode, 'connected'> | null
  callbackConnectionId: string | null
  justConnected: boolean
}) {
  const tMail = useTranslations('mail')
  const { toast } = useToast()
  const { mail, gmail } = useKallorSources()
  const view = mail.view
  const summary = summarizeMailboxes(view)

  const connectedToast = useRef(false)
  useEffect(() => {
    if (!justConnected || connectedToast.current || mail.loading) return
    connectedToast.current = true
    const readsYours = readsAutomatically(view) && (view?.connections ?? []).some((c) => c.ownedByYou && c.status === 'active' && c.reader?.consented)
    toast({ title: tMail('callback_connected_title'), description: tMail(readsYours ? 'callback_connected_body_auto' : 'callback_connected_body') })
  }, [justConnected, mail.loading, view, tMail, toast])

  if (!notice || (notice === 'already_connected' && !view)) return null
  const already = notice === 'already_connected' ? (view?.connections.find((c) => c.id === callbackConnectionId) ?? null) : null
  const text = {
    already_connected: already ? tMail('callback_already_connected', { address: already.emailAddress }) : tMail('callback_already_connected_unnamed'),
    denied: tMail('callback_denied'),
    invalid: tMail('callback_invalid'),
    expired: tMail('callback_expired'),
    mismatch: tMail('callback_mismatch'),
    no_refresh_token: tMail('callback_no_refresh_token'),
    no_address: tMail('callback_no_address'),
    no_gmail: tMail('callback_no_gmail'),
    failed: tMail('callback_failed'),
    scope_missing: tMail('callback_scope_missing'),
  }[notice]
  const actionLabel = notice === 'already_connected' ? tMail('connect_other_account') : notice === 'denied' ? tMail('connect') : tMail('reconnect')
  return (
    // One sentence, until the next attempt replaces it: the parameter is already gone from the address.
    <div role={notice === 'already_connected' ? 'status' : 'alert'}>
      <AttnLine
        tone={notice === 'already_connected' ? 'info' : 'warning'}
        // Each of these may connect a new mailbox (another account, or the first one again), so the dialog comes first.
        action={summary.canConnect ? { label: actionLabel, onClick: gmail.ask } : undefined}
      >
        <span data-ph-mask="">{text}</span>
      </AttnLine>
    </div>
  )
}
