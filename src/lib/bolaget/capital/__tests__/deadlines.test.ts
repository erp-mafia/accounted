/**
 * The daily KU31 reminder for dividends paid in the ledger
 * (raiseLedgerKu31Deadlines): which companies get one, that every open one
 * of the year is handed to the writer to keep in step (also before the
 * ledger pays), and that a company keeping its own kontrolluppgifter
 * deadline gets none. The deadline writer is mocked; the reads go through
 * the table mock: the open reminders (a paged read) and the reminders of
 * the paying companies. Also the two steps a person's own action takes: the
 * reminder raised or opened again (syncKu31Deadline) and the one of a year a
 * dividend left, kept in place or removed (settleKu31Deadline).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
vi.mock('../../system-deadlines', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../system-deadlines')>()),
  writeSystemDeadline: vi.fn(),
}))
vi.mock('../dividends', () => ({ ku31YearHasDividend: vi.fn(), DECIDED_FROM_ACCOUNTS: ['2098', '2091'], EQUITY_PAYOUT_ACCOUNTS: ['2098', '2091'] }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-12-19',
}))

const { createServiceClient } = await import('@/lib/supabase/server')
const { writeSystemDeadline } = await import('../../system-deadlines')
const { ku31YearHasDividend } = await import('../dividends')
const { raiseLedgerKu31Deadlines, ku31DeadlineDraft, settleKu31Deadline, syncKu31Deadline, completeCapitalDeadlines } = await import('../deadlines')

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

/** Every company there is; the archived one only for a read that does not leave those out. */
const COMPANIES = [
  { id: PAID, entity_type: 'aktiebolag', archived_at: null },
  { id: REMINDED, entity_type: 'aktiebolag', archived_at: null },
  { id: OWN_KU, entity_type: 'aktiebolag', archived_at: null },
  { id: EF, entity_type: 'enskild_firma', archived_at: null },
  { id: ARCHIVED, entity_type: 'aktiebolag', archived_at: '2026-06-01T00:00:00Z' },
]
const companiesRead = (chain: { method: string; args: unknown[] }[]) => {
  const liveOnly = chain.some(({ method, args }) => method === 'is' && args[0] === 'archived_at' && args[1] === null)
  return { data: COMPANIES.filter((c) => !liveOnly || c.archived_at === null) }
}
const LEDGER_READS = ['companies_with_dividend_payouts', 'companies_with_dividend_decisions', 'companies_with_equity_payouts_among']
const TIMEOUT = { error: { message: 'statement timeout' } }
const QUIET_RUN = { year: 2026, raised: 0, reopened: 0, moved: 0, failed: 0, reasons: [], companies: [] }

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
  vi.mocked(ku31YearHasDividend).mockResolvedValue(true)
  mock = createTableMockSupabase({
    'rpc:companies_with_dividend_payouts': { data: [PAID, REMINDED, OWN_KU, EF, ARCHIVED].map((company_id) => ({ company_id })) },
    companies: companiesRead,
    company_settings: { data: [{ company_id: OWN_KU, kontrolluppgifter_enabled: true }, { company_id: PAID, kontrolluppgifter_enabled: false }] },
    deadlines: openAndExisting([STORED_REMINDER]),
    // The companies with a dividend of an earlier year that names its payout: only their books are looked into.
    dividends: {
      data: [
        { company_id: PAID, payment_date: '2024-05-20', payout_entry_id: 'p1', decision_entry_id: null },
        { company_id: REMINDED, payment_date: '2025-05-20', payout_entry_id: 'p2', decision_entry_id: null },
        { company_id: REMINDED, payment_date: '2027-01-15', payout_entry_id: null, decision_entry_id: 'd3' },
      ],
    },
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

  it('offers the file only for the inkomstår it can be made for; an earlier one is filed in the e-tjänst', () => {
    expect(ku31DeadlineDraft(2026).notes).toContain('Filen skapas under Företaget, Kapital, och lämnas i Skatteverkets e-tjänst Lämna kontrolluppgifter.')
    expect(ku31DeadlineDraft(2024).notes).toContain('Den lämnas i Skatteverkets e-tjänst Lämna kontrolluppgifter.')
    expect(ku31DeadlineDraft(2024).notes).not.toContain('Filen')
  })

  it('says nothing untrue of a payout nobody has dated, and where a dividend of an earlier year is given its day', () => {
    const { notes } = ku31DeadlineDraft(2026)
    expect(notes).toMatch(/^Utdelning har betalats ut eller kunnat lyftas under 2026\. /)
    expect(notes).toMatch(/Beslutades utdelningen ett tidigare år hör den normalt till KU31 för det året: ange beslutsdagen under Företaget, Kapital\.$/)
  })
})

