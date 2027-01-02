import { describe, expect, it } from 'vitest'
import type { TxSort, TxSortColumn } from '@/lib/lists/list-sort'
import { placeRows } from '@/lib/worklist/decision-inbox'
import { ownSort, NEXT_STEP_GROUPS, type NextStepList, type NextStepPlace, type NextStepRow } from '@/lib/worklist/next-step-list'
import type { RowFaceSources } from '../row-face'
import { pressedSort, sortPlace } from '../row-sort'

const NOTHING_READ: RowFaceSources = { items: new Map(), questions: new Map(), proposals: new Map(), today: '2026-12-16' }
const NEWEST: TxSort = { column: 'date', direction: 'desc' }
const OLDEST: TxSort = { column: 'date', direction: 'asc' }
const SMALLEST: TxSort = { column: 'amount', direction: 'asc' }
const LARGEST: TxSort = { column: 'amount', direction: 'desc' }

function row(key: string, date: string | null, amount: number | null, over: Partial<NextStepRow> = {}): NextStepRow {
  return {
    key,
    place: 'bokfor',
    subject: { kind: 'supplier_invoice', supplierInvoiceId: key } as NextStepRow['subject'],
    date,
    name: key,
    figure: { kind: 'bank', amount, currency: 'SEK' },
    overdue: false,
    exact: false,
    takenIn: [],
    ...over,
  }
}

const bokfor = (...rows: NextStepRow[]): NextStepList => ({ groups: [{ group: 'bokfor', rows }], onTheWay: [] })
const sorted = (list: NextStepList, place: NextStepPlace, sort: TxSort | null) =>
  placeRows(sortPlace(list, place, sort, NOTHING_READ), place).map((found) => found.key)

describe('the shown group in the order asked for', () => {
  const list = bokfor(
    row('rent', '2026-12-10', -8000),
    row('fee', '2026-12-03', -99),
    row('sale', '2026-11-20', 1250.5),
    row('unread', null, null),
    row('letter', '2026-12-01', null),
  )

  it('by date both ways, a row without one last', () => {
    expect(sorted(list, 'bokfor', OLDEST)).toEqual(['sale', 'letter', 'fee', 'rent', 'unread'])
    expect(sorted(list, 'bokfor', NEWEST)).toEqual(['rent', 'fee', 'letter', 'sale', 'unread'])
  })

  it('by the amount as it is shown, out below in, both ways, the rows without one last', () => {
    expect(sorted(list, 'bokfor', SMALLEST)).toEqual(['rent', 'fee', 'sale', 'unread', 'letter'])
    expect(sorted(list, 'bokfor', LARGEST)).toEqual(['sale', 'fee', 'rent', 'unread', 'letter'])
  })

  it('newest first among equal amounts, as on Bankrader', () => {
    const same = bokfor(row('older', '2026-11-01', -99), row('newer', '2026-12-01', -99))
    expect(sorted(same, 'bokfor', SMALLEST)).toEqual(['newer', 'older'])
    expect(sorted(same, 'bokfor', LARGEST)).toEqual(['newer', 'older'])
  })

  it('is the list itself until a head is pressed', () => {
    expect(sortPlace(list, 'bokfor', null, NOTHING_READ)).toBe(list)
    expect(sortPlace(list, null, OLDEST, NOTHING_READ)).toBe(list)
  })

  it('leaves every other place as it was, and sorts På väg too', () => {
    const waiting = { ...list, onTheWay: [row('b', '2026-12-10', -5), row('a', '2026-12-01', -7)] }
    const found = sortPlace(waiting, 'pa_vag', OLDEST, NOTHING_READ)
    expect(placeRows(found, 'pa_vag').map((one) => one.key)).toEqual(['a', 'b'])
    expect(placeRows(found, 'bokfor')).toBe(placeRows(waiting, 'bokfor'))
  })

  it('keeps a fold under the rows decided one by one, its own rows in the order asked for', () => {
    const members = [row('m1', '2026-12-09', -10), row('m2', '2026-12-08', -500), row('m3', '2026-12-07', -40)]
    const fold = row('feed:1', '2026-12-09', null, { subject: { kind: 'fold', fold: { kind: 'previous', cutoff: '2026-11-30', members } } })
    const [first, last] = placeRows(sortPlace(bokfor(fold, row('rent', '2026-12-10', -8000)), 'bokfor', SMALLEST, NOTHING_READ), 'bokfor')
    expect([first.key, last.key]).toEqual(['rent', 'feed:1'])
    expect(last).toMatchObject({ date: '2026-12-09' })
    expect(last.subject.kind === 'fold' && last.subject.fold.members.map((member) => member.key)).toEqual(['m2', 'm3', 'm1'])
  })
})

describe('a press on a head', () => {
  /** The sort after each of the presses, one after the other. */
  const presses = (place: NextStepPlace, ...columns: TxSortColumn[]) => {
    let sort: TxSort | null = null
    return columns.map((column) => (sort = pressedSort(sort, column, place)))
  }

  it('turns the order the group opened in, and back, as Datum does on Bankrader', () => {
    expect(presses('bokfor', 'date', 'date', 'date')).toEqual([OLDEST, null, OLDEST])
    // Betala opens on what falls due first.
    expect(presses('betala', 'date', 'date', 'date')).toEqual([NEWEST, null, NEWEST])
  })

  it('starts another column ascending', () => {
    expect(presses('bokfor', 'amount', 'amount', 'amount')).toEqual([SMALLEST, LARGEST, SMALLEST])
    expect(presses('bokfor', 'amount', 'date')).toEqual([SMALLEST, OLDEST])
    expect(presses('betala', 'amount', 'date')).toEqual([SMALLEST, null])
  })

  it('sorts Koppla by nothing but the column, and leads back to its exact matches first; Att godkänna to the order it is approved in', () => {
    expect(presses('koppla', 'date', 'date', 'date')).toEqual([OLDEST, NEWEST, null])
    expect(presses('koppla', 'amount', 'amount', 'amount')).toEqual([SMALLEST, LARGEST, null])
    expect(presses('godkann', 'date', 'date', 'date')).toEqual([OLDEST, NEWEST, null])
  })
})

it('every group but Koppla and Att godkänna opens in an order a head can say', () => {
  expect(Object.fromEntries([...NEXT_STEP_GROUPS, 'pa_vag' as const].map((place) => [place, ownSort(place)]))).toEqual({
    godkann: null, attestera: OLDEST, ratta: OLDEST, svara: NEWEST, hantera: NEWEST, betala: OLDEST, koppla: null, bokfor: NEWEST, hitta: NEWEST, pa_vag: NEWEST,
  })
})
