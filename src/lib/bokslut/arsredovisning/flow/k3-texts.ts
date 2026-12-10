/**
 * The texts of the K3 answers as a step of the nine holds them while they
 * are typed (useK3Answers in the flow's k3-answers.ts). A field nobody typed
 * in shows the stored text and follows every read of the report. A field
 * typed in shows what is typed, and knows what the store holds for it: the
 * text read when the typing began, then each read and each stored save. It
 * is sent only while it differs from that, and a read that finds it with
 * nothing left to send lets it go, so it shows the stored text again, also
 * one changed elsewhere since. Each save is numbered, and its answer settles
 * that save only: an answer that comes late never settles a save sent
 * after it.
 */
import type { DisclosureAnswers } from '../disclosures'

/** One field typed in. */
export interface K3TypedText {
  /** What the field holds. */
  text: string
  /** What the store holds for the field, as far as the field knows. */
  stored: string
  /** The newest save that carries the field's text and has not answered: its number and the text. */
  sending: { seq: number; text: string } | null
  /** The text of the field's newest save, refused: not sent again until the field changes or is left. */
  refused: string | null
}

/** The fields typed in, by answer id. */
export type K3TypedTexts = Readonly<Record<string, K3TypedText>>

export const NO_TYPED_TEXTS: K3TypedTexts = {}

type StoredAnswers = DisclosureAnswers | undefined

const storedText = (stored: StoredAnswers, id: string): string => stored?.[id]?.text ?? ''

/** Nothing is left to send: no save of the field on its way, and it holds what the store holds, to the character. */
const settled = (entry: K3TypedText): boolean => entry.sending === null && entry.text === entry.stored

/** What an answer's field shows: the text typed, else the one stored. */
export function k3TextOnScreen(typed: K3TypedTexts, stored: StoredAnswers, id: string): string {
  return typed[id]?.text ?? storedText(stored, id)
}

/**
 * The fields once this one is typed in. A field typed back to the text the
 * report shows, with nothing left to send, is let go: it has nothing to
 * save, and shows what the next read holds.
 */
export function k3TextTyped(typed: K3TypedTexts, stored: StoredAnswers, id: string, text: string): K3TypedTexts {
  const read = storedText(stored, id)
  const entry: K3TypedText = { ...(typed[id] ?? { stored: read, sending: null, refused: null }), text }
  const next: Record<string, K3TypedText> = { ...typed }
  if (settled(entry) && text === read) delete next[id]
  else next[id] = entry
  return next
}

/** Whether a field holds a text the store does not. Compared trimmed: blank space around a text says nothing. */
export function k3TextUnsaved(typed: K3TypedTexts, id: string): boolean {
  const entry = typed[id]
  return entry !== undefined && entry.text.trim() !== entry.stored.trim()
}

/** Whether a field's text is not stored because its save was refused: it waits for a change or for the field to be left. */
export function k3TextFailed(typed: K3TypedTexts, id: string): boolean {
  const entry = typed[id]
  return entry !== undefined && entry.sending === null && entry.refused === entry.text && k3TextUnsaved(typed, id)
}

/**
 * The texts a save sends now: each field whose text neither the store nor
 * a save on its way holds. A text changed back while a save of another is
 * on its way differs from what that save carries, so it is sent after it.
 */
export function k3TextsToSend(typed: K3TypedTexts): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [id, entry] of Object.entries(typed)) {
    const ahead = entry.sending ? entry.sending.text : entry.stored
    if (entry.text.trim() !== ahead.trim()) out[id] = entry.text
  }
  return out
}

/** The fields once save `seq` is sent carrying these texts: each is on its way with it. */
export function k3TextsSending(typed: K3TypedTexts, sent: Readonly<Record<string, string>>, seq: number): K3TypedTexts {
  let next: Record<string, K3TypedText> | null = null
  for (const [id, text] of Object.entries(sent)) {
    const entry = typed[id]
    if (!entry) continue
    next ??= { ...typed }
    next[id] = { ...entry, sending: { seq, text } }
  }
  return next ?? typed
}

/**
 * The fields once save `seq`, which carried these texts, answered: a text's
 * own save or a Ja, Nej, choice or confirmation that took it along. Stored,
 * each text is what the store holds now. Refused, a text is marked so only
 * when that save was its field's newest: a newer one carries a newer text.
 * Either way the save takes off its own mark, never a newer save's.
 */
export function k3TextsAfterSave(
  typed: K3TypedTexts,
  sent: Readonly<Record<string, string>>,
  seq: number,
  stored: boolean,
): K3TypedTexts {
  let next: Record<string, K3TypedText> | null = null
  for (const [id, text] of Object.entries(sent)) {
    const entry = typed[id]
    if (!entry) continue
    next ??= { ...typed }
    const own = entry.sending?.seq === seq
    next[id] = {
      ...entry,
      stored: stored ? text : entry.stored,
      sending: own ? null : entry.sending,
      refused: stored ? null : own ? text : entry.refused,
    }
  }
  return next ?? typed
}

/**
 * The fields once the report is read again. A field with nothing left to
 * send is let go and shows the stored text from now on: one that holds
 * what it knew the store held or what this read holds, and one that differs
 * from what it knew only by blank space around the text when the read
 * holds another text. Every other field keeps its text, a text still to
 * send and one a save on its way carries alike, and knows what the store
 * holds now.
 */
export function k3TextsAfterRead(typed: K3TypedTexts, stored: StoredAnswers): K3TypedTexts {
  let next: Record<string, K3TypedText> | null = null
  for (const [id, entry] of Object.entries(typed)) {
    const read = { ...entry, stored: storedText(stored, id) }
    const changed = read.stored !== entry.stored
    const quiet = entry.sending === null && entry.text.trim() === entry.stored.trim()
    if (settled(entry) || settled(read) || (quiet && changed)) {
      next ??= { ...typed }
      delete next[id]
    } else if (changed) {
      next ??= { ...typed }
      next[id] = read
    }
  }
  return next ?? typed
}
