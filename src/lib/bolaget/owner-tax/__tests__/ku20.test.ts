/**
 * KU20 and the kontrolluppgifter an earlier downloaded file carried: the
 * status lists what the next file withdraws, a year whose interest is all
 * gone still gets a file of borttag only, and the file records what it
 * carried. The registers, the people module, the identifiers and the admin
 * check are mocked; the XML is the real builder's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import { luhnValid } from '../../capital/ku31-xml'

vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: vi.fn() }))
vi.mock('../loans', () => ({ loadOwnerLoans: vi.fn(), loadLoanInterest: vi.fn(), famansForYear: vi.fn(), OWNER_INTEREST_WITHHOLDING: 0.3 }))
vi.mock('../insiders', () => ({ loadInsiderTimeline: vi.fn() }))
vi.mock('@/lib/bolaget/people', () => ({ loadRegisterParties: vi.fn(), loadFullPersonnummer: vi.fn() }))
vi.mock('@/lib/bolaget/capital/ku-file-identifiers', () => ({ loadKuWithdrawals: vi.fn(), loadKuBorttag: vi.fn(), recordKuFile: vi.fn() }))
vi.mock('@/lib/bolaget/capital/ku31', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/bolaget/capital/ku31')>()
  return {
    ...real,
    loadKu31Settings: vi.fn(),
    companyIdentity: vi.fn(),
    stockholmTimestamp: () => '2027-01-10T09:30:00',
  }
})

const { requireCompanyAdmin } = await import('@/lib/operations/access')
const { loadOwnerLoans, loadLoanInterest, famansForYear } = await import('../loans')
const { loadInsiderTimeline } = await import('../insiders')
const { loadRegisterParties, loadFullPersonnummer } = await import('@/lib/bolaget/people')
const { loadKuWithdrawals, loadKuBorttag, recordKuFile } = await import('@/lib/bolaget/capital/ku-file-identifiers')
const { loadKu31Settings, companyIdentity } = await import('@/lib/bolaget/capital/ku31')
const { loadKu20Status, generateKu20File } = await import('../ku20')

function withCheck(nine: string): string {
  for (let d = 0; d <= 9; d += 1) if (luhnValid(`${nine}${d}`)) return `${nine}${d}`
  throw new Error('no check digit')
}

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const ANNA = '00000000-0000-4000-8000-0000000b0001'
const LOAN = '00000000-0000-4000-8000-0000000e0001'
const ORG = withCheck('556000000')
const ANNA_PNR = `19${withCheck('800101123')}`
const OLD_PNR = `19${withCheck('750615234')}`

const WITHDRAWAL = {
  id: 'w1',
  specification_number: 2,
  identity: 'XXXXXXXX-2342',
  name: 'Bo Ek',
  party_id: null,
  last_in_file_at: '2026-12-01T10:00:00.000Z',
  withdrawn_in_file_at: null,
  never_filed: false,
}

let mock: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext
const specRows: Array<{ party_id: string; specification_number: number }> = []

function setup(interest: number | null) {
  specRows.length = 0
  mock = createTableMockSupabase({
    ku20_specification_numbers: (chain) => {
      const insert = chain.find((c) => c.method === 'insert')
      if (insert) {
        specRows.push(insert.args[0] as (typeof specRows)[number])
        return { data: null }
      }
      return { data: [...specRows] }
    },
  })
  ctx = { supabase: mock.supabase as never, companyId: COMPANY, userId: USER, log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  vi.mocked(loadOwnerLoans).mockResolvedValue([{ id: LOAN, party_id: ANNA, direction: 'borrows', status: 'active', relation: 'owner' }] as never)
  vi.mocked(loadLoanInterest).mockResolvedValue(interest === null ? [] : ([{ owner_loan_id: LOAN, income_year: 2026, interest_amount: interest, tax_withheld: interest * 0.3 }] as never))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireCompanyAdmin).mockResolvedValue(null)
  vi.mocked(famansForYear).mockResolvedValue({ famansforetag: true, confirmed: true })
  vi.mocked(loadInsiderTimeline).mockResolvedValue((() => ({ holders: new Map([[ANNA, 100]]), board: new Set(), ceo: new Set() })) as never)
  vi.mocked(loadKu31Settings).mockResolvedValue({ contact_name: 'Anna Ek', contact_phone: '0701234567', contact_email: 'anna@exempel.se' } as never)
  vi.mocked(companyIdentity).mockResolvedValue({ name: 'Exempel AB', org_number: ORG })
  vi.mocked(loadRegisterParties).mockImplementation(async (_c, ids) =>
    new Map((ids as string[]).map((id) => [id, { party_id: id, name: 'Anna Ek', kind: 'person', org_number: null, personnummer_masked: 'XXXXXXXX-1231', foreign_id_masked: null, birth_date: null, address: null, email: null }])) as never,
  )
  vi.mocked(loadFullPersonnummer).mockResolvedValue(new Map([[ANNA, `${ANNA_PNR.slice(0, 8)}-${ANNA_PNR.slice(8)}`]]))
  vi.mocked(loadKuWithdrawals).mockResolvedValue([])
  vi.mocked(loadKuBorttag).mockResolvedValue([])
})

describe('loadKu20Status: kontrolluppgifter an earlier file carried', () => {
  it('lists what the next file withdraws, compared by the lenders already numbered', async () => {
    setup(8_000)
    specRows.push({ party_id: ANNA, specification_number: 1 })
    vi.mocked(loadKuWithdrawals).mockResolvedValue([WITHDRAWAL])
    const status = await loadKu20Status(ctx, 2026)
    expect(status.withdrawals).toEqual([WITHDRAWAL])
    expect(loadKuWithdrawals).toHaveBeenCalledWith(COMPANY, 'KU20', 2026, [{ party_id: ANNA, specification_number: 1, name: 'Anna Ek' }])
  })

  it('a year whose interest is gone after a file still gets one, of borttag only; one said never filed does not', async () => {
    setup(null)
    vi.mocked(loadKuWithdrawals).mockResolvedValue([WITHDRAWAL])
    expect((await loadKu20Status(ctx, 2026)).blockers.map((b) => b.code)).not.toContain('KU20_NO_RECIPIENTS')
    vi.mocked(loadKuWithdrawals).mockResolvedValue([{ ...WITHDRAWAL, never_filed: true }])
    expect((await loadKu20Status(ctx, 2026)).blockers.map((b) => b.code)).toContain('KU20_NO_RECIPIENTS')
  })
})

describe('generateKu20File: borttag', () => {
  it('withdraws first what an earlier file carried, then records what this file carried', async () => {
    setup(8_000)
    vi.mocked(loadKuBorttag).mockResolvedValue([{ id: 'w1', identity: OLD_PNR, specification_number: 2 }])
    const outcome = await generateKu20File(ctx, 2026)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data).toMatchObject({ recipients: 1, withdrawals: 1 })
    const xml = outcome.data.xml
    expect(xml.indexOf('<ku:Borttag faltkod="205">1</ku:Borttag>')).toBeLessThan(xml.indexOf('<ku:RanteinkomstEjKonto'))
    expect(xml).toContain(`<ku:Inkomsttagare faltkod="215">${OLD_PNR}</ku:Inkomsttagare>`)
    expect(recordKuFile).toHaveBeenCalledWith(ctx, 'KU20', 2026, [{ party_id: ANNA, specification_number: 1, name: 'Anna Ek' }], ['w1'])
  })

  it('a file of borttag only when the year\'s interest is gone', async () => {
    setup(null)
    vi.mocked(loadKuWithdrawals).mockResolvedValue([WITHDRAWAL])
    vi.mocked(loadKuBorttag).mockResolvedValue([{ id: 'w1', identity: OLD_PNR, specification_number: 2 }])
    const outcome = await generateKu20File(ctx, 2026)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data).toMatchObject({ recipients: 0, withdrawals: 1, total_reported: 0 })
    expect(outcome.data.xml.match(/<ku:KU20>/g)).toHaveLength(1)
    expect(recordKuFile).toHaveBeenCalledWith(ctx, 'KU20', 2026, [], ['w1'])
  })

  it('refuses when a withdrawn kontrolluppgift\'s personnummer does not read, and records nothing', async () => {
    setup(8_000)
    vi.mocked(loadKuBorttag).mockResolvedValue(null)
    expect(await generateKu20File(ctx, 2026)).toMatchObject({ ok: false, code: 'KU20_NOT_READY', details: { blockers: [{ code: 'KU20_BORTTAG_UNREADABLE' }] } })
    expect(recordKuFile).not.toHaveBeenCalled()
  })
})
