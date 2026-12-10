'use client'

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PreviousYearEquityMovements } from '@/lib/bokslut/arsredovisning/balance-file-equity'
import type { DisclosureAnswer, DisclosureAnswers } from '@/lib/bokslut/arsredovisning/disclosures'
import {
  statedEquityDraft,
  type StatedEquityDraft,
  type StatedEquityDraftRow,
} from '@/lib/bokslut/arsredovisning/disclosures/editor-model'
import type { EquityMovementKind } from '@/lib/bokslut/arsredovisning/equity-kinds'
import type { BalanceFileEquityPost } from '@/lib/bokslut/arsredovisning/equity-specification'
import {
  k3AnswerFieldsSave,
  k3AnswerOnScreen,
  k3PreviousEquityPatch,
  k3StatedRowsKey,
  type K3AnswerFields,
} from '@/lib/bokslut/arsredovisning/flow/k3-questions'
import {
  NO_TYPED_TEXTS,
  k3TextFailed,
  k3TextOnScreen,
  k3TextTyped,
  k3TextUnsaved,
  k3TextsAfterRead,
  k3TextsAfterSave,
  k3TextsSending,
  k3TextsToSend,
  type K3TypedTexts,
} from '@/lib/bokslut/arsredovisning/flow/k3-texts'
import { useNarrativeSave, usePickedAnswers, useSavedValue } from './notes-report-save'

type PickedField = 'applies' | 'choice' | 'confirmed'
type Picked = boolean | string | null

const NO_ANSWERS: DisclosureAnswers = {}

/**
 * The K3 answers a step asks (flow/k3-questions.ts), saved as they are
 * given through the narrative route, which the one-page view's K3 editor
 * saves the same answers with. A save sends what the step changed and
 * nothing else (k3AnswerFieldsSave): a Ja, Nej, choice or confirmation its
 * fields at once, with the text in its field when that is still to save;
 * a text a moment after the typing stops and when its field or the step is
 * left. The route applies them onto the stored answer, so a field another
 * view changed since stays. Each save is numbered, and its answer settles
 * only the texts it carried (flow/k3-texts.ts). A field not typed in shows
 * the stored text, as the last read of the report has it.
 */
