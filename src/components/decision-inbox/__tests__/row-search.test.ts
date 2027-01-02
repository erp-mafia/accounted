import { describe, expect, it } from 'vitest'
import type { ToBookRow } from '@/lib/bookkeeping/to-book'
import type { AppQuestion } from '@/lib/questions/app-answer'
import type { NextStepList, NextStepPlace, NextStepRow, NextStepSubject, RowFold } from '@/lib/worklist/next-step-list'
import { exactTransactionIds, foldMembers } from '@/lib/worklist/next-step-list'
import { placeCounts, placeRows } from '@/lib/worklist/decision-inbox'
import type { RowFaceSources, RowProposal } from '../row-face'
import { searchPlace } from '../row-search'

const NOTHING_READ: RowFaceSources = { items: new Map(), questions: new Map(), proposals: new Map(), today: '2026-12-16' }

function toBook(id: string, overrides: Partial<ToBookRow> = {}): ToBookRow {
  return {
    key: `tx:${id}`,
    kind: 'bank',
    transactionId: id,
    skattekontoId: null,
    inboxItemId: null,
    date: '2026-12-10',
    name: 'KONTORSBUTIKEN K4821',
    amount: -250,
    currency: 'SEK',
    cashAccountId: 'ca-1',
    underlag: 'missing',
    foundKind: null,
    suggestion: null,
    ...overrides,
  }
}

function row(key: string, place: NextStepPlace, subject: NextStepSubject, overrides: Partial<NextStepRow> = {}): NextStepRow {
  return {
    key,
    place,
    subject,
    date: '2026-12-10',
    name: '',
    figure: { kind: 'document', amount: null, currency: null },
    overdue: false,
    exact: false,
    takenIn: [],
    ...overrides,
  }
}

function bank(id: string, place: NextStepPlace, overrides: Partial<ToBookRow> = {}): NextStepRow {
  const source = toBook(id, overrides)
  return row(source.key, place, { kind: 'to_book', row: source }, {
    date: source.date,
    name: source.name,
    figure: { kind: 'bank', amount: source.amount, currency: source.currency },
  })
}

function fold(key: string, place: NextStepPlace, name: string, held: RowFold): NextStepRow {
  return row(key, place, { kind: 'fold', fold: held }, { name, date: held.members[0]?.date ?? null })
}

const hitta = (...rows: NextStepRow[]): NextStepList => ({ groups: [{ group: 'hitta', rows }], onTheWay: [] })
const keysFound = (list: NextStepList, place: NextStepPlace, search: string, sources = NOTHING_READ) =>
  placeRows(searchPlace(list, place, search, sources), place).map((found) => found.key)

describe('what a search finds a row by', () => {
  const list = hitta(
    bank('a', 'hitta'),
    bank('b', 'hitta', { name: 'MOLNTJANST AB', date: '2026-11-03', amount: -1250.5 }),
    bank('c', 'hitta', { name: 'Molntjanst AB', date: '2026-12-03', amount: -99 }),
  )

  it('its text in any case, its date as written and its amount as stored, as Att bokföra does', () => {
    expect(keysFound(list, 'hitta', 'molntjanst')).toEqual(['tx:b', 'tx:c'])
    expect(keysFound(list, 'hitta', '2026-11')).toEqual(['tx:b'])
    expect(keysFound(list, 'hitta', '1250.5')).toEqual(['tx:b'])
  })

  it("the bank's own words too, which the row on screen leaves out", () => {
    expect(keysFound(list, 'hitta', 'k4821')).toEqual(['tx:a'])
    expect(keysFound(list, 'hitta', 'kontorsbutiken')).toEqual(['tx:a'])
  })

  it('nothing across two of its names', () => {
    expect(keysFound(list, 'hitta', 'k4821 kontorsbutiken')).toEqual([])
  })

  it('every row for an empty search, the list itself', () => {
    expect(searchPlace(list, 'hitta', '   ', NOTHING_READ)).toBe(list)
    expect(searchPlace(list, null, 'x', NOTHING_READ)).toBe(list)
  })

  it('a question by what it asks and by the record it is about', () => {
    const question = {
      question_id: 'q-1',
      question: 'Vad gällde lunchen?',
      why: null,
      options: [],
      evidence: [{ kind: 'transaction', id: 't-9', found: true, date: '2026-12-03', label: 'Restaurang Exempel', detail: null, amount: -1640, currency: 'SEK', href: null }],
      asked_at: '2026-12-15T09:00:00.000Z',
    } as AppQuestion
    const asked: NextStepList = {
      groups: [{ group: 'svara', rows: [row('q:q-1', 'svara', { kind: 'question', questionId: 'q-1' }, { name: question.question })] }],
      onTheWay: [],
    }
    const sources = { ...NOTHING_READ, questions: new Map([['q-1', question]]) }
    for (const search of ['lunchen', 'restaurang exempel', '1640']) expect(keysFound(asked, 'svara', search, sources)).toEqual(['q:q-1'])
    expect(keysFound(asked, 'svara', 'hyra', sources)).toEqual([])
  })

  it('a proposal by the bank rows it took in, which are listed nowhere else', () => {
    const proposal = row('op:o-1', 'godkann', { kind: 'proposal', operationId: 'o-1' }, {
      name: 'Bokför 2 transaktioner',
      takenIn: [toBook('x', { name: 'Molntjanst AB', amount: -99 }), toBook('y', { name: 'Hyresvärden', amount: -8000 })],
    })
    const proposals: NextStepList = { groups: [{ group: 'godkann', rows: [proposal] }], onTheWay: [] }
    for (const search of ['bokför 2', 'molntjanst', 'hyres', '8000']) expect(keysFound(proposals, 'godkann', search)).toEqual(['op:o-1'])
    expect(keysFound(proposals, 'godkann', 'kontors')).toEqual([])
  })

  it('a proposal by its number, that one alone', () => {
    const numbered = [18, 118, null].map((number) => ({ id: `o-${number}`, operation_type: 'create_supplier', preview_data: {}, operation_number: number }) as RowProposal & { id: string })
    const proposals: NextStepList = {
      groups: [{ group: 'godkann', rows: numbered.map(({ id }) => row(`op:${id}`, 'godkann', { kind: 'proposal', operationId: id }, { name: 'Ny leverantör', date: '2026-12-18' })) }],
      onTheWay: [],
    }
    const sources = { ...NOTHING_READ, proposals: new Map(numbered.map((op) => [op.id, op])) }
    expect(keysFound(proposals, 'godkann', '#18', sources)).toEqual(['op:o-18'])
    expect(keysFound(proposals, 'godkann', '#1', sources)).toEqual([])
    expect(keysFound(hitta(bank('a', 'hitta')), 'hitta', '#18', sources)).toEqual([])
  })
})

