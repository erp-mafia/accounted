import { describe, expect, it } from 'vitest'
import { splitPersonName } from '../person-name'

describe('splitPersonName', () => {
  it('takes the last word as the surname of a name written given name first', () => {
    expect(splitPersonName('Karl Erik Lindqvist')).toEqual({ first: 'Karl Erik', last: 'Lindqvist' })
    expect(splitPersonName('  Karl   Lindqvist ')).toEqual({ first: 'Karl', last: 'Lindqvist' })
  })

  it('reads the company register order, surname and a comma first', () => {
    expect(splitPersonName('Lindqvist, Karl Erik')).toEqual({ first: 'Karl Erik', last: 'Lindqvist' })
    expect(splitPersonName('Lindqvist,Karl')).toEqual({ first: 'Karl', last: 'Lindqvist' })
  })

  it('keeps a surname of two words whole when the comma says where it ends', () => {
    expect(splitPersonName('Berg Holm, Nils Olof')).toEqual({ first: 'Nils Olof', last: 'Berg Holm' })
  })

  it('answers no surname for a single word, and nothing for an empty name', () => {
    expect(splitPersonName('Lindqvist')).toEqual({ first: 'Lindqvist', last: '' })
    expect(splitPersonName('Lindqvist,')).toEqual({ first: 'Lindqvist', last: '' })
    expect(splitPersonName(' ')).toEqual({ first: '', last: '' })
  })
})
