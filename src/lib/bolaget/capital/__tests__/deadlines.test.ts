/**
 * The daily KU31 reminder for dividends paid in the ledger
 * (raiseLedgerKu31Deadlines): which companies get one, and that one already
 * there, or a company that keeps its own kontrolluppgifter deadline, is left
 * alone. The deadline writer is mocked; the reads go through the table mock.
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
    deadlines: { data: [{ company_id: REMINDED }] },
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
    expect(result).toEqual({ year: 2026, raised: 1, failed: 0 })
    expect(writeSystemDeadline).toHaveBeenCalledTimes(1)
    const [, companyId, draft, row, today] = vi.mocked(writeSystemDeadline).mock.calls[0]!
    expect(companyId).toBe(PAID)
    expect(draft).toEqual(ku31DeadlineDraft(2026))
    expect(draft).toMatchObject({ sourceKey: 'bolaget:ku31:2026', dueOn: '2027-01-31' })
    expect(row).toBeNull()
    expect(today).toBe('2026-12-02')
  })

  it('raises nothing outside the Bolaget rollout', async () => {
    vi.stubEnv('BOLAGET_COMPANY_IDS', '')
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ year: 2026, raised: 0, failed: 0 })
    expect(mock.tables()).not.toContain('companies')
    expect(writeSystemDeadline).not.toHaveBeenCalled()
  })

  it('counts a failed insert and goes on', async () => {
    mock.setTable('deadlines', { data: [] })
    mock.setTable('company_settings', { data: [] })
    vi.mocked(writeSystemDeadline).mockRejectedValueOnce(new Error('insert failed'))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ year: 2026, raised: 2, failed: 1 })
  })

  it('throws when the payouts cannot be read, so the run reports it', async () => {
    mock.setTable('rpc:companies_with_dividend_payouts', { error: { message: 'statement timeout' } })
    await expect(raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).rejects.toThrow(/companies_with_dividend_payouts/)
  })
})
