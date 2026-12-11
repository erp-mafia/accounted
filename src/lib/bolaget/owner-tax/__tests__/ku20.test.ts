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
import type { PartyAddress } from '../../types'
import { luhnValid } from '../../capital/ku31-xml'

vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: vi.fn() }))
vi.mock('../loans', () => ({ loadOwnerLoans: vi.fn(), loadLoanInterest: vi.fn(), famansForYear: vi.fn(), OWNER_INTEREST_WITHHOLDING: 0.3 }))
vi.mock('../insiders', () => ({ loadInsiderTimeline: vi.fn() }))
vi.mock('@/lib/bolaget/people', () => ({ loadRegisterParties: vi.fn(), loadFullPersonnummer: vi.fn(), loadForeignTaxIds: vi.fn(), loadSavedCountries: vi.fn() }))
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
const { loadRegisterParties, loadFullPersonnummer, loadForeignTaxIds, loadSavedCountries } = await import('@/lib/bolaget/people')
const { loadKuWithdrawals, loadKuBorttag, recordKuFile } = await import('@/lib/bolaget/capital/ku-file-identifiers')
const { loadKu31Settings, companyIdentity } = await import('@/lib/bolaget/capital/ku31')
const { loadKu20Status, generateKu20File, generateKu20Statements, ku20StatusForMember } = await import('../ku20')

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
  vi.mocked(loadForeignTaxIds).mockResolvedValue(new Map())
  vi.mocked(loadSavedCountries).mockResolvedValue(new Map())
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

/**
 * A lender living abroad (a postal address outside Sweden). Skatteverket:
 * the KU states name, address and its country (216-221), and "Du ska alltid
 * fylla i TIN för den som är obegränsat skattskyldig i Sverige och som bor i
 * ett annat land" (252, 076; SFF 11 c §).
 */
