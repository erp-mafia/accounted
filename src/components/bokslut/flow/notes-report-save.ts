'use client'

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import { noteTextPatch, storedNoteOverrides, type NarrativePatch } from '@/lib/bokslut/arsredovisning/flow/notes-questions'
import { editNeedsSave } from '@/lib/bokslut/arsredovisning/flow/saved-value'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useAnnualReportFlow } from './flow-context'

// Saves run one after the other, each followed by its read of the report, so
// the last read always shows the last save (two at once could land out of order).
let queue: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.catch(() => undefined) // the caller awaits run and gets its error; the queue only waits for it to settle
  return run
}

// The saves not read back yet, from either step: a step left and opened again
// while its save runs still waits for that save.
let pendingSaves = 0
const pendingListeners = new Set<() => void>()

function changePending(delta: number) {
  pendingSaves += delta
  for (const listener of pendingListeners) listener()
}

function subscribePending(listener: () => void) {
  pendingListeners.add(listener)
  return () => {
    pendingListeners.delete(listener)
  }
}

const pendingNow = () => pendingSaves
const noneOnServer = () => 0

const narrativeUrl = (periodId: string) => `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/narrative`

/** A refused or unreadable read before a save: the save is not made, and the toast says why when the answer does. */
class ReadRefused extends Error {
  constructor(readonly description: string | undefined) {
    super('narrative read refused')
  }
}

/**
 * Save the Noter and Förvaltningsberättelse steps' answers and texts the way
 * the one-page årsredovisning does: a partial POST to the narrative route,
 * which writes only the fields sent. The report is read again after each
 * save, and `saving` holds until that read is in, so the step's approve
 * button only works on what the page shows.
 */
export function useNarrativeSave() {
  const t = useTranslations('annualReportFlow.notes')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { periodId, reload } = useAnnualReportFlow()
  const pending = useSyncExternalStore(subscribePending, pendingNow, noneOnServer)

  const run = useCallback(
    (build: () => Promise<NarrativePatch>): Promise<boolean> => {
      changePending(1)
      const failed = (description: string | undefined) => {
        toast({ title: t('save_failed'), description, variant: 'destructive' })
        return false
      }
      return enqueue(async () => {
        try {
          const response = await fetch(narrativeUrl(periodId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(await build()),
          })
          if (!response.ok) {
            const body: unknown = await response.json().catch(() => null)
            return failed(body ? getErrorMessage(body, { locale, statusCode: response.status }) : undefined)
          }
          await reload()
          return true
        } catch (err) {
          if (err instanceof ReadRefused) return failed(err.description)
          return failed(err instanceof Error ? getErrorMessage(err, { locale }) : undefined)
        }
      }).finally(() => changePending(-1))
    },
    [periodId, reload, locale, t, toast],
  )

  const save = useCallback((patch: NarrativePatch) => run(async () => patch), [run])

  /**
   * One note's own text (K3); null goes back to the generated text. The route
   * replaces the whole map of own texts, so the others are read as stored, in
   * the queue after every earlier save, and sent back unchanged.
   */
  const saveNoteText = useCallback(
    (key: string, text: string | null) =>
      run(async () => {
        const response = await fetch(narrativeUrl(periodId))
        const body: unknown = await response.json().catch(() => null)
        if (!response.ok) {
          throw new ReadRefused(body ? getErrorMessage(body, { locale, statusCode: response.status }) : undefined)
        }
        // An answer that cannot be read stops the save: sent as no stored
        // texts, it would remove every other note's own text.
        const stored = storedNoteOverrides(body)
        if (!stored) throw new ReadRefused(undefined)
        return noteTextPatch(stored, key, text)
      }),
    [run, periodId, locale],
  )

  return { save, saveNoteText, saving: pending > 0 }
}

/**
 * A value that saves itself: saved a moment after the typing stops, when the
 * field is left and when the step is left. `dirty` holds while what is on
 * screen is not saved yet. A value whose save failed (a rejected amount, a
 * refused request) is not tried again until it changes or the field is left,
 * and `failed` says so. `same` says when two values save as the same (a save
 * that trims makes "a " and "a" one value).
 */
