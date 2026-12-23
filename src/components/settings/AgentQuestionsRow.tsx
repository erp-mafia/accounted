'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { SettingsRow } from '@/components/settings/SettingsRows'
import { Switch } from '@/components/ui/switch'
import { RowFailure } from '@/components/ui/row-failure'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'

/** The company's answer to the agent's questions, with the name of who gave it (null: no name to show). */
export interface AgentQuestionsAnswer {
  allowed: boolean
  decidedAt: string | null
  decidedByName: string | null
}

/**
 * Datadelning och AI: whether Accounted's question agent may ask the company
 * about its books, in the app and on WhatsApp (lib/questions/consent.ts),
 * saved the moment the switch moves (PATCH /api/settings/agent-questions),
 * with who answered and when on a line under it. Owners and admins switch;
 * everyone else sees it read-only. Turning it off is always allowed. Shown
 * only where the question list is switched on for the company.
 */
export function AgentQuestionsRow({ initial, canSwitch }: { initial: AgentQuestionsAnswer; canSwitch: boolean }) {
  const t = useTranslations('settings_data_sharing')
  const locale = useLocale() as ErrorLocale
  const { formatDateLong } = useFormat()
  const [answer, setAnswer] = useState<AgentQuestionsAnswer>(initial)
  const [saving, setSaving] = useState(false)
  // A save that failed says so under the row (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)

  async function change(allowed: boolean) {
    setFailure(null)
    setSaving(true)
    try {
      const res = await fetch('/api/settings/agent-questions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowed }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setFailure(`${t('save_failed')}: ${getErrorMessage(body, { statusCode: res.status, locale })}`)
        return
      }
      setAnswer({
        allowed: body?.data?.allowed === true,
        decidedAt: typeof body?.data?.decided_at === 'string' ? body.data.decided_at : null,
        decidedByName: typeof body?.data?.decided_by_name === 'string' ? body.data.decided_by_name : null,
      })
    } catch (error) {
      setFailure(`${t('save_failed')}: ${getErrorMessage(error, { locale })}`)
    } finally {
      setSaving(false)
    }
  }

  let decided: string | null = null
  if (answer.decidedAt) {
    const date = formatDateLong(answer.decidedAt)
    if (answer.decidedByName) {
      decided = answer.allowed
        ? t('agent_questions_yes_by', { name: answer.decidedByName, date })
        : t('agent_questions_no_by', { name: answer.decidedByName, date })
    } else {
      decided = answer.allowed ? t('agent_questions_yes_on', { date }) : t('agent_questions_no_on', { date })
    }
  }

  return (
    <SettingsRow
      label={
        <span className="flex flex-col gap-1">
          <span>{t('agent_questions_label')}</span>
          <span className="text-xs text-muted-foreground">{t('agent_questions_help')}</span>
          {decided && (
            <span className="text-xs text-muted-foreground" data-ph-mask="">
              {decided}
            </span>
          )}
        </span>
      }
    >
      <Switch
        checked={answer.allowed}
        disabled={!canSwitch || saving}
        aria-label={t('agent_questions_label')}
        onCheckedChange={(next) => void change(next)}
      />
      <RowFailure className="basis-full">{failure}</RowFailure>
    </SettingsRow>
  )
}