describe('KU20 for a lender living abroad', () => {
  const OSLO: PartyAddress = { line1: 'Storgata 1', line2: null, postal_code: '0155', city: 'Oslo', country: 'NO' }
  function lenderAbroad(address: PartyAddress | null, tin: { tin_masked: string | null; tin_country: string | null }, name = 'Anna Ek', savedCountry = address?.country ?? null) {
    vi.mocked(loadRegisterParties).mockImplementation(async (_c, ids) =>
      new Map((ids as string[]).map((id) => [id, { party_id: id, name, kind: 'person', org_number: null, personnummer_masked: 'XXXXXXXX-1231', foreign_id_masked: null, birth_date: null, address, email: null, ...tin }])) as never,
    )
    vi.mocked(loadSavedCountries).mockImplementation(async (_c, ids) => {
      const out = new Map<string, string>()
      if (savedCountry) for (const id of ids) out.set(id, savedCountry)
      return out
    })
  }

  it('asks for the address and the TIN before the file can be made', async () => {
    setup(8_000)
    lenderAbroad({ ...OSLO, line1: null }, { tin_masked: null, tin_country: null })
    const status = await loadKu20Status(ctx, 2026)
    expect(status.blockers.map((b) => b.code)).toEqual(['KU20_ADDRESS_ABROAD_MISSING', 'KU20_TIN_MISSING'])
    expect(status.ready).toBe(false)
  })

  it('writes the address with its country and the full TIN with its country', async () => {
    setup(8_000)
    lenderAbroad(OSLO, { tin_masked: 'XXXXXXX2345', tin_country: 'NO' })
    vi.mocked(loadForeignTaxIds).mockResolvedValue(new Map([[ANNA, { tin: '01017012345', tin_country: 'NO' }]]))
    const outcome = await generateKu20File(ctx, 2026)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    const xml = outcome.data.xml
    expect(xml).toContain('<ku:Gatuadress faltkod="218">Storgata 1</ku:Gatuadress>')
    expect(xml).toContain('<ku:LandskodPostort faltkod="221">NO</ku:LandskodPostort>')
    expect(xml).toContain('<ku:TIN faltkod="252">01017012345</ku:TIN>')
    expect(xml).toContain('<ku:LandskodTIN faltkod="076">NO</ku:LandskodTIN>')
  })

  it('leaves a lender in Sweden as before', async () => {
    setup(8_000)
    const status = await loadKu20Status(ctx, 2026)
    expect(status.blockers).toEqual([])
  })

  it('refuses a member the recipient statements without saying where the lender lives', async () => {
    setup(8_000)
    lenderAbroad({ ...OSLO, line1: null }, { tin_masked: null, tin_country: null })
    vi.mocked(requireCompanyAdmin).mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN', messageSv: '' })
    const outcome = await generateKu20Statements(ctx, 2026)
    expect(outcome).toMatchObject({ ok: false, code: 'KU20_NOT_READY' })
    expect(JSON.stringify(outcome)).not.toMatch(/utomlands|TIN/)
    // An owner or admin is told what is missing.
    const forAdmin = await generateKu20Statements(ctx, 2026)
    expect(JSON.stringify(forAdmin)).toContain('utomlands')
  })

  it('tells a member or viewer that the particulars need completing, not where the lender lives', async () => {
    setup(8_000)
    lenderAbroad({ ...OSLO, line1: null }, { tin_masked: null, tin_country: null })
    const status = await loadKu20Status(ctx, 2026)
    const forMember = ku20StatusForMember(status)
    expect(forMember.blockers).toEqual([
      expect.objectContaining({ code: 'KU20_PERSON_DETAILS_MISSING', party_id: ANNA }),
    ])
    expect(JSON.stringify(forMember)).not.toMatch(/utomlands|TIN|landskod/i)
    expect(forMember.ready).toBe(false)
    // Every other blocker reaches a member as it is.
    const other = { ...status, blockers: [{ code: 'KU20_CONTACT_MISSING', message_sv: 'Ange kontaktperson.' }] }
    expect(ku20StatusForMember(other).blockers).toEqual(other.blockers)
  })

  it('sends every lender to the KU20 row for the particulars, not to the aktiebok, which names only holders', async () => {
    setup(8_000)
    lenderAbroad({ ...OSLO, line1: null }, { tin_masked: null, tin_country: null }, 'Anna')
    vi.mocked(loadRegisterParties).mockImplementation(async (_c, ids) =>
      new Map((ids as string[]).map((id) => [id, { party_id: id, name: 'Anna', kind: 'person', org_number: null, personnummer_masked: null, foreign_id_masked: null, birth_date: null, address: { ...OSLO, line1: null }, email: null, tin_masked: null, tin_country: null }])) as never,
    )
    const status = await loadKu20Status(ctx, 2026)
    expect(status.blockers.map((b) => b.code)).toEqual(['KU20_PERSONNUMMER_MISSING', 'KU20_NAME_ABROAD_MISSING', 'KU20_ADDRESS_ABROAD_MISSING', 'KU20_TIN_MISSING'])
    for (const b of status.blockers) {
      expect(b.message_sv).toContain('under Bolaget, Ägarskatt (Uppgifter på mottagarens rad under KU20)')
      expect(b.message_sv).not.toContain('Aktiebok')
    }
    // A member reads the same place, without where the lender lives.
    const forMember = ku20StatusForMember(status)
    expect(forMember.blockers.find((b) => b.code === 'KU20_PERSON_DETAILS_MISSING')?.message_sv).toContain('Uppgifter på mottagarens rad under KU20')
  })

  it('asks for the country of a TIN also for a lender in Sweden, as the file does', async () => {
    setup(8_000)
    lenderAbroad(null, { tin_masked: 'XXXXXXX2345', tin_country: null })
    const status = await loadKu20Status(ctx, 2026)
    expect(status.blockers.map((b) => b.code)).toEqual(['KU20_TIN_COUNTRY_MISSING'])
    expect(status.ready).toBe(false)
  })

  it('treats a lender as abroad on the saved country alone, with no street, postnummer or postort', async () => {
    setup(8_000)
    // The register gives no address when only the country is saved.
    lenderAbroad(null, { tin_masked: null, tin_country: null }, 'Anna Ek', 'NO')
    const status = await loadKu20Status(ctx, 2026)
    expect(status.blockers.map((b) => b.code)).toEqual(['KU20_ADDRESS_ABROAD_MISSING', 'KU20_TIN_MISSING'])
    expect(status.ready).toBe(false)
  })

  it('holds the name and address to the limits the file holds them to', async () => {
    setup(8_000)
    const tin = { tin_masked: 'XXXXXXX2345', tin_country: 'NO' }
    lenderAbroad({ ...OSLO, line1: 'S'.repeat(50) }, tin)
    expect((await loadKu20Status(ctx, 2026)).blockers).toEqual([])
    // A 51-character street, a postnummer over 9 and a name in one word are what the file refuses.
    lenderAbroad({ ...OSLO, line1: 'S'.repeat(51) }, tin)
    expect((await loadKu20Status(ctx, 2026)).blockers.map((b) => b.code)).toEqual(['KU20_ADDRESS_ABROAD_MISSING'])
    lenderAbroad({ ...OSLO, postal_code: '1234567890' }, tin)
    expect((await loadKu20Status(ctx, 2026)).blockers.map((b) => b.code)).toEqual(['KU20_ADDRESS_ABROAD_MISSING'])
    lenderAbroad(OSLO, tin, 'Anna')
    expect((await loadKu20Status(ctx, 2026)).blockers.map((b) => b.code)).toEqual(['KU20_NAME_ABROAD_MISSING'])
  })

  it("refuses a country outside Skatteverket's landskoder before the file does", async () => {
    setup(8_000)
    lenderAbroad({ ...OSLO, country: 'QQ' }, { tin_masked: 'XXXXXXX2345', tin_country: 'QQ' })
    const status = await loadKu20Status(ctx, 2026)
    expect(status.blockers.map((b) => b.code)).toEqual(['KU20_COUNTRY_INVALID', 'KU20_TIN_COUNTRY_MISSING'])
  })

  it('writes no 076 for a country saved without a TIN', async () => {
    setup(8_000)
    vi.mocked(loadForeignTaxIds).mockResolvedValue(new Map([[ANNA, { tin: null, tin_country: 'NO' }]]))
    const outcome = await generateKu20File(ctx, 2026)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.xml).not.toContain('faltkod="076"')
    expect(outcome.data.xml).not.toContain('faltkod="252"')
  })
})