export function useK3Answers(stored: DisclosureAnswers | undefined, delayMs = 1200) {
  const { save } = useNarrativeSave()
  const { picked, pick, undo } = usePickedAnswers<string, Picked>()
  const answers = stored ?? NO_ANSWERS
  const [typed, setTyped] = useState<K3TypedTexts>(NO_TYPED_TEXTS)

  // Each read of the report: a field with nothing left to send shows the
  // stored text from then on; one with text still to send keeps it (k3TextsAfterRead).
  const readKey = JSON.stringify(answers)
  const [read, setRead] = useState(readKey)
  if (read !== readKey) {
    setRead(readKey)
    setTyped((current) => k3TextsAfterRead(current, answers))
  }

  const pickedOf = (id: string): Partial<DisclosureAnswer> => {
    const out: Partial<DisclosureAnswer> = {}
    for (const field of ['applies', 'choice', 'confirmed'] as const) {
      const value = picked[`${id}:${field}`]
      if (value !== undefined) (out as Record<PickedField, Picked>)[field] = value
    }
    return out
  }

  /** The answer as the step shows it. */
  const answerOf = (id: string): DisclosureAnswer => k3AnswerOnScreen(answers[id], pickedOf(id), typed[id]?.text)

  // The texts as last rendered, for the timer, for leaving the step and for
  // the next save, and the number of the last save sent.
  const latest = useRef({ typed, sent: 0 })
  useLayoutEffect(() => {
    latest.current = { ...latest.current, typed }
  })

  /**
   * Send a save: these texts and these fields. The texts are on their way
   * with it at once, so nothing sends them twice, until it answers.
   */
  const send = (texts: Readonly<Record<string, string>>, fields: Readonly<Record<string, K3AnswerFields>>) => {
    const seq = latest.current.sent + 1
    latest.current = { typed: k3TextsSending(latest.current.typed, texts, seq), sent: seq }
    setTyped((current) => k3TextsSending(current, texts, seq))
    const changes: Record<string, K3AnswerFields> = { ...fields }
    for (const [id, text] of Object.entries(texts)) changes[id] = { ...changes[id], text }
    return save(k3AnswerFieldsSave(changes)).then((ok) => {
      setTyped((current) => k3TextsAfterSave(current, texts, seq, ok))
      return ok
    })
  }
  const sendRef = useRef(send)
  useLayoutEffect(() => {
    sendRef.current = send
  })

  /** Save what is typed and not stored, as leaving a field does. */
  const flush = useCallback(async () => {
    const texts = k3TextsToSend(latest.current.typed)
    if (Object.keys(texts).length > 0) await sendRef.current(texts, {})
  }, [])

  // A moment after the typing stops. A text whose save was refused waits
  // for a change or for its field to be left.
  const waiting = Object.keys(k3TextsToSend(typed)).some((id) => !k3TextFailed(typed, id))
  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => void flush(), delayMs)
    return () => clearTimeout(timer)
  }, [waiting, typed, delayMs, flush])

  // Leaving the step saves what was typed in its last moment.
  useEffect(() => () => void flush(), [flush])

  /** A Ja or Nej, a choice or a confirmation: shown at once and saved, with the text in its field if that is still to save. */
  const choose = (id: string, change: Partial<Pick<DisclosureAnswer, PickedField>>) => {
    const picks = (Object.entries(change) as [PickedField, Picked][]).map(
      ([field, value]) => [`${id}:${field}`, pick(`${id}:${field}`, value)] as const,
    )
    const pending = k3TextsToSend(latest.current.typed)[id]
    void send(pending === undefined ? {} : { [id]: pending }, { [id]: change }).then((ok) => {
      if (!ok) for (const [key, n] of picks) undo(key, n)
    })
  }

  return {
    answerOf,
    choose,
    /** The text in a question's field: as typed, else as stored. */
    textOf: (id: string): string => k3TextOnScreen(typed, answers, id),
    setText: (id: string, text: string) => setTyped((current) => k3TextTyped(current, answers, id, text)),
    flush,
    /**
     * A text in one of these fields is not stored yet. The step names the
     * fields it shows: a hidden one (under a Nej) waits for the next save,
     * as a K2 field under its Nej does.
     */
    dirtyIn: (ids: Iterable<string>) => [...ids].some((id) => k3TextUnsaved(typed, id)),
    /** The save of a text in one of these fields was refused; it stays as typed. */
    failedIn: (ids: Iterable<string>) => [...ids].some((id) => k3TextFailed(typed, id)),
  }
}

/**
 * The K3 equity answers of Förvaltningsberättelse: the kind of each equity
 * verifikat the ledger cannot classify (equity_movement_overrides, a
 * loss-cover transfer's täckning av förlust among them), and whether the
 * specification is a statement of its own (equity_statement_separate). Each
 * saves at once, shown until the report reads it.
 */
export function useK3EquityAnswers(
  overrides: Readonly<Record<string, EquityMovementKind>> | undefined,
  separate: boolean,
) {
  const { save } = useNarrativeSave()
  const { picked, pick, undo } = usePickedAnswers<string, EquityMovementKind | boolean | null>()

  const kindOf = (journalEntryId: string): EquityMovementKind | null => {
    const shown = picked[`kind:${journalEntryId}`]
    return shown !== undefined ? (shown as EquityMovementKind | null) : (overrides?.[journalEntryId] ?? null)
  }

  /** A verifikat's kind; null takes the choice away (as booked). */
  const classify = (journalEntryId: string, kind: EquityMovementKind | null) => {
    const n = pick(`kind:${journalEntryId}`, kind)
    void save({ equity_movement_overrides: { [journalEntryId]: kind } }).then((ok) => {
      if (!ok) undo(`kind:${journalEntryId}`, n)
    })
  }

  const shownSeparate = picked.separate
  const separateOnScreen = typeof shownSeparate === 'boolean' ? shownSeparate : separate
  const setSeparate = (value: boolean) => {
    const n = pick('separate', value)
    void save({ equity_statement_separate: value }).then((ok) => {
      if (!ok) undo('separate', n)
    })
  }

  return { kindOf, classify, separate: separateOnScreen, setSeparate }
}

