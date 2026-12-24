import { describe, expect, it } from 'vitest'
import { storableJson, storableText } from '../storable-text'

describe('storableText', () => {
  it('drops the characters that are never content and keeps the text, tabs and line breaks', () => {
    expect(storableText('Hyra\u0000 19\u00a0300 kr\r\n\tper månad\u0007')).toBe('Hyra 19\u00a0300 kr\r\n\tper månad')
    expect(storableText('A\u0000B\u0001C\u001FD\u007FE\u000BF\u000CG')).toBe('ABCDEFG')
    expect(storableText('Rad 1\r\n\tÅlund & Søn')).toBe('Rad 1\r\n\tÅlund & Søn')
  })

  it('puts the replacement character for half a surrogate pair and leaves a whole pair alone', () => {
    expect(storableText('a\uD83Db')).toBe('a\uFFFDb')
    expect(storableText('\uDE00 och \uD83D')).toBe('\uFFFD och \uFFFD')
    expect(storableText('ok \uD83D\uDE00')).toBe('ok \uD83D\uDE00')
  })

  it('leaves nothing the database refuses, whatever character comes in, and leaves its own answer as it is', () => {
    for (let code = 0; code <= 0xffff; code += 1) {
      const once = storableText(`a${String.fromCharCode(code)}b`)
      expect(once.includes(String.fromCharCode(0)) || !once.isWellFormed()).toBe(false)
      expect(storableText(once)).toBe(once)
    }
  })
})

describe('storableJson', () => {
  it('cleans every string at any depth, keys included, and keeps the rest', () => {
    expect(
      storableJson({ subject: 'Kvitto\u0000', lines: [{ 'no\u0000te': 'a\uD83D', amount: 12.5 }], paid: true, due: null }),
    ).toEqual({ subject: 'Kvitto', lines: [{ note: 'a\uFFFD', amount: 12.5 }], paid: true, due: null })
    expect(storableJson(undefined)).toBeUndefined()
  })

  it('does not change what it is given', () => {
    const input = { rows: ['a\u0000'] }
    storableJson(input)
    expect(input).toEqual({ rows: ['a\u0000'] })
  })

  it('keeps a key named __proto__ as a key', () => {
    const cleaned = storableJson(JSON.parse('{"__proto__":{"a":"b"}}'))
    expect(JSON.stringify(cleaned)).toBe('{"__proto__":{"a":"b"}}')
  })
})
