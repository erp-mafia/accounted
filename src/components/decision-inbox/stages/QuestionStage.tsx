'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { QuestionBlock, useQuestionWrites } from '@/components/questions/QuestionList'
import { listItems, type QuestionItem } from '@/components/questions/question-items'
import type { AppQuestion } from '@/lib/questions/app-answer'
import type { EvidenceLine } from '@/lib/questions/evidence-lines'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { StageContext } from '../stage-context'
import { DocumentSheet, PaneHead, RecordLine, RecordSheet } from '../stage-parts'

/** How long the saved answer stays on the desk, with its Ångra, before the next row opens. */
const SAVED_SHOWN_MS = 1500

/**
 * A question only the person can answer. On the left what it is about: the
 * document it names, else the bank row, else the first record it rests on.
 * On the right the question asked large, why it is asked and Frågor's own
 * answers (QuestionBlock), written through the question's routes
 * (useQuestionWrites). Answered or closed, the block says what was saved,
 * with Ångra, a moment before the row leaves the list; Ångra within it keeps
 * the question open here.
 */
export default function QuestionStage({ questionId, ctx }: { questionId: string; ctx: StageContext }) {
  const question = ctx.read.questions.get(questionId)
  if (!question) return <QuestionGone />
  return <OpenQuestion key={questionId} question={question} ctx={ctx} />
}

function QuestionGone() {
  const t = useTranslations('decision_inbox')
  return <p className="text-[13px] text-muted-foreground">{t('row_gone')}</p>
}

/** The record a question is about, in the order the sheet prefers them. */
function aboutOf(question: AppQuestion): { document: EvidenceLine | null; record: EvidenceLine | null } {
  const found = question.evidence.filter((line) => line.found)
  const document = found.find((line) => line.kind === 'document') ?? null
  const record = found.find((line) => line.kind === 'transaction') ?? found[0] ?? null
  return { document, record }
}

function OpenQuestion({ question, ctx }: { question: AppQuestion; ctx: StageContext }) {
  const t = useTranslations('decision_inbox')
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

  const { document, record } = aboutOf(question)
  const amount = record?.amount != null ? formatCurrency(record.amount, record.currency ?? 'SEK') : null
  const sheet = document ? (
    <DocumentSheet documentId={document.id} />
  ) : record ? (
    <RecordSheet label={record.kind === 'transaction' ? t('record_bank') : t('record_about')}>
      {record.date && <RecordLine label={t('record_date')} value={formatDate(record.date)} />}
      {record.label && <RecordLine label={t('record_text')} value={[record.label, record.detail].filter(Boolean).join(' · ')} />}
      {amount && <RecordLine label={t('record_amount')} value={amount} strong />}
    </RecordSheet>
  ) : null

  return (
    <FocusDesk sheet={sheet}>
      <PaneHead
        name={record?.label ?? document?.label ?? t('question')}
        meta={[t('question'), formatDate(question.asked_at.slice(0, 10))].join(' · ')}
        amount={amount}
      />
      <QuestionBlock
        item={item}
        canWrite={ctx.canWrite}
        t={tQuestions}
        onAnswer={writes.onAnswer}
        onClose={writes.onClose}
        onUndo={writes.onUndo}
        focus
      />
    </FocusDesk>
  )
}
