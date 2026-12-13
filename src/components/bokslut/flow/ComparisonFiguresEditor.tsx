'use client'

import * as React from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import type {
  ComparisonFigurePost,
  ComparisonFiguresPatch,
  ComparisonFiguresState,
  ComparisonStatement,
} from '@/lib/bokslut/arsredovisning/comparison-figures'
import { parseComparisonFigureInput } from '@/lib/bokslut/arsredovisning/comparison-figure-amount'
import { formatCurrency } from '@/lib/utils'
import { FlowUnitInput, formatAmountField, useFieldDraft } from './fields'
import { useAnnualReportFlow } from './flow-context'
import { FlowSection } from './parts'
import { useFlowSave } from './use-flow-save'

function ComparisonFigureField({
  post,
  disabled,
  title,
  onSave,
}: {
  post: ComparisonFigurePost
  disabled: boolean
  title: string | undefined
  onSave: (concept: string, amount: number | null) => Promise<boolean>
}) {
  const t = useTranslations('annualReportFlow.comparison_figures')
  const draft = useFieldDraft<number>({
    // Prefilled with the books: what prints until a figure is stated.
    value: post.stated ?? post.books,
    parse: parseComparisonFigureInput,
    format: formatAmountField,
    // An empty field, or the books' own figure, prints the books again.
    onCommit: (amount) => onSave(post.concept, amount === post.books ? null : amount),
  })
  return (
    <div className="flex items-start justify-between gap-3 py-1.5">
      <div className="min-w-0 pt-1.5 text-sm">
        <div className="text-strong">{post.label}</div>
        {post.stated !== null ? (
          <div className="text-xs text-muted-foreground">{t('books', { amount: formatCurrency(post.books) })}</div>
        ) : null}
        {draft.invalid ? <div className="text-xs font-medium text-attn">{t('invalid')}</div> : null}
      </div>
      <FlowUnitInput {...draft.field} aria-label={post.label} disabled={disabled} title={title} wrapperClassName="shrink-0" />
    </div>
  )
}

interface ComparisonFiguresPanelProps {
  state: ComparisonFiguresState
  /** One statement's posts (the flow's steps), or both (the one-page view). */
  statement?: ComparisonStatement
  /** The person may write (viewer lock). */
  canWrite: boolean
  /** Why the fields are locked, for their title. */
  lockedTitle?: string
  /** A version registered at Bolagsverket: nothing changes any more. */
  registered: boolean
  /** Saves a change (comparison-figures.ts ComparisonFiguresPatch) and reads the report again. */
  onSave: (patch: ComparisonFiguresPatch) => Promise<boolean>
  /** The frame: the flow's section, or the one-page view's own heading. */
  frame: (header: { title: string; right: React.ReactNode }, body: React.ReactNode) => React.ReactNode
}

/**
 * K2: the comparison column, post by post, for a person whose comparison
 * year's books are not what its adopted årsredovisning printed
 * (comparison-figures.ts). Each field is prefilled with the books and saved
 * when left; an empty field prints the books again. The sums are the
 * report's, read again after the save.
 */
