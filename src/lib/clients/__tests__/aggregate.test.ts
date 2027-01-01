import { describe, it, expect } from 'vitest'
import {
  clientBankSwitchFrom,
  countByCompany,
  deadlineUrgency,
  pickNextDeadlines,
  sortClientRows,
  sortClientRowsBy,
  readClientSort,
  filterClientRows,
  type ClientOverviewRow,
} from '../aggregate'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'

// Same calendar the code under test counts on: the Swedish day, plus whole
// calendar days, so neither the runner's time zone nor a DST change in the
// window can shift the expected day.
function isoDaysFromNow(days: number): string {
  return addDaysIso(todayIsoStockholm(), days)
}

function makeRow(overrides: Partial<ClientOverviewRow> = {}): ClientOverviewRow {
  return {
    companyId: 'c-1',
    name: 'Alpha AB',
    orgNumber: null,
    clientNumber: null,
    annualClient: false,
    unbookedCount: 0,
    inboxCount: 0,
    nextDeadline: null,
    lastBookedDate: null,
    ...overrides,
  }
}

describe('countByCompany', () => {
  it('counts rows per company id', () => {
    const counts = countByCompany([
      { company_id: 'a' },
      { company_id: 'b' },
      { company_id: 'a' },
      { company_id: 'a' },
    ])
    expect(counts.get('a')).toBe(3)
    expect(counts.get('b')).toBe(1)
    expect(counts.get('c')).toBeUndefined()
  })

  it('returns an empty map for no rows', () => {
    expect(countByCompany([]).size).toBe(0)
  })
})

describe('deadlineUrgency', () => {
  it('flags overdue on status overdue', () => {
    expect(
      deadlineUrgency({ due_date: isoDaysFromNow(30), status: 'overdue' }),
    ).toBe('overdue')
  })

  it('flags overdue on a passed due date even before the cron sweeps', () => {
    expect(
      deadlineUrgency({ due_date: isoDaysFromNow(-1), status: 'upcoming' }),
    ).toBe('overdue')
  })

  it('flags action_needed inside the 14-day window (status engine semantics)', () => {
    expect(
      deadlineUrgency({ due_date: isoDaysFromNow(14), status: 'upcoming' }),
    ).toBe('action_needed')
    expect(
      deadlineUrgency({ due_date: isoDaysFromNow(1), status: 'in_progress' }),
    ).toBe('action_needed')
  })

  it('keeps far-future deadlines as upcoming', () => {
    expect(
      deadlineUrgency({ due_date: isoDaysFromNow(15), status: 'upcoming' }),
    ).toBe('upcoming')
  })
})

describe('pickNextDeadlines', () => {
  it('picks the earliest due date per company from unsorted input', () => {
    const next = pickNextDeadlines([
      {
        company_id: 'a',
        title: 'Later',
        due_date: isoDaysFromNow(40),
        tax_deadline_type: null,
        status: 'upcoming',
      },
      {
        company_id: 'a',
        title: 'Sooner',
        due_date: isoDaysFromNow(2),
        tax_deadline_type: 'vat_declaration',
        status: 'action_needed',
      },
      {
        company_id: 'b',
        title: 'Only',
        due_date: isoDaysFromNow(60),
        tax_deadline_type: null,
        status: 'upcoming',
      },
    ])

    expect(next.get('a')).toEqual({
      title: 'Sooner',
      dueDate: isoDaysFromNow(2),
      taxDeadlineType: 'vat_declaration',
      urgency: 'action_needed',
    })
    expect(next.get('b')?.urgency).toBe('upcoming')
  })
})