describe('raiseLedgerKu31Deadlines', () => {
  it('asks for the payouts of the inkomstår to file: last year in January', async () => {
    await raiseLedgerKu31Deadlines(mock.supabase as never, '2027-01-10')
    expect(mock.findCall('rpc:companies_with_dividend_payouts', 'rpc')).toEqual([{ p_from: '2026-01-01', p_to: '2026-12-31' }])
    // And the decisions, from the accounts and of the sources the rule in dividends.ts and steps.ts names: never a copy in SQL.
    expect(mock.findCall('rpc:companies_with_dividend_decisions', 'rpc')).toEqual([
      { p_from: '2026-01-01', p_to: '2026-12-31', p_decided_from: ['2098', '2091'], p_not_events: ['storno', 'opening_balance', 'year_end', 'system'] },
    ])
    // And the payouts straight from eget kapital, from the same homes, of the companies that can get a reminder.
    expect(mock.findCalls('rpc:companies_with_equity_payouts_among', 'rpc')).toEqual([[
      { p_company_ids: [PAID, REMINDED, OWN_KU], p_from: '2026-01-01', p_to: '2026-12-31', p_paid_from: ['2098', '2091'], p_decided_from: ['2098', '2091'], p_not_events: ['storno', 'opening_balance', 'year_end', 'system'] },
    ]])
    // Both reads of the reminders are of the year's: one of another year stands for nothing here.
    expect(mock.findCalls('deadlines', 'eq').filter(([column]) => column === 'source_key')).toEqual([['source_key', 'bolaget:ku31:2026'], ['source_key', 'bolaget:ku31:2026']])
  })

  it.each(LEDGER_READS)('raises what the other two reads name when %s fails, and counts the failure with its reason', async (broken) => {
    for (const fn of LEDGER_READS) mock.setTable(`rpc:${fn}`, fn === broken ? TIMEOUT : { data: [{ company_id: PAID }] })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, raised: 1, moved: 1, failed: 1, reasons: [`${broken}: statement timeout`] })
    expect(vi.mocked(writeSystemDeadline).mock.calls.filter((c) => c[3] === null).map((c) => c[1])).toEqual([PAID])
  })

  it('asks about eget kapital a slice of the companies at a time, each company once, and a slice that fails leaves out only its own', async () => {
    // More companies than one answer holds, which PostgREST cuts at 1,000 rows without a word.
    const ids = Array.from({ length: 1_050 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    const [first, unread, last] = [ids[3]!, ids[120]!, ids[1_049]!]
    mock.setTable('companies', (chain) => {
      const [from, to] = chain.find(({ method }) => method === 'range')!.args as [number, number]
      return { data: ids.slice(from, Math.min(to + 1, from + 1_000)).map((id) => ({ id, entity_type: 'aktiebolag' })) }
    })
    mock.setTable('company_settings', { data: [] })
    mock.setTable('deadlines', { data: [] })
    mock.setTable('dividends', { data: [] })
    mock.setTable('rpc:companies_with_dividend_payouts', { data: [] })
    const asked: string[][] = []
    mock.setTable('rpc:companies_with_equity_payouts_among', (chain) => {
      const { p_company_ids: slice } = chain[0]!.args[0] as { p_company_ids: string[] }
      asked.push(slice)
      return slice.includes(unread) ? TIMEOUT : { data: [first, unread, last].filter((id) => slice.includes(id)).map((company_id) => ({ company_id })) }
    })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({
      ...QUIET_RUN, raised: 2, failed: 1, reasons: ['companies_with_equity_payouts_among: statement timeout'],
    })
    expect(asked.map((slice) => slice.length)).toEqual([...Array(10).fill(100), 50])
    expect(asked.flat()).toEqual(ids)
    // Pages are cut from one order, or a company could fall between two of them.
    expect(mock.findCalls('companies', 'order')).toEqual([['id'], ['id']])
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[1])).toEqual([first, last])
  })

  it('writes no second reminder for a company that has an open one, whichever reads name it', async () => {
    for (const fn of LEDGER_READS) mock.setTable(`rpc:${fn}`, { data: [{ company_id: REMINDED }] })
    mock.setTable('deadlines', openAndExisting([{ ...STORED_REMINDER, due_date: '2027-02-01' }]))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 0, reopened: 0, moved: 0, failed: 0 })
    for (const fn of LEDGER_READS.slice(0, 2)) mock.setTable(`rpc:${fn}`, { data: [] })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 0, reopened: 0, moved: 0, failed: 0 })
    expect(writeSystemDeadline).not.toHaveBeenCalled()
  })

  it('raises reminders when the open ones cannot be read to be kept in step, and names nobody when the companies cannot', async () => {
    mock.setTable('deadlines', (chain) => (chain.some((c) => c.method === 'range') ? TIMEOUT : { data: [] }))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, raised: 2, failed: 1, reasons: ['open reminders: statement timeout'] })
    vi.mocked(writeSystemDeadline).mockClear()
    mock.setTable('deadlines', { data: [] })
    mock.setTable('companies', TIMEOUT)
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, failed: 1, reasons: ['companies: statement timeout'] })
    expect(writeSystemDeadline).not.toHaveBeenCalled()
  })

  it('raises the reminder for a company named only by a payout from eget kapital when the year check finds a dividend there, never without it', async () => {
    mock.setTable('rpc:companies_with_dividend_payouts', { data: [] })
    mock.setTable('rpc:companies_with_equity_payouts_among', { data: [{ company_id: PAID }] })
    mock.setTable('deadlines', { data: [] })
    mock.setTable('dividends', { data: [] })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 1 })
    expect(vi.mocked(ku31YearHasDividend).mock.calls.map((c) => [c[1], c[2]])).toEqual([[PAID, 2026]])
    vi.mocked(ku31YearHasDividend).mockResolvedValue(false)
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 0 })
  })

  it('raises the reminder for an aktiebolag that has none, and only there', async () => {
    const result = await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')
    expect(result).toEqual({ ...QUIET_RUN, raised: 1, moved: 1 })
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

  it("raises none when the year's payouts pay a dividend reported in an earlier year: a late payout is no KU31 of its year", async () => {
    // A dividend decided at the 2024 stämma, paid out in 2026: taxed, and on KU31, for 2024 (IL 42 kap. 12 §; Skatteverket, KU31).
    vi.mocked(ku31YearHasDividend).mockImplementation(async (_supabase, companyId) => companyId !== PAID)
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 0, reopened: 0, moved: 1, failed: 0 })
    expect(vi.mocked(writeSystemDeadline).mock.calls.filter((c) => c[3] === null)).toEqual([])
    // One that has its reminder, or gets none for another reason, is not looked into.
    expect(vi.mocked(ku31YearHasDividend).mock.calls.map((c) => [c[1], c[2]])).toEqual([[PAID, 2026]])
  })

  it('raises it without a look into the books when no dividend of another year names a verifikat it may account for: nothing else can', async () => {
    vi.mocked(ku31YearHasDividend).mockResolvedValue(false)
    mock.setTable('dividends', { data: [] })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 1, reopened: 0, moved: 1, failed: 0 })
    expect(ku31YearHasDividend).not.toHaveBeenCalled()
    // One paged read for all the paying companies that can get a reminder.
    expect(mock.findCalls('dividends', 'in')).toEqual([['company_id', [PAID, REMINDED, OWN_KU]]])
    expect(mock.findCalls('dividends', 'or')).toEqual([['payout_entry_id.not.is.null,decision_entry_id.not.is.null']])
    expect(mock.findCalls('dividends', 'range')).toHaveLength(1)
  })

  it('never removes a reminder, not even of a year found empty', async () => {
    vi.mocked(ku31YearHasDividend).mockResolvedValue(false)
    await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')
    expect(mock.findCalls('deadlines', 'delete')).toEqual([])
  })

  const DECIDING = {
    company_settings: 'settings: company_settings read failed: statement timeout',
    deadlines: 'reminders there are: deadlines read failed: statement timeout',
    dividends: 'register: dividends read failed: statement timeout',
  }
  it.each([['company_settings'], ['deadlines'], ['dividends'], ['company_settings', 'deadlines', 'dividends']] as const)('raises none when what decides who may get one cannot be read, and reports it with what failed before: %s, %s, %s', async (...tables) => {
    mock.setTable('rpc:companies_with_dividend_decisions', TIMEOUT)
    // The open reminders, a paged read, are still there to be kept in step.
    for (const table of tables) mock.setTable(table, (chain) => (table === 'deadlines' && chain.some(({ method }) => method === 'range') ? { data: [STORED_REMINDER] } : TIMEOUT))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({
      ...QUIET_RUN, moved: 1, failed: 1 + tables.length, reasons: ['companies_with_dividend_decisions: statement timeout', ...tables.map((table) => DECIDING[table])],
    })
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[1])).toEqual([REMINDED])
  })

  it('looks into the books of a few companies at a time', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    mock.setTable('companies', { data: ids.map((id) => ({ id, entity_type: 'aktiebolag' })) })
    mock.setTable('rpc:companies_with_equity_payouts_among', { data: ids.map((company_id) => ({ company_id })) })
    for (const table of ['company_settings', 'deadlines', 'dividends']) mock.setTable(table, { data: [] })
    let [reading, most] = [0, 0]
    vi.mocked(ku31YearHasDividend).mockImplementation(async () => {
      most = Math.max(most, ++reading)
      await new Promise((resolve) => setTimeout(resolve, 1))
      reading -= 1
      return true
    })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, raised: 12 })
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[1]).sort()).toEqual(ids)
    expect(most).toBe(4)
  })

  it('counts a company whose year cannot be read as failed and goes on', async () => {
    mock.setTable('deadlines', { data: [] })
    mock.setTable('company_settings', { data: [] })
    vi.mocked(ku31YearHasDividend).mockRejectedValueOnce(new Error('dividends read failed'))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, raised: 2, failed: 1, reasons: ['reminder not raised: dividends read failed'], companies: [PAID] })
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
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 0, reopened: 0, moved: 1, failed: 0 })
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[1])).toEqual([REMINDED])
  })

  it('leaves a reminder already on the banking day alone', async () => {
    mock.setTable('deadlines', openAndExisting([{ ...STORED_REMINDER, due_date: '2027-02-01' }]))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 1, reopened: 0, moved: 0, failed: 0 })
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[1])).toEqual([PAID])
  })

  it('raises nothing outside the Bolaget rollout', async () => {
    vi.stubEnv('BOLAGET_COMPANY_IDS', '')
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toMatchObject({ raised: 0, reopened: 0, moved: 0, failed: 0 })
    expect(mock.findCalls('rpc:companies_with_equity_payouts_among', 'rpc')).toEqual([])
    expect(writeSystemDeadline).not.toHaveBeenCalled()
  })

  it('counts failed writes and goes on: each reason once, and every company left without', async () => {
    mock.setTable('deadlines', { data: [] })
    mock.setTable('company_settings', { data: [] })
    vi.mocked(writeSystemDeadline).mockImplementation(async (_service, companyId) => {
      if (companyId !== OWN_KU) throw new Error('insert failed', { cause: { code: '57014' } })
    })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, raised: 1, failed: 2, reasons: ['reminder not raised: insert failed'], companies: [PAID, REMINDED] })
  })

  it('counts an open reminder that could not be moved and still raises the others', async () => {
    vi.mocked(writeSystemDeadline).mockRejectedValueOnce(new Error('update failed'))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, raised: 1, failed: 1, reasons: ['reminder not moved: update failed'], companies: [REMINDED] })
  })

  it('counts a closed reminder that could not be opened again', async () => {
    const closed = { ...STORED_REMINDER, company_id: PAID, is_completed: true, completed_at: '2026-06-01T10:00:00Z' }
    mock.setTable('deadlines', (chain) => {
      if (chain.some(({ method }) => method === 'update')) return TIMEOUT
      return { data: chain.some(({ method }) => method === 'range') ? [] : [closed] }
    })
    mock.setTable('rpc:companies_with_dividend_payouts', { data: [{ company_id: PAID }] })
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, failed: 1, reasons: [expect.stringContaining('statement timeout')], companies: [PAID] })
    expect(writeSystemDeadline).not.toHaveBeenCalled()
  })

  it('takes a reminder somebody else raised while the run went on as there, not as a failure', async () => {
    mock.setTable('deadlines', { data: [] })
    mock.setTable('company_settings', { data: [] })
    vi.mocked(writeSystemDeadline).mockRejectedValueOnce(new Error('deadline insert failed: duplicate key value', { cause: { code: '23505' } }))
    expect(await raiseLedgerKu31Deadlines(mock.supabase as never, '2026-12-02')).toEqual({ ...QUIET_RUN, raised: 2 })
  })
})

