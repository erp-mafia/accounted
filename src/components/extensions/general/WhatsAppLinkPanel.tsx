'use client'

/**
 * Settings panel for the whatsapp-inbox extension (Inställningar -> WhatsApp).
 *
 * Unlinked: mint a one-time code (10 min TTL) + wa.me deep link; the user
 * sends the code from their phone and the webhook binds the number.
 * Linked: masked phone, default-company select (multi-company routing),
 * revoke. Muted (user sent *stopp* in chat) can be lifted here (or with
 * *start* in the chat); no proactive confirmation is possible afterwards
 * (24h service window, v1 sends no templates), so the hint says to just
 * send the next receipt. A nonzero 7-day failure count from the health
 * object renders as one attention line. The questions from the company's
 * question list have their own switch (the chat words are *inga frågor* and
 * *frågor*), shown where the list can reach the person or their questions
 * are off; turning them off pauses nothing else.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ArrowTopRightOnSquareIcon } from '@/components/icons'
import { LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { WhatsAppMark } from '@/components/extensions/general/WhatsAppMark'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Switch } from '@/components/ui/switch'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { useToast } from '@/components/ui/use-toast'
import { useCompany } from '@/contexts/CompanyContext'
import { useFormat } from '@/lib/hooks/use-format'
import { formatTime } from '@/lib/utils'
import { ConnectHeader } from '@/components/connect/connect-header'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowNote,
  SettingsSelect,
} from '@/components/settings/SettingsRows'

const BASE = '/api/extensions/ext/whatsapp-inbox'

/** Closed enum from the server (lib/last-event.ts); translated here. */
const LAST_EVENT_KINDS = new Set([
  'filed',
  'handled',
  'processing',
  'awaiting_company',
  'duplicate',
  'rate_limited',
  'unsupported',
  'muted',
  'declined',
  'failed',
])

interface LinkStatus {
  linked: boolean
  phoneMasked?: string
  defaultCompanyId?: string | null
  muted?: boolean
  /** The questions from the company's question list are off for this number. */
  questionsOff?: boolean
  /** The question list is on for a company the person keeps the books of. */
  questionListOn?: boolean
  lastInboundAt?: string | null
  lastInboundEvent?: string | null
  lastReplyFailed?: boolean
  health?: {
    outboundFailed7d: number
    parkedInbound7d: number
  } | null
}

interface MintedCode {
  code: string
  expiresAt: string
  waLink: string | null
}

/** RowFailure keys of the rows with an action. */
const CONNECT_ROW = 'connect'
const MUTED_ROW = 'muted'
const DEFAULT_COMPANY_ROW = 'default-company'
const QUESTIONS_ROW = 'questions'

