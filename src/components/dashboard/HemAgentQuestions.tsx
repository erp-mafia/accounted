'use client'

import { useContext, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { saveUiState } from '@/lib/ui-state/client'
import { HemPrimaryTaken } from './need-count'

interface HemAgentQuestionsProps {
  companyId: string
  /** No other block under the headline has a filled button (Kom igång is closed). */
  filled: boolean
}

/**
 * Hem's ask whether Accounted's question agent may ask the company about its
 * books (lib/questions/consent.ts). Shown to an owner or admin of a company
 * with the question list switched on that has not answered (hem-reads.ts
 * asksAboutAgentQuestions); never in front of the page. The yes is saved for
 * the company with who gave it and when (PATCH /api/settings/agent-questions).
 * The quiet button hides the ask for this person only (ui_state
 * .agent_questions_not_now) and saves nothing for the company. Either answer
 * can be changed under Inställningar › Datadelning och AI.
 *
 * Laid out as Hem's first thing (HemFirstThing): a heading, one line, the
 * answer and a quiet way past it. Under Hem's headline it keeps the page's
 * left edge and the section size, and its button is filled only while no
 * other filled button is in view.
 */
export function HemAgentQuestions({ companyId, filled }: HemAgentQuestionsProps) {
  const t = useTranslations('hem')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const primaryTaken = useContext(HemPrimaryTaken)
  const [busy, setBusy] = useState<'yes' | 'not_now' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [answered, setAnswered] = useState(false)

  if (answered) return null

  async function sayYes() {
    setBusy('yes')
    setError(null)
    try {
      const res = await fetch('/api/settings/agent-questions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowed: true }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setError(getErrorMessage(body, { statusCode: res.status, locale }))
        return
      }
      setAnswered(true)
      router.refresh()
    } catch (err) {
      setError(getErrorMessage(err, { locale }))
    } finally {
      setBusy(null)
    }
  }

  async function notNow() {
    setBusy('not_now')
    setError(null)
    try {
      const res = await saveUiState({ agent_questions_not_now: { [companyId]: new Date().toISOString() } })
      if (!res.ok) throw new Error('save failed')
      setAnswered(true)
      router.refresh()
    } catch {
      setError(t('agent_questions_not_now_failed'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section aria-labelledby="hem-agent-questions-title">
      <h2 id="hem-agent-questions-title" className="text-[15px] font-medium text-strong">
        {t('agent_questions_title')}
      </h2>
      <p className="mt-1 max-w-[560px] text-[13px] text-muted-foreground">{t('agent_questions_why')}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant={filled && !primaryTaken ? 'default' : 'outline'}
          onClick={() => void sayYes()}
          loading={busy === 'yes'}
          disabled={busy !== null}
        >
          {t('agent_questions_yes')}
        </Button>
        <Button type="button" variant="ghost" onClick={() => void notNow()} loading={busy === 'not_now'} disabled={busy !== null}>
          {t('agent_questions_not_now')}
        </Button>
      </div>
      {error && (
        <p className="mt-2 text-[13px] text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
