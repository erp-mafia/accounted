'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { K3DisclosureEditor, PREVIOUS_EQUITY_SECTION_ID } from '@/components/bokslut/K3DisclosureEditor'
import {
  PREVIOUS_YEAR_EQUITY_UNSTATED_CODE,
  PREVIOUS_YEAR_EQUITY_UNTIED_CODE,
} from '@/lib/bokslut/arsredovisning/balance-file-equity'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  NOTES_QUESTION_CODES,
  averageEmployeesPatch,
  isNotesQuestionCode,
  longTermDebtNeedsAmount,
  longTermDebtPatch,
  noteSource,
  noteSubject,
  notesAnswers,
  ownNoteText,
  parentCompanyPatch,
  principleParagraphs,
  textAnswerPatch,
  type NarrativePatch,
  type NotesQuestionKey,
  type OwnNoteText,
  type ParentCompanyFields,
} from '@/lib/bokslut/arsredovisning/flow/notes-questions'
import { isValidParentCompanyIdentifier } from '@/lib/bokslut/arsredovisning/parent-company-identifier'
import type { NoteEntry } from '@/lib/bokslut/arsredovisning/types'
import { parseAmountInput } from '@/lib/money'
import { cn } from '@/lib/utils'
import { useAnnualReportFlow } from '../flow-context'
import {
  sameTrimmed,
  useNarrativeSave,
  usePickedAnswers,
  useSavedField,
  useSavedValue,
  type SavedField,
} from '../notes-report-save'
import { FlowFooter, FlowSection, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'
import { FlowQuestion, YesNo } from '../questions'

type TextKey = 'securities_pledged' | 'contingent_liabilities'

/** Where the commitments registers live (Avtal och åtaganden). */
const COMMITMENTS_HREF = '/bolaget/avtal'

const FIELD_LABEL = 'text-xs font-medium text-muted-foreground'
const FIELD_NOTE = 'text-xs leading-[18px] text-muted-foreground'

/** The parent's three fields, with the lengths the narrative route takes. */
const PARENT_FIELDS = [
  { field: 'name', label: 'name', maxLength: 200 },
  { field: 'orgNumber', label: 'org_number', maxLength: 40 },
  { field: 'city', label: 'city', maxLength: 100 },
] as const

const NO_PARENT: ParentCompanyFields = { name: '', orgNumber: '', city: '' }

/** The parent's fields save trimmed: what differs only around a value saves the same. */
function sameParent(a: ParentCompanyFields, b: ParentCompanyFields): boolean {
  return sameTrimmed(a.name, b.name) && sameTrimmed(a.orgNumber, b.orgNumber) && sameTrimmed(a.city, b.city)
}

/** An amount saves as the number it reads as: "150 000" and "150000" are one amount. */
function sameAmount(a: string, b: string): boolean {
  if (sameTrimmed(a, b)) return true
  const amount = parseAmountInput(a)
  return amount !== null && amount === parseAmountInput(b)
}

/**
 * Steg 6, Noter: the notes as the årsredovisning prints them, in order, with
 * the four questions the books cannot answer asked inside the note they
 * print in (ställda säkerheter, eventualförpliktelser, långfristiga skulder;
 * the parent company under "Fler upplysningar", where it becomes a note only
 * on a Ja). Every answer and text saves itself through the narrative route,
 * the same save the one-page årsredovisning makes. A K3 year adds the K3
 * disclosure questions and the note texts the company may write itself.
 */
export function NotesStep() {
  const t = useTranslations('annualReportFlow.notes')
  const { report, issues, tried, canWrite, lockedTitle, lockingVersion, reload, readFailed } = useAnnualReportFlow()
  const { save, saveNoteText, saving } = useNarrativeSave()
  const answers = notesAnswers(report)
  // The answer last picked here, until the report reads the same: a Ja still
  // waiting for its text is not stored as an answer.
  const { picked, pick, undo } = usePickedAnswers<NotesQuestionKey, boolean>()
  const [invalid, setInvalid] = useState<{ debt?: boolean; org?: boolean; employees?: boolean }>({})
  const [k3Dirty, setK3Dirty] = useState(false)
  const [editingNote, setEditingNote] = useState<{ key: string; text: string } | null>(null)
  // A registered årsredovisning is frozen (the narrative route refuses it).
  const editable = canWrite && lockingVersion?.status !== 'registered'
  const lockTitle = editable ? undefined : lockedTitle

  const answerOf = (key: NotesQuestionKey) => picked[key] ?? answers.answers[key]
  const openCodes = new Set(issues.notes.questions.map((issue) => issue.code))
  const unanswered = (key: NotesQuestionKey) => tried.has('notes') && openCodes.has(NOTES_QUESTION_CODES[key])
  // A Ja still missing its text or amount says what is missing, in amber once an approval was tried.
  const missingClass = (key: NotesQuestionKey) => (unanswered(key) ? 'text-xs font-medium text-attn' : FIELD_NOTE)
  const markInvalid = (field: 'debt' | 'org' | 'employees', bad: boolean) =>
    setInvalid((current) => (Boolean(current[field]) === bad ? current : { ...current, [field]: bad }))

  const commitText = (key: TextKey) => async (text: string) => {
    if (answerOf(key) !== true) return true
    const patch = textAnswerPatch(key, true, text, answers.register[key])
    return patch ? save(patch) : true
  }
  const securities = useSavedField(answers.typed.securities_pledged, commitText('securities_pledged'), sameTrimmed)
  const contingent = useSavedField(answers.typed.contingent_liabilities, commitText('contingent_liabilities'), sameTrimmed)

  const storedDebt = answers.typed.long_term_debt ? String(answers.typed.long_term_debt) : ''
  const debt = useSavedField(
    storedDebt,
    async (input) => {
      if (answerOf('long_term_debt') !== true) return true
      const patch = longTermDebtPatch(true, input)
      markInvalid('debt', patch === 'invalid')
      return patch === 'invalid' ? false : save(patch)
    },
    sameAmount,
  )

  // The parent's three fields save together: the note needs them as one answer.
  const storedParent: ParentCompanyFields = {
    name: answers.typed.parent_name,
    orgNumber: answers.typed.parent_org_number,
    city: answers.typed.parent_city,
  }
  /** The save of a Ja with these fields; 'invalid' for an org number that cannot be one (the field says so). */
  const parentSave = (fields: ParentCompanyFields): NarrativePatch | 'invalid' | null => {
    const badOrg = Boolean(fields.orgNumber.trim()) && !isValidParentCompanyIdentifier(fields.orgNumber)
    markInvalid('org', badOrg)
    return badOrg ? 'invalid' : parentCompanyPatch(true, fields, answers.register.parent_company)
  }
  const parent = useSavedValue<ParentCompanyFields>(
    storedParent,
    async (fields) => {
      if (answerOf('parent_company') !== true) return true
      const patch = parentSave(fields)
      if (patch === 'invalid') return false
      return patch ? save(patch) : true
    },
    sameParent,
  )

  const storedEmployees = answers.typed.average_employees === null ? '' : String(answers.typed.average_employees)
  const employees = useSavedField(
    storedEmployees,
    async (input) => {
      const patch = averageEmployeesPatch(input)
      markInvalid('employees', patch === 'invalid')
      return patch === 'invalid' ? false : save(patch)
    },
    sameTrimmed,
  )

  // A Ja saves what its field holds; a Nej leaves the field as it is, hidden,
  // for a later Ja to save. A refused save shows the stored answer again
  // unless a later answer was picked meanwhile, and a refused Ja's field
  // shows as not saved.
  const chooseText = (key: TextKey, field: SavedField) => (value: boolean) => {
    const n = pick(key, value)
    const sent = field.value
    // A Nej the register prints over is explained on screen and not saved.
    const patch = textAnswerPatch(key, value, value ? sent : '', answers.register[key])
    if (!patch) return
    if (value) field.reset(sent)
    void save(patch).then((ok) => {
      if (!ok && undo(key, n) && value) field.refuse(sent)
    })
  }

  const chooseDebt = (value: boolean) => {
    const n = pick('long_term_debt', value)
    const sent = debt.value
    const patch = longTermDebtPatch(value, value ? sent : '')
    markInvalid('debt', patch === 'invalid')
    if (patch === 'invalid') return
    if (value) debt.reset(sent)
    void save(patch).then((ok) => {
      if (!ok && undo('long_term_debt', n) && value) debt.refuse(sent)
    })
  }

  const chooseParent = (value: boolean) => {
    const n = pick('parent_company', value)
    const sent = parent.value
    // Ja stores what the fields hold now (no name yet: the question stays
    // open); against a register that names a parent a Nej is explained on
    // screen and not saved.
    const patch = value ? parentSave(sent) : parentCompanyPatch(false, NO_PARENT, answers.register.parent_company)
    if (!value) markInvalid('org', false)
    if (!patch || patch === 'invalid') return
    if (value) parent.reset(sent)
    void save(patch).then((ok) => {
      if (!ok && undo('parent_company', n) && value) parent.refuse(sent)
    })
  }

  // Note 1's K3 principle paragraphs print after its text, own or generated:
  // the text edited here leaves them out (ownNoteText).
  const paragraphs = principleParagraphs(report)

  // The editor closes once the text it held when the button was clicked is
  // saved. Text typed while the save ran stays open, for Klar to save. While
  // the newest read failed, the report may hold an older text than the one
  // stored, so the editor neither opens on it nor compares with it: it waits
  // for a read, as Godkänn does.
  const closeIfUnchanged = (key: string, sent: string) =>
    setEditingNote((current) => (current?.key === key && current.text === sent ? null : current))
  const finishNoteText = async (key: string, own: OwnNoteText, text: string) => {
    const next = text.trim() && text !== own.generated ? text : null
    // Nothing changed: nothing is saved (the generated text is never stored as an own one).
    if (next === (own.own ? own.text : null) || (await saveNoteText(key, next))) closeIfUnchanged(key, text)
  }
  const resetNoteText = async (key: string, text: string) => {
    if (await saveNoteText(key, null)) closeIfUnchanged(key, text)
  }

  const yesNo = (key: NotesQuestionKey, onChange: (value: boolean) => void) => (
    <YesNo value={answerOf(key)} onChange={onChange} label={t(`${key}.question`)} disabled={!editable} title={lockTitle} />
  )

  /** Nej against a register that names something: the register has to change, not the answer. */
  const registerNo = (
    <AttnLine action={{ label: t('register_open'), href: COMMITMENTS_HREF }}>{t('register_no')}</AttnLine>
  )

  const textQuestion = (key: TextKey, field: SavedField, inNote: boolean) => {
    const answer = answerOf(key)
    const register = answers.register[key]
    const noteId = `ar-flow-${key}-note`
    const hint = register ? (
      <div id={noteId} className={FIELD_NOTE}>
        {t('register_hint')}
      </div>
    ) : !field.value.trim() ? (
      <div id={noteId} className={missingClass(key)}>
        {t('write_text')}
      </div>
    ) : null
    return (
      <FlowQuestion
        key={key}
        className={inNote ? 'sm:pl-[54px]' : undefined}
        question={t(`${key}.question`)}
        help={t(`${key}.help`)}
        unanswered={unanswered(key) && answer === null}
        answer={yesNo(key, chooseText(key, field))}
      >
        {answer === true ? (
          <div className="space-y-1.5">
            <Textarea
              value={field.value}
              onChange={(event) => field.setValue(event.target.value)}
              onBlur={() => void field.flush()}
              placeholder={register ?? t(`${key}.placeholder`)}
              aria-label={t(`${key}.question`)}
              aria-describedby={hint ? noteId : undefined}
              disabled={!editable}
              maxLength={4000}
              // ph-no-capture: the placeholder is the register's own text, and
              // session replay records attributes unmasked (replay-masking.ts).
              className={cn('min-h-[64px]', register && 'ph-no-capture')}
              data-ph-mask=""
            />
            {hint}
          </div>
        ) : answer === false ? (
          register ? registerNo : inNote ? null : <div className={FIELD_NOTE}>{t('prints_none')}</div>
        ) : null}
      </FlowQuestion>
    )
  }

  const debtQuestion = (inNote: boolean) => {
    const answer = answerOf('long_term_debt')
    const hint = invalid.debt ? (
      <div id="ar-flow-long-term-debt-note" className="text-xs text-attn">
        {t('long_term_debt.invalid')}
      </div>
    ) : longTermDebtNeedsAmount(debt.value) ? (
      <div id="ar-flow-long-term-debt-note" className={missingClass('long_term_debt')}>
        {t('long_term_debt.needs_amount')}
      </div>
    ) : null
    return (
      <FlowQuestion
        key="long_term_debt"
        className={inNote ? 'sm:pl-[54px]' : undefined}
        question={t('long_term_debt.question')}
        help={t('long_term_debt.help')}
        unanswered={unanswered('long_term_debt') && answer === null}
        answer={yesNo('long_term_debt', chooseDebt)}
      >
        {answer === true ? (
          <div className="max-w-[260px] space-y-1.5">
            <label htmlFor="ar-flow-long-term-debt" className={FIELD_LABEL}>
              {t('long_term_debt.amount_label')}
            </label>
            <Input
              id="ar-flow-long-term-debt"
              inputMode="decimal"
              value={debt.value}
              onChange={(event) => debt.setValue(event.target.value)}
              onBlur={() => void debt.flush()}
              disabled={!editable}
              aria-invalid={invalid.debt || undefined}
              aria-describedby={hint ? 'ar-flow-long-term-debt-note' : undefined}
              className="text-right tabular-nums"
              data-ph-mask=""
            />
            {hint}
          </div>
        ) : null}
      </FlowQuestion>
    )
  }

  const parentQuestion = () => {
    const answer = answerOf('parent_company')
    const register = answers.register.parent_company
    const named = Boolean(parent.value.name.trim())
    const hint = invalid.org ? (
      <div id="ar-flow-parent-note" className="text-xs text-attn">
        {t('parent_company.org_invalid')}
      </div>
    ) : register && !named ? (
      <div id="ar-flow-parent-note" className={FIELD_NOTE}>
        {t('parent_company.register_hint', { name: register })}
      </div>
    ) : !named ? (
      <div id="ar-flow-parent-note" className={missingClass('parent_company')}>
        {t('parent_company.needs_name')}
      </div>
    ) : null
    return (
      <FlowQuestion
        key="parent_company"
        question={t('parent_company.question')}
        help={t('parent_company.help')}
        unanswered={unanswered('parent_company') && answer === null}
        answer={yesNo('parent_company', chooseParent)}
      >
        {answer === true ? (
          <div className="space-y-1.5">
            <div className="grid gap-3 sm:grid-cols-3">
              {PARENT_FIELDS.map(({ field, label, maxLength }) => (
                <div key={field} className="space-y-1.5">
                  <label htmlFor={`ar-flow-parent-${label}`} className={FIELD_LABEL}>
                    {t(`parent_company.${label}`)}
                  </label>
                  <Input
                    id={`ar-flow-parent-${label}`}
                    value={parent.value[field]}
                    onChange={(event) => {
                      const typed = event.target.value
                      parent.setValue((current) => ({ ...current, [field]: typed }))
                    }}
                    onBlur={() => void parent.flush()}
                    disabled={!editable}
                    maxLength={maxLength}
                    aria-invalid={(field === 'orgNumber' && invalid.org) || undefined}
                    aria-describedby={hint ? 'ar-flow-parent-note' : undefined}
                    data-ph-mask=""
                  />
                </div>
              ))}
            </div>
            {hint}
          </div>
        ) : answer === false && register ? (
          registerNo
        ) : null}
      </FlowQuestion>
    )
  }

  const employeesQuestion = (
    <FlowQuestion
      key="average_employees"
      className="sm:pl-[54px]"
      question={t('average_employees.question')}
      help={t('average_employees.help')}
      answer={
        <Input
          inputMode="numeric"
          value={employees.value}
          onChange={(event) => employees.setValue(event.target.value)}
          onBlur={() => void employees.flush()}
          placeholder={t('average_employees.placeholder')}
          aria-label={t('average_employees.question')}
          aria-invalid={invalid.employees || undefined}
          aria-describedby={invalid.employees ? 'ar-flow-employees-note' : undefined}
          disabled={!editable}
          title={lockTitle}
          className="w-[120px] text-right tabular-nums"
        />
      }
    >
      {invalid.employees ? (
        <div id="ar-flow-employees-note" className="text-xs text-attn">
          {t('average_employees.invalid')}
        </div>
      ) : null}
    </FlowQuestion>
  )

  // The question a note carries, shown under its text.
  const questionIn = (note: NoteEntry) => {
    switch (noteSubject(note)) {
      case 'average_employees':
        return employeesQuestion
      case 'long_term_debt':
        return debtQuestion(true)
      case 'securities_pledged':
        return textQuestion('securities_pledged', securities, true)
      case 'contingent_liabilities':
        return textQuestion('contingent_liabilities', contingent, true)
      default:
        return null
    }
  }

  const printed = new Set(report.noter.map(noteSubject))
  const k3Codes = new Set((report.k3_disclosures ?? []).map((evaluation) => evaluation.code))
  // Questions this step has no control for: listed with where to answer them.
  const listed = issues.notes.questions.filter((issue) => !isNotesQuestionCode(issue.code) && !k3Codes.has(issue.code))
  // A field shows only under its Ja (medelantal only in its note), and only a
  // field on screen holds the step back: a hidden one is saved by the next Ja.
  const shown = [
    answerOf('securities_pledged') === true ? securities : null,
    answerOf('contingent_liabilities') === true ? contingent : null,
    answerOf('long_term_debt') === true ? debt : null,
    answerOf('parent_company') === true ? parent : null,
    printed.has('average_employees') ? employees : null,
  ]
  const dirty = shown.some((field) => field?.dirty)
  const failed = shown.some((field) => field?.failed)
  const marked = Boolean(invalid.debt || invalid.org || invalid.employees)
  const questionCount = issues.notes.questions.length

  return (
    <div className="space-y-6">
      <FlowStepHead step="notes" lead={t('lead')} />
      {questionCount > 0 ? <p className={FIELD_NOTE}>{t('questions_left', { count: questionCount })}</p> : null}
      <FlowStepIssues
        issues={issues.notes.deviations}
        // The comparison year's movements in equity are stated in the K3
        // editor below (flow/issues.ts places them here).
        actionFor={(issue) =>
          issue.code === PREVIOUS_YEAR_EQUITY_UNSTATED_CODE || issue.code === PREVIOUS_YEAR_EQUITY_UNTIED_CODE
            ? {
                label: t('previous_equity_action'),
                onClick: () => document.getElementById(PREVIOUS_EQUITY_SECTION_ID)?.scrollIntoView({ block: 'start' }),
              }
            : undefined
        }
      />

      <div className="border-t-hairline">
        {report.noter.map((note) => {
          const question = questionIn(note)
          const source = noteSource(note, answers)
          const own = editable ? ownNoteText(note, paragraphs) : null
          const key = own ? note.key : undefined
          const editing = key && editingNote?.key === key ? editingNote : null
          return (
            <div key={`${note.number}-${note.title}`} className={cn('pt-4', !question && 'border-b-hairline pb-4')}>
              <div className="flex items-baseline gap-2.5">
                <span className="w-11 shrink-0 text-xs font-medium text-muted-foreground">
                  {t('note_number', { n: note.number })}
                </span>
                <span className="min-w-0 text-[13px] font-medium text-strong">{note.title}</span>
                {source ? (
                  <span className="ml-auto whitespace-nowrap text-xs text-muted-foreground">{t(`source.${source}`)}</span>
                ) : null}
              </div>
              {own && key && editing ? (
                <div className="mt-2 space-y-2 sm:ml-[54px]">
                  <Textarea
                    value={editing.text}
                    onChange={(event) => setEditingNote({ key, text: event.target.value })}
                    aria-label={note.title}
                    maxLength={8000}
                    className="min-h-[120px]"
                  />
                  {note.body !== own.text ? <p className={FIELD_NOTE}>{t('own_text.paragraphs_after')}</p> : null}
                  <div className="flex items-center gap-2">
                    <Button size="toolbar" onClick={() => void finishNoteText(key, own, editing.text)} disabled={saving || readFailed}>
                      {t('own_text.done')}
                    </Button>
                    {own.own ? (
                      <Button size="toolbar" variant="ghost" onClick={() => void resetNoteText(key, editing.text)} disabled={saving || readFailed}>
                        {t('own_text.reset')}
                      </Button>
                    ) : null}
                    <Button size="toolbar" variant="ghost" onClick={() => setEditingNote(null)} disabled={saving}>
                      {t('own_text.cancel')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="mt-1.5 space-y-1.5 sm:ml-[54px]">
                  <div className="whitespace-pre-line text-[13px] leading-5 text-pretty text-foreground/80" data-ph-mask="">
                    {note.body}
                  </div>
                  {own && key ? (
                    <button
                      type="button"
                      onClick={() => setEditingNote({ key, text: own.text })}
                      disabled={readFailed}
                      className="text-xs font-medium text-foreground hover:underline disabled:pointer-events-none disabled:opacity-40"
                    >
                      {t('own_text.edit')}
                    </button>
                  ) : null}
                </div>
              )}
              {question}
            </div>
          )
        })}
      </div>

      <FlowSection title={t('more')}>
        <p className={FIELD_NOTE}>{t('more_help')}</p>
        <div>
          {printed.has('long_term_debt') ? null : debtQuestion(false)}
          {printed.has('securities_pledged') ? null : textQuestion('securities_pledged', securities, false)}
          {printed.has('contingent_liabilities') ? null : textQuestion('contingent_liabilities', contingent, false)}
          {parentQuestion()}
        </div>
      </FlowSection>

      {report.accounting_framework === 'k3' && report.k3_disclosures ? (
        // A registered year is frozen: the editor's controls are disabled with the rest.
        <fieldset disabled={!editable} title={lockTitle} className="min-w-0">
          <K3DisclosureEditor
            periodId={report.fiscal_period.id}
            evaluations={report.k3_disclosures}
            answers={report.disclosures.disclosure_answers ?? {}}
            equityYear={report.equity_specification?.current ?? null}
            equityOverrides={report.disclosures.equity_movement_overrides ?? {}}
            equityStatementSeparate={report.disclosures.equity_statement_separate ?? false}
            previousEquityYear={report.equity_specification?.previous ?? null}
            previousYearMovements={report.disclosures.previous_year_equity_movements}
            // The refresh joins the shell's reads (read-order.ts): a text save's read
            // that started before it and comes back after it is not shown, so the K3
            // answers on screen never go back to the ones from before this save.
            onSaved={() => void reload()}
            onDirtyChange={setK3Dirty}
          />
        </fieldset>
      ) : null}

      <FlowStepQuestions step="notes" issues={listed} />

      <FlowFooter
        step="notes"
        disabled={saving || dirty || k3Dirty || editingNote !== null}
        note={
          editingNote
            ? t('own_text.finish_first')
            : k3Dirty
              ? t('k3_unsaved')
              : failed
                ? marked
                  ? t('not_saved')
                  : t('not_saved_retry')
                : saving || dirty
                  ? t('saving')
                  : undefined
        }
      />
    </div>
  )
}
