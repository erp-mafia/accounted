'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Checkbox } from '@/components/ui/checkbox'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import type { AccountingFramework } from '@/types'
import { formatCurrency, formatDate } from '@/lib/utils'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import {
  amountFieldText,
  answersAfterRead,
  typedAmountsAfterRead,
  baseAfterSave,
  contentApplies,
  disclosureAnswersPatch,
  editableDisclosures,
  equityEditorEntries,
  equityOverridesPatch,
  lossCoverChoice,
  overridesAfterRead,
  previousYearEquityEdit,
  statedEquityAfterRead,
  statedEquityBaseAfterSave,
  statedEquityDraft,
  statedEquityKindsFor,
  statedEquityPostStatus,
  statedEquityPostsAsked,
  takesText,
  withAmountText,
  withLossCoverChoice,
  type LossCoverChoice,
  type StatedEquityDraftRow,
} from '@/lib/bokslut/arsredovisning/disclosures/editor-model'
import type {
  DisclosureAnswer,
  DisclosureAnswers,
  DisclosureEvaluation,
} from '@/lib/bokslut/arsredovisning/disclosures/types'
import {
  EQUITY_REQUIREMENT_ID,
  UNCLASSIFIED_CHOICE_KINDS,
  equityMovementLabel,
  type EquityMovementKind,
} from '@/lib/bokslut/arsredovisning/equity-kinds'
import type { EquitySpecificationYear } from '@/lib/bokslut/arsredovisning/equity-specification'
import type { PreviousYearEquityMovements } from '@/lib/bokslut/arsredovisning/balance-file-equity'

const NO_STATED_MOVEMENTS: PreviousYearEquityMovements = {}

/** The comparison year's stated movements in equity, for a step to bring into view. */
export const PREVIOUS_EQUITY_SECTION_ID = 'k3d-previous-equity'

const SECTION_HEADING_CLASS = 'font-sans text-xs font-medium text-muted-foreground'

interface K3DisclosureEditorProps {
  /** A K2 year asks only for the notes the person writes (disclosures/k2.ts), under its own heading. */
  framework?: AccountingFramework
  periodId: string
  evaluations: readonly DisclosureEvaluation[]
  answers: DisclosureAnswers
  equityYear: EquitySpecificationYear | null
  equityOverrides: Readonly<Record<string, EquityMovementKind>>
  equityStatementSeparate: boolean
  /** The comparison year's specification: its balance_file lists the posts whose movements are asked for. */
  previousEquityYear?: EquitySpecificationYear | null
  /** The comparison year's stated movements in equity, as saved (balance-file-equity.ts). */
  previousYearMovements?: PreviousYearEquityMovements
  /** After a save: the narrative's new updated_at, so the page refreshes the document and the check. */
  onSaved: (updatedAt: string | null) => void
  onDirtyChange?: (dirty: boolean) => void
}

/**
 * The K3 disclosure matrix as questions (disclosures/k3-mindre.ts): each
 * requirement the books cannot answer, with the question, the choices or the
 * text it needs, and what is still missing. Saved on its own through the
 * narrative endpoint (only the changed answers are sent; the server merges).
 * The requirement texts are the document's Swedish; the chrome is translated.
 *
 * A K2 year uses it for the notes its books call for and only the person can
 * write: the same questions and save, without what K3 asks about equity.
 */
