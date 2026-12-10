'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { DisclosureEvaluation } from '@/lib/bokslut/arsredovisning/disclosures'
import {
  contentApplies,
  statedEquityKindsFor,
  statedEquityPostStatus,
  statedEquityPostsAsked,
  type StatedEquityDraftRow,
} from '@/lib/bokslut/arsredovisning/disclosures/editor-model'
import {
  EQUITY_REQUIREMENT_ID,
  UNCLASSIFIED_CHOICE_KINDS,
  equityMovementLabel,
  type EquityMovementKind,
} from '@/lib/bokslut/arsredovisning/equity-kinds'
import type { EquitySpecification } from '@/lib/bokslut/arsredovisning/equity-specification'
import {
  k3LeasingSource,
  k3QuestionAnchor,
  k3QuestionSource,
  k3TextShown,
  type k3EquityEntries,
} from '@/lib/bokslut/arsredovisning/flow/k3-questions'
import { contractRevenueEnabled } from '@/lib/env/contract-revenue-switch'
import { financeLeaseEnabled } from '@/lib/env/finance-lease-switch'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import type { useK3Answers, useK3EquityAnswers, useStatedEquity } from './k3-answers'
import { FlowQuestion, YesNo } from './questions'

type K3Answers = ReturnType<typeof useK3Answers>

const FIELD_LABEL = 'text-xs font-medium text-muted-foreground'
const FIELD_NOTE = 'text-xs leading-[18px] text-muted-foreground'
const FIELD_ATTN = 'text-xs font-medium text-attn'

/** Where the comparison year's stated changes in equity stand on Förvaltningsberättelse, for a link to them. */
export const PREVIOUS_EQUITY_ANCHOR = 'ar-flow-k3-previous-equity'

/** A link to the page the books keep a question's subject on. */
export function K3SourceLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="whitespace-nowrap font-medium text-foreground hover:underline">
      {children}
    </Link>
  )
}

/** The leasing register for note 1 of a K3 year, or null while it is switched off (k3LeasingSource). */
export function k3LeasingHref(): string | null {
  return k3LeasingSource({ financeLease: financeLeaseEnabled() })
}

/**
 * Under note 1 of a K3 year: the paragraph on leasing follows the books, and
 * the leasing register is where a lessee's finansiella leasingavtal are kept
 * and booked.
 */
export function K3LeasingSource({ href, className }: { href: string; className?: string }) {
  const t = useTranslations('annualReportFlow.k3_questions')
  return (
    <div className={cn('border-b-hairline py-3.5', FIELD_NOTE, className)}>
      {t('leasing_hint')} <K3SourceLink href={href}>{t('source.leasing')}</K3SourceLink>
    </div>
  )
}

/** Bring a question or block of a step into view (a deviation's way to its answer). */
export function scrollToAnchor(id: string) {
  document.getElementById(id)?.scrollIntoView({ block: 'start' })
}

/**
 * One question of the K3 disclosure matrix, asked with the step's own
 * controls: Ja or Nej when the matrix asks whether it applies, then the
 * choice, the text or the confirmation it needs, each saved as it is given
 * (useK3Answers). The requirement's title stands over its question, the
 * name the checks use for it. The texts are the document's Swedish.
 */
