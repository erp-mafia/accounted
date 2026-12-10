import { describe, expect, it } from 'vitest'
import type { DisclosureAnswers } from '../../disclosures'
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
} from '../k3-texts'

const OWNERS = 'fb.agare'
const STRUCTURE = 'fb.agarstruktur'

const stored = (texts: Record<string, string>): DisclosureAnswers =>
  Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, { applies: true, text }]))

/** A save the step sends now as save `seq`: the texts it carries, and the fields once it is on its way. */
function sendNow(typed: K3TypedTexts, seq: number): { texts: Record<string, string>; seq: number; typed: K3TypedTexts } {
  const texts = k3TextsToSend(typed)
  return { texts, seq, typed: k3TextsSending(typed, texts, seq) }
}

describe('the K3 texts a step holds while they are typed', () => {
  it('sends only the fields typed in, and shows the stored text of the rest', () => {
    let answers = stored({})
    let typed = k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'A')
    const save = sendNow(typed, 1)
    expect(save.texts).toEqual({ [OWNERS]: 'A' })
    // On its way, it is not sent twice.
    expect(k3TextsToSend(save.typed)).toEqual({})
    // Its answer comes before a read: stored, nothing left to send, and still shown as typed.
    typed = k3TextsAfterSave(save.typed, save.texts, 1, true)
    expect(k3TextOnScreen(typed, answers, OWNERS)).toBe('A')
    expect(k3TextUnsaved(typed, OWNERS)).toBe(false)
    expect(k3TextsToSend(typed)).toEqual({})
    // The next read lets it go, also when it holds "B", stored in the one-page view since.
    answers = stored({ [OWNERS]: 'B' })
    typed = k3TextsAfterRead(typed, answers)
    expect(typed).toEqual(NO_TYPED_TEXTS)
    expect(k3TextOnScreen(typed, answers, OWNERS)).toBe('B')
    // "C" typed for the ownership structure sends that field alone: "A" is not sent over "B".
    typed = k3TextTyped(typed, answers, STRUCTURE, 'C')
    expect(k3TextsToSend(typed)).toEqual({ [STRUCTURE]: 'C' })
  })

  it('settles each save by its own answer: "A", "B" and "A" again, the last refused, leaves "A" on screen, not saved', () => {
    let answers = stored({ [OWNERS]: 'Förut.' })
    let typed = k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'A')
    const first = sendNow(typed, 1)
    const second = sendNow(k3TextTyped(first.typed, answers, OWNERS, 'B'), 2)
    expect(second.texts).toEqual({ [OWNERS]: 'B' })
    const third = sendNow(k3TextTyped(second.typed, answers, OWNERS, 'A'), 3)
    expect(third.texts).toEqual({ [OWNERS]: 'A' })
    typed = third.typed
    // The first save is read back and answers: the third is still on its way.
    answers = stored({ [OWNERS]: 'A' })
    typed = k3TextsAfterSave(k3TextsAfterRead(typed, answers), first.texts, 1, true)
    expect(typed[OWNERS].sending).toEqual({ seq: 3, text: 'A' })
    // The second is read back, "B" stored, and answers: the field keeps "A", on its way.
    answers = stored({ [OWNERS]: 'B' })
    typed = k3TextsAfterSave(k3TextsAfterRead(typed, answers), second.texts, 2, true)
    expect(k3TextOnScreen(typed, answers, OWNERS)).toBe('A')
    expect(k3TextUnsaved(typed, OWNERS)).toBe(true)
    // The third is refused: "A" stays, not saved, also through a read, and is sent again when the field is left.
    typed = k3TextsAfterRead(k3TextsAfterSave(typed, third.texts, 3, false), answers)
    expect(k3TextOnScreen(typed, answers, OWNERS)).toBe('A')
    expect(k3TextFailed(typed, OWNERS)).toBe(true)
    expect(k3TextsToSend(typed)).toEqual({ [OWNERS]: 'A' })
  })

  it('marks no text refused by a save older than the one carrying it', () => {
    const answers = stored({})
    const first = sendNow(k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'A'), 1)
    const second = sendNow(k3TextTyped(first.typed, answers, OWNERS, 'B'), 2)
    const typed = k3TextsAfterSave(second.typed, first.texts, 1, false)
    expect(k3TextFailed(typed, OWNERS)).toBe(false)
    expect(typed[OWNERS].sending).toEqual({ seq: 2, text: 'B' })
    expect(k3TextsToSend(typed)).toEqual({})
  })

  it('lets go of a field typed back to the stored text before its save: a text stored elsewhere since shows, and nothing is sent', () => {
    let answers = stored({ [OWNERS]: 'A' })
    let typed = k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'Ax')
    expect(k3TextsToSend(typed)).toEqual({ [OWNERS]: 'Ax' })
    typed = k3TextTyped(typed, answers, OWNERS, 'A')
    // Nothing to save: leaving the field or the step sends nothing.
    expect(typed).toEqual(NO_TYPED_TEXTS)
    expect(k3TextsToSend(typed)).toEqual({})
    // "B" stored in the one-page view: the next read shows it, and nothing is sent over it.
    answers = stored({ [OWNERS]: 'B' })
    typed = k3TextsAfterRead(typed, answers)
    expect(k3TextOnScreen(typed, answers, OWNERS)).toBe('B')
    expect(k3TextsToSend(typed)).toEqual({})
  })

  it('sends a text typed back while the save of another is on its way after that save', () => {
    const answers = stored({ [OWNERS]: 'A' })
    const save = sendNow(k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'Ax'), 1)
    let typed = k3TextTyped(save.typed, answers, OWNERS, 'A')
    expect(k3TextsToSend(typed)).toEqual({ [OWNERS]: 'A' })
    // A read lands while the save is on its way: the field keeps what it holds.
    typed = k3TextsAfterRead(typed, answers)
    expect(k3TextOnScreen(typed, answers, OWNERS)).toBe('A')
    // "Ax" is stored: "A" is still to send.
    typed = k3TextsAfterSave(typed, save.texts, 1, true)
    expect(k3TextUnsaved(typed, OWNERS)).toBe(true)
    expect(k3TextsToSend(typed)).toEqual({ [OWNERS]: 'A' })
  })

  it('keeps a text still to save through a read, and sends it: it is the newest edit', () => {
    let answers = stored({ [OWNERS]: 'A' })
    let typed = k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'C')
    answers = stored({ [OWNERS]: 'B' })
    typed = k3TextsAfterRead(typed, answers)
    expect(k3TextOnScreen(typed, answers, OWNERS)).toBe('C')
    expect(k3TextUnsaved(typed, OWNERS)).toBe(true)
    expect(k3TextsToSend(typed)).toEqual({ [OWNERS]: 'C' })
    // A read that holds what is typed lets it go: nothing is left to save.
    expect(k3TextsAfterRead(typed, stored({ [OWNERS]: 'C' }))).toEqual(NO_TYPED_TEXTS)
  })

  it('sends no text that differs from the stored one only by blank space around it', () => {
    let answers = stored({ [OWNERS]: 'A' })
    let typed = k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'A ')
    expect(k3TextsToSend(typed)).toEqual({})
    expect(k3TextUnsaved(typed, OWNERS)).toBe(false)
    // A read of the same text leaves the space as typed: the typing goes on.
    expect(k3TextsAfterRead(typed, answers)).toBe(typed)
    // A read of another text shows it.
    answers = stored({ [OWNERS]: 'B' })
    typed = k3TextsAfterRead(typed, answers)
    expect(k3TextOnScreen(typed, answers, OWNERS)).toBe('B')
    expect(k3TextsToSend(typed)).toEqual({})
  })

  it('takes a text a Nej carried as saved, and keeps what was typed after it and in other fields', () => {
    const answers = stored({})
    let typed = k3TextTyped(k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'Text.'), answers, STRUCTURE, 'Annan.')
    // The texts' save is refused: both stay as typed, marked.
    const refused = sendNow(typed, 1)
    typed = k3TextsAfterSave(refused.typed, refused.texts, 1, false)
    expect(k3TextFailed(typed, OWNERS)).toBe(true)
    expect(k3TextFailed(typed, STRUCTURE)).toBe(true)
    // A Nej for the owners carries the text in its field: stored, the text is saved.
    const carried = { [OWNERS]: 'Text.' }
    typed = k3TextsAfterSave(k3TextsSending(typed, carried, 2), carried, 2, true)
    expect(k3TextUnsaved(typed, OWNERS)).toBe(false)
    expect(k3TextFailed(typed, OWNERS)).toBe(false)
    expect(k3TextFailed(typed, STRUCTURE)).toBe(true)
    // Typed on while the Nej's save was on its way: that text still waits.
    let later = k3TextsSending(k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'Text.'), carried, 1)
    later = k3TextTyped(later, answers, OWNERS, 'Text. Mer.')
    later = k3TextsAfterSave(later, carried, 1, true)
    expect(k3TextUnsaved(later, OWNERS)).toBe(true)
    expect(k3TextsToSend(later)).toEqual({ [OWNERS]: 'Text. Mer.' })
  })

  it('tries a refused text again once it changes', () => {
    const answers = stored({})
    const refused = sendNow(k3TextTyped(NO_TYPED_TEXTS, answers, OWNERS, 'Text.'), 1)
    let typed = k3TextsAfterSave(refused.typed, refused.texts, 1, false)
    expect(k3TextFailed(typed, OWNERS)).toBe(true)
    typed = k3TextTyped(typed, answers, OWNERS, 'Text, rättad.')
    expect(k3TextFailed(typed, OWNERS)).toBe(false)
    expect(k3TextsToSend(typed)).toEqual({ [OWNERS]: 'Text, rättad.' })
  })
})
