import { describe, expect, it } from 'vitest'
import { buildTimeGrid, timeWeekSums, weekDays, type TimeLine } from '../week'
import type { TimeEntryRow } from '../write'

const MONDAY = '2026-12-14'
let n = 0
const entry = (extra: Partial<TimeEntryRow>): TimeEntryRow => ({
  id: `e${++n}`,
  user_id: 'u1',
  kind: 'client',
  company_id: 'alfa',
  client_name: 'Alfa AB',
  activity: 'Lön',
  worked_on: MONDAY,
  hours: 1,
  billable_hours: 1,
  note: null,
  source: 'app',
  external_reference: null,
  invoice_id: null,
  created_at: '2026-12-14T08:00:00Z',
  updated_at: '2026-12-14T08:00:00Z',
  ...extra,
})
const internal = { kind: 'internal', company_id: null, client_name: null } as const

describe('buildTimeGrid', () => {
  it('gives each client and activity one row, whatever the case of the activity', () => {
    const rows = buildTimeGrid([entry({}), entry({ activity: 'lön', worked_on: '2026-12-16', hours: 2 }), entry({ activity: 'Bokslut' })], MONDAY)
    expect(rows.map((row) => row.line.activity)).toEqual(['Bokslut', 'Lön'])
    expect(rows[1]!.cells.map((cell) => cell.length)).toEqual([1, 0, 1, 0, 0, 0, 0])
    expect(rows[1]!.hours).toBe(3)
  })

  it('puts clients first by name, then internal work, then absence', () => {
    const rows = buildTimeGrid(
      [
        entry({ kind: 'absence', company_id: null, client_name: null, activity: null, billable_hours: 0 }),
        entry({ ...internal, activity: 'Möten', billable_hours: 0 }),
        entry({ company_id: 'orn', client_name: 'Örn AB' }),
        entry({}),
      ],
      MONDAY,
    )
    expect(rows.map((row) => row.line.client_name ?? row.line.kind)).toEqual(['Alfa AB', 'Örn AB', 'internal', 'absence'])
  })

  it('keeps a carried line as an empty row, and does not double one that has hours', () => {
    const carried: TimeLine[] = [
      { kind: 'client', company_id: 'alfa', client_name: 'Alfa AB', activity: 'Lön' },
      { ...internal, activity: 'Möten' },
    ]
    const rows = buildTimeGrid([entry({})], MONDAY, carried)
    expect(rows.map((row) => [row.line.activity, row.hours])).toEqual([
      ['Lön', 1],
      ['Möten', 0],
    ])
  })

  it('leaves out hours of another week', () => {
    expect(buildTimeGrid([entry({ worked_on: '2026-12-21' })], MONDAY)).toEqual([])
    expect(weekDays(MONDAY)).toEqual(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'])
  })
})

describe('timeWeekSums', () => {
  it('counts absence in the days and the total, never as work', () => {
    const sums = timeWeekSums(
      [
        entry({ hours: 6, billable_hours: 4 }),
        entry({ ...internal, activity: null, hours: 2, billable_hours: 0 }),
        entry({ kind: 'absence', company_id: null, client_name: null, activity: null, worked_on: '2026-12-15', hours: 8, billable_hours: 0 }),
      ],
      MONDAY,
    )
    expect(sums).toEqual({ worked: 8, billable: 4, absence: 8, share: 50, days: [8, 8, 0, 0, 0, 0, 0], total: 16 })
  })
})
