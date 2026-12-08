import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DisclosureEvaluation } from '../../disclosures/types'
import { NarrativeUpdateSchema } from '../../workflow-schemas'
import {
  DIRECTORS_REPORT_TEXT_CODES,
  DIRECTORS_REPORT_TEXT_MAX_LENGTH,
  GENERATED_EVENTS_TEXT,
  IMPORTANT_EVENT_SENTENCES,
  importantEventSuggestions,
  isDirectorsReportTextCode,
  openK3ManagementReportQuestions,
  withImportantEvent,
  withImportantEventWithin,
} from '../directors-report-text'

describe('the questions the two text fields answer', () => {
  it('are the completeness checks of an empty description and an empty väsentliga händelser', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'completeness.ts'), 'utf8')
    for (const code of Object.values(DIRECTORS_REPORT_TEXT_CODES)) expect(source).toContain(`'${code}'`)
    expect(isDirectorsReportTextCode('AR-MANAGEMENT-EVENTS')).toBe(true)
    expect(isDirectorsReportTextCode('AR-MANAGEMENT-UNCONFIRMED')).toBe(false)
  })
})

describe('withImportantEvent', () => {
  it('knows the text the report prints when none is saved', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'build-data.ts'), 'utf8')
    expect(source).toContain(`'${GENERATED_EVENTS_TEXT}'`)
  })

  it('puts the sentence into an empty field', () => {
    expect(withImportantEvent('', 'hire')).toBe(IMPORTANT_EVENT_SENTENCES.hire)
    expect(withImportantEvent('  ', 'none')).toBe(IMPORTANT_EVENT_SENTENCES.none)
  })

  it('replaces a text that only says nothing happened when an event is picked', () => {
    expect(withImportantEvent(GENERATED_EVENTS_TEXT, 'customer')).toBe(IMPORTANT_EVENT_SENTENCES.customer)
    expect(withImportantEvent(IMPORTANT_EVENT_SENTENCES.none, 'hire')).toBe(IMPORTANT_EVENT_SENTENCES.hire)
  })

  it('adds an event after the text already written, once', () => {
    const once = withImportantEvent('Bolaget flyttade till Malmö.', 'investment')
    expect(once).toBe(`Bolaget flyttade till Malmö. ${IMPORTANT_EVENT_SENTENCES.investment}`)
    expect(withImportantEvent(once, 'investment')).toBe(once)
  })

  it('never replaces what was written, even when it starts with "Inga"', () => {
    const written = 'Inga nya kunder, men bolaget flyttade till Malmö.'
    expect(withImportantEvent(written, 'hire')).toBe(`${written} ${IMPORTANT_EVENT_SENTENCES.hire}`)
    expect(withImportantEvent('Bolaget flyttade till Malmö.', 'none')).toBe('Bolaget flyttade till Malmö.')
  })

  it('offers "none" only while nothing else is written', () => {
    expect(importantEventSuggestions('')).toContain('none')
    expect(importantEventSuggestions(GENERATED_EVENTS_TEXT)).toContain('none')
    expect(importantEventSuggestions('Bolaget flyttade till Malmö.')).toEqual(['hire', 'investment', 'customer'])
  })
})

describe('withImportantEventWithin', () => {
  it('is the limit the narrative route stores for both texts', () => {
    for (const field of ['description', 'important_events'] as const) {
      const longest = 'a'.repeat(DIRECTORS_REPORT_TEXT_MAX_LENGTH)
      expect(NarrativeUpdateSchema.safeParse({ [field]: longest }).success).toBe(true)
      expect(NarrativeUpdateSchema.safeParse({ [field]: `${longest}a` }).success).toBe(false)
    }
  })

  it('adds a suggestion that fits, up to the last character', () => {
    const sentence = IMPORTANT_EVENT_SENTENCES.hire
    const written = 'a'.repeat(DIRECTORS_REPORT_TEXT_MAX_LENGTH - sentence.length - 1)
    expect(withImportantEventWithin(written, 'hire')).toBe(`${written} ${sentence}`)
    expect(withImportantEventWithin(written, 'hire')).toHaveLength(DIRECTORS_REPORT_TEXT_MAX_LENGTH)
  })

  it('adds nothing that would pass the limit', () => {
    const sentence = IMPORTANT_EVENT_SENTENCES.hire
    const written = 'a'.repeat(DIRECTORS_REPORT_TEXT_MAX_LENGTH - sentence.length)
    expect(withImportantEventWithin(written, 'hire')).toBeNull()
  })

  it('replaces a text that says nothing happened, and keeps a full text that already holds the sentence', () => {
    expect(withImportantEventWithin(GENERATED_EVENTS_TEXT, 'investment')).toBe(IMPORTANT_EVENT_SENTENCES.investment)
    const full = `${'a'.repeat(DIRECTORS_REPORT_TEXT_MAX_LENGTH - IMPORTANT_EVENT_SENTENCES.customer.length - 1)} ${IMPORTANT_EVENT_SENTENCES.customer}`
    expect(withImportantEventWithin(full, 'customer')).toBe(full)
  })
})

describe('the K3 questions for the förvaltningsberättelse', () => {
  const evaluation = (overrides: Partial<DisclosureEvaluation>): DisclosureEvaluation => ({
    id: 'fb.externa_faktorer',
    code: 'AR-K3-FB-EXTERNAL-FACTORS',
    title: 'Viktiga externa faktorer',
    concept: null,
    sources: [],
    placement: 'management_report',
    producer: 'typed',
    applicability: 'ask',
    status: 'missing',
    content: null,
    message: 'Ange om viktiga externa faktorer har påverkat företaget.',
    question: 'Har viktiga externa faktorer påverkat företaget?',
    text_label: null,
    confirmation: null,
    choices: [],
    hint: null,
    existing: null,
    ...overrides,
  })

  it('are the unanswered ones the K3 editor asks', () => {
    const open = evaluation({})
    expect(
      openK3ManagementReportQuestions([
        open,
        evaluation({ id: 'fb.fortlevnad', status: 'met' }),
        evaluation({ id: 'not.avvikelser', placement: 'note' }),
        // Met by a field of steg 7 itself (väsentliga händelser): not sent to steg 6.
        evaluation({ id: 'fb.vasentliga_handelser', existing: 'Väsentliga händelser (important_events)' }),
      ]),
    ).toEqual([open])
    expect(openK3ManagementReportQuestions(undefined)).toEqual([])
  })
})
