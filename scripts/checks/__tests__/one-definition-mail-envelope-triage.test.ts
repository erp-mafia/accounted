/**
 * The mail-envelope-triage guard catches the hunt's newsletter filter or the
 * reader's document vocabulary written again, and leaves the calls to the
 * one definition and the unrelated invoice words elsewhere alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/mail-envelope-triage.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('mail-envelope-triage', () => {
  it.each([
    'const SKIP = /\\b(nyhetsbrev|newsletter|unsubscribe)\\b/i',
    "const words = ['orderbekräftelse', 'bokningsbekräftelse', 'kvitto']",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const chosen = fresh.filter((m) => isBusinessDocumentMail(m.envelope, address))',
    'return summaries.filter((c) => looksLikeReceipt(c.subject, c.from))',
    'const INVOICE_DESCRIPTOR = /bankgiro|plusgiro|\\bbg\\b|\\bpg\\b|\\bocr\\b|faktura|invoice/i',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
