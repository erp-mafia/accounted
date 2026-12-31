import { describe, expect, it } from 'vitest'
import type { ToBookRow } from '@/lib/bookkeeping/to-book'
import { closedOutcome, listShape, rowKind, secondsBetween } from '../inkorg-events'
import type { NextStepList, NextStepPlace, NextStepRow, NextStepSubject } from '../next-step-list'

function toBookRow(overrides: Partial<ToBookRow> = {}): ToBookRow {
  return {
    key: 'tx:t-1',
    kind: 'bank',
    transactionId: 't-1',
    skattekontoId: null,
    inboxItemId: null,
    date: '2026-12-10',
    name: 'Kontorsbutiken',
    amount: -250,
    currency: 'SEK',
    cashAccountId: 'ca-1',
    underlag: 'attached',
    foundKind: null,
    suggestion: null,
    ...overrides,
  }
}

function row(key: string, place: NextStepPlace, subject: NextStepSubject): NextStepRow {
  return {
    key,
    place,
    subject,
    date: '2026-12-10',
    name: key,
    figure: { kind: 'document', amount: null, currency: null },
    overdue: false,
    exact: false,
    takenIn: [],
  }
}

const bank = row('tx:t-1', 'bokfor', { kind: 'to_book', row: toBookRow() })
const proposal = row('op:p-1', 'godkann', { kind: 'proposal', operationId: 'p-1' })
const question = row('q:q-1', 'svara', { kind: 'question', questionId: 'q-1' })
const feedMember = row('tx:t-2', 'bokfor', { kind: 'to_book', row: toBookRow({ key: 'tx:t-2', transactionId: 't-2' }) })
const feed = row('feed:ca-2', 'bokfor', { kind: 'fold', fold: { kind: 'feed', cashAccountId: 'ca-2', source: 'stripe', members: [feedMember] } })
const reading = row('doc:i-1', 'pa_vag', { kind: 'reading', inboxItemId: 'i-1' })

const list: NextStepList = {
  groups: [
    { group: 'svara', rows: [question] },
    { group: 'bokfor', rows: [bank, feed] },
    { group: 'godkann', rows: [proposal] },
  ],
  onTheWay: [reading],
}

describe('the list as its event counts it', () => {
  it('names every group, an empty one with 0, and totals as the menu does', () => {
    expect(listShape(list, 1)).toEqual({
      rows_total: 4,
      folds: 1,
      rows_attestera: 0,
      rows_ratta: 0,
      rows_svara: 1,
      rows_hantera: 0,
      rows_betala: 0,
      rows_koppla: 0,
      rows_bokfor: 2,
      rows_hitta: 0,
      rows_godkann: 1,
      rows_pa_vag: 1,
    })
  })

  it('counts Godkänn by the proposals waiting, past the ones the list read', () => {
    expect(listShape(list, 30)).toMatchObject({ rows_godkann: 30, rows_total: 33 })
  })

  it('counts nothing in an empty list', () => {
    expect(listShape({ groups: [], onTheWay: [] }, 0)).toMatchObject({ rows_total: 0, folds: 0, rows_bokfor: 0, rows_pa_vag: 0 })
  })
})

describe('what a row is, in an event', () => {
  it('names it by the stage it opens on, and a fold by its kind', () => {
    expect(rowKind(bank)).toBe('bank')
    expect(rowKind(proposal)).toBe('proposal')
    expect(rowKind(question)).toBe('question')
    expect(rowKind(reading)).toBe('document')
    expect(rowKind(feed)).toBe('fold_feed')
  })
})

describe('how an opened row ended', () => {
  it('reads a row that left the list as decided', () => {
    const after: NextStepList = { groups: [{ group: 'svara', rows: [question] }], onTheWay: [] }
    expect(closedOutcome({ key: bank.key, place: 'bokfor' }, after)).toBe('decided')
  })

  it('reads a row still waiting in its group as left, and one waiting in another group as moved', () => {
    expect(closedOutcome({ key: bank.key, place: 'bokfor' }, list)).toBe('left')
    expect(closedOutcome({ key: bank.key, place: 'koppla' }, list)).toBe('moved')
  })

  it('finds a row inside a fold', () => {
    expect(closedOutcome({ key: feedMember.key, place: 'bokfor' }, list)).toBe('left')
  })
})

describe('seconds between two readings', () => {
  it('rounds to whole seconds and never goes below 0', () => {
    expect(secondsBetween(1000, 3600)).toBe(3)
    expect(secondsBetween(5000, 1000)).toBe(0)
  })
})