export function K3DisclosureEditor({
  framework = 'k3',
  periodId,
  evaluations,
  answers,
  equityYear,
  equityOverrides,
  equityStatementSeparate,
  previousEquityYear = null,
  previousYearMovements = NO_STATED_MOVEMENTS,
  onSaved,
  onDirtyChange,
}: K3DisclosureEditorProps) {
  const t = useTranslations('k3Disclosures')
  const isK3 = framework === 'k3'
  /** The heading, the help and the save, in the framework's own words. */
  const chrome = (key: 'title' | 'help' | 'save' | 'saved' | 'save_error') => t(isK3 ? key : `k2.${key}`)
  const { canWrite, lockedTitle } = useViewerLock()
  const { toast } = useToast()
  const [draft, setDraft] = useState<Record<string, DisclosureAnswer | undefined>>(answers)
  const [draftOverrides, setDraftOverrides] = useState<Record<string, EquityMovementKind | undefined>>(equityOverrides)
  const [separate, setSeparate] = useState(equityStatementSeparate)
  const [draftStated, setDraftStated] = useState<Record<string, readonly StatedEquityDraftRow[] | undefined>>(() =>
    statedEquityDraft(previousYearMovements),
  )
  // An amount field's text as typed, keyed requirement id and amount key: an
  // amount enters the answer once it reads as one (withAmountText).
  const [typedAmounts, setTypedAmounts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  // A save that failed says so under its button (RowFailure), never in a toast.
  const [saveFailure, setSaveFailure] = useState<string | null>(null)
  // What the answers were last read as, or what the last save sent: an answer
  // changed since is the person's, and the next read keeps it.
  const base = useRef({ answers: draft, overrides: draftOverrides, separate, stated: previousYearMovements })

  // A saved answer comes back with the refreshed document: start over from
  // it, keeping what was changed since it was sent (typed after Spara, before
  // the refresh landed) or since the answers were last read.
  const savedKey = JSON.stringify([answers, equityOverrides, equityStatementSeparate, previousYearMovements])
  useEffect(() => {
    const since = base.current
    base.current = {
      answers,
      overrides: equityOverrides,
      separate: equityStatementSeparate,
      stated: previousYearMovements,
    }
    const nextDraft = answersAfterRead(answers, draft, since.answers)
    setDraft(nextDraft)
    setTypedAmounts((current) => typedAmountsAfterRead(current, nextDraft))
    setDraftOverrides((current) => overridesAfterRead(equityOverrides, current, since.overrides))
    setSeparate((current) => (current !== since.separate ? current : equityStatementSeparate))
    setDraftStated((current) => statedEquityAfterRead(previousYearMovements, current, since.stated))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- savedKey carries the four props
  }, [savedKey])

  const answersPatch = useMemo(() => disclosureAnswersPatch(answers, draft), [answers, draft])
  const overridesPatch = useMemo(
    () => equityOverridesPatch(equityOverrides, draftOverrides),
    [equityOverrides, draftOverrides],
  )
  // The comparison year's movements the SIE balance file cannot show: asked
  // for only while the specification is its own statement, the one place
  // the document prints that year.
  const filePosts = previousEquityYear?.balance_file?.posts ?? []
  const askedPosts = statedEquityPostsAsked(filePosts, previousYearMovements)
  const showStated = separate && askedPosts.length > 0
  const statedEdit = showStated
    ? previousYearEquityEdit(previousYearMovements, draftStated, filePosts)
    : { patch: {}, blocked: [] }
  const amountKey = (id: string, key: string) => `${id}|${key}`
  const amountUnreadable = (id: string, key: string) => {
    const typed = typedAmounts[amountKey(id, key)]
    return typed !== undefined && withAmountText(draft[id], key, typed) === null
  }
  const dirty =
    Object.keys(answersPatch).length > 0
    || Object.keys(overridesPatch).length > 0
    || separate !== equityStatementSeparate
    || Object.keys(statedEdit.patch).length > 0
    || statedEdit.blocked.length > 0

  const editable = editableDisclosures(evaluations)
  // An amount that does not read as one blocks the save while its field
  // shows, and holds the step as unsaved: the answer does not carry it.
  const unreadableAmounts = editable.some(
    (e) => contentApplies(e, draft[e.id]) && (e.amounts ?? []).some((field) => amountUnreadable(e.id, field.key)),
  )
  const unsaved = dirty || unreadableAmounts
  useEffect(() => {
    onDirtyChange?.(unsaved)
  }, [unsaved, onDirtyChange])
  const unsupported = evaluations.filter((e) => e.status === 'unsupported')
  // Verifikat still to classify, those already classified so the choice can be changed,
  // and the transfers that may be stated as täckning av förlust.
  const { classify: equityEntries, lossCover } = equityEditorEntries(equityYear, equityOverrides)

  const setAnswer = (id: string, change: Partial<DisclosureAnswer>) =>
    setDraft((current) => ({ ...current, [id]: { ...(current[id] ?? {}), ...change } }))
  const setAmount = (id: string, key: string, text: string) => {
    setTypedAmounts((current) => ({ ...current, [amountKey(id, key)]: text }))
    setDraft((current) => {
      const next = withAmountText(current[id], key, text)
      return next ? { ...current, [id]: next } : current
    })
  }
  const setStatedRow = (post: string, index: number, change: Partial<StatedEquityDraftRow>) =>
    setDraftStated((current) => ({
      ...current,
      [post]: (current[post] ?? []).map((row, i) => (i === index ? { ...row, ...change } : row)),
    }))
  const addStatedRow = (post: string) =>
    setDraftStated((current) => ({ ...current, [post]: [...(current[post] ?? []), { kind: '', amount: '' }] }))
  const removeStatedRow = (post: string, index: number) =>
    setDraftStated((current) => ({ ...current, [post]: (current[post] ?? []).filter((_, i) => i !== index) }))

  const save = async () => {
    setSaveFailure(null)
    setSaving(true)
    try {
      const response = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/narrative`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(Object.keys(answersPatch).length > 0 ? { disclosure_answers: answersPatch } : {}),
          ...(Object.keys(overridesPatch).length > 0 ? { equity_movement_overrides: overridesPatch } : {}),
          ...(separate !== equityStatementSeparate ? { equity_statement_separate: separate } : {}),
          ...(Object.keys(statedEdit.patch).length > 0 ? { previous_year_equity_movements: statedEdit.patch } : {}),
        }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(getUserErrorMessage(body?.error))
      // What the save carried counts as read, as this render sent it: what is changed after
      // it outlives the refresh below. The rest keeps the newest read as its base.
      const since = base.current
      base.current = {
        answers: baseAfterSave(since.answers, draft, answersPatch),
        overrides: baseAfterSave(since.overrides, draftOverrides, overridesPatch),
        separate: separate !== equityStatementSeparate ? separate : since.separate,
        stated: statedEquityBaseAfterSave(since.stated, statedEdit.patch),
      }
      toast({ title: chrome('saved') })
      onSaved(typeof body.data?.updated_at === 'string' ? body.data.updated_at : null)
    } catch (err) {
      setSaveFailure(err instanceof Error ? `${chrome('save_error')}: ${getUserErrorMessage(err)}` : chrome('save_error'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-6 border-t-hairline pt-4">
      <div className="flex items-center gap-2">
        <h3 className={SECTION_HEADING_CLASS}>{chrome('title')}</h3>
        <HelpPopover>{chrome('help')}</HelpPopover>
      </div>

      {unsupported.length > 0 && (
        <ul className="space-y-2">
          {unsupported.map((e) => (
            <li key={e.id} className="space-y-1 text-sm">
              <Badge variant="destructive">{t('status_unsupported')}</Badge>
              <p>{e.message}</p>
            </li>
          ))}
        </ul>
      )}

      {editable.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('nothing_to_answer')}</p>
      ) : (
        <div className="space-y-6">
          {editable.map((e) => {
            const answer = draft[e.id]
            const showContent = contentApplies(e, answer)
            const choice = e.choices.find((c) => c.value === answer?.choice)
            return (
              <div key={e.id} className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-medium">{e.title}</p>
                  {e.voluntary && <Badge variant="outline">{t('voluntary')}</Badge>}
                  {e.status === 'missing' && <Badge variant="warning">{t('status_missing')}</Badge>}
                  <span className="text-xs text-muted-foreground">{e.sources.join(', ')}</span>
                </div>
                {e.hint && <p className="text-xs text-muted-foreground">{e.hint}</p>}

                {e.applicability === 'ask' && e.question && (
                  <div className="space-y-2">
                    <Label htmlFor={`k3d-${e.id}-applies`}>{e.question}</Label>
                    <Select
                      value={answer?.applies === true ? 'yes' : answer?.applies === false ? 'no' : ''}
                      onValueChange={(next) => setAnswer(e.id, { applies: next === 'yes' })}
                    >
                      <SelectTrigger id={`k3d-${e.id}-applies`} className="max-w-xs">
                        <SelectValue placeholder={t('choose')} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="no">{t('no')}</SelectItem>
                        <SelectItem value="yes">{t('yes')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}

                {showContent && e.choices.length > 0 && (
                  <div className="space-y-2">
                    {e.applicability !== 'ask' && e.question && (
                      <Label htmlFor={`k3d-${e.id}-choice`}>{e.question}</Label>
                    )}
                    <Select
                      value={answer?.choice ?? ''}
                      onValueChange={(next) => setAnswer(e.id, { choice: next })}
                    >
                      <SelectTrigger id={`k3d-${e.id}-choice`} aria-label={e.question ?? e.title}>
                        <SelectValue placeholder={t('choose')} />
                      </SelectTrigger>
                      <SelectContent>
                        {e.choices.map((c) => (
                          <SelectItem key={c.value} value={c.value}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {choice?.text && <p className="text-xs text-muted-foreground">{choice.text}</p>}
                  </div>
                )}

                {showContent && e.amounts && e.amounts.length > 0 && (
                  <div className="grid gap-3 md:grid-cols-2">
                    {e.amounts.map((field) => {
                      const unreadable = amountUnreadable(e.id, field.key)
                      return (
                        <div key={field.key} className="space-y-1">
                          <Label htmlFor={`k3d-${e.id}-amount-${field.key}`}>
                            {field.required ? field.label : t('amount_optional', { label: field.label })}
                          </Label>
                          <Input
                            id={`k3d-${e.id}-amount-${field.key}`}
                            inputMode="decimal"
                            className="tabular-nums"
                            value={amountFieldText(answer, field.key, typedAmounts[amountKey(e.id, field.key)])}
                            onChange={(event) => setAmount(e.id, field.key, event.target.value)}
                            aria-invalid={unreadable || undefined}
                          />
                          {unreadable && <p className="text-xs text-destructive">{t('amount_unreadable')}</p>}
                        </div>
                      )
                    })}
                  </div>
                )}

                {showContent && takesText(e, answer) && (
                  <div className="space-y-2">
                    <Label htmlFor={`k3d-${e.id}-text`}>{e.text_label ?? t('text_label')}</Label>
                    <Textarea
                      id={`k3d-${e.id}-text`}
                      value={answer?.text ?? ''}
                      onChange={(event) => setAnswer(e.id, { text: event.target.value })}
                      rows={3}
                      maxLength={8000}
                    />
                  </div>
                )}

                {showContent && e.producer === 'confirmed' && e.confirmation && (
                  <label className="flex cursor-pointer items-start gap-3 text-sm">
                    <Checkbox
                      id={`k3d-${e.id}-confirmed`}
                      checked={answer?.confirmed === true}
                      onCheckedChange={(checked) => setAnswer(e.id, { confirmed: Boolean(checked) })}
                    />
                    {e.confirmation}
                  </label>
                )}
              </div>
            )
          })}
        </div>
      )}

      {equityEntries.length > 0 && (
        <div className="space-y-3">
          <p className="text-sm font-medium">{t('equity_title')}</p>
          <p className="text-xs text-muted-foreground">{t('equity_description')}</p>
          {equityEntries.map((entry) => (
            <div key={entry.journal_entry_id} className="grid gap-2 md:grid-cols-2 md:items-center">
              <p className="text-sm">
                <span className="tabular-nums">{formatDate(entry.entry_date)}</span>{' '}
                {entry.voucher ?? ''} {entry.description ?? ''}{' '}
                <span className="tabular-nums">{formatCurrency(entry.amount)}</span>
              </p>
              <Select
                value={draftOverrides[entry.journal_entry_id] ?? ''}
                onValueChange={(next) =>
                  setDraftOverrides((current) => ({ ...current, [entry.journal_entry_id]: next as EquityMovementKind }))
                }
              >
                <SelectTrigger aria-label={t('equity_kind_label')}>
                  <SelectValue placeholder={t('choose')} />
                </SelectTrigger>
                <SelectContent>
                  {UNCLASSIFIED_CHOICE_KINDS.map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {equityMovementLabel(kind, 'k3')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
      )}

      {lossCover.length > 0 && (
        <div className="space-y-3">
          <p className="text-sm font-medium">{t('loss_cover_title')}</p>
          <p className="text-xs text-muted-foreground">{t('loss_cover_description')}</p>
          {lossCover.map((entry) => (
            <div key={entry.journal_entry_id} className="grid gap-2 md:grid-cols-2 md:items-center">
              <p className="text-sm">
                <span className="tabular-nums">{formatDate(entry.entry_date)}</span>{' '}
                {entry.voucher ?? ''} {entry.description ?? ''}{' '}
                <span className="tabular-nums">{formatCurrency(entry.amount)}</span>
              </p>
              <Select
                value={lossCoverChoice(draftOverrides, entry.journal_entry_id)}
                onValueChange={(next) =>
                  setDraftOverrides((current) => withLossCoverChoice(current, entry.journal_entry_id, next as LossCoverChoice))
                }
              >
                <SelectTrigger aria-label={t('loss_cover_kind_label')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="as_booked">
                    {t('loss_cover_as_booked', {
                      kinds: entry.default_kinds.map((kind) => equityMovementLabel(kind, 'k3')).join(', '),
                    })}
                  </SelectItem>
                  <SelectItem value="tackning_forlust">{equityMovementLabel('tackning_forlust', 'k3')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
      )}

      {isK3 && (
        <>
          <div className="space-y-2">
            <Label htmlFor="k3d-equity-comment">{t('equity_comment')}</Label>
            <Textarea
              id="k3d-equity-comment"
              value={draft[EQUITY_REQUIREMENT_ID]?.text ?? ''}
              onChange={(event) => setAnswer(EQUITY_REQUIREMENT_ID, { text: event.target.value })}
              rows={3}
              maxLength={8000}
            />
          </div>

          <label className="flex cursor-pointer items-center gap-3 text-sm">
            <Checkbox
              id="k3d-equity-separate"
              checked={separate}
              onCheckedChange={(checked) => setSeparate(Boolean(checked))}
            />
            {t('equity_separate')}
          </label>
        </>
      )}

      {showStated && (
        <div id={PREVIOUS_EQUITY_SECTION_ID} className="space-y-4">
          <p className="text-sm font-medium">{t('previous_equity_title')}</p>
          <p className="text-xs text-muted-foreground">{t('previous_equity_description')}</p>
          {askedPosts.map((post) => {
            const rows = draftStated[post.concept] ?? []
            const { status, sum } = statedEquityPostStatus(post, rows)
            const kinds = statedEquityKindsFor(post.concept, rows)
            return (
              <div key={post.concept} className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm">{post.label}</p>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('previous_equity_unexplained', { amount: formatCurrency(post.unexplained_exact) })}
                  </span>
                  {status === 'unreadable' ? (
                    <Badge variant="warning">{t('previous_equity_unreadable')}</Badge>
                  ) : status === 'open' ? (
                    <Badge variant="warning">{t('previous_equity_open', { sum: formatCurrency(sum) })}</Badge>
                  ) : (
                    rows.length > 0 && <span className="text-xs text-muted-foreground">{t('previous_equity_ties')}</span>
                  )}
                </div>
                {rows.map((row, index) => (
                  <div key={index} className="grid gap-2 md:grid-cols-[minmax(0,1fr)_10rem_auto] md:items-center">
                    <Select
                      value={row.kind}
                      onValueChange={(next) => setStatedRow(post.concept, index, { kind: next as StatedEquityDraftRow['kind'] })}
                    >
                      <SelectTrigger aria-label={t('equity_kind_label')}>
                        <SelectValue placeholder={t('choose')} />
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
                      className="tabular-nums"
                      aria-label={t('previous_equity_amount_label')}
                      value={row.amount}
                      onChange={(event) => setStatedRow(post.concept, index, { amount: event.target.value })}
                    />
                    <Button type="button" variant="ghost" onClick={() => removeStatedRow(post.concept, index)}>
                      {t('previous_equity_remove')}
                    </Button>
                  </div>
                ))}
                <Button type="button" variant="outline" onClick={() => addStatedRow(post.concept)}>
                  {t('previous_equity_add')}
                </Button>
              </div>
            )
          })}
          {statedEdit.blocked.length > 0 && (
            <p className="text-xs text-muted-foreground">{t('previous_equity_blocked')}</p>
          )}
        </div>
      )}

      <div>
        <Button
          type="button"
          onClick={() => void save()}
          loading={saving}
          disabled={!canWrite || !dirty || statedEdit.blocked.length > 0 || unreadableAmounts}
          title={lockedTitle}
        >
          {chrome('save')}
        </Button>
        <RowFailure className="mt-1">{saveFailure}</RowFailure>
      </div>
    </div>
  )
}
