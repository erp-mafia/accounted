'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { BuildingLibraryIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { Textarea } from '@/components/ui/textarea'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import type { ClientConnectCell } from '@/lib/clients/connect-link/overview'
import type { ClientLinkDialogView } from '@/lib/clients/connect-link/send'
import type { ClientLinkStep } from '@/lib/clients/connect-link/steps'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { cn } from '@/lib/utils'

const CELL_BUTTON_CLASS =
  '-mx-1 flex items-center gap-2.5 whitespace-nowrap rounded-sm px-1 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2'

type Mark = 'bank' | 'skatteverket' | 'kivra'

/** One connection's mark: full where connected, faint where missing, half while Skatteverket registers it. */
function ConnectionMark({ mark, tone, label }: { mark: Mark; tone: 'on' | 'waiting' | 'off'; label: string }) {
  const style = cn('h-4 w-4 shrink-0 rounded-sm transition-opacity', tone === 'off' && 'opacity-25 grayscale', tone === 'waiting' && 'opacity-60')
  return (
    <span title={label} aria-label={label} role="img" className="inline-flex">
      {mark === 'bank' ? (
        <span className={cn(style, 'grid place-items-center bg-secondary')}>
          <BuildingLibraryIcon className="h-3 w-3 text-foreground" aria-hidden="true" />
        </span>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={mark === 'skatteverket' ? '/logos/skatteverket_color.svg' : '/logos/kivra.png'} alt="" className={cn(style, 'object-contain')} />
      )}
    </span>
  )
}

interface ConnectCellProps {
  cell: ClientConnectCell
  disabled: boolean
  clientName: string
  onOpen: () => void
}

/**
 * The Kopplat column: the bank, Skatteverket and Kivra as three small marks,
 * and the latest client link when one is out (sent, opened). A row with
 * everything connected shows the marks alone; a row with something missing
 * offers Skicka länk on hover. The cell opens the send dialog.
 */
export function ConnectCell({ cell, disabled, clientName, onOpen }: ConnectCellProps) {
  const t = useTranslations('clients')
  const { formatDateLong: formatDate } = useFormat()
  const missing = !cell.bank || cell.skatteverket === 'none' || cell.kivra === 'none'
  const out = cell.link && !cell.link.finishedAt && !cell.link.expired ? cell.link : null
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={t('connect_open_aria', { client: clientName })}
      onClick={(e) => {
        e.stopPropagation()
        onOpen()
      }}
      className={CELL_BUTTON_CLASS}
    >
      <span className="flex items-center gap-1">
        <ConnectionMark mark="bank" tone={cell.bank ? 'on' : 'off'} label={t(cell.bank ? 'connect_bank_on' : 'connect_bank_off')} />
        <ConnectionMark
          mark="skatteverket"
          tone={cell.skatteverket === 'appointed' ? 'on' : cell.skatteverket === 'waiting' ? 'waiting' : 'off'}
          label={t(`connect_skatteverket_${cell.skatteverket}`)}
        />
        <ConnectionMark mark="kivra" tone={cell.kivra === 'active' ? 'on' : cell.kivra === 'waiting' ? 'waiting' : 'off'} label={t(`connect_kivra_${cell.kivra}`)} />
      </span>
      {out ? (
        <span className="text-xs text-muted-foreground">
          {out.openedAt ? t('connect_link_opened', { date: formatDate(out.openedAt) }) : t('connect_link_sent', { date: formatDate(out.sentAt) })}
        </span>
      ) : missing ? (
        <span className={cn(QUIET_LINK_CLASS, 'text-xs opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100')}>
          {t('connect_send')}
        </span>
      ) : null}
    </button>
  )
}

const STEP_ORDER: readonly ClientLinkStep[] = ['bank', 'skatteverket', 'kivra', 'kyc']

/**
 * Skicka länk: one link to the client's representative that connects what is
 * missing, with BankID and no account. What is missing is ticked already;
 * the byrå writes the address and presses Skicka. After sending, the link
 * itself is there to copy, for when the mail did not go out or the byrå
 * sends it another way.
 */
export function ClientLinkDialog({
  target,
  onClose,
  onSent,
}: {
  target: { companyId: string; name: string } | null
  onClose: () => void
  /** A link went out, and whether it asks for the byrå's kundkännedom. */
  onSent: (companyId: string, asksKyc: boolean) => void
}) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>{target && <ClientLinkDialogBody key={target.companyId} target={target} onClose={onClose} onSent={onSent} />}</DialogContent>
    </Dialog>
  )
}

