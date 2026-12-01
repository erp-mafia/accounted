import { describe, expect, it } from 'vitest'
import { readUnderlagWindowMessage, showMessage, underlagWindowHref } from '../pop-out'

const ID = '0b6f0c6e-3f0a-4c35-9f7e-2a1d5e8c9b10'

describe('underlagWindowHref', () => {
  it('opens the window on the document', () => {
    expect(underlagWindowHref(ID)).toBe(`/underlag/${ID}`)
  })
})

describe('readUnderlagWindowMessage', () => {
  it('reads what showMessage sends', () => {
    expect(readUnderlagWindowMessage(showMessage(ID))).toEqual({ type: 'show', documentId: ID })
  })

  it('ignores anything else on the channel', () => {
    expect(readUnderlagWindowMessage(null)).toBeNull()
    expect(readUnderlagWindowMessage('show')).toBeNull()
    expect(readUnderlagWindowMessage({ type: 'hide', documentId: ID })).toBeNull()
    expect(readUnderlagWindowMessage({ type: 'show' })).toBeNull()
  })

  it('refuses an id that is not a document id', () => {
    expect(readUnderlagWindowMessage({ type: 'show', documentId: '../../api/secret' })).toBeNull()
  })
})
