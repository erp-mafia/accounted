/**
 * The statement-note-references guard catches a note reference written by
 * hand (a link to a note heading, a hand-built reference map, medelantal
 * placed at a line), and leaves the note headings and the readers of the
 * one map as they are typed.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/statement-note-references.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('statement-note-references', () => {
  it.each([
    "const cell = el('a', { href: `#not-${note.number}` }, String(note.number))",
    'const noteReferences = { Personalkostnader: [medelantal] }',
    "if (note.title === 'Medelantal anställda') refs['Personalkostnader'] = [note.number]",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    "const heading = el('h3', { id: `not-${note.number}` }, `Not ${note.number} ${escapeText(note.title)}`)",
    'const noteReferences = statementNoteReferences(pdfData.noter, presented)',
    '...renderStatementRows(writer, K2_RESULTATRAKNING, input.rr, input.totals, yearCtx, notes),',
    "cost('Personalkostnader', 'Personalkostnader'),",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
