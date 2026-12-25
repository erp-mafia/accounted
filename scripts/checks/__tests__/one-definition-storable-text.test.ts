/**
 * The storable-text guard catches a copy of the rule, the whole one and the
 * one that knows only U+0000, and leaves the other uses of that character.
 */
import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/storable-text.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('storable-text', () => {
  it.each([
    String.raw`const cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')`,
    String.raw`const NUL_RE = /\x00/g `,
    String.raw`text.replace(/\0/g, '')`,
    String.raw`text.replaceAll('\0', '')`,
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const cleaned = storableText(raw)',
    String.raw`const key = [companyId, date].join('\0')`,
    String.raw`const [company, date] = key.split('\0')`,
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
