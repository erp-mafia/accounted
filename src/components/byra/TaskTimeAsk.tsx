'use client'

import { useState, type FormEvent } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { Input } from '@/components/ui/input'
import { RowFailure } from '@/components/ui/row-failure'
import { formatHours, parseHoursInput } from '@/lib/byra/time/hours'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { TaskOccurrence } from '@/lib/byra/tasks/week'

const CHOICES = [0.25, 0.5, 1, 1.5, 2]
/** The register's longest activity (lib/byra/time/schemas.ts); a task's title can be longer. */
const ACTIVITY_LENGTH = 120

interface TaskTimeAskProps {
  task: TaskOccurrence
  /** How long the person's same work for the client took last time. */
  last: number | null
  /** Hours registered on the task since the page opened. */
  logged: number | null
  onLogged: (hours: number) => void
  onSkip: () => void
}

/**
 * How long a task took, asked under it when it is ticked. One press registers
 * the hours on the client today, with the task as the activity; the tick is
 * saved whatever is answered here.
 */
export function TaskTimeAsk({ task, last, logged, onLogged, onSkip }: TaskTimeAskProps) {
  const t = useTranslations('byra_tasks')
  const locale = useLocale()
  const [typing, setTyping] = useState(false)
  const [text, setText] = useState('')
  const [saving, setSaving] = useState<number | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  async function log(hours: number) {
    setSaving(hours)
    setFailure(null)
    try {
      const response = await fetch('/api/byra/time/entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ company_id: task.companyId, activity: task.title.slice(0, ACTIVITY_LENGTH), date: todayIsoStockholm(), hours }),
      })
      if (response.ok) return onLogged(hours)
      setFailure(getErrorMessage(await response.json().catch(() => null), { locale: locale as ErrorLocale, fallback: t('time_error') }))
    } catch {
      setFailure(t('time_error'))
    } finally {
      setSaving(null)
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    const hours = parseHoursInput(text)
    if (hours === null) setFailure(t('time_invalid'))
    else void log(hours)
  }

  return (
    <div className="space-y-1 pb-3 pl-9 pr-2 text-[13px]" role="status">
      {logged !== null ? (
        <p className="text-muted-foreground">
          {t('time_logged', { hours: formatHours(logged, locale) })}{' '}
          <Link href="/byra/time" className={QUIET_LINK_CLASS}>
            {t('time_open')}
          </Link>
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-foreground">{t('time_ask')}</span>
          {typing ? (
            <form onSubmit={submit} className="flex items-center gap-2">
              <Input
                autoFocus
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder={formatHours(last ?? 1, locale)}
                aria-label={t('time_hours')}
                inputMode="decimal"
                className="h-8 w-20 text-right tabular-nums"
              />
              <Button type="submit" size="toolbar" variant="outline" loading={saving !== null}>
                {t('time_save')}
              </Button>
            </form>
          ) : (
            <>
              {CHOICES.map((hours) => (
                <Button key={hours} type="button" size="toolbar" variant="outline" className="tabular-nums" loading={saving === hours} disabled={saving !== null} onClick={() => void log(hours)}>
                  {t('time_choice', { hours: formatHours(hours, locale) })}
                </Button>
              ))}
              <Button type="button" size="toolbar" variant="ghost" disabled={saving !== null} onClick={() => setTyping(true)}>
                {t('time_other')}
              </Button>
            </>
          )}
          <Button type="button" size="toolbar" variant="ghost" disabled={saving !== null} onClick={onSkip}>
            {t('time_skip')}
          </Button>
          {last !== null && <span className="text-muted-foreground">{t('time_last', { hours: formatHours(last, locale) })}</span>}
        </div>
      )}
      <RowFailure>{failure}</RowFailure>
    </div>
  )
}
