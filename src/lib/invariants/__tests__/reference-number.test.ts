/**
 * The number a document states, and what is written where there is none.
 */
import { describe, expect, it } from 'vitest'
import { statedReference } from '../reference-number'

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