/** The editor's rows per post, compared as what they say. */
function sameDraft(a: StatedEquityDraft, b: StatedEquityDraft): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

const NO_ROWS: StatedEquityDraft = {}

/**
 * The comparison year's stated changes in equity (balance-file-equity.ts),
 * for a year read from an SIE balance file: saved a moment after the typing
 * stops and when the step is left, once the rows of each post changed in
 * the step sum to what the file does not show of its change; until then
 * they stay as typed, not saved, and the step says so. A save names the
 * posts changed in the step since their last save from it and no other,
 * each as the step shows it (k3PreviousEquityPatch), so a post another
 * editor stated stays as stored. A post not edited in the step shows the
 * stored rows; one edited shows the rows as edited until the step is left.
 */
export function useStatedEquity(
  stored: PreviousYearEquityMovements | undefined,
  posts: readonly BalanceFileEquityPost[],
) {
  const { save } = useNarrativeSave()
  const storedDraft = useMemo(() => statedEquityDraft(stored ?? {}), [stored])
  // Each post edited in the step: every kind it has shown, and its rows as last stored from the step.
  const [shown, setShown] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map())
  const [sent, setSent] = useState<Readonly<Record<string, string>>>({})
  const rows = useSavedValue<StatedEquityDraft>(
    NO_ROWS,
    (edited) => {
      const { patch, blocked } = k3PreviousEquityPatch(edited, shown, sent, posts)
      // Rows that cannot be saved as they stand are not sent: the step says so.
      if (blocked.length > 0) return Promise.resolve(false)
      // Stored: each edited post's rows are stored from the step as they stand.
      const markSent = () => {
        setSent((current) => {
          const next = { ...current }
          for (const [post, draft] of Object.entries(edited)) next[post] = k3StatedRowsKey(draft)
          return next
        })
        return true
      }
      if (Object.keys(patch).length === 0) return Promise.resolve(markSent())
      return save({ previous_year_equity_movements: patch }).then((ok) => ok && markSent())
    },
    sameDraft,
  )
  const { value: edited, setValue } = rows
  const update = (post: string, change: (current: readonly StatedEquityDraftRow[]) => StatedEquityDraftRow[]) => {
    // A post edited the first time starts from the rows the step shows: the stored ones.
    const from = edited[post] ?? storedDraft[post] ?? []
    const next = change(from)
    setShown((current) => {
      const kinds = new Set(current.get(post))
      for (const row of [...from, ...next]) if (row.kind) kinds.add(row.kind)
      return new Map(current).set(post, kinds)
    })
    setValue((current) => ({ ...current, [post]: next }))
  }
  return {
    draft: { ...storedDraft, ...edited },
    /** Posts whose rows cannot be saved as they stand. */
    blocked: k3PreviousEquityPatch(edited, shown, sent, posts).blocked,
    setRow: (post: string, index: number, change: Partial<StatedEquityDraftRow>) =>
      update(post, (current) => current.map((row, i) => (i === index ? { ...row, ...change } : row))),
    addRow: (post: string) => update(post, (current) => [...current, { kind: '', amount: '' }]),
    removeRow: (post: string, index: number) => update(post, (current) => current.filter((_, i) => i !== index)),
    flush: rows.flush,
    dirty: rows.dirty,
    failed: rows.failed,
  }
}
