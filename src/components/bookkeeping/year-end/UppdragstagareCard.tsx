'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { INK2_UPPLYSNING_PAIRS, upplysningAnswer, type Ink2Upplysning } from '@/lib/reports/ink2/inputs'

/**
 * The upplysningar om årsredovisningen the books cannot show (SFL 31 kap. 9 §,
 * INK2S 8040/8041 and 8044/8045), asked with Skatteverket's wording (SKV 294,
 * "Upplysning om årsredovisning"). Neither has a default: revision is
 * prefilled from the årsredovisning's auditor data when that is stated, and
 * only a saved answer is filed.
 */

type Question = Ink2Upplysning

const BOXES = INK2_UPPLYSNING_PAIRS

type Answers = Record<Question, boolean | null>

function answersFrom(fieldValues: Record<string, unknown>): Answers {
  return { uppdragstagare: upplysningAnswer(fieldValues, 'uppdragstagare'), revision: upplysningAnswer(fieldValues, 'revision') }
}

/** The patch that answers one question: its box ticked, its twin cleared. Other inputs are not sent. */
function answerPatch(question: Question, value: boolean): Record<string, true | null> {
  const { yes, no } = BOXES[question]
  return value ? { [yes]: true, [no]: null } : { [yes]: null, [no]: true }
}

export function UppdragstagareCard({ periodId }: { periodId: string }) {
  const t = useTranslations('dispositions_tax_basis')
  const locale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  // null until the saved answers are read; a failed read keeps the
  // questions closed (loadFailed) rather than showing them as unanswered.
  const [saved, setSaved] = useState<Record<string, unknown> | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  // A save that failed says so under the control (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  const [revisionSuggestion, setRevisionSuggestion] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const answers = saved ? answersFrom(saved) : null

  const load = useCallback(async () => {
    setLoadFailed(false)
    try {
      const res = await fetch(`/api/reports/ink2/inputs?period_id=${periodId}`)
      const json = (await res.json().catch(() => null)) as {
        data?: { fieldValues: Record<string, unknown>; suggestions?: { revision: boolean | null } }
      } | null
      if (!res.ok || !json?.data) {
        setLoadFailed(true)
        return
      }
      setSaved(json.data.fieldValues)
      setRevisionSuggestion(json.data.suggestions?.revision ?? null)
    } catch {
      setLoadFailed(true)
    }
  }, [periodId])

  useEffect(() => {
    void load()
  }, [load])

  async function save(question: Question, value: boolean) {
    setFailure(null)
    if (!answers) return
    setSaving(true)
    try {
      const res = await fetch(`/api/reports/ink2/inputs?period_id=${periodId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ field_values: answerPatch(question, value) }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.data) {
        setFailure(`${t('uppdragstagare_save_failed')}: ${json?.error ? getErrorMessage(json.error, { locale }) : undefined}`)
        return
      }
      setSaved(json.data.fieldValues)
    } catch {
      setFailure(t('uppdragstagare_save_failed'))
    } finally {
      setSaving(false)
    }
  }

  function answerButtons(question: Question) {
    return (
      <div className="flex gap-2">
        {([true, false] as const).map((value) => (
          <Button
            key={String(value)}
            type="button"
            size="toolbar"
            variant={answers?.[question] === value ? 'default' : 'outline'}
            aria-pressed={answers?.[question] === value}
            disabled={!canWrite || saving || answers === null}
            onClick={() => void save(question, value)}
          >
            {value ? t('uppdragstagare_yes') : t('uppdragstagare_no')}
          </Button>
        ))}
      </div>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('uppdragstagare_title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        {loadFailed && (
          <div className="flex items-center gap-3">
            <p className="text-destructive">{t('uppdragstagare_load_failed')}</p>
            <Button type="button" size="toolbar" variant="outline" onClick={() => void load()}>
              {t('uppdragstagare_retry')}
            </Button>
          </div>
        )}
        <div className="space-y-2">
          <p>{t('uppdragstagare_question')}</p>
          <p className="text-muted-foreground">{t('uppdragstagare_definition')}</p>
          {answerButtons('uppdragstagare')}
          {answers?.uppdragstagare === null && <p className="text-muted-foreground">{t('uppdragstagare_unanswered')}</p>}
        </div>
        <div className="space-y-2">
          <p>{t('revision_question')}</p>
          <p className="text-muted-foreground">{t('revision_definition')}</p>
          {answerButtons('revision')}
          {answers?.revision === null && (
            <p className="text-muted-foreground">
              {revisionSuggestion === null
                ? t('uppdragstagare_unanswered')
                : t(revisionSuggestion ? 'revision_suggestion_yes' : 'revision_suggestion_no')}
            </p>
          )}
        </div>
        <RowFailure className="mt-2">{failure}</RowFailure>
      </CardContent>
    </Card>
  )
}
