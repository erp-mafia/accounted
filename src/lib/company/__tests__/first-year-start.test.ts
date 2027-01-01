import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import sv from '@/messages/sv.json'
import {
  firstYearStartDifference,
  firstYearStartSentence,
  firstYearStartWarnings,
  readFirstYearStartDifference,
  type FirstYearRegisterFacts,
} from '../first-year-start'

const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`)
const report = (start: string | null, end: string | null, rest: Record<string, unknown> = {}) => ({
  title: 'Årsredovisning',
  ...(start ? { periodStart: `${start}T00:00:00` } : {}),
  ...(end ? { periodEnd: `${end}T00:00:00` } : {}),
  isInterimReport: false,
  ...rest,
})
const register = (facts: Partial<FirstYearRegisterFacts> = {}): FirstYearRegisterFacts => ({
  registrationDate: day('2025-03-17'),
  financialReports: undefined,
  ...facts,
})
const YEAR = { period_start: '2025-01-01', period_end: '2025-12-31' }

describe('firstYearStartDifference', () => {
  it('names the registration day when the year starts before the company was registered', () => {
    expect(firstYearStartDifference(YEAR, register(), 'aktiebolag')).toEqual({
      recorded: '2025-01-01',
      registered: '2025-03-17',
      source: 'registration',
    })
  })

  it('says nothing when the year starts on the registration day', () => {
    expect(firstYearStartDifference({ ...YEAR, period_start: '2025-03-17' }, register(), 'aktiebolag')).toBeNull()
  })

  it('says nothing of a company registered before the year: its earlier years may not be here', () => {
    expect(firstYearStartDifference(YEAR, register({ registrationDate: day('2018-03-01') }), 'aktiebolag')).toBeNull()
  })

  it('says nothing of a registration after the year', () => {
    expect(firstYearStartDifference(YEAR, register({ registrationDate: day('2026-01-01') }), 'aktiebolag')).toBeNull()
  })

  it('compares the registration day for the forms registered under a company-law act only', () => {
    expect(firstYearStartDifference(YEAR, register(), 'ekonomisk_forening')?.source).toBe('registration')
    expect(firstYearStartDifference(YEAR, register(), 'enskild_firma')).toBeNull()
    expect(firstYearStartDifference(YEAR, register(), 'ideell_forening')).toBeNull()
  })

  it('lets the registered annual report for the year decide over the registration day', () => {
    const facts = register({
      financialReports: [report('2026-01-01', '2026-12-31'), report('2025-03-10', '2025-12-31')],
    })
    expect(firstYearStartDifference(YEAR, facts, 'aktiebolag')).toEqual({
      recorded: '2025-01-01',
      registered: '2025-03-10',
      source: 'annual_report',
    })
    expect(firstYearStartDifference({ ...YEAR, period_start: '2025-03-10' }, facts, 'aktiebolag')).toBeNull()
  })

  it('sees a year that starts after the annual report does', () => {
    const facts = register({
      registrationDate: day('2024-11-15'),
      financialReports: [report('2024-11-15', '2025-12-31')],
    })
    expect(firstYearStartDifference(YEAR, facts, 'aktiebolag')).toMatchObject({
      registered: '2024-11-15',
      source: 'annual_report',
    })
  })

  it('goes by the registration day past reports of other years, interim, undated and malformed ones', () => {
    const facts = register({
      financialReports: [
        report('2024-01-01', '2024-12-31'),
        report('2025-03-10', '2025-12-31', { isInterimReport: true }),
        report(null, null),
        null,
        'x',
      ],
    })
    expect(firstYearStartDifference(YEAR, facts, 'aktiebolag')).toMatchObject({
      registered: '2025-03-17',
      source: 'registration',
    })
  })

  it.each([undefined, null, 'soon', Number.NaN, Number.MAX_VALUE])(
    'says nothing when the registration day reads as %s',
    (registrationDate) => {
      expect(firstYearStartDifference(YEAR, register({ registrationDate }), 'aktiebolag')).toBeNull()
    },
  )
})

describe('readFirstYearStartDifference', () => {
  const mock = createQueuedMockSupabase()
  const supabase = mock.supabase as unknown as SupabaseClient
  const first = { id: 'p-2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false }
  const second = { id: 'p-2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false }
  const company = {
    entity_type: 'aktiebolag',
    snapshot_org_number: '5560125790',
    registration_date: day('2025-03-17'),
    financial_reports: [],
  }
  const settings = { org_number: '556012-5790', entity_type: 'aktiebolag' }

  beforeEach(() => mock.reset())

  it('reads the first year against the stored register snapshot', async () => {
    mock.enqueueMany([{ data: [second, first] }, { data: company }, { data: settings }])
    expect(await readFirstYearStartDifference(supabase, 'company-1', 'p-2025')).toEqual({
      recorded: '2025-01-01',
      registered: '2025-03-17',
      source: 'registration',
    })
  })

  it('reads the lookup stored at sign-up, which names no number', async () => {
    const lookup = { ...company, snapshot_org_number: null, financial_reports: null }
    mock.enqueueMany([{ data: [first] }, { data: lookup }, { data: settings }])
    expect(await readFirstYearStartDifference(supabase, 'company-1', 'p-2025')).toMatchObject({
      registered: '2025-03-17',
    })
  })

  it('says nothing about a year that is not the first', async () => {
    mock.enqueueMany([{ data: [first, second] }, { data: company }, { data: settings }])
    expect(await readFirstYearStartDifference(supabase, 'company-1', 'p-2026')).toBeNull()
  })

  it('says nothing about a closed year: its start only moves within the month', async () => {
    mock.enqueueMany([{ data: [{ ...first, is_closed: true }] }, { data: company }, { data: settings }])
    expect(await readFirstYearStartDifference(supabase, 'company-1', 'p-2025')).toBeNull()
  })

  it('gives the bokslut one warning, and says so when a read fails: silence would read as agreeing', async () => {
    mock.enqueueMany([{ data: [first] }, { data: company }, { data: settings }])
    expect(await firstYearStartWarnings(supabase, 'company-1', 'p-2025')).toEqual([
      expect.stringContaining('registrerades hos Bolagsverket 2025-03-17'),
    ])
    mock.reset()
    mock.enqueueMany([{ data: null, error: { message: 'timeout' } }])
    expect(await firstYearStartWarnings(supabase, 'company-1', 'p-2025')).toEqual([
      'Räkenskapsårets startdatum kunde inte jämföras med Bolagsverkets uppgifter. ' +
        'Är det företagets första räkenskapsår, kontrollera startdatumet innan året stängs.',
    ])
  })

  it('does not trust a snapshot of another company', async () => {
    mock.enqueueMany([
      { data: [first] },
      { data: { ...company, snapshot_org_number: '5566778899' } },
      { data: settings },
    ])
    expect(await readFirstYearStartDifference(supabase, 'company-1', 'p-2025')).toBeNull()
  })

  it('says nothing for a company without a snapshot', async () => {
    const none = {
      entity_type: 'aktiebolag',
      snapshot_org_number: null,
      registration_date: null,
      financial_reports: null,
    }
    mock.enqueueMany([{ data: [first] }, { data: none }, { data: settings }])
    expect(await readFirstYearStartDifference(supabase, 'company-1', 'p-2025')).toBeNull()
  })

  it('throws on a failed read: not knowing is not agreeing', async () => {
    mock.enqueueMany([{ data: null, error: { message: 'timeout' } }])
    await expect(readFirstYearStartDifference(supabase, 'company-1', 'p-2025')).rejects.toThrow('timeout')
    mock.reset()
    mock.enqueueMany([{ data: [first] }, { data: null, error: { message: 'timeout' } }, { data: settings }])
    await expect(readFirstYearStartDifference(supabase, 'company-1', 'p-2025')).rejects.toThrow('timeout')
  })
})

describe('firstYearStartSentence', () => {
  it('gives both days and where to correct the start', () => {
    const sentence = firstYearStartSentence({
      recorded: '2025-01-01',
      registered: '2025-03-17',
      source: 'registration',
    })
    expect(sentence).toContain(
      'börjar 2025-01-01 i Accounted, men företaget registrerades hos Bolagsverket 2025-03-17.',
    )
    expect(sentence).toContain('Inställningar > Bokföring och skatt > Räkenskapsår')
  })

  it('says to wait for the last import, to do it before the close, and where to turn when it is refused', () => {
    const { sie_first_year_starts_before_registration, sie_first_year_start_unlike_annual_report } = sv.import_notices
    const sentence = firstYearStartSentence({ recorded: '2025-01-01', registered: '2025-03-17', source: 'registration' })
    for (const text of [sentence, sie_first_year_starts_before_registration, sie_first_year_start_unlike_annual_report]) {
      expect(text).toContain('när allt för året är importerat, men innan året stängs')
      expect(text).toContain('Går det inte att ändra, kontakta supporten')
    }
  })

  it('names the annual report when that is what differs', () => {
    expect(
      firstYearStartSentence({ recorded: '2025-01-01', registered: '2025-03-10', source: 'annual_report' }),
    ).toContain('men årsredovisningen som är registrerad hos Bolagsverket för året börjar 2025-03-10.')
  })
})
