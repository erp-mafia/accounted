import { describe, expect, it } from 'vitest'
import { TimeEntriesWriteSchema, TimeEntryCreateSchema, TimeEntryUpdateSchema, TimeWeeksRangeSchema } from '../schemas'

const ALFA = '8FD5B1F4-0000-4000-8000-000000000001'
const base = { date: '2026-12-16', hours: 1.5 }

describe('TimeEntryCreateSchema', () => {
  it('bills the worked hours of a client unless told otherwise', () => {
    expect(TimeEntryCreateSchema.parse({ ...base, company_id: ALFA })).toMatchObject({ kind: 'client', company_id: ALFA.toLowerCase(), billable_hours: 1.5, external_reference: null })
    expect(TimeEntryCreateSchema.parse({ ...base, company_id: ALFA, billable_hours: 0 }).billable_hours).toBe(0)
    expect(TimeEntryCreateSchema.parse({ ...base, client_name: ' Gamma AB ' })).toMatchObject({ kind: 'client', client_name: 'Gamma AB' })
  })

  it('bills no internal hours or absence', () => {
    expect(TimeEntryCreateSchema.parse({ ...base, kind: 'internal', activity: 'Möten' }).billable_hours).toBe(0)
    expect(TimeEntryCreateSchema.parse({ ...base, kind: 'absence', activity: '' })).toMatchObject({ billable_hours: 0, activity: null })
  })

  it.each([
    ['no client and no kind', {}],
    ['a client entry without a client', { kind: 'client' }],
    ['both a company and a name', { company_id: ALFA, client_name: 'Gamma AB' }],
    ['internal hours on a client', { kind: 'internal', company_id: ALFA }],
    ['internal hours that are billed', { kind: 'internal', billable_hours: 1 }],
    ['absence with an activity', { kind: 'absence', activity: 'Sjuk' }],
    ['zero hours', { company_id: ALFA, hours: 0 }],
    ['more than a day', { company_id: ALFA, hours: 24.25 }],
    ['three decimals', { company_id: ALFA, hours: 1.333 }],
    ['a day that does not exist', { company_id: ALFA, date: '2026-02-30' }],
  ])('refuses %s', (_what, extra) => {
    expect(TimeEntryCreateSchema.safeParse({ ...base, ...extra }).success).toBe(false)
  })
})

describe('TimeEntriesWriteSchema', () => {
  const row = (external_reference?: string) => ({ ...base, company_id: ALFA, external_reference })
  it('needs a reference on every row, each its own', () => {
    expect(TimeEntriesWriteSchema.safeParse({ entries: [row('a'), row('b')] }).success).toBe(true)
    expect(TimeEntriesWriteSchema.safeParse({ entries: [row()] }).success).toBe(false)
    expect(TimeEntriesWriteSchema.safeParse({ entries: [row('a'), row('a')] }).success).toBe(false)
    expect(TimeEntriesWriteSchema.safeParse({ entries: [] }).success).toBe(false)
    expect(TimeEntriesWriteSchema.safeParse({ entries: Array.from({ length: 501 }, (_, i) => row(`r${i}`)) }).success).toBe(false)
  })
})

describe('TimeEntryUpdateSchema', () => {
  it('keeps what is not named apart from what is emptied', () => {
    expect(TimeEntryUpdateSchema.parse({ note: '' })).toMatchObject({ note: null, activity: undefined })
    expect(TimeEntryUpdateSchema.safeParse({}).success).toBe(false)
  })
})

describe('TimeWeeksRangeSchema', () => {
  it('takes a year at most, forwards', () => {
    expect(TimeWeeksRangeSchema.safeParse({ from: '2026-01-01', to: '2026-12-31' }).success).toBe(true)
    expect(TimeWeeksRangeSchema.safeParse({ from: '2026-12-31', to: '2026-01-01' }).success).toBe(false)
    expect(TimeWeeksRangeSchema.safeParse({ from: '2025-01-01', to: '2026-12-31' }).success).toBe(false)
  })
})