function ClientLinkDialogBody({
  target,
  onClose,
  onSent,
}: {
  target: { companyId: string; name: string }
  onClose: () => void
  onSent: (companyId: string, asksKyc: boolean) => void
}) {
  const t = useTranslations('clients')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { formatDateLong: formatDate } = useFormat()
  const [view, setView] = useState<ClientLinkDialogView | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [email, setEmail] = useState('')
  const [chosen, setChosen] = useState<Set<ClientLinkStep>>(new Set())
  const [note, setNote] = useState('')
  const [noteOpen, setNoteOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState<{ url: string; emailSent: boolean } | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch(`/api/clients/${target.companyId}/connect-link`)
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as { data?: ClientLinkDialogView } | null
        if (cancelled) return
        if (!res.ok || !body?.data) {
          setLoadFailed(true)
          return
        }
        setView(body.data)
        setEmail(body.data.suggested_email ?? '')
        setChosen(new Set(body.data.defaults))
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [target.companyId])

  async function send() {
    setSending(true)
    setError(null)
    try {
      const res = await fetch(`/api/clients/${target.companyId}/connect-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), steps: STEP_ORDER.filter((s) => chosen.has(s)), note: noteOpen ? note.trim() || null : null }),
      })
      const body = (await res.json().catch(() => null)) as { data?: { url: string; email_sent: boolean } } | null
      if (!res.ok || !body?.data) {
        setError(getErrorMessage(body, { locale, statusCode: res.status }))
        return
      }
      setSent({ url: body.data.url, emailSent: body.data.email_sent })
      onSent(target.companyId, chosen.has('kyc'))
    } catch (caught) {
      setError(getErrorMessage(caught, { locale }))
    } finally {
      setSending(false)
    }
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url)
      toast({ title: t('connect_copied') })
    } catch {
      toast({ title: t('connect_copy_failed'), variant: 'destructive' })
    }
  }

  if (sent) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t(sent.emailSent ? 'connect_sent_title' : 'connect_not_mailed_title')}</DialogTitle>
          <DialogDescription>{sent.emailSent ? t(chosen.has('kyc') ? 'connect_sent_body_kyc' : 'connect_sent_body', { email: email.trim() }) : t('connect_not_mailed_body')}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2 rounded-lg bg-secondary/50 px-3 py-2">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" data-ph-mask="">
            {sent.url}
          </span>
          <Button variant="outline" onClick={() => copy(sent.url)}>
            {t('connect_copy')}
          </Button>
        </div>
        <DialogFooter>
          <Button onClick={onClose} autoFocus>{t('connect_close')}</Button>
        </DialogFooter>
      </>
    )
  }

  // The connections first, the question last: what the byrå reads as the link's purpose.
  const offered = view
    ? view.steps.filter((s) => s.state !== 'unavailable').sort((a, b) => STEP_ORDER.indexOf(a.step) - STEP_ORDER.indexOf(b.step))
    : []
  const nothingChosen = chosen.size === 0
  const latest = view?.latest ?? null

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('connect_title', { client: target.name })}</DialogTitle>
        <DialogDescription>{t('connect_description')}</DialogDescription>
      </DialogHeader>
      {loadFailed ? (
        <p className="text-[13px] text-foreground">{t('connect_load_failed')}</p>
      ) : !view ? (
        <LateReveal className="space-y-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </LateReveal>
      ) : (
        <div className="space-y-4">
          <ul className="border-t-hairline">
            {offered.map((s) => {
              const done = s.state === 'done'
              const id = `connect-step-${s.step}`
              return (
                <li key={s.step} className="flex min-h-10 items-center gap-3 border-b-hairline py-1.5">
                  {done ? (
                    <StatusGlyph tone="ok" size={16} />
                  ) : (
                    <Checkbox
                      id={id}
                      checked={chosen.has(s.step)}
                      onCheckedChange={(on: boolean | 'indeterminate') =>
                        setChosen((current) => {
                          const next = new Set(current)
                          if (on === true) next.add(s.step)
                          else next.delete(s.step)
                          return next
                        })
                      }
                    />
                  )}
                  <Label htmlFor={done ? undefined : id} className={cn('flex-1 text-[13px] font-normal', done && 'text-muted-foreground')}>
                    {t(`connect_step_${s.step}`)}
                  </Label>
                  <span className="text-xs text-muted-foreground">
                    {done ? t('connect_state_done') : s.state === 'waiting' ? t('connect_state_waiting') : null}
                  </span>
                </li>
              )
            })}
          </ul>
          <div className="space-y-1.5">
            <Label htmlFor="connect-email" className="text-[13px]">
              {t('connect_email')}
            </Label>
            <Input
              id="connect-email"
              type="email"
              autoComplete="off"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t('connect_email_placeholder')}
              autoFocus={!view.suggested_email}
              data-ph-mask=""
            />
          </div>
          {view.withheld.length > 0 && <p className="text-xs text-muted-foreground">{t('connect_admin_only')}</p>}
          {noteOpen ? (
            <div className="space-y-1.5">
              <Label htmlFor="connect-note" className="text-[13px]">
                {t('connect_note')}
              </Label>
              <Textarea id="connect-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} />
            </div>
          ) : (
            <button type="button" className={cn(QUIET_LINK_CLASS, 'text-[13px]')} onClick={() => setNoteOpen(true)}>
              {t('connect_add_note')}
            </button>
          )}
          {latest && (
            <p className="text-xs text-muted-foreground" data-ph-mask="">
              {latest.finished_at
                ? t('connect_latest_finished', { date: formatDate(latest.finished_at) })
                : latest.expired
                  ? t('connect_latest_expired', { date: formatDate(latest.created_at) })
                  : latest.opened_at
                    ? t('connect_latest_opened', { date: formatDate(latest.created_at), opened: formatDate(latest.opened_at) })
                    : t('connect_latest_sent', { date: formatDate(latest.created_at) })}
            </p>
          )}
          {error && (
            <p className="text-[13px] text-foreground" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          {t('connect_cancel')}
        </Button>
        <Button onClick={send} loading={sending} disabled={!view || nothingChosen || !email.trim().includes('@')}>
          {latest && !latest.finished_at && !latest.expired ? t('connect_send_again') : t('connect_send_button')}
        </Button>
      </DialogFooter>
    </>
  )
}
