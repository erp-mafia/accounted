/**
 * The Inkorg's start step, its pure rules: when it asks, the start it
 * proposes, and which start dates can be used.
 */
import { describe, it, expect } from 'vitest'
import {
  START_STEP_HISTORY_DAYS,
  booksStartDateIssue,
  defaultBooksStart,
  lastDayBeforeStart,
  startStepShows,
  type StartStepFacts,
} from '../books-start-date'

const TODAY = '2026-12-20'
const facts = (extra: Partial<StartStepFacts> = {}): StartStepFacts => ({
  answered: false,
  ownVerifikat: false,
  previousSystemBooks: false,
  firstOpenDate: '2026-01-05',
  ...extra,
})

describe('startStepShows', () => {
  it('asks a company with nothing booked here whose open bank rows reach more than 60 days back', () => {
    expect(START_STEP_HISTORY_DAYS).toBe(60)
    expect(startStepShows(facts(), TODAY)).toBe(true)
    // 2026-10-21 is 60 days before 2026-12-20: not more than 60 days back.
    expect(startStepShows(facts({ firstOpenDate: '2026-10-20' }), TODAY)).toBe(true)
    expect(startStepShows(facts({ firstOpenDate: '2026-10-21' }), TODAY)).toBe(false)
    expect(startStepShows(facts({ firstOpenDate: '2026-12-01' }), TODAY)).toBe(false)
  })

  it('does not ask without an open bank row, once answered, or once the company has books here', () => {
    expect(startStepShows(facts({ firstOpenDate: null }), TODAY)).toBe(false)
    expect(startStepShows(facts({ answered: true }), TODAY)).toBe(false)
    expect(startStepShows(facts({ ownVerifikat: true }), TODAY)).toBe(false)
    expect(startStepShows(facts({ previousSystemBooks: true }), TODAY)).toBe(false)
  })
})

describe('defaultBooksStart', () => {
  it('proposes the first day of the current month', () => {
    expect(defaultBooksStart(TODAY)).toBe('2026-12-01')
    expect(defaultBooksStart('2027-01-01')).toBe('2027-01-01')
  })
})

describe('booksStartDateIssue', () => {
  it('takes a real date up to and including today', () => {
    expect(booksStartDateIssue('2026-12-01', TODAY)).toBeNull()
    expect(booksStartDateIssue(TODAY, TODAY)).toBeNull()
    expect(booksStartDateIssue('2024-01-01', TODAY)).toBeNull()
  })

  it('refuses a date after today, and anything that is not a date', () => {
    expect(booksStartDateIssue('2026-12-21', TODAY)).toBe('after_today')
    expect(booksStartDateIssue('', TODAY)).toBe('invalid')
    expect(booksStartDateIssue('2026-02-31', TODAY)).toBe('invalid')
    expect(booksStartDateIssue('1 december', TODAY)).toBe('invalid')
  })
})

describe('lastDayBeforeStart', () => {
  it('is the day before the start, across a month and a year', () => {
    expect(lastDayBeforeStart('2026-12-01')).toBe('2026-11-30')
    expect(lastDayBeforeStart('2026-01-01')).toBe('2025-12-31')
  })
})