export function K3Question({
  evaluation: e,
  k3,
  editable,
  lockTitle,
  tried,
  inNote = false,
  onTyping,
  className,
}: {
  evaluation: DisclosureEvaluation
  k3: K3Answers
  editable: boolean
  lockTitle?: string
  /** The person tried to approve the step: a question still open says so in amber. */
  tried: boolean
  /** Asked under the note it prints, whose text stands above it. */
  inNote?: boolean
  /** Told when the text field gets the focus. */
  onTyping?: () => void
  className?: string
}) {
  const t = useTranslations('annualReportFlow.k3_questions')
  const tEditor = useTranslations('k3Disclosures')
  const answer = k3.answerOf(e.id)
  const asks = e.applicability === 'ask'
  const open = contentApplies(e, answer)
  const choice = e.choices.find((c) => c.value === answer.choice)
  const source = k3QuestionSource(e.id, { contractRevenue: contractRevenueEnabled() })
  const anchor = k3QuestionAnchor(e.id)
  const withText = k3TextShown(e, answer)
  const empty = !k3.textOf(e.id).trim()
  const missing = tried && e.status === 'missing'
  // An empty text says so under its field; anything else still open, under the question.
  const textMissing = withText && empty
  const help =
    e.hint || source ? (
      <>
        {e.hint}
        {e.hint && source ? ' ' : null}
        {source ? <K3SourceLink href={source.href}>{t(`source.${source.source}`)}</K3SourceLink> : null}
      </>
    ) : undefined
  const choiceField =
    open && e.choices.length > 0 ? (
      <div className="max-w-md space-y-1.5">
        <Select
          value={answer.choice ?? ''}
          onValueChange={(next) => k3.choose(e.id, { choice: next })}
          disabled={!editable}
        >
          <SelectTrigger aria-label={e.question ?? e.title} title={lockTitle}>
            <SelectValue placeholder={tEditor('choose')} />
          </SelectTrigger>
          <SelectContent>
            {e.choices.map((c) => (
              <SelectItem key={c.value} value={c.value}>
                {c.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {choice?.text ? <p className={FIELD_NOTE}>{choice.text}</p> : null}
      </div>
    ) : null
  const textField = withText ? (
    <div className="space-y-1.5">
      {e.text_label ? (
        <label htmlFor={`${anchor}-text`} className={cn(FIELD_LABEL, 'block')}>
          {e.text_label}
        </label>
      ) : null}
      <Textarea
        id={`${anchor}-text`}
        value={k3.textOf(e.id)}
        onChange={(event) => k3.setText(e.id, event.target.value)}
        onFocus={onTyping}
        onBlur={() => void k3.flush()}
        aria-label={e.text_label ? undefined : e.title}
        aria-describedby={empty ? `${anchor}-note` : undefined}
        disabled={!editable}
        title={lockTitle}
        maxLength={8000}
        className="min-h-[64px]"
        data-ph-mask=""
      />
      {empty ? (
        <div id={`${anchor}-note`} className={missing ? FIELD_ATTN : FIELD_NOTE}>
          {t('write_text')}
        </div>
      ) : null}
    </div>
  ) : null
  const confirmation =
    open && e.producer === 'confirmed' && e.confirmation ? (
      <K3ConfirmationBox evaluation={e} k3={k3} editable={editable} lockTitle={lockTitle} />
    ) : null
  // A Nej to a question whose note says so prints that text, as a K2 Nej prints "Inga."; a
  // question in its note has that text above it.
  const printsNone =
    !inNote && asks && answer.applies === false && e.status === 'met' && e.content ? (
      <div className={FIELD_NOTE}>{t('prints', { text: e.content })}</div>
    ) : null
  const hasBody = Boolean(choiceField || textField || confirmation || printsNone)
  return (
    <div id={anchor} className="scroll-mt-24">
      <FlowQuestion
        className={className}
        question={
          e.question ? (
            <>
              <span className="block text-xs font-medium text-muted-foreground">{e.title}</span>
              {e.question}
            </>
          ) : (
            e.title
          )
        }
        help={help}
        unanswered={missing && !textMissing}
        answer={
          asks ? (
            <YesNo
              value={typeof answer.applies === 'boolean' ? answer.applies : null}
              onChange={(value) => k3.choose(e.id, { applies: value })}
              label={e.question ?? e.title}
              disabled={!editable}
              title={lockTitle}
            />
          ) : null
        }
      >
        {hasBody ? (
          <div className="space-y-3">
            {choiceField}
            {textField}
            {confirmation}
            {printsNone}
          </div>
        ) : null}
      </FlowQuestion>
    </div>
  )
}

/** A confirmation of the matrix: the statement it confirms, beside its box. */
function K3ConfirmationBox({
  evaluation: e,
  k3,
  editable,
  lockTitle,
}: {
  evaluation: DisclosureEvaluation
  k3: K3Answers
  editable: boolean
  lockTitle?: string
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-[13px] leading-5 text-foreground/80" title={lockTitle}>
      <Checkbox
        className="mt-0.5"
        checked={k3.answerOf(e.id).confirmed === true}
        onCheckedChange={(checked) => k3.choose(e.id, { confirmed: checked === true })}
        disabled={!editable}
      />
      <span>{e.confirmation}</span>
    </label>
  )
}

/**
 * The K3 confirmation a note's own question asks too (K3_NOTE_CONFIRMATIONS):
 * how ställda säkerheter or eventualförpliktelser are stated, under the
 * question whether there are any.
 */
export function K3NoteConfirmation({
  evaluation,
  k3,
  editable,
  lockTitle,
  tried,
  className,
}: {
  evaluation: DisclosureEvaluation
  k3: K3Answers
  editable: boolean
  lockTitle?: string
  tried: boolean
  className?: string
}) {
  const t = useTranslations('annualReportFlow.k3_questions')
  return (
    <div id={k3QuestionAnchor(evaluation.id)} className={cn('scroll-mt-24 space-y-1.5 border-b-hairline py-3.5', className)}>
      <K3ConfirmationBox evaluation={evaluation} k3={k3} editable={editable} lockTitle={lockTitle} />
      {tried && evaluation.status === 'missing' ? <div className={FIELD_ATTN}>{t('confirm_missing')}</div> : null}
    </div>
  )
}

/** A verifikat that changes equity: its date, number and text, then its amount. */
function EquityEntryQuestion({
  entry,
  answer,
  unanswered,
}: {
  entry: { entry_date: string; voucher: string | null; description: string | null; amount: number }
  answer: ReactNode
  unanswered: boolean
}) {
  return (
    <FlowQuestion
      question={
        <span data-ph-mask="">
          {[entry.voucher, entry.description].filter(Boolean).join(' ') || formatDate(entry.entry_date)}
        </span>
      }
      help={
        <span className="tabular-nums" data-ph-mask="">
          {formatDate(entry.entry_date)}, {formatCurrency(entry.amount)}
        </span>
      }
      unanswered={unanswered}
      answer={answer}
    />
  )
}

/**
 * The K3 equity questions under Förändring av eget kapital: the kind of
 * each verifikat the ledger cannot classify (K3 punkt 6.3), whether a
 * transfer to balanserat resultat covers a loss, and the comment printed
 * under the specification. What the one-page view's K3 editor asks in its
 * equity section, with the same answers.
 */
export function K3EquityQuestions({
  entries: { classify, lossCover },
  evaluation,
  k3,
  equity,
  editable,
  lockTitle,
  tried,
}: {
  /** The verifikat to ask about (k3EquityEntries). */
  entries: ReturnType<typeof k3EquityEntries>
  /** The matrix's fb.eget_kapital: missing while a verifikat is unclassified. */
  evaluation: DisclosureEvaluation | undefined
  k3: K3Answers
  equity: ReturnType<typeof useK3EquityAnswers>
  editable: boolean
  lockTitle?: string
  tried: boolean
}) {
  const tEditor = useTranslations('k3Disclosures')
  const missing = tried && evaluation?.status === 'missing'
  const comment = k3.textOf(EQUITY_REQUIREMENT_ID)
  return (
    <div className="space-y-4">
      {classify.length > 0 ? (
        <div id={k3QuestionAnchor(EQUITY_REQUIREMENT_ID)} className="scroll-mt-24">
          <div className="text-[13px] font-medium text-strong">{tEditor('equity_title')}</div>
          <p className={FIELD_NOTE}>{tEditor('equity_description')}</p>
          <div>
            {classify.map((entry) => {
              const kind = equity.kindOf(entry.journal_entry_id)
              return (
                <EquityEntryQuestion
                  key={entry.journal_entry_id}
                  entry={entry}
                  unanswered={missing && kind === null}
                  answer={
                    <Select
                      value={kind ?? ''}
                      onValueChange={(next) => equity.classify(entry.journal_entry_id, next as EquityMovementKind)}
                      disabled={!editable}
                    >
                      <SelectTrigger className="w-[220px]" aria-label={tEditor('equity_kind_label')} title={lockTitle}>
                        <SelectValue placeholder={tEditor('choose')} />
                      </SelectTrigger>
                      <SelectContent>
                        {UNCLASSIFIED_CHOICE_KINDS.map((option) => (
                          <SelectItem key={option} value={option}>
                            {equityMovementLabel(option, 'k3')}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  }
                />
              )
            })}
          </div>
        </div>
      ) : null}
      {lossCover.length > 0 ? (
        <div>
          <div className="text-[13px] font-medium text-strong">{tEditor('loss_cover_title')}</div>
          <p className={FIELD_NOTE}>{tEditor('loss_cover_description')}</p>
          <div>
            {lossCover.map((entry) => (
              <EquityEntryQuestion
                key={entry.journal_entry_id}
                entry={entry}
                unanswered={false}
                answer={
                  <Select
                    value={equity.kindOf(entry.journal_entry_id) === 'tackning_forlust' ? 'tackning_forlust' : 'as_booked'}
                    // As booked is no classification: the saved one is taken away.
                    onValueChange={(next) =>
                      equity.classify(entry.journal_entry_id, next === 'tackning_forlust' ? 'tackning_forlust' : null)
                    }
                    disabled={!editable}
                  >
                    <SelectTrigger className="w-[220px]" aria-label={tEditor('loss_cover_kind_label')} title={lockTitle}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="as_booked">
                        {tEditor('loss_cover_as_booked', {
                          kinds: entry.default_kinds.map((kind) => equityMovementLabel(kind, 'k3')).join(', '),
                        })}
                      </SelectItem>
                      <SelectItem value="tackning_forlust">{equityMovementLabel('tackning_forlust', 'k3')}</SelectItem>
                    </SelectContent>
                  </Select>
                }
              />
            ))}
          </div>
        </div>
      ) : null}
      <div className="space-y-1.5">
        <label htmlFor="ar-flow-k3-equity-comment" className={cn(FIELD_LABEL, 'block')}>
          {tEditor('equity_comment')}
        </label>
        <Textarea
          id="ar-flow-k3-equity-comment"
          value={comment}
          onChange={(event) => k3.setText(EQUITY_REQUIREMENT_ID, event.target.value)}
          onBlur={() => void k3.flush()}
          disabled={!editable}
          title={lockTitle}
          maxLength={8000}
          className="min-h-[64px]"
          data-ph-mask=""
        />
      </div>
    </div>
  )
}

/**
 * The comparison year's changes in equity for a year read from an SIE
 * balance file (balance-file-equity.ts), asked while the specification is a
 * statement of its own, the one place the document prints that year: each
 * post the file leaves a krona or more unshown, with its rows of kind and
 * amount, saved once they sum to it (useStatedEquity).
 */
export function K3PreviousEquity({
  specification,
  stated,
  storedPosts,
  editable,
  lockTitle,
}: {
  specification: EquitySpecification | undefined
  stated: ReturnType<typeof useStatedEquity>
  /** The posts with rows saved: asked too, so their rows can be changed or taken away. */
  storedPosts: Parameters<typeof statedEquityPostsAsked>[1]
  editable: boolean
  lockTitle?: string
}) {
  const tEditor = useTranslations('k3Disclosures')
  const posts = statedEquityPostsAsked(specification?.previous?.balance_file?.posts ?? [], storedPosts)
  if (posts.length === 0) return null
  return (
    <div id={PREVIOUS_EQUITY_ANCHOR} className="scroll-mt-24 space-y-3">
      <div>
        <div className="text-[13px] font-medium text-strong">{tEditor('previous_equity_title')}</div>
        <p className={FIELD_NOTE}>{tEditor('previous_equity_description')}</p>
      </div>
      {posts.map((post) => {
        const rows: readonly StatedEquityDraftRow[] = stated.draft[post.concept] ?? []
        const { status, sum } = statedEquityPostStatus(post, rows)
        const kinds = statedEquityKindsFor(post.concept, rows)
        return (
          <div key={post.concept} className="space-y-2 border-b-hairline pb-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <span className="text-[13px] font-medium text-strong">{post.label}</span>
              <span className={cn(FIELD_NOTE, 'tabular-nums')} data-ph-mask="">
                {tEditor('previous_equity_unexplained', { amount: formatCurrency(post.unexplained_exact) })}
              </span>
              {status === 'unreadable' ? (
                <span className={FIELD_ATTN}>{tEditor('previous_equity_unreadable')}</span>
              ) : status === 'open' ? (
                <span className={cn(FIELD_ATTN, 'tabular-nums')} data-ph-mask="">
                  {tEditor('previous_equity_open', { sum: formatCurrency(sum) })}
                </span>
              ) : rows.length > 0 ? (
                <span className={FIELD_NOTE}>{tEditor('previous_equity_ties')}</span>
              ) : null}
            </div>
            {rows.map((row, index) => (
              <div key={index} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-center">
                <Select
                  value={row.kind}
                  onValueChange={(next) => stated.setRow(post.concept, index, { kind: next as StatedEquityDraftRow['kind'] })}
                  disabled={!editable}
                >
                  <SelectTrigger aria-label={tEditor('equity_kind_label')} title={lockTitle}>
                    <SelectValue placeholder={tEditor('choose')} />
                  </SelectTrigger>
                  <SelectContent>
                    {kinds.map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {equityMovementLabel(kind, 'k3')}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  inputMode="numeric"
                  className="text-right tabular-nums"
                  aria-label={tEditor('previous_equity_amount_label')}
                  value={row.amount}
                  onChange={(event) => stated.setRow(post.concept, index, { amount: event.target.value })}
                  onBlur={() => void stated.flush()}
                  disabled={!editable}
                  data-ph-mask=""
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="toolbar"
                  onClick={() => stated.removeRow(post.concept, index)}
                  disabled={!editable}
                >
                  {tEditor('previous_equity_remove')}
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="toolbar"
              onClick={() => stated.addRow(post.concept)}
              disabled={!editable}
            >
              {tEditor('previous_equity_add')}
            </Button>
          </div>
        )
      })}
      {stated.blocked.length > 0 ? <p className={FIELD_ATTN}>{tEditor('previous_equity_blocked')}</p> : null}
    </div>
  )
}
