'use client'

import { Fragment, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  AVERAGE_EMPLOYEES_CODE,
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
import {
  k3DeviationSource,
  k3NoteBlockKeys,
  k3NoteConfirmation,
  k3NoteQuestionPlaces,
  k3QuestionAnchor,
  k3QuestionFor,
  k3Questions,
  k3TextShown,
  type K3NotePlace,
  type K3QuestionHeld,
} from '@/lib/bokslut/arsredovisning/flow/k3-questions'
import { isValidParentCompanyIdentifier } from '@/lib/bokslut/arsredovisning/parent-company-identifier'
import type { DisclosureEvaluation } from '@/lib/bokslut/arsredovisning/disclosures'
import type { NoteEntry } from '@/lib/bokslut/arsredovisning/types'
import { parseAmountInput } from '@/lib/money'
import { cn } from '@/lib/utils'
import { useAnnualReportFlow } from '../flow-context'
import { useK3Answers } from '../k3-answers'
import { K3LeasingSource, K3NoteConfirmation, K3Question, k3LeasingHref, scrollToAnchor } from '../k3-questions'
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
 * the same save the one-page årsredovisning makes. A K3 year asks its K3
 * disclosure questions here as well (flow/k3-questions.ts): the principles in
 * note 1, the confirmations on ställda säkerheter and eventualförpliktelser
 * with the question of the same note, every other note's in the note it
 * prints, else under "Fler upplysningar"; and it offers the note texts the
 * company may write itself.
 */
export function NotesStep() {
  const t = useTranslations('annualReportFlow.notes')
  const tK3 = useTranslations('annualReportFlow.k3_questions')
  const { report, issues, tried, canWrite, lockedTitle, lockingVersion, readFailed } = useAnnualReportFlow()
  const { save, saveNoteText, saving } = useNarrativeSave()
  const k3 = useK3Answers(report.disclosures.disclosure_answers)
  const answers = notesAnswers(report)
  // The answer last picked here, until the report reads the same: a Ja still
  // waiting for its text is not stored as an answer.
  const { picked, pick, undo } = usePickedAnswers<NotesQuestionKey, boolean>()
  const [invalid, setInvalid] = useState<{ debt?: boolean; org?: boolean; employees?: boolean }>({})
  const [editingNote, setEditingNote] = useState<{ key: string; text: string } | null>(null)
  // The K3 questions typed in since the step opened: each stays where it stood (k3NoteQuestionPlaces).
  const [k3Held, setK3Held] = useState<readonly K3QuestionHeld[]>([])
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

  // The K3 questions this step asks, each in one place. A K2 year asks only
  // for the notes its books call for and the person has to write.
  const isK3 = report.accounting_framework === 'k3'
  const k3Evaluations = isK3 ? report.k3_disclosures : report.k2_disclosures
  const k3Principles = k3Questions(k3Evaluations, 'principles')
  const k3Notes = k3Questions(k3Evaluations, 'note')
  const k3Confirmations = {
    securities_pledged: k3NoteConfirmation(k3Evaluations, 'securities_pledged'),
    contingent_liabilities: k3NoteConfirmation(k3Evaluations, 'contingent_liabilities'),
  }
  const k3Asked = [
    ...k3Principles,
    ...k3Notes,
    ...[k3Confirmations.securities_pledged, k3Confirmations.contingent_liabilities].filter(
      (evaluation): evaluation is DisclosureEvaluation => evaluation !== null,
    ),
  ]
  const k3Places = k3NoteQuestionPlaces(k3Notes, report.noter, k3Held)
  const noteKeys = k3NoteBlockKeys(report.noter)
  const notePlace = (note: NoteEntry, index: number): K3NotePlace => ({
    key: noteKeys[index],
    number: note.number,
    title: note.title,
    index,
  })
  // Where leases are kept, under note 1 beside the principles, while the register is on.
  const leasingHref = isK3 && k3Evaluations ? k3LeasingHref() : null
  /** A K3 question, under the note it stands in (`place`) or with the other questions (null). */
  const k3Question = (evaluation: DisclosureEvaluation, place: K3NotePlace | null) => (
    <K3Question
      key={evaluation.id}
      evaluation={evaluation}
      k3={k3}
      editable={editable}
      lockTitle={lockTitle}
      tried={tried.has('notes')}
      inNote={place !== null}
      onTyping={() =>
        setK3Held((current) =>
          current.some((held) => held.id === evaluation.id) ? current : [...current, { id: evaluation.id, note: place }],
        )
      }
      className={place ? 'sm:pl-[54px]' : undefined}
    />
  )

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

  // K3 asks too how the note states what it lists: right under the question of the same note.
  const withK3Confirmation = (key: TextKey, question: ReactNode, inNote: boolean) => {
    const confirmation = k3Confirmations[key]
    if (!confirmation) return question
    return (
      <Fragment key={key}>
        {question}
        <K3NoteConfirmation
          evaluation={confirmation}
          k3={k3}
          editable={editable}
          lockTitle={lockTitle}
          tried={tried.has('notes')}
          className={inNote ? 'sm:pl-[54px]' : undefined}
        />
      </Fragment>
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

  // Not known: Löner cannot be counted from, so the field is a question to answer.
  const employeesUnknown = openCodes.has(AVERAGE_EMPLOYEES_CODE)
  const employeesQuestion = (
    <FlowQuestion
      key="average_employees"
      className="sm:pl-[54px]"
      question={t('average_employees.question')}
      help={t(employeesUnknown ? 'average_employees.help_unknown' : 'average_employees.help')}
      unanswered={tried.has('notes') && employeesUnknown}
      answer={
        <Input
          inputMode="numeric"
          value={employees.value}
          onChange={(event) => employees.setValue(event.target.value)}
          onBlur={() => void employees.flush()}
          placeholder={employeesUnknown ? undefined : t('average_employees.placeholder')}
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
  const questionIn = (note: NoteEntry, index: number) => {
    switch (noteSubject(note)) {
      case 'principles':
        // K3: the principles the books cannot tell, and where leases are kept.
        return k3Principles.length > 0 || leasingHref ? (
          <>
            {k3Principles.map((evaluation) => k3Question(evaluation, notePlace(note, index)))}
            {leasingHref ? <K3LeasingSource href={leasingHref} className="sm:pl-[54px]" /> : null}
          </>
        ) : null
      case 'average_employees':
        return employeesQuestion
      case 'long_term_debt':
        return debtQuestion(true)
      case 'securities_pledged':
        return withK3Confirmation('securities_pledged', textQuestion('securities_pledged', securities, true), true)
      case 'contingent_liabilities':
        return withK3Confirmation('contingent_liabilities', textQuestion('contingent_liabilities', contingent, true), true)
      default: {
        // K3: a note the matrix prints carries its question.
        const k3Carried = k3Places.inNotes[index]
        return k3Carried ? k3Question(k3Carried, notePlace(note, index)) : null
      }
    }
  }

  /**
   * The notes' blocks with a stand-in for each note a save took away while
   * its K3 question was typed in under it: the note's block, title and
   * question where the note stood, until the step is left
   * (k3NoteQuestionPlaces), so the question keeps its field and the focus.
   */
  const withStandIns = (blocks: ReactNode[]): ReactNode[] => {
    const out = [...blocks]
    for (const { evaluation, ...place } of k3Places.standIns) {
      out.splice(
        Math.min(place.index, out.length),
        0,
        <div key={place.key} className="pt-4">
          <div className="flex items-baseline gap-2.5">
            <span className="w-11 shrink-0 text-xs font-medium text-muted-foreground">
              {t('note_number', { n: place.number })}
            </span>
            <span className="min-w-0 text-[13px] font-medium text-strong">{place.title}</span>
          </div>
          {/* Where the note's text stood: the question keeps its place in the block. */}
          {null}
          {k3Question(evaluation, place)}
        </div>,
      )
    }
    return out
  }

  const printed = new Set(report.noter.map(noteSubject))
  const k3AskedCodes = new Set(k3Asked.map((evaluation) => evaluation.code))
  // Questions this step has no control for: listed with where to answer them.
  const listed = issues.notes.questions.filter((issue) => !isNotesQuestionCode(issue.code) && !k3AskedCodes.has(issue.code))
  // A field shows only under its Ja (medelantal only in its note, a K3 text
  // only where its answer takes one), and only a field on screen holds the
  // step back: a hidden one is saved by the next Ja, or by the K3 question's
  // next save.
  const shown = [
    answerOf('securities_pledged') === true ? securities : null,
    answerOf('contingent_liabilities') === true ? contingent : null,
    answerOf('long_term_debt') === true ? debt : null,
    answerOf('parent_company') === true ? parent : null,
    printed.has('average_employees') ? employees : null,
  ]
  const k3Shown = k3Asked.filter((evaluation) => k3TextShown(evaluation, k3.answerOf(evaluation.id))).map((evaluation) => evaluation.id)
  const dirty = shown.some((field) => field?.dirty) || k3.dirtyIn(k3Shown)
  const failed = shown.some((field) => field?.failed) || k3.failedIn(k3Shown)
  const marked = Boolean(invalid.debt || invalid.org || invalid.employees)
  const questionCount = issues.notes.questions.length

  return (
    <div className="space-y-6">
      <FlowStepHead step="notes" lead={t('lead')} />
      {questionCount > 0 ? <p className={FIELD_NOTE}>{t('questions_left', { count: questionCount })}</p> : null}
      <FlowStepIssues
        issues={issues.notes.deviations}
        // K3: the asset register the fixed-asset note is made from, and the
        // question whose answer stops the document, to change a mistaken one.
        actionFor={(issue) => {
          const source = k3DeviationSource(issue.code)
          if (source) return { label: tK3(`source.${source.source}`), href: source.href }
          const asked = k3QuestionFor(k3Asked, issue.code)
          return asked
            ? { label: tK3('to_question'), onClick: () => scrollToAnchor(k3QuestionAnchor(asked.id)) }
            : undefined
        }}
      />

      <div className="border-t-hairline">
        {withStandIns(report.noter.map((note, index) => {
          const question = questionIn(note, index)
          const source = noteSource(note, answers)
          const own = editable ? ownNoteText(note, paragraphs) : null
          const key = own ? note.key : undefined
          const editing = key && editingNote?.key === key ? editingNote : null
          return (
            <div
              // A K2 year keeps the key it had before the K3 questions.
              key={k3Evaluations ? noteKeys[index] : `${note.number}-${note.title}`}
              className={cn('pt-4', !question && 'border-b-hairline pb-4')}
            >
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
        }))}
      </div>

      <FlowSection title={t('more')}>
        <p className={FIELD_NOTE}>{t('more_help')}</p>
        <div>
          {printed.has('long_term_debt') ? null : debtQuestion(false)}
          {printed.has('securities_pledged')
            ? null
            : withK3Confirmation('securities_pledged', textQuestion('securities_pledged', securities, false), false)}
          {printed.has('contingent_liabilities')
            ? null
            : withK3Confirmation('contingent_liabilities', textQuestion('contingent_liabilities', contingent, false), false)}
          {parentQuestion()}
          {/* K3: the principles, should note 1 be missing, and the questions of the notes not printed. */}
          {printed.has('principles') ? null : k3Principles.map((evaluation) => k3Question(evaluation, null))}
          {k3Places.apart.map((evaluation) => k3Question(evaluation, null))}
        </div>
      </FlowSection>

      <FlowStepQuestions step="notes" issues={listed} />

      <FlowFooter
        step="notes"
        disabled={saving || dirty || editingNote !== null}
        note={
          editingNote
            ? t('own_text.finish_first')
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