describe('the rest of the list under a search', () => {
  const list: NextStepList = {
    groups: [
      { group: 'koppla', rows: [{ ...bank('k', 'koppla'), exact: true }, { ...bank('l', 'koppla', { name: 'Molntjanst AB' }), exact: true }] },
      { group: 'hitta', rows: [bank('a', 'hitta')] },
    ],
    onTheWay: [bank('v', 'pa_vag', { name: 'Molntjanst AB' }), bank('w', 'pa_vag')],
  }

  it('keeps every other place as it was', () => {
    const found = searchPlace(list, 'hitta', 'molntjanst', NOTHING_READ)
    expect(placeRows(found, 'koppla')).toBe(placeRows(list, 'koppla'))
    expect(found.onTheWay).toBe(list.onTheWay)
  })

  it('keeps the shown place when nothing is found: an empty list, never another group', () => {
    const found = searchPlace(list, 'hitta', 'molntjanst', NOTHING_READ)
    expect(found.groups.map((entry) => entry.group)).toEqual(['koppla', 'hitta'])
    expect(placeRows(found, 'hitta')).toEqual([])
  })

  it('keeps the open row it found, in its place, whatever it says now', () => {
    const three = hitta(bank('a', 'hitta', { name: 'Molntjanst AB' }), bank('b', 'hitta'), bank('c', 'hitta', { name: 'Molntjanst AB' }))
    const keys = (held: string | null) => placeRows(searchPlace(three, 'hitta', 'molntjanst', NOTHING_READ, held), 'hitta').map((found) => found.key)
    expect(keys('tx:b')).toEqual(['tx:a', 'tx:b', 'tx:c'])
    expect(keys(null)).toEqual(['tx:a', 'tx:c'])
  })

  it('searches På väg too', () => {
    expect(keysFound(list, 'pa_vag', 'molntjanst')).toEqual(['tx:v'])
  })

  it('leaves the counts of the whole list alone, and the Koppla press with the ones found', () => {
    const found = searchPlace(list, 'koppla', 'molntjanst', NOTHING_READ)
    expect(placeCounts(list, 0).find((entry) => entry.place === 'koppla')?.count).toBe(2)
    expect(exactTransactionIds(found)).toEqual(['l'])
  })
})

describe('a fold under a search', () => {
  const members = [
    bank('m1', 'hitta', { name: 'ANNONS*8841', date: '2026-12-05', amount: -500 }),
    bank('m2', 'hitta', { name: 'ANNONS*7719', date: '2026-11-05', amount: -400 }),
  ]
  const list = hitta(fold('portal:annonsbolaget', 'hitta', 'Annonsbolaget', { kind: 'portal', vendor: 'Annonsbolaget', url: 'https://example.com', members }))
  const membersFound = (search: string) => placeRows(searchPlace(list, 'hitta', search, NOTHING_READ), 'hitta').flatMap(foldMembers).map((member) => member.key)

  it("is whole when its own name is found, whatever its rows are called", () => {
    expect(placeRows(searchPlace(list, 'hitta', 'annonsbolaget', NOTHING_READ), 'hitta')).toEqual(placeRows(list, 'hitta'))
  })

  it('holds only the rows found in it, dated by the newest of them', () => {
    expect(membersFound('7719')).toEqual(['tx:m2'])
    expect(placeRows(searchPlace(list, 'hitta', '7719', NOTHING_READ), 'hitta')[0].date).toBe('2026-11-05')
    expect(membersFound('annons*')).toEqual(['tx:m1', 'tx:m2'])
  })

  it('keeps the open row found in it', () => {
    const found = searchPlace(list, 'hitta', 'hyra', NOTHING_READ, 'tx:m1')
    expect(placeRows(found, 'hitta').flatMap(foldMembers).map((member) => member.key)).toEqual(['tx:m1'])
  })

  it('is left out when none of its rows is found', () => {
    expect(keysFound(list, 'hitta', 'hyra')).toEqual([])
  })
})
