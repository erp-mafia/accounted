'use client'

import { useLocale, useTranslations } from 'next-intl'
import { formatDateLong } from '@/lib/utils'
import { useState, useEffect } from 'react'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Skeleton } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { ArrowPathIcon, CalendarIcon, CheckIcon, Square2StackIcon } from '@/components/icons'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import {
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
} from '@/components/settings/SettingsRows'
import type { CalendarFeed } from '@/types'

interface CalendarFeedWithUrls extends CalendarFeed {
  webcalUrl: string
  httpsUrl: string
}

/** RowFailure keys of the rows that are not one of the switches (those use their field). */
const CREATE_ROW = 'create'
const LINK_ROW = 'link'

export function CalendarFeedSettings() {
  const t = useTranslations('settings_calendar_feed')
  const locale = useLocale()
  const { toast } = useToast()
  // The feed routes refuse a read-only member; copying and opening the link stay live.
  const { canWrite, lockedTitle } = useViewerLock()

  const [isLoading, setIsLoading] = useState(true)
  const [isSaving, setIsSaving] = useState(false)
  // A failed action says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [isRegenerating, setIsRegenerating] = useState(false)
  const [feed, setFeed] = useState<CalendarFeedWithUrls | null>(null)
  // The feed could not be read: the answer's status and body (status null:
  // no answer at all). Never the "activate" row, which is only true after a
  // real answer says there is no feed.
  const [loadError, setLoadError] = useState<{ status: number | null; body: unknown } | null>(null)
  const [copied, setCopied] = useState(false)
  const { dialogProps: confirmDialogProps, confirm: confirmAction } = useDestructiveConfirm()

  useEffect(() => {
    fetchFeed()
  }, [])

  const fetchFeed = async () => {
    setIsLoading(true)
    setLoadError(null)
    try {
      const response = await fetch('/api/calendar/feed')
      const body = await response.json().catch(() => null)
      if (!response.ok || body === null) {
        setLoadError({ status: response.status, body })
        return
      }
      setFeed(body.data ?? null)
    } catch {
      setLoadError({ status: null, body: null })
    } finally {
      setIsLoading(false)
    }
  }

  const createFeed = async () => {
    clearRowFailure()
    setIsSaving(true)

    try {
      const response = await fetch('/api/calendar/feed', {
        method: 'POST',
      })

      if (!response.ok) {
        throw new Error('Failed to create feed')
      }

      const { data } = await response.json()
      setFeed(data)

      toast({
        title: t('toast_feed_created_title'),
        description: t('toast_feed_created_description'),
      })
    } catch {
      failRow(CREATE_ROW, t('toast_create_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  const updateFeed = async (key: keyof CalendarFeed, value: boolean) => {
    if (!feed) return

    clearRowFailure()
    setIsSaving(true)

    try {
      const response = await fetch('/api/calendar/feed', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [key]: value }),
      })

      if (!response.ok) {
        throw new Error('Failed to update feed')
      }

      const { data } = await response.json()
      setFeed(data)
    } catch {
      failRow(key, t('toast_update_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  const regenerateToken = async () => {
    // The action runs inside the confirm: a refusal stays there, said in its footer.
    await confirmAction(
      {
        title: t('regen_dialog_title'),
        description: t('regen_dialog_description'),
        confirmLabel: t('regen_confirm'),
        variant: 'warning',
      },
      async () => {
        setIsRegenerating(true)

        try {
          const response = await fetch('/api/calendar/feed', {
            method: 'DELETE',
          })

          if (!response.ok) {
            throw new Error('Failed to regenerate token')
          }

          const { data } = await response.json()
          setFeed(data)

          toast({
            title: t('toast_new_link_title'),
            description: t('toast_new_link_description'),
          })
        } catch {
          // Not swallowed: the confirm stays open and says it in its footer.
          return t('toast_regen_failed')
        } finally {
          setIsRegenerating(false)
        }
      },
    )
  }

  const copyToClipboard = async (text: string) => {
    clearRowFailure()
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
      toast({
        title: t('toast_copied_title'),
        description: t('toast_copied_description'),
      })
    } catch {
      failRow(LINK_ROW, t('toast_copy_failed'))
    }
  }

  const openWebcal = () => {
    if (feed?.webcalUrl) {
      window.location.href = feed.webcalUrl
    }
  }

  if (isLoading) {
    return (
      // The group's heading and its one row, as they stand before a link exists.
      <SettingsGroup label={t('title')} help={t('description')}>
        <SettingsRow label={<Skeleton className="animate-late h-3.5 w-36" />}>
          <SettingsRowEnd>
            <Skeleton className="animate-late h-7 w-36 rounded-md" />
          </SettingsRowEnd>
        </SettingsRow>
      </SettingsGroup>
    )
  }

  if (loadError) {
    // A 4xx is an answer about the company or the person: its sentence, with
    // no retry. Anything else is a failed read, with one.
    const status = loadError.status
    const aboutCompany = status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429
    return (
      <SettingsGroup label={t('title')} help={t('description')}>
        {aboutCompany ? (
          <EmptyState
            title={getErrorMessage(loadError.body, { statusCode: status, locale: locale as ErrorLocale })}
            className="pt-4"
          />
        ) : (
          <LoadError title={t('load_failed')} onRetry={() => void fetchFeed()} className="pt-4" />
        )}
      </SettingsGroup>
    )
  }

  if (!feed) {
    return (
      <SettingsGroup label={t('title')} help={t('description')}>
        <SettingsRow label={t('activate_sync')} help={t('empty_intro')}>
          <SettingsRowEnd>
            <Button variant="outline" onClick={createFeed} loading={isSaving} disabled={!canWrite} title={lockedTitle}>
              {isSaving ? (
                t('creating')
              ) : (
                <>
                  <CalendarIcon className="h-3.5 w-3.5" />
                  {t('activate_sync')}
                </>
              )}
            </Button>
          </SettingsRowEnd>
          <RowFailure className="basis-full">{failureFor(CREATE_ROW)}</RowFailure>
        </SettingsRow>
      </SettingsGroup>
    )
  }

  return (
    <>
      {/* Feed URL */}
      <SettingsGroup label={t('title')} help={t('subscribe_description')}>
        <SettingsRow
          label={t('calendar_link_label')}
          htmlFor="calendar-feed-url"
          help={t('calendar_link_help')}
          align="baseline"
        >
          <SettingsInput
            id="calendar-feed-url"
            value={feed.httpsUrl}
            readOnly
            className="font-mono text-xs"
          />
          <Button
            variant="ghost"
            size="icon"
            onClick={() => copyToClipboard(feed.httpsUrl)}
            aria-label={t('calendar_link_help')}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            {copied ? <CheckIcon className="h-4 w-4" /> : <Square2StackIcon className="h-4 w-4" />}
          </Button>
          <SettingsRowEnd>
            <Button variant="outline" onClick={openWebcal}>
              <CalendarIcon className="h-4 w-4" />
              {t('add_to_apple_calendar')}
            </Button>
          </SettingsRowEnd>
          <RowFailure className="basis-full">{failureFor(LINK_ROW)}</RowFailure>
        </SettingsRow>

        <p className="px-1 pt-2 text-xs text-muted-foreground">
          {t('google_reminders_note')}
        </p>

        <SettingsRow label={t('create_new_link')} help={t('regen_help')}>
          {/* Live feed stats stay visible: they are state, not instructions */}
          {feed.last_accessed_at && (
            <SettingsRowNote className="tabular-nums">
              {t('last_fetched')}{' '}
              {formatDateLong(feed.last_accessed_at, locale)}
              {' · '}
              {t('times_count', { count: feed.access_count })}
            </SettingsRowNote>
          )}
          <SettingsRowEnd>
            <Button
              variant="outline"
              onClick={regenerateToken}
              loading={isRegenerating}
              disabled={!canWrite}
              title={lockedTitle}
            >
              {isRegenerating ? (
                t('creating_new_link')
              ) : (
                <>
                  <ArrowPathIcon className="h-3.5 w-3.5" />
                  {t('create_new_link')}
                </>
              )}
            </Button>
          </SettingsRowEnd>
        </SettingsRow>
      </SettingsGroup>

      {/* Content settings */}
      <SettingsGroup label={t('content_title')} help={t('content_description')}>
        <SettingsRow
          label={t('tax_deadlines_label')}
          htmlFor="include-tax"
          help={t('tax_deadlines_help')}
        >
          <Switch
            id="include-tax"
            checked={feed.include_tax_deadlines}
            onCheckedChange={(checked) =>
              updateFeed('include_tax_deadlines', checked)
            }
            disabled={!canWrite || isSaving}
            title={lockedTitle}
          />
          <RowFailure className="basis-full">{failureFor('include_tax_deadlines')}</RowFailure>
        </SettingsRow>

        <SettingsRow
          label={t('invoices_label')}
          htmlFor="include-invoices"
          help={t('invoices_help')}
        >
          <Switch
            id="include-invoices"
            checked={feed.include_invoices}
            onCheckedChange={(checked) =>
              updateFeed('include_invoices', checked)
            }
            disabled={!canWrite || isSaving}
            title={lockedTitle}
          />
          <RowFailure className="basis-full">{failureFor('include_invoices')}</RowFailure>
        </SettingsRow>
      </SettingsGroup>

      <DestructiveConfirmDialog {...confirmDialogProps} />
    </>
  )
}