describe('settleKu31Deadline: the payout year\'s reminder once its payout is reported in an earlier year', () => {
  let opCtx: OperationContext
  const warn = vi.fn()

  beforeEach(() => {
    mock.setTable('ku31_filings', { data: null })
    mock.setTable('deadlines', { data: null })
    vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
    vi.mocked(ku31YearHasDividend).mockResolvedValue(false)
    opCtx = { supabase: mock.supabase as never, companyId: PAID, userId: 'u1', log: { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  })

  it('removes the open reminder of a year whose KU31 has nothing left and no file was made for, never completes it', async () => {
    await settleKu31Deadline(opCtx, 2026)
    expect(vi.mocked(ku31YearHasDividend).mock.calls.map((c) => [c[1], c[2]])).toEqual([[PAID, 2026]])
    expect(mock.findCalls('ku31_filings', 'eq')).toEqual([['company_id', PAID], ['income_year', 2026]])
    expect(mock.findCalls('deadlines', 'delete')).toHaveLength(1)
    expect(mock.findCalls('deadlines', 'eq')).toEqual([['company_id', PAID], ['source_key', 'bolaget:ku31:2026'], ['is_completed', false]])
    expect(mock.findCalls('deadlines', 'is')).toEqual([['dismissed_at', null]])
    // Nor one a person set to in progress or submitted.
    expect(mock.findCalls('deadlines', 'in')).toEqual([['status', ['upcoming', 'action_needed', 'overdue']]])
    expect(mock.payloads('deadlines', 'update')).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('lets a dividend the year gets later raise the reminder again', async () => {
    await settleKu31Deadline(opCtx, 2026)
    mock.setTable('company_settings', { data: { kontrolluppgifter_enabled: false } })
    await syncKu31Deadline(opCtx, 2026)
    const [, companyId, draft, row] = vi.mocked(writeSystemDeadline).mock.calls[0]!
    expect([companyId, draft.sourceKey, row]).toEqual([PAID, 'bolaget:ku31:2026', null])
  })

  it('leaves it, or raises the one nobody had, while the year still has a dividend to report', async () => {
    vi.mocked(ku31YearHasDividend).mockResolvedValue(true)
    mock.setTable('company_settings', { data: { kontrolluppgifter_enabled: false } })
    await settleKu31Deadline(opCtx, 2026)
    expect(mock.findCalls('deadlines', 'delete')).toEqual([])
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => [c[1], c[2].sourceKey, c[3]])).toEqual([[PAID, 'bolaget:ku31:2026', null]])
  })

  it('leaves it when a KU31 file was made for the year: the next file may owe a borttag', async () => {
    mock.setTable('ku31_filings', { data: { last_generated_at: '2027-01-20T10:00:00Z' } })
    await settleKu31Deadline(opCtx, 2026)
    expect(mock.findCalls('deadlines', 'delete')).toEqual([])
  })

  it('logs a failed read and leaves the reminder as it is', async () => {
    mock.setTable('ku31_filings', { data: null, error: { message: 'timeout' } })
    await settleKu31Deadline(opCtx, 2026)
    expect(mock.findCalls('deadlines', 'delete')).toEqual([])
    expect(warn).toHaveBeenCalled()
  })

  it('logs a refused delete', async () => {
    mock.setTable('deadlines', { data: null, error: { message: 'statement timeout' } })
    await settleKu31Deadline(opCtx, 2026)
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: expect.stringContaining('statement timeout') }))
  })
})

