'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { QuestionBlock, useQuestionWrites } from '@/components/questions/QuestionList'
import { listItems, type QuestionItem } from '@/components/questions/question-items'
import type { AppQuestion } from '@/lib/questions/app-answer'
import type { PaneContext } from '../pane-context'

/** How long the saved answer stays in the pane, with its Ångra, before the next row opens. */
const SAVED_SHOWN_MS = 1500

/**
 * A question only the person can answer, as Frågor shows it (QuestionBlock):
 * the records it rests on, why it is asked and its answers, written through
 * the question's own routes (useQuestionWrites). Answered or closed, the
 * block says what was saved, with Ångra, a moment before the row leaves the
 * list; Ångra within it keeps the question open here.
 */
export default function QuestionPane({ questionId, ctx }: { questionId: string; ctx: PaneContext }) {
  const question = ctx.read.questions.get(questionId)
  if (!question) return <QuestionGone />
  return <OpenQuestion key={questionId} question={question} ctx={ctx} />
}

function QuestionGone() {
  const t = useTranslations('decision_inbox')
  return <p className="text-[13px] text-muted-foreground">{t('row_gone')}</p>
}

function OpenQuestion({ question, ctx }: { question: AppQuestion; ctx: PaneContext }) {
  const tQuestions = useTranslations('questions')
  const [item, setItem] = useState<QuestionItem>(() => listItems([question])[0])
  const patch = useCallback((id: string, change: Partial<QuestionItem>) => {
    setItem((current) => (current.question.question_id === id ? { ...current, ...change } : current))
  }, [])
  const writes = useQuestionWrites(patch)
  const { handled } = ctx
  const ended = item.ended

  useEffect(() => {
    if (!ended || (ended.kind !== 'answered' && ended.kind !== 'closed')) return
    const timer = setTimeout(() => void handled('question'), SAVED_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [ended, handled])

  return (
    <ul className="-mx-2 border-t-hairline">
      <QuestionBlock item={item} canWrite={ctx.canWrite} t={tQuestions} onAnswer={writes.onAnswer} onClose={writes.onClose} onUndo={writes.onUndo} />
    </ul>
  )
}