export function ComparisonFiguresPanel({
  state,
  statement,
  canWrite,
  lockedTitle,
  registered,
  onSave,
  frame,
}: ComparisonFiguresPanelProps) {
  const t = useTranslations('annualReportFlow.comparison_figures')
  const posts = statement ? state.posts.filter((post) => post.statement === statement) : state.posts
  const stated = posts.filter((post) => post.stated !== null)
  const [open, setOpen] = React.useState(stated.length > 0)
  const [all, setAll] = React.useState(false)
  const [confirmReset, setConfirmReset] = React.useState(false)
  // An open comparison year is corrected in its books: only what was stated before is offered back.
  if (state.refused && stated.length === 0) return null

  const editable = canWrite && !registered && !state.refused
  const lockTitle = canWrite ? undefined : lockedTitle
  const shown = all ? posts : posts.filter((post) => post.books !== 0 || post.stated !== null)
  const save = (concept: string, amount: number | null) => onSave({ [concept]: amount })
  // Only this view's posts: the other statement's stated figures stay.
  const resetAll = async () => {
    setConfirmReset(false)
    await onSave(Object.fromEntries(stated.map((post) => [post.concept, null])))
  }

  let section: string | null = null
  const rows: React.ReactNode[] = []
  for (const post of shown) {
    if (post.section && post.section !== section) {
      section = post.section
      rows.push(
        <div key={`section-${post.concept}`} className="pt-3 text-xs font-medium text-muted-foreground">
          {section}
        </div>,
      )
    }
    rows.push(<ComparisonFigureField key={post.concept} post={post} disabled={!editable} title={lockTitle} onSave={save} />)
  }

  const right = state.refused ? null : (
    <Button variant="ghost" size="toolbar" onClick={() => setOpen((now) => !now)} aria-expanded={open}>
      {open ? t('close') : t('open')}
    </Button>
  )
  const body = (
    <>
      {stated.length > 0 ? <p className="text-sm text-attn">{t('stated_count', { count: stated.length })}</p> : null}
      {state.refused ? (
        <p className="text-sm text-muted-foreground">{t('year_open', { year: state.year })}</p>
      ) : open ? (
        <>
          <p className="text-sm text-muted-foreground">{t('lead', { year: state.year })}</p>
          <p className="text-xs text-muted-foreground">{t('hint')}</p>
          <div>{rows}</div>
          {shown.length < posts.length || all ? (
            <Button variant="link" size="toolbar" className="px-0" onClick={() => setAll((now) => !now)}>
              {all ? t('show_fewer') : t('show_all')}
            </Button>
          ) : null}
        </>
      ) : null}
      {stated.length > 0 && (open || state.refused) && canWrite && !registered ? (
        confirmReset ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">{t('reset_confirm', { count: stated.length })}</span>
            <Button variant="outline" size="toolbar" onClick={() => void resetAll()}>
              {t('reset_yes')}
            </Button>
            <Button variant="ghost" size="toolbar" onClick={() => setConfirmReset(false)}>
              {t('reset_cancel')}
            </Button>
          </div>
        ) : (
          <Button variant="outline" size="toolbar" onClick={() => setConfirmReset(true)}>
            {t('reset_all')}
          </Button>
        )
      ) : null}
    </>
  )
  return <>{frame({ title: t('title', { year: state.year }), right }, body)}</>
}

/** The panel in a step of the nine-step flow: one statement's posts. */
export function ComparisonFiguresEditor({ statement }: { statement: ComparisonStatement }) {
  const t = useTranslations('annualReportFlow.comparison_figures')
  const { compliance, canWrite, lockedTitle, lockingVersion } = useAnnualReportFlow()
  const { saveNarrative, inFlight } = useFlowSave({ failedTitle: t('save_failed') })
  const stored = compliance.comparison_figures ?? null
  if (!stored) return null
  // What a save sent and the report does not show yet, also from a step left
  // before it landed (save-queue.ts): shown, so a change is told against it.
  const pending = inFlight.narrative.comparison_figures
  const state: ComparisonFiguresState =
    pending === undefined
      ? stored
      : {
          ...stored,
          posts: stored.posts.map((post) =>
            pending === null ? { ...post, stated: null } : post.concept in pending ? { ...post, stated: pending[post.concept] ?? null } : post,
          ),
        }
  return (
    <ComparisonFiguresPanel
      state={state}
      statement={statement}
      canWrite={canWrite}
      lockedTitle={lockedTitle}
      registered={lockingVersion?.status === 'registered'}
      onSave={(patch) => saveNarrative({ comparison_figures: patch })}
      frame={(header, body) => (
        <FlowSection title={header.title} right={header.right}>
          {body}
        </FlowSection>
      )}
    />
  )
}
