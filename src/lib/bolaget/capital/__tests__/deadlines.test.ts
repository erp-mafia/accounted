/**
 * The daily KU31 reminder for dividends paid in the ledger
 * (raiseLedgerKu31Deadlines): which companies get one, that every open one
 * of the year is handed to the writer to keep in step (also before the
 * ledger pays), and that a company keeping its own kontrolluppgifter
 * deadline gets none. The deadline writer is mocked; the reads go through
 * the table mock: the open reminders (a paged read) and the reminders of
 * the paying companies.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
vi.mock('../../system-deadlines', () => ({ writeSystemDeadline: vi.fn() }))

const { writeSystemDeadline } = await import('../../system-deadlines')
const { raiseLedgerKu31Deadlines, ku31DeadlineDraft } = await import('../deadlines')

const PAID = '00000000-0000-4000-8000-00000000c001'
const REMINDED = '00000000-0000-4000-8000-00000000c002'
const OWN_KU = '00000000-0000-4000-8000-00000000c003'
const EF = '00000000-0000-4000-8000-00000000c004'
const ARCHIVED = '00000000-0000-4000-8000-00000000c005'

/** A reminder raised during 2026 with the unmoved 31 January. */
const STORED_REMINDER = {
  id: '00000000-0000-4000-8000-0000000000d1',
  company_id: REMINDED,
  due_date: '2027-01-31',
  title: 'Kontrolluppgift KU31 (utdelning) för inkomstår 2026',
  is_completed: false,
  dismissed_at: null,
  status: 'upcoming',
}

/** The paged read of open reminders gets `open`; the read of the paying companies' reminders gets their ids. */
function openAndExisting(open: Array<typeof STORED_REMINDER>) {
  return (chain: { method: string }[]) =>
    chain.some((c) => c.method === 'range') ? { data: open } : { data: open.map(({ company_id }) => ({ company_id })) }
}

let mock: ReturnType<typeof createTableMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('BOLAGET_COMPANY_IDS', '*')
  vi.mocked(writeSystemDeadline).mockResolvedValue(undefined)
  mock = createTableMockSupabase({
    'rpc:companies_with_dividend_payouts': { data: [PAID, REMINDED, OWN_KU, EF, ARCHIVED].map((company_id) => ({ company_id })) },
    companies: {
      data: [
        { id: PAID, entity_type: 'aktiebolag', archived_at: null },
        { id: REMINDED, entity_type: 'aktiebolag', archived_at: null },
        { id: OWN_KU, entity_type: 'aktiebolag', archived_at: null },
        { id: EF, entity_type: 'enskild_firma', archived_at: null },
        { id: ARCHIVED, entity_type: 'aktiebolag', archived_at: '2026-06-01T00:00:00Z' },
      ],
    },
    company_settings: { data: [{ company_id: OWN_KU, kontrolluppgifter_enabled: true }, { company_id: PAID, kontrolluppgifter_enabled: false }] },
    deadlines: openAndExisting([STORED_REMINDER]),
  })
})

describe('ku31DeadlineDraft: 31 January, moved to the next banking day like the kontrolluppgifter row', () => {
  it('inkomstår 2026: Sunday 31 January 2027 moves to Monday 1 February, and the note says why', () => {
    const draft = ku31DeadlineDraft(2026)
    expect(draft.dueOn).toBe('2027-02-01')
    expect(draft.notes).toContain('senast den 1 februari 2027')
    expect(draft.notes).toContain('den 31 januari infaller på en helg')
  })

  it('inkomstår 2023: Wednesday 31 January 2024 stays', () => {
    const draft = ku31DeadlineDraft(2023)
    expect(draft.dueOn).toBe('2024-01-31')
    expect(draft.notes).toContain('senast den 31 januari 2024 (24 kap. 1 § skatteförfarandelagen). ')
    expect(draft.notes).not.toContain('helg')
  })
})

describe('raiseLedgerKu31Deadlines', () => {
  it('asks for the payouts of the inkomstår to file: last year in January', async () => {
    await raiseLedgerKu31Deadlines(mock.supabase as never, '2027-01-10')
    expect(mock.findCall('rpc:companies_with_dividend_payouts', 'rpc')).toEqual([{ p_from: '2026-01-01', p_to: '2026-12-31' }])
    expect(mock.findCalls('deadlines', 'eq')).toContainEqual(['source_key', 'bolaget:ku31:2026'])
  })

  it('raises the reminder for an aktiebolag that has none, and only there', async () => {
    const result = await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')
    expect(result).toEqual({ year: 2026, raised: 1, moved: 1, failed: 0 })
    const [, companyId, draft, row, today] = vi.mocked(writeSystemDeadline).mock.calls.find((c) => c[1] === PAID && c[3] === null)!
    expect(companyId).toBe(PAID)
    expect(draft).toEqual(ku31DeadlineDraft(2026))
    expect(draft).toMatchObject({ sourceKey: 'bolaget:ku31:2026', dueOn: '2027-02-01' })
    expect(row).toBeNull()
    expect(today).toBe('2026-12-02')
    const written = vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[1])
    expect(written).not.toContain(OWN_KU)
    expect(written).not.toContain(EF)
    expect(written).not.toContain(ARCHIVED)
  })

  it('hands an open reminder stored on 31 January to the writer, which moves it to 1 February', async () => {
    await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')
    const calls = vi.mocked(writeSystemDeadline).mock.calls.filter((c) => c[1] === REMINDED)
    expect(calls).toHaveLength(1)
    const [, , draft, row] = calls[0]!
    const { company_id: _company, ...stored } = STORED_REMINDER
    expect(row).toEqual(stored)
    expect(draft).toMatchObject({ dueOn: '2027-02-01' })
    expect(mock.findCalls('deadlines', 'select')).toContainEqual(['id, company_id, due_date, title, is_completed, dismissed_at, status'])
    expect(mock.findCalls('deadlines', 'eq')).toContainEqual(['is_completed', false])
    expect(mock.findCalls('deadlines', 'is')).toContainEqual(['dismissed_at', null])
  })

  it('moves an open reminder of a dividend booked in the register before the ledger pays it', async () => {
    mock.setTable('rpc:companies_with_dividend_payouts', { data: [] })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ year: 2026, raised: 0, moved: 1, failed: 0 })
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[1])).toEqual([REMINDED])
  })

  it('leaves a reminder already on the banking day alone', async () => {
    mock.setTable('deadlines', openAndExisting([{ ...STORED_REMINDER, due_date: '2027-02-01' }]))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ year: 2026, raised: 1, moved: 0, failed: 0 })
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[1])).toEqual([PAID])
  })

  it('raises nothing outside the Bolaget rollout', async () => {
    vi.stubEnv('BOLAGET_COMPANY_IDS', '')
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ year: 2026, raised: 0, moved: 0, failed: 0 })
    expect(mock.tables()).not.toContain('companies')
    expect(writeSystemDeadline).not.toHaveBeenCalled()
  })

  it('counts a failed insert and goes on', async () => {
    mock.setTable('deadlines', { data: [] })
    mock.setTable('company_settings', { data: [] })
    vi.mocked(writeSystemDeadline).mockRejectedValueOnce(new Error('insert failed'))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ year: 2026, raised: 2, moved: 0, failed: 1 })
  })

  it('throws when the payouts cannot be read, so the run reports it', async () => {
    mock.setTable('rpc:companies_with_dividend_payouts', { error: { message: 'statement timeout' } })
    await expect(raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).rejects.toThrow(/companies_with_dividend_payouts/)
  })
})
