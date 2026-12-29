import { describe, it, expect } from 'vitest'
import {
  applyNoteOverrides,
  editableNoteKeyForTitle,
  k2PrinciplesMissing,
  normalizeNoteOverrides,
} from '../note-overrides'
import type { NoteEntry } from '../types'

const notes: NoteEntry[] = [
  { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'Genererad princip.' },
  { number: 2, title: 'Medelantal anställda', body: 'Två.' },
  { number: 3, title: 'Väsentliga händelser efter balansdagen', body: 'Inga.' },
]

describe('normalizeNoteOverrides', () => {
  it('keeps known keys with text and drops blanks, unknown keys and non-strings', () => {
    expect(
      normalizeNoteOverrides({
        redovisningsprinciper: 'Egen.',
        vasentliga_handelser_efter_balansdagen: '  ',
        medelantal_anstallda: 'Tio.',
        other: 3,
      }),
    ).toEqual({ redovisningsprinciper: 'Egen.' })
  })

  it('returns an empty object for anything that is not an object', () => {
    expect(normalizeNoteOverrides(null)).toEqual({})
    expect(normalizeNoteOverrides('x')).toEqual({})
    expect(normalizeNoteOverrides(['x'])).toEqual({})
  })
})

describe('applyNoteOverrides', () => {
  it('replaces the body of an overridden note and keeps the generated text', () => {
    const result = applyNoteOverrides(notes, { redovisningsprinciper: 'Egen.' }, 'k3')
    expect(result[0]).toEqual({
      number: 1,
      title: 'Redovisnings- och värderingsprinciper',
      body: 'Egen.',
      key: 'redovisningsprinciper',
      generated_body: 'Genererad princip.',
    })
  })

  it('tags editable notes without an override and leaves computed notes alone', () => {
    const result = applyNoteOverrides(notes, {}, 'k3')
    expect(result[1]).toBe(notes[1])
    expect(result[2]).toEqual({ ...notes[2], key: 'vasentliga_handelser_efter_balansdagen' })
    expect(result[2].generated_body).toBeUndefined()
  })

  it('maps titles to keys, each framework to its own', () => {
    expect(editableNoteKeyForTitle('Medelantal anställda', 'k3')).toBeNull()
    expect(editableNoteKeyForTitle('Redovisnings- och värderingsprinciper', 'k3')).toBe('redovisningsprinciper')
    expect(editableNoteKeyForTitle('Redovisnings- och värderingsprinciper', 'k2')).toBe('redovisningsprinciper_k2')
    expect(editableNoteKeyForTitle('Väsentliga händelser efter balansdagen', 'k2')).toBeNull()
  })

  it('never prints a text written for the other framework', () => {
    const k2 = applyNoteOverrides(notes, { redovisningsprinciper: 'K3-text.' }, 'k2')
    expect(k2[0].body).toBe('Genererad princip.')
    expect(k2[2]).toBe(notes[2])
    const k3 = applyNoteOverrides(notes, { redovisningsprinciper_k2: 'K2-text.' }, 'k3')
    expect(k3[0].body).toBe('Genererad princip.')
  })
})

describe('k2PrinciplesMissing (K2 punkt 18.3 a)', () => {
  const own = (text: string) => applyNoteOverrides(notes, { redovisningsprinciper_k2: text }, 'k2')

  it('is about an own text only', () => {
    expect(k2PrinciplesMissing(applyNoteOverrides(notes, {}, 'k2'))).toBe(false)
  })

  it.each([
    ['both named', 'Upprättad enligt årsredovisningslagen och BFNAR 2016:10 (K2).', false],
    ['the law by its abbreviation', 'Vi följer ÅRL och BFNAR 2016:10.', false],
    ['no allmänna råd', 'Upprättad enligt årsredovisningslagen.', true],
    ['the K3 allmänna råd', 'Upprättad enligt årsredovisningslagen och BFNAR 2012:1 (K3).', true],
    ['no law', 'Vi följer BFNAR 2016:10.', true],
  ])('%s', (_name, text, missing) => {
    expect(k2PrinciplesMissing(own(text))).toBe(missing)
  })
})