export function WhatsAppLinkPanel() {
  const t = useTranslations('settings_whatsapp')
  const { toast } = useToast()
  // Linking, unmuting and the default company are refused for a read-only member; revoking is not.
  const { canWrite, lockedTitle } = useViewerLock()
  const { companies } = useCompany()
  const { formatDateLong } = useFormat()
  const { dialogProps: confirmDialogProps, confirm } = useDestructiveConfirm()
  // A failed action says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()

  const [isLoading, setIsLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [status, setStatus] = useState<LinkStatus | null>(null)
  const [minted, setMinted] = useState<MintedCode | null>(null)
  const [isMinting, setIsMinting] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [minutesLeft, setMinutesLeft] = useState<number | null>(null)

  const fetchStatus = useCallback(async () => {
    setIsLoading(true)
    setLoadFailed(false)
    try {
      const response = await fetch(`${BASE}/link`)
      if (!response.ok) throw new Error('load failed')
      const { data } = (await response.json()) as { data: LinkStatus }
      setStatus(data)
    } catch {
      setLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    void fetchStatus()
  }, [fetchStatus])

  // Countdown hint for the minted code (10 min TTL server-side).
  useEffect(() => {
    if (!minted) {
      setMinutesLeft(null)
      return
    }
    const tick = () => {
      const msLeft = new Date(minted.expiresAt).getTime() - Date.now()
      setMinutesLeft(msLeft > 0 ? Math.ceil(msLeft / 60_000) : 0)
    }
    tick()
    const interval = setInterval(tick, 15_000)
    return () => clearInterval(interval)
  }, [minted])

  const startLinking = async () => {
    clearRowFailure()
    setIsMinting(true)
    try {
      const response = await fetch(`${BASE}/link/start`, { method: 'POST' })
      if (!response.ok) throw new Error('mint failed')
      const { data } = (await response.json()) as { data: MintedCode }
      setMinted(data)
    } catch {
      failRow(CONNECT_ROW, t('mint_failed'))
    } finally {
      setIsMinting(false)
    }
  }

  const saveDefaultCompany = async (companyId: string) => {
    clearRowFailure()
    setIsSaving(true)
    try {
      const response = await fetch(`${BASE}/link/default-company`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: companyId || null }),
      })
      if (!response.ok) throw new Error('save failed')
      setStatus((prev) => (prev ? { ...prev, defaultCompanyId: companyId || null } : prev))
      toast({ title: t('default_company_saved') })
    } catch {
      failRow(DEFAULT_COMPANY_ROW, t('default_company_save_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  const revoke = async () => {
    // The action runs inside the confirm: a refusal stays there, said in its footer.
    await confirm(
      {
        title: t('disconnect_label'),
        description: t('revoke_confirm'),
        confirmLabel: t('revoke_button'),
      },
      async () => {
        setIsSaving(true)
        try {
          const response = await fetch(`${BASE}/link/revoke`, { method: 'POST' })
          if (!response.ok) throw new Error('revoke failed')
          setStatus({ linked: false })
          setMinted(null)
          toast({ title: t('revoked_toast') })
        } catch {
          // Not swallowed: the confirm stays open and says it in its footer.
          return t('revoke_failed')
        } finally {
          setIsSaving(false)
        }
      },
    )
  }

  const saveQuestions = async (questionsOff: boolean) => {
    clearRowFailure()
    setIsSaving(true)
    try {
      const response = await fetch(`${BASE}/link/questions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questionsOff }),
      })
      if (!response.ok) throw new Error('save failed')
      setStatus((prev) => (prev ? { ...prev, questionsOff } : prev))
    } catch {
      failRow(QUESTIONS_ROW, t('questions_save_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  const unmute = async () => {
    clearRowFailure()
    setIsSaving(true)
    try {
      const response = await fetch(`${BASE}/link/unmute`, { method: 'POST' })
      if (!response.ok) throw new Error('unmute failed')
      toast({ title: t('unmuted_toast') })
      await fetchStatus()
    } catch {
      failRow(MUTED_ROW, t('unmute_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  if (isLoading) {
    return (
      // The settings rows' shape while the status loads.
      <LateReveal aria-label={t('loading')} className="space-y-3 py-3">
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-8 w-full rounded-lg" />
      </LateReveal>
    )
  }

  if (loadFailed) {
    return (
      <LoadError title={t('load_failed')} onRetry={() => void fetchStatus()} />
    )
  }

  const healthIssues =
    (status?.health?.outboundFailed7d ?? 0) + (status?.health?.parkedInbound7d ?? 0)

  if (status?.linked) {
    return (
      <>
      <SettingsGroup label={t('group_label')}>
        {healthIssues > 0 ? (
          <div className="px-1 pt-3">
            <AttnLine>{t('health_warning', { count: healthIssues })}</AttnLine>
          </div>
        ) : null}

        <SettingsRow label={t('linked_number_label')}>
          <span className="font-mono text-sm">{status.phoneMasked}</span>
        </SettingsRow>

        {status.muted ? (
          <SettingsRow label={t('muted_label')}>
            <Button
              type="button"
              variant="outline"
              disabled={!canWrite || isSaving}
              title={lockedTitle}
              onClick={() => void unmute()}
            >
              {t('unmute_button')}
            </Button>
            <SettingsRowNote>{t('muted_hint')}</SettingsRowNote>
            <RowFailure className="basis-full">{failureFor(MUTED_ROW)}</RowFailure>
          </SettingsRow>
        ) : null}

        {status.lastInboundAt ? (
          <SettingsRow label={t('last_event_label')}>
            <div className="space-y-1">
              <span className="text-sm">
                {formatDateLong(status.lastInboundAt)} {formatTime(status.lastInboundAt)}
                {' · '}
                {t(
                  status.lastInboundEvent && LAST_EVENT_KINDS.has(status.lastInboundEvent)
                    ? `last_event_${status.lastInboundEvent}`
                    : 'last_event_handled',
                )}
              </span>
              {status.lastReplyFailed ? <AttnLine>{t('last_reply_failed')}</AttnLine> : null}
            </div>
          </SettingsRow>
        ) : null}

        <SettingsRow label={t('default_company_label')} help={t('default_company_help')}>
          <SettingsSelect
            aria-label={t('default_company_label')}
            value={status.defaultCompanyId ?? ''}
            disabled={!canWrite || isSaving}
            onChange={(event) => void saveDefaultCompany(event.target.value)}
          >
            <option value="">{t('default_company_none')}</option>
            {companies.map(({ company }) => (
              <option key={company.id} value={company.id}>
                {company.name}
              </option>
            ))}
          </SettingsSelect>
          <RowFailure className="basis-full">{failureFor(DEFAULT_COMPANY_ROW)}</RowFailure>
        </SettingsRow>

        {status.questionListOn || status.questionsOff ? (
          <SettingsRow label={t('questions_label')} help={t('questions_help')}>
            <Switch
              checked={!status.questionsOff}
              disabled={!canWrite || isSaving}
              title={lockedTitle}
              aria-label={t('questions_label')}
              onCheckedChange={(on) => void saveQuestions(!on)}
            />
            <RowFailure className="basis-full">{failureFor(QUESTIONS_ROW)}</RowFailure>
          </SettingsRow>
        ) : null}

        <SettingsRow label={t('disconnect_label')} borderless>
          <Button type="button" variant="outline" disabled={isSaving} onClick={() => void revoke()}>
            {t('revoke_button')}
          </Button>
          <SettingsRowNote>{t('revoke_note')}</SettingsRowNote>
        </SettingsRow>
      </SettingsGroup>
      <DestructiveConfirmDialog {...confirmDialogProps} />
      </>
    )
  }

  return (
    <SettingsGroup label={t('group_label')}>
      <div className="space-y-5 px-1 py-4">
        {/* The connect dialogs' picture and lines (components/connect): this step, the code, is the one before WhatsApp. */}
        <div className="max-w-md space-y-5">
          <ConnectHeader service="whatsapp" />
          <ConnectHeader service="whatsapp" part="lines" />
        </div>

        {minted ? (
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <span className="rounded-sm border border-border bg-muted/50 px-3 py-1.5 font-mono text-base tracking-wider">
                {minted.code}
              </span>
              {minted.waLink ? (
                <Button asChild type="button">
                  <a href={minted.waLink} target="_blank" rel="noreferrer">
                    <WhatsAppMark size={16} className="mr-1.5" />
                    {t('open_whatsapp')}
                    <ArrowTopRightOnSquareIcon className="ml-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  </a>
                </Button>
              ) : null}
            </div>
            <ol className="ml-4 list-decimal space-y-1 text-sm text-muted-foreground">
              <li>{t('step_open')}</li>
              <li>{t('step_send_code')}</li>
              <li>{t('step_confirm')}</li>
            </ol>
            <p className="text-xs text-muted-foreground">
              {minutesLeft != null && minutesLeft > 0
                ? t('expires_in', { minutes: minutesLeft })
                : minutesLeft === 0
                  ? t('code_expired')
                  : t('expires_hint')}
            </p>
          </div>
        ) : (
          <div className="space-y-1">
            <Button type="button" loading={isMinting} disabled={!canWrite} title={lockedTitle} onClick={() => void startLinking()}>
              {t('connect_button')}
            </Button>
            <RowFailure>{failureFor(CONNECT_ROW)}</RowFailure>
          </div>
        )}
      </div>
    </SettingsGroup>
  )
}