describe('syncKu31Deadline: whether the year of a dividend has its reminder', () => {
  let opCtx: OperationContext
  const CLOSED = { ...STORED_REMINDER, is_completed: true, completed_at: '2027-01-20T12:00:00Z', status: 'confirmed' }

  beforeEach(() => {
    mock.setTable('company_settings', { data: { kontrolluppgifter_enabled: false } })
    mock.setTable('deadlines', { data: null })
    vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
    opCtx = { supabase: mock.supabase as never, companyId: PAID, userId: 'u1', log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  })

  it('says yes once it is written, and when the kontrolluppgifter deadline stands for it', async () => {
    expect(await syncKu31Deadline(opCtx, 2026)).toBe(true)
    expect(writeSystemDeadline).toHaveBeenCalledTimes(1)
    mock.setTable('company_settings', { data: { kontrolluppgifter_enabled: true } })
    expect(await syncKu31Deadline(opCtx, 2026, Infinity)).toBe(true)
    expect(await syncKu31Deadline(opCtx, 2027)).toBe(true)
    expect(writeSystemDeadline).toHaveBeenCalledTimes(1)
  })

  it('writes the one of a year before the one to file, which the kontrolluppgifter deadline never covers', async () => {
    mock.setTable('company_settings', { data: { kontrolluppgifter_enabled: true } })
    expect(await syncKu31Deadline(opCtx, 2025)).toBe(true)
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[2].sourceKey)).toEqual(['bolaget:ku31:2025'])
  })

  it('says no when it could not be read, written or opened again', async () => {
    vi.mocked(writeSystemDeadline).mockRejectedValueOnce(new Error('deadline insert failed'))
    expect(await syncKu31Deadline(opCtx, 2026)).toBe(false)
    mock.setTable('deadlines', { data: null, error: { message: 'statement timeout' } })
    expect(await syncKu31Deadline(opCtx, 2026)).toBe(false)
    mock.setTable('deadlines', (chain) => (chain.some((c) => c.method === 'update') ? { data: null, error: { message: 'statement timeout' } } : { data: CLOSED }))
    expect(await syncKu31Deadline(opCtx, 2026, Infinity)).toBe(false)
  })

  it('hands a closed one to the writer, which leaves it, unless it was closed before the dividend was known', async () => {
    mock.setTable('deadlines', { data: CLOSED })
    await syncKu31Deadline(opCtx, 2026)
    await syncKu31Deadline(opCtx, 2026, Date.parse('2027-01-20T12:00:00Z'))
    expect(vi.mocked(writeSystemDeadline).mock.calls.map((c) => c[3])).toEqual([CLOSED, CLOSED])
    expect(mock.payloads('deadlines', 'update')).toEqual([])

    const filters: unknown[] = []
    mock.setTable('deadlines', (chain) => {
      if (chain.some((c) => c.method === 'update')) filters.push(...chain.filter((c) => c.method === 'eq').map((c) => c.args))
      return { data: CLOSED }
    })
    await syncKu31Deadline(opCtx, 2026, Date.parse('2027-01-20T12:00:01Z'))
    const { title, dueOn } = ku31DeadlineDraft(2026)
    expect(mock.payloads('deadlines', 'update')).toEqual([
      expect.objectContaining({ title, due_date: dueOn, is_completed: false, completed_at: null, dismissed_at: null }),
    ])
    expect(filters).toEqual([['company_id', PAID], ['id', CLOSED.id]])
  })

  it('completes one as filed on a person\'s word, a registration as confirmed', async () => {
    await completeCapitalDeadlines(opCtx, 'bolaget:ku31:2024', 'submitted')
    await completeCapitalDeadlines(opCtx, 'bolaget:capital:c1:registration')
    expect(mock.payloads('deadlines', 'update')).toEqual([
      expect.objectContaining({ is_completed: true, status: 'submitted' }),
      expect.objectContaining({ is_completed: true, status: 'confirmed' }),
    ])
  })
})
