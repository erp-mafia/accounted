import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { followNote, withDescriptionNote } from '../description-note'

const NOTE = 'Representation: Erik Exempel · Syfte: avtal'
const given = { text: NOTE, edited: false }

/** The text after the receipt is taken off the booking, and after it is attached again. */
function offAndOn(text: string): [string, string] {
  const off = followNote(text, given, null)
  return [off.description, followNote(off.description, off.given, NOTE).description]
}

describe('withDescriptionNote', () => {
  it('puts the note after the text, and is either one alone', () => {
    expect(withDescriptionNote('Restaurang Exempel', NOTE)).toBe(`Restaurang Exempel · ${NOTE}`)
    expect(withDescriptionNote('Restaurang Exempel', null)).toBe('Restaurang Exempel')
    expect(withDescriptionNote('', NOTE)).toBe(NOTE)
  })
})

describe('followNote', () => {
  it('takes the note out with its receipt and puts it back with it', () => {
    const text = `Restaurang Exempel · ${NOTE}`
    expect(offAndOn(text)).toEqual(['Restaurang Exempel', text])
    expect(offAndOn(NOTE)).toEqual(['', NOTE])
  })

  it('keeps what the person wrote before the note and after it', () => {
    expect(offAndOn(`Lunch på stan · ${NOTE}`)[0]).toBe('Lunch på stan')
    expect(offAndOn(`Restaurang Exempel · ${NOTE} · projekt 12`)[0]).toBe('Restaurang Exempel · projekt 12')
    expect(offAndOn(`${NOTE} · projekt 12`)[0]).toBe('projekt 12')
  })

  it('leaves a note the person changed or removed as it is, also when the receipt comes back', () => {
    for (const text of [
      `Restaurang Exempel · ${NOTE} och Anna`,
      'Restaurang Exempel · Representation: Erik Exempel och Anna · Syfte: avtal',
      'Restaurang Exempel',
    ]) {
      expect(offAndOn(text)).toEqual([text, text])
    }
  })

  it('adds a note that arrives after the form opened', () => {
    expect(followNote('Restaurang Exempel', { text: null, edited: false }, NOTE).description).toBe(`Restaurang Exempel · ${NOTE}`)
  })
})

// The repo does not re-render components in tests, so the wiring is pinned.
it('is what the form does when its note changes, without counting it as typed', () => {
  const form = fs.readFileSync(path.resolve(__dirname, '../JournalEntryForm.tsx'), 'utf8')
  const start = form.indexOf('if (descriptionNote !== givenNote.text) {')
  expect(start).toBeGreaterThan(-1)
  const block = form.slice(start, form.indexOf('\n  }\n', start))
  expect(block).toContain('followNote(description, givenNote, descriptionNote)')
  expect(block).toContain('setGivenNote(next.given)')
  expect(block).toContain('setDescription(next.description)')
  expect(block).toContain('if (!contentTyped) setOpenedWith(')
})