export function useSavedValue<T>(
  saved: T,
  commit: (value: T) => Promise<boolean>,
  same: (a: T, b: T) => boolean = Object.is,
  delayMs = 1200,
) {
  const [value, setValue] = useState(saved)
  const [committed, setCommitted] = useState(saved)
  const [rejected, setRejected] = useState<{ value: T } | null>(null)
  const dirty = !same(value, committed)
  const failed = dirty && rejected !== null && same(value, rejected.value)

  // A step opened while a save of it is still being read back (left and
  // opened again at once) shows the value from before that save: it takes
  // the value the read brings, unless something was typed meanwhile.
  const pending = useSyncExternalStore(subscribePending, pendingNow, noneOnServer)
  const [catchingUp, setCatchingUp] = useState(() => pendingSaves > 0)
  const [seen, setSeen] = useState(saved)
  if (catchingUp && pending === 0) setCatchingUp(false)
  if (catchingUp && !same(saved, seen)) {
    setSeen(saved)
    if (!dirty) {
      setValue(saved)
      setCommitted(saved)
    }
  }

  // The latest commit and values, for the timer and for leaving the step: a
  // commit made on an older render would read that render's answers.
  const commitRef = useRef(commit)
  const sameRef = useRef(same)
  const latest = useRef({ value, committed, saved })
  useEffect(() => {
    commitRef.current = commit
    sameRef.current = same
    latest.current = { value, committed, saved }
  })
  // The value a save is running for: the timer after a blur, or a render
  // while the save and its read run, does not send it again. An edit back to
  // the value from before that save is sent after it (editNeedsSave).
  const sending = useRef<{ value: T } | null>(null)

  const flush = useCallback(async () => {
    if (!editNeedsSave(value, committed, sending.current, same)) return
    const token = { value }
    sending.current = token
    try {
      if (await commitRef.current(value)) {
        setCommitted(value)
        setRejected(null)
      } else {
        setRejected({ value })
      }
    } finally {
      if (sending.current === token) sending.current = null
    }
  }, [value, committed, same])

  useEffect(() => {
    if (!dirty || failed) return
    const timer = setTimeout(() => void flush(), delayMs)
    return () => clearTimeout(timer)
  }, [dirty, failed, delayMs, flush])

  // Leaving the step saves what was typed in its last moment. The cleanup
  // reads the values as they are when the step is left, not as they were
  // when it opened, so it holds the refs themselves.
  useEffect(() => {
    const at = { latest, sending, commitRef, sameRef }
    return () => {
      const { value: last, committed: stored } = at.latest.current
      if (!editNeedsSave(last, stored, at.sending.current, at.sameRef.current)) return
      void at.commitRef.current(last)
    }
  }, [])

  /** Hold a value saved some other way (a Ja sends what its field holds). */
  const reset = useCallback((next: T) => {
    setValue(next)
    setCommitted(next)
    setRejected(null)
  }, [])

  /**
   * That other save was refused. Unless the field changed since `sent`, what
   * is stored now counts as saved again, so a value that differs shows as not
   * saved and waits for a change or for the field to be left.
   */
  const refuse = useCallback((sent: T) => {
    const { value: now, saved: stored } = latest.current
    if (sending.current || !sameRef.current(now, sent)) return
    setCommitted(stored)
    setRejected({ value: now })
  }, [])

  return { value, setValue, flush, reset, refuse, dirty, failed }
}

/**
 * Answers picked on screen, shown until the report reads them. A pick whose
 * save was refused shows the stored answer again, unless a later pick of the
 * same question came meanwhile: saves run in order, so the later one decides.
 */
export function usePickedAnswers<K extends string, V>() {
  const [picked, setPicked] = useState<Partial<Record<K, V>>>({})
  const picks = useRef<Partial<Record<K, number>>>({})

  /** Show this answer; the number says which pick it was. */
  const pick = useCallback((key: K, value: V) => {
    const n = (picks.current[key] ?? 0) + 1
    picks.current[key] = n
    setPicked((current) => ({ ...current, [key]: value }))
    return n
  }, [])

  /** A refused pick: true when it was still the last one, and the stored answer shows again. */
  const undo = useCallback((key: K, n: number) => {
    if (picks.current[key] !== n) return false
    setPicked((current) => {
      const next = { ...current }
      delete next[key]
      return next
    })
    return true
  }, [])

  return { picked, pick, undo }
}

/** Text a save trims: what differs only around it saves the same. */
export function sameTrimmed(a: string, b: string): boolean {
  return a.trim() === b.trim()
}

/** A text field that saves itself (useSavedValue). */
export function useSavedField(
  saved: string,
  commit: (value: string) => Promise<boolean>,
  same: (a: string, b: string) => boolean = Object.is,
  delayMs = 1200,
) {
  return useSavedValue(saved, commit, same, delayMs)
}

export type SavedField = ReturnType<typeof useSavedField>