describe('sortClientRows', () => {
  it('puts overdue-deadline companies first, then sorts by unbooked count', () => {
    const rows = [
      makeRow({ companyId: 'calm', name: 'Calm AB', unbookedCount: 50 }),
      makeRow({
        companyId: 'late',
        name: 'Late AB',
        unbookedCount: 0,
        nextDeadline: {
          title: 'Moms',
          dueDate: isoDaysFromNow(-5),
          taxDeadlineType: 'vat_declaration',
          urgency: 'overdue',
        },
      }),
      makeRow({ companyId: 'busy', name: 'Busy AB', unbookedCount: 120 }),
    ]

    expect(sortClientRows(rows).map((r) => r.companyId)).toEqual([
      'late',
      'busy',
      'calm',
    ])
  })

  it('orders overdue companies by earliest due date', () => {
    const rows = [
      makeRow({
        companyId: 'less-late',
        name: 'A',
        nextDeadline: {
          title: 'Moms',
          dueDate: isoDaysFromNow(-2),
          taxDeadlineType: null,
          urgency: 'overdue',
        },
      }),
      makeRow({
        companyId: 'most-late',
        name: 'B',
        nextDeadline: {
          title: 'AGI',
          dueDate: isoDaysFromNow(-30),
          taxDeadlineType: null,
          urgency: 'overdue',
        },
      }),
    ]

    expect(sortClientRows(rows).map((r) => r.companyId)).toEqual([
      'most-late',
      'less-late',
    ])
  })

  it('tie-breaks by name so the list is stable', () => {
    const rows = [
      makeRow({ companyId: 'b', name: 'Beta AB', unbookedCount: 3 }),
      makeRow({ companyId: 'a', name: 'Alfa AB', unbookedCount: 3 }),
    ]
    expect(sortClientRows(rows).map((r) => r.companyId)).toEqual(['a', 'b'])
  })

  it('does not mutate the input array', () => {
    const rows = [
      makeRow({ companyId: 'x', unbookedCount: 1 }),
      makeRow({ companyId: 'y', unbookedCount: 9 }),
    ]
    const before = rows.map((r) => r.companyId)
    sortClientRows(rows)
    expect(rows.map((r) => r.companyId)).toEqual(before)
  })
})

describe('sortClientRowsBy', () => {
  const overdue = {
    title: 'Moms',
    dueDate: isoDaysFromNow(-3),
    taxDeadlineType: null,
    urgency: 'overdue' as const,
  }
  // A byrå that numbered its clients in groups (01-03, 10-11, 20, 30), with
  // the urgent ones spread across the groups and one client not numbered.
  const rows = [
    makeRow({ companyId: 'g3', name: 'Cedra AB', clientNumber: '20', unbookedCount: 40 }),
    makeRow({ companyId: 'g1b', name: 'Bjork AB', clientNumber: '02' }),
    makeRow({ companyId: 'none', name: 'Ankar AB' }),
    makeRow({ companyId: 'g2b', name: 'Dala AB', clientNumber: '11', nextDeadline: overdue }),
    makeRow({ companyId: 'g4', name: 'Eke AB', clientNumber: '30' }),
    makeRow({ companyId: 'g1a', name: 'Fura AB', clientNumber: '01' }),
    makeRow({ companyId: 'g2a', name: 'Gran AB', clientNumber: '10' }),
    makeRow({ companyId: 'g1c', name: 'Hassel AB', clientNumber: '3' }),
  ]

  it('keeps the groups together by customer number, numbers collated as numbers, unnumbered last', () => {
    expect(sortClientRowsBy(rows, 'client_number').map((r) => r.companyId)).toEqual([
      'g1a',
      'g1b',
      'g1c',
      'g2a',
      'g2b',
      'g3',
      'g4',
      'none',
    ])
  })

  it('sorts by name', () => {
    expect(sortClientRowsBy(rows, 'name').map((r) => r.name)).toEqual([
      'Ankar AB',
      'Bjork AB',
      'Cedra AB',
      'Dala AB',
      'Eke AB',
      'Fura AB',
      'Gran AB',
      'Hassel AB',
    ])
  })

  it('breaks a shared customer number by name', () => {
    const shared = [
      makeRow({ companyId: 'b', name: 'Beta AB', clientNumber: '5' }),
      makeRow({ companyId: 'a', name: 'Alfa AB', clientNumber: '5' }),
    ]
    expect(sortClientRowsBy(shared, 'client_number').map((r) => r.companyId)).toEqual(['a', 'b'])
  })

  it('urgent is the urgency sort', () => {
    expect(sortClientRowsBy(rows, 'urgent')).toEqual(sortClientRows(rows))
    expect(sortClientRowsBy(rows, 'urgent').slice(0, 2).map((r) => r.companyId)).toEqual(['g2b', 'g3'])
  })

  it('does not mutate the input array', () => {
    const before = rows.map((r) => r.companyId)
    sortClientRowsBy(rows, 'client_number')
    sortClientRowsBy(rows, 'name')
    expect(rows.map((r) => r.companyId)).toEqual(before)
  })
})

