'use client'

import { useCallback, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon } from '@/components/icons'
import { operationLabel } from '@/components/pending-operations/vocabulary'
import { ATTN_ACTION_CLASS } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Dialog, DialogConsequence, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { LIST_BLEED_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { Textarea } from '@/components/ui/textarea'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { notifySessionExpired } from '@/lib/auth/session-timeout-shared'
import { getResponseErrorMessage } from '@/lib/errors/get-error-message'
import type { AppQuestion } from '@/lib/questions/app-answer'
import type { EvidenceLine } from '@/lib/questions/evidence-lines'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import {
  answeredState,
  closedState,
  listItems,
  operationLines,
  operationText,
  ownWordsBody,
  questionSections,
  type AppCloseChoice,
  type OperationLine,
  type QuestionItem,
} from './question-items'

/** The longest answer in the person's own words (APP_ANSWER_MAX in lib/questions/app-answer.ts). */
const OWN_WORDS_MAX = 1000

/** The longest question (QUESTION_LIMITS.maxText in lib/questions/types.ts). */
const QUESTION_MAX = 500

/**
 * What a person at the company's accounting firm may ask with: the firm's
 * name, which the company is shown as the asker, and the record `?about=`
 * pinned the question to, if any.
 */
export interface QuestionAsk {
  byraName: string
  about: EvidenceLine | null
}

/** The id of the label over the answered questions, which names their section. */
const ANSWERED_LABEL_ID = 'questions-answered-label'

type T = ReturnType<typeof useTranslations>

function EvidenceRow({ line, t }: { line: EvidenceLine; t: T }) {
  const body = (
    <>
      <span className="date-figures w-[84px] shrink-0 text-muted-foreground">{line.date ? formatDate(line.date) : ''}</span>
      <span className="min-w-0 flex-1 truncate" data-ph-mask="">
        {line.found ? (
          <>
            <span className="text-foreground">{line.label ?? line.detail}</span>
            {line.label && line.detail && <span className="text-muted-foreground"> · {line.detail}</span>}
          </>
        ) : (
          <span className="text-muted-foreground">{t('evidence_missing')}</span>
        )}
      </span>
      {line.amount !== null && (
        <span className="shrink-0 text-right tabular-nums text-strong" data-ph-mask="">
          {formatRowAmount(line.amount, line.currency)}
        </span>
      )}
    </>
  )
  const rowClass = 'flex min-h-9 items-center gap-3 border-b-hairline px-2 py-1.5 text-[13px]'
  return (
    <li>
      {line.href ? (
        <Link
          href={line.href}
          className={cn(
            rowClass,
            'transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70',
          )}
        >
          {body}
        </Link>
      ) : (
        <div className={rowClass}>{body}</div>
      )}
    </li>
  )
}

/**
 * One line per staged operation linked to the question: what was done, to
 * what and for how much (operationText), and where it opens. An operation
 * without a sentence of its own is named as the review list names its type.
 */
function OperationRows({ lines, t }: { lines: OperationLine[]; t: T }) {
  const tPending = useTranslations('pending')
  if (lines.length === 0) return null
  const typeName = (operationType: string) => operationLabel(operationType, tPending)
  return (
    <ul aria-label={t('operations_label')} className="space-y-1">
      {lines.map((line) => (
        <li key={line.operation_id} className="text-[13px] text-foreground">
          <span data-ph-mask="">{operationText(line, t, typeName)}</span>
          {line.href && (
            <>
              {' '}
              <Link href={line.href} className={line.state === 'prepared' ? ATTN_ACTION_CLASS : QUIET_LINK_CLASS}>
                {line.state === 'prepared' ? t('operation_review') : t('operation_open_voucher')}
              </Link>
            </>
          )}
        </li>
      ))}
    </ul>
  )
}

/** Who asked, under the question: shown for a question a person at the accounting firm asked. */
function AskedBy({ name, t }: { name: string | null | undefined; t: T }) {
  if (!name) return null
  return (
    <p className="text-xs text-muted-foreground" data-ph-mask="">
      {t('asked_by', { name })}
    </p>
  )
}

/**
 * The accounting firm's way to ask: a dialog with the question in plain
 * words and, when the page was opened about a record, that record, which can
 * be taken off. The footer says who the company sees as the asker.
 */
function AskDialog({
  ask,
  open,
  onOpenChange,
  onAsked,
  t,
}: {
  ask: QuestionAsk
  open: boolean
  onOpenChange: (open: boolean) => void
  onAsked: (question: AppQuestion) => void
  t: T
}) {
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const [text, setText] = useState('')
  const [about, setAbout] = useState<EvidenceLine | null>(ask.about)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const question = text.trim()

  const submit = async () => {
    if (!question) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/questions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, ...(about ? { about: { kind: about.kind, id: about.id } } : {}) }),
      })
      if (!res.ok) {
        notifySessionExpired(res)
        setError((await getResponseErrorMessage(res, undefined, locale)) || t('ask_failed'))
        return
      }
      const body = (await res.json()) as { data?: AppQuestion }
      if (body.data) onAsked(body.data)
      setText('')
      onOpenChange(false)
    } catch {
      setError(t('ask_failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('ask_title')}</DialogTitle>
        </DialogHeader>
        <form
          id="ask-question"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <Textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            maxLength={QUESTION_MAX}
            rows={3}
            aria-label={t('ask_label')}
            placeholder={t('ask_label')}
            autoFocus
          />
          {about && (
            <div className="space-y-1">
              <div className="text-xs font-medium text-muted-foreground">{t('ask_about_label')}</div>
              <ul className="-mx-2 border-t-hairline">
                <EvidenceRow line={about} t={t} />
              </ul>
              <Button type="button" variant="ghost" onClick={() => setAbout(null)}>
                {t('ask_about_remove')}
              </Button>
            </div>
          )}
          {error && (
            <p role="alert" className="text-[13px] text-destructive">
              {error}
            </p>
          )}
        </form>
        <DialogFooter>
          <DialogConsequence>
            <span data-ph-mask="">{t('ask_consequence', { name: ask.byraName })}</span>
          </DialogConsequence>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            {t('cancel')}
          </Button>
          <Button type="submit" form="ask-question" disabled={!question} loading={busy}>
            {t('ask_send')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function QuestionBlock({
  item,
  canWrite,
  t,
  onAnswer,
  onClose,
  onUndo,
}: {
  item: QuestionItem
  canWrite: boolean
  t: T
  onAnswer: (item: QuestionItem, body: { option_id: string } | { text: string }) => void
  onClose: (item: QuestionItem, reason: AppCloseChoice) => void
  onUndo: (item: QuestionItem) => void
}) {
  const [ownOpen, setOwnOpen] = useState(false)
  const [ownText, setOwnText] = useState('')
  const { question, ended, busy, error } = item
  const own = ownWordsBody(ownText)

  if (ended?.kind === 'answered_earlier') {
    return (
      <li className="space-y-1 border-b-hairline px-2 py-3">
        <h2 className="text-[13px] text-foreground" data-ph-mask="">
          {question.question}
        </h2>
        <AskedBy name={question.asked_by} t={t} />
        {ended.answer && (
          <p className="text-[13px] text-muted-foreground" data-ph-mask="">
            {t('you_answered', { answer: ended.answer })}
          </p>
        )}
        <OperationRows lines={operationLines(question.operations)} t={t} />
      </li>
    )
  }

  if (ended?.kind === 'settled') {
    return (
      <li className="space-y-3 border-b-hairline px-2 py-4">
        <h2 className="text-[13px] font-medium text-strong" data-ph-mask="">
          {question.question}
        </h2>
        <div className="flex min-h-7 items-center gap-x-2 text-[13px]">
          <StatusGlyph tone="ok" />
          <span className="min-w-0 flex-1">{t('settled')}</span>
        </div>
        {ended.note && (
          <p className="text-[13px] text-foreground" data-ph-mask="">
            {ended.note}
          </p>
        )}
        {ended.evidence.length > 0 && (
          <ul aria-label={t('settled_evidence_label')} className="-mx-2 border-t-hairline">
            {ended.evidence.map((line) => (
              <EvidenceRow key={`${line.kind}:${line.id}`} line={line} t={t} />
            ))}
          </ul>
        )}
        <OperationRows lines={operationLines(question.operations)} t={t} />
      </li>
    )
  }

  if (ended) {
    return (
      <li className="border-b-hairline px-2 py-3">
        <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
          <StatusGlyph tone="ok" />
          <span className="min-w-0 flex-1 basis-64" data-ph-mask="">
            {ended.kind === 'answered' ? t('saved', { fact: ended.fact }) : t(ended.reason === 'dont_know' ? 'closed_dont_know' : 'closed_not_relevant')}
          </span>
          <Button variant="ghost" onClick={() => onUndo(item)} loading={busy}>
            {t('undo')}
          </Button>
        </div>
        {error && (
          <p role="alert" className="mt-1 text-[13px] text-destructive">
            {error}
          </p>
        )}
      </li>
    )
  }

  return (
    <li className="space-y-3 border-b-hairline px-2 py-4">
      <div className="space-y-0.5">
        <h2 className="text-[13px] font-medium text-strong" data-ph-mask="">
          {question.question}
        </h2>
        <AskedBy name={question.asked_by} t={t} />
      </div>
      {question.evidence.length > 0 && (
        <ul aria-label={t('evidence_label')} className="-mx-2 border-t-hairline">
          {question.evidence.map((line) => (
            <EvidenceRow key={`${line.kind}:${line.id}`} line={line} t={t} />
          ))}
        </ul>
      )}
      {question.why && (
        <p className="text-xs text-muted-foreground" data-ph-mask="">
          {question.why}
        </p>
      )}
      {canWrite && (
        <div className="flex flex-wrap items-center gap-2">
          {question.options.map((option) => (
            <Button key={option.id} variant="outline" disabled={busy} onClick={() => onAnswer(item, { option_id: option.id })}>
              <span data-ph-mask="">{option.label}</span>
            </Button>
          ))}
          <Button variant="ghost" disabled={busy} onClick={() => onClose(item, 'dont_know')}>
            {t('dont_know')}
          </Button>
          <Button variant="ghost" disabled={busy} aria-expanded={ownOpen} onClick={() => setOwnOpen((open) => !open)}>
            {t('own_words')}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" disabled={busy} aria-label={t('more')}>
                <EllipsisHorizontalIcon className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => onClose(item, 'not_relevant')}>{t('mute')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      {canWrite && ownOpen && (
        <form
          className="max-w-[560px] space-y-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (own) onAnswer(item, own)
          }}
        >
          <Textarea
            value={ownText}
            onChange={(event) => setOwnText(event.target.value)}
            maxLength={OWN_WORDS_MAX}
            rows={2}
            className="min-h-16"
            aria-label={t('own_words_label')}
            placeholder={t('own_words_label')}
            autoFocus
          />
          <div className="flex items-center gap-2">
            <Button type="submit" variant="outline" disabled={!own} loading={busy}>
              {t('save')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setOwnOpen(false)
                setOwnText('')
              }}
            >
              {t('cancel')}
            </Button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      )}
    </li>
  )
}

/**
 * The question list: each open question as a block with the records it rests
 * on, why it is asked and its answers. One press answers; the block then
 * shows what was saved, with Ångra. When no question waits, one line at the
 * top says so. The questions that had ended before the page was read follow
 * under one small label: a question that was answered as a quiet row with
 * its text, the answer as the person gave it, and one line per staged
 * operation linked to it; a question that was closed as settled as its text,
 * the line saying so, the note of its close, the records the close named and
 * the same operation lines. `initial` is null when the server could not read
 * the list.
 */
export function QuestionList({ initial, ask = null }: { initial: AppQuestion[] | null; ask?: QuestionAsk | null }) {
  const t = useTranslations('questions')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { canWrite } = useViewerLock()
  const [items, setItems] = useState<QuestionItem[] | null>(() => (initial ? listItems(initial) : null))
  const [loading, setLoading] = useState(false)
  // Opened at once when the page came about a record: that is why the firm came here.
  const [asking, setAsking] = useState(() => Boolean(ask?.about))
  const onAsked = useCallback((question: AppQuestion) => {
    setItems((current) => [...listItems([question]), ...(current ?? [])])
  }, [])

  const patch = useCallback((id: string, change: Partial<QuestionItem>) => {
    setItems((current) => current?.map((item) => (item.question.question_id === id ? { ...item, ...change } : item)) ?? null)
  }, [])

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/questions')
      if (!res.ok) {
        notifySessionExpired(res)
        return
      }
      const body = (await res.json()) as { data?: AppQuestion[] }
      setItems(listItems(body.data ?? []))
    } catch {
      // The page keeps offering to read the list again.
    } finally {
      setLoading(false)
    }
  }, [])

  /** One write for a question: `done` reads the answer and says how the block looks afterwards. */
  const send = useCallback(
    async (item: QuestionItem, path: string, body: unknown, fallback: string, done: (data: unknown) => Partial<QuestionItem>) => {
      const id = item.question.question_id
      patch(id, { busy: true, error: null })
      try {
        const res = await fetch(`/api/questions/${id}/${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!res.ok) {
          notifySessionExpired(res)
          patch(id, { busy: false, error: (await getResponseErrorMessage(res, undefined, locale)) || fallback })
          return
        }
        const answer = (await res.json()) as { data?: unknown }
        patch(id, { busy: false, error: null, ...done(answer.data) })
      } catch {
        patch(id, { busy: false, error: fallback })
      }
    },
    [locale, patch],
  )

  const onAnswer = useCallback(
    (item: QuestionItem, body: { option_id: string } | { text: string }) =>
      void send(item, 'answer', body, t('action_failed'), (data) => ({ ended: answeredState(data) })),
    [send, t],
  )
  const onClose = useCallback(
    (item: QuestionItem, reason: AppCloseChoice) =>
      void send(item, 'close', { reason }, t('action_failed'), () => ({ ended: closedState(reason) })),
    [send, t],
  )
  const onUndo = useCallback(
    (item: QuestionItem) => void send(item, 'reopen', {}, t('undo_failed'), () => ({ ended: null })),
    [send, t],
  )

  const sections = items ? questionSections(items) : null
  const blocks = (list: QuestionItem[]) => (
    <ul className={cn(LIST_BLEED_CLASS, 'stagger-enter border-t-hairline')}>
      {list.map((item) => (
        <QuestionBlock
          key={item.question.question_id}
          item={item}
          canWrite={canWrite}
          t={t}
          onAnswer={onAnswer}
          onClose={onClose}
          onUndo={onUndo}
        />
      ))}
    </ul>
  )

  return (
    <div className="space-y-8">
      <PageHeader
        title={t('title')}
        help={
          <HelpPopover>
            <p>{t('help')}</p>
          </HelpPopover>
        }
        action={
          ask && canWrite ? (
            <Button size="toolbar" onClick={() => setAsking(true)}>
              {t('ask')}
            </Button>
          ) : undefined
        }
      />
      {ask && canWrite && <AskDialog ask={ask} open={asking} onOpenChange={setAsking} onAsked={onAsked} t={t} />}
      {items === null || sections === null ? (
        <LoadError onRetry={() => void reload()} className={loading ? 'opacity-60' : undefined} />
      ) : items.length === 0 ? (
        <EmptyState title={t('empty')} />
      ) : (
        <>
          {sections.waiting.length === 0 ? <p className="text-[13px] text-foreground">{t('none_waiting')}</p> : blocks(sections.waiting)}
          {sections.answered.length > 0 && (
            <section aria-labelledby={ANSWERED_LABEL_ID}>
              <div id={ANSWERED_LABEL_ID} className="pb-2 text-xs font-medium text-muted-foreground">
                {t('answered_label')}
              </div>
              {blocks(sections.answered)}
            </section>
          )}
        </>
      )}
    </div>
  )
}
