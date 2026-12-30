/**
 * The number a document states, and what is written where there is none.
 */
import { describe, expect, it } from 'vitest'
import { descriptionMentionsReference, referencePattern, statedReference } from '../reference-number'

describe('referencePattern', () => {
  it('finds what the comparison finds, typed in groups or not, and escapes what is no letter or digit', () => {
    expect(referencePattern('F-12')).toBe('(?<!\\d)F\\s*\\-\\s*1\\s*2(?!\\d)')
    for (const text of ['Faktura 1234 5678', 'Faktura 12345678', 'Faktura 912345678', 'Faktura 1234 56789']) {
      expect(new RegExp(referencePattern('12345678') as string, 'i').test(text)).toBe(descriptionMentionsReference(text, '12345678'))
    }
  })

  it('is null for a reference too short to look for', () => {
    expect(referencePattern('7')).toBeNull()
    expect(referencePattern(' ')).toBeNull()
  })
})

describe('statedReference', () => {
  it.each(['PO-1042', '4500123', 'N-1', '0-1', 'NA-12', 'Nana', 'A', '10'])('keeps %s', (number) => {
    expect(statedReference(` ${number} `)).toBe(number)
  })

  it.each(['NA', 'n/a', 'N.A.', 'N A', '0', '000', '-', ' - ', '---', '.', 'None', 'null', '', '  '])('takes "%s" as none', (none) => {
    expect(statedReference(none)).toBeNull()
  })

  it('takes what is no text as none', () => {
    for (const none of [null, undefined, 4711, { id: 1 }]) expect(statedReference(none)).toBeNull()
  })
})