describe('readClientSort', () => {
  it('keeps a known choice', () => {
    expect(readClientSort('client_number')).toBe('client_number')
    expect(readClientSort('name')).toBe('name')
  })

  it('reads anything else as urgent', () => {
    expect(readClientSort(undefined)).toBe('urgent')
    expect(readClientSort('kundnr')).toBe('urgent')
    expect(readClientSort(3)).toBe('urgent')
  })
})

describe('filterClientRows', () => {
  const rows = [
    makeRow({ companyId: 'a', name: 'Alfa Bygg AB', orgNumber: '556012-5790', clientNumber: 'K-1042' }),
    makeRow({ companyId: 'b', name: 'Beta Konsult AB', orgNumber: '5591234567' }),
  ]

  it('returns everything for an empty query', () => {
    expect(filterClientRows(rows, '  ')).toHaveLength(2)
  })

  it('matches case-insensitively on name', () => {
    expect(filterClientRows(rows, 'alfa').map((r) => r.companyId)).toEqual(['a'])
  })

  it('matches org numbers ignoring separators', () => {
    expect(filterClientRows(rows, '5560125790').map((r) => r.companyId)).toEqual(['a'])
    expect(filterClientRows(rows, '559123').map((r) => r.companyId)).toEqual(['b'])
  })

  it("matches the byrå's own customer number case-insensitively", () => {
    expect(filterClientRows(rows, 'k-1042').map((r) => r.companyId)).toEqual(['a'])
    expect(filterClientRows(rows, '1042').map((r) => r.companyId)).toEqual(['a'])
  })

  it('returns nothing on a miss', () => {
    expect(filterClientRows(rows, 'gamma')).toHaveLength(0)
  })
})

describe('clientBankSwitchFrom', () => {
  const base = { deadline: '2026-11-09', days_left: 12, passed: false, urgent: true, open_payments: 0, uncovered: [] as Array<{ connection_id: string; bank_name: string }>, pending: [] as Array<{ connection_id: string; bank_name: string }> }

  it('is null without a state, and for a company that never had a bank feed', () => {
    expect(clientBankSwitchFrom(null)).toBeNull()
    expect(clientBankSwitchFrom(undefined)).toBeNull()
    expect(clientBankSwitchFrom({ ...base, state: 'done' })).toBeNull()
  })

  it('reads pending as byt senast, and stopped once the deadline has passed', () => {
    const pending = [{ connection_id: 'c1', bank_name: 'Swedbank' }]
    expect(clientBankSwitchFrom({ ...base, state: 'pending', pending })).toEqual({ state: 'pending', deadline: '2026-11-09', daysLeft: 12, banks: ['Swedbank'] })
    expect(clientBankSwitchFrom({ ...base, state: 'pending', pending, passed: true, days_left: -1 })).toMatchObject({ state: 'stopped', banks: ['Swedbank'] })
  })

  it('reads uncovered banks as file import and a company on Open Payments as done', () => {
    expect(clientBankSwitchFrom({ ...base, state: 'uncovered', uncovered: [{ connection_id: 'c9', bank_name: 'Wise' }] })).toMatchObject({ state: 'uncovered', banks: ['Wise'] })
    expect(clientBankSwitchFrom({ ...base, state: 'done', open_payments: 1 })).toMatchObject({ state: 'done', banks: [] })
  })
})
