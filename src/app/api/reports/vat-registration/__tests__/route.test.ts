import { NextResponse } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { read, utils } from 'xlsx'
import { companyBooks, PUBLISHED, reportOf, settledTwice } from '@/lib/vat/registration-report/__tests__/company-books'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

// The figures are covered in lib/vat/registration-report and on real Postgres;
// here only the HTTP contract of the two doors.
const load = vi.fn()
vi.mock('@/lib/vat/registration-report/load', () => ({
  loadVatRegistrationReport: (...args: unknown[]) => load(...args),
  vatRegistrationReport: async (...args: unknown[]) => {
    const outcome = await load(...args)
    return outcome.ok ? { ok: true, data: outcome.data.report } : outcome
  },
}))

// The file holds the SIE read lease; lib/import/__tests__ covers the lease itself.
const lease = vi.fn()
vi.mock('@/lib/import/sie-period-read', () => ({
  withSIEPeriodRead: (_client: unknown, companyId: string, purpose: string, read: () => Promise<unknown>) => lease(companyId, purpose, read),
}))

import { codedRefusal } from '@/lib/errors/refusal'
import { GET } from '../route'
import { GET as GET_XLSX } from '../xlsx/route'

const ID = '6f1d0000-0000-4000-8000-000000000001'
const QUERY = `vat_registration_id=${ID}&period_type=quarterly&year=2026&period=3`
const BUILT = reportOf(companyBooks(['quarterly', 2026, 3]), { published: PUBLISHED })
const routeCtx = createMockRouteParams({})
const DOORS = [
  ['json', GET, '/api/reports/vat-registration'],
  ['xlsx', GET_XLSX, '/api/reports/vat-registration/xlsx'],
] as const

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  load.mockResolvedValue({ ok: true, data: BUILT })
  lease.mockImplementation((_companyId: string, _purpose: string, read: () => Promise<unknown>) => read())
})

describe.each(DOORS)('GET %s', (_name, door, path) => {
  const call = (query: string) => door(createMockRequest(`${path}?${query}`), routeCtx)

  it('answers 401 when not signed in', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await call(QUERY)).status).toBe(401)
    expect(load).not.toHaveBeenCalled()
  })

  it('answers 400 for a query that names no registration or no such month', async () => {
    for (const query of ['year=2026&period=3', `vat_registration_id=nl&year=2026&period=3`, `vat_registration_id=${ID}&year=2026&period=13`]) {
      expect((await call(query)).status, query).toBe(400)
    }
    expect(load).not.toHaveBeenCalled()
  })

  it('answers 404 for a registration the company does not have, and 500 when the books could not be read', async () => {
    load.mockResolvedValue({ ok: false, code: 'VAT_REGISTRATION_NOT_FOUND' })
    expect((await call(QUERY)).status).toBe(404)
    load.mockResolvedValue({ ok: false, code: 'VAT_REGISTRATION_REPORT_FAILED' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await call(QUERY))
    expect(status).toBe(500)
    expect(body.error.code).toBe('VAT_REGISTRATION_REPORT_FAILED')
  })

  it('asks for the active company, with the period length left to the country when none is given', async () => {
    await call(`vat_registration_id=${ID}&year=2026&period=3`)
    expect(load).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      { vat_registration_id: ID, year: 2026, period: 3 },
    )
  })
})

describe('what the doors answer', () => {
  it('is the report as JSON', async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await GET(createMockRequest(`/api/reports/vat-registration?${QUERY}`), routeCtx))
    expect(status).toBe(200)
    expect(body.data).toEqual(JSON.parse(JSON.stringify(BUILT.report)))
  })

  it('is a workbook with the same sums, and every verifikat behind them', async () => {
    enqueue({ data: { company_name: 'Exempel AB' } })
    const response = await GET_XLSX(createMockRequest(`/api/reports/vat-registration/xlsx?${QUERY}`), routeCtx)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toContain('moms-nl')
    const book = read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' })
    expect(book.SheetNames).toEqual(['Moms', 'EU-försäljning', 'Blankettens rader', 'Verifikat', 'Utanför siffrorna', 'Avstämning', 'Kontrollera'])
    const rows = (name: string) => utils.sheet_to_json<Record<string, unknown>>(book.Sheets[name]!)

    const figures = rows('Moms')
    expect(figures.at(-2)).toMatchObject({ Slag: 'Summa moms', 'Moms att redovisa (EUR)': 2_739.36, 'Moms att dra av (EUR)': 849, 'Moms att redovisa (SEK)': 31_405.13 })
    expect(figures.at(-1)).toMatchObject({ 'Moms att redovisa (EUR)': 1_890.36 })
    expect(rows('EU-försäljning').map((row) => row['Hela euro till listan'])).toEqual([4_000, 1_751])
    expect(rows('Blankettens rader').find((row) => row.Rad === '3b')).toMatchObject({ 'Belopp utan moms (EUR)': 5_751 })
    // The Dutch form shows its sum without a number.
    expect(rows('Blankettens rader').find((row) => row.Vad === 'Att betala')).toMatchObject({ 'Moms (EUR)': BUILT.report.return_form!.vat_to_pay })
    const owed = rows('Verifikat').reduce((sum, row) => sum + Number(row['Moms att redovisa (SEK)'] ?? 0), 0)
    expect(owed).toBeCloseTo(31_405.13, 2)
    expect(rows('Avstämning').every((row) => Number(row['Skillnad (SEK)']) === 0)).toBe(true)
  })

  it('has what the French list takes also while the form waits for an exchange rate', async () => {
    const [sale] = BUILT.report.eu_sales
    load.mockResolvedValue({ ok: true, data: { ...BUILT, report: {
      ...BUILT.report,
      registration: { ...BUILT.report.registration, country: 'FR' },
      return_form: null,
      eu_sales: [{ ...sale!, amount: 900, return_amount: 1_000, return_credited: 100 }],
    } } })
    enqueue({ data: { company_name: 'Exempel AB' } })
    const response = await GET_XLSX(createMockRequest(`/api/reports/vat-registration/xlsx?${QUERY}`), routeCtx)
    const book = read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' })
    expect(book.SheetNames).not.toContain('Blankettens rader')
    expect(utils.sheet_to_json(book.Sheets['EU-försäljning']!)).toEqual([
      expect.objectContaining({ 'Belopp (EUR)': 900, 'Hela euro till listan, kod 21': 1_000, 'Hela euro till listan, kod 25': 100 }),
    ])
  })

  it('names every invoice and verifikat to check, and VAT to get back without a minus', async () => {
    const vouchers = [1, 2].map((number) => ({ journal_entry_id: `e${number}`, voucher_number: number, voucher_series: 'A', entry_date: '2026-08-10', description: 'Moms' }))
    const documents = [
      { invoice_id: 'i1', supplier_invoice_id: null, number: '1007', date: '2026-08-10' },
      { invoice_id: null, supplier_invoice_id: 's1', number: null, date: '2026-08-11' },
    ]
    load.mockResolvedValue({ ok: true, data: { ...BUILT, report: {
      ...BUILT.report,
      return_form: { ...BUILT.report.return_form!, vat_to_pay: -120 },
      settlements: settledTwice(),
      warnings: [
        { code: 'vat_without_sale', message_sv: 'Moms utan försäljning.', message_en: 'VAT without a sale.', vouchers, documents: [] },
        { code: 'documents_not_booked', message_sv: 'Inte bokförda.', message_en: 'Not booked.', vouchers: [], documents },
      ],
    } } })
    enqueue({ data: { company_name: 'Exempel AB' } })
    const response = await GET_XLSX(createMockRequest(`/api/reports/vat-registration/xlsx?${QUERY}`), routeCtx)
    const book = read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' })
    const rows = (name: string) => utils.sheet_to_json<Record<string, unknown>>(book.Sheets[name]!)
    expect(rows('Kontrollera')).toEqual([
      expect.objectContaining({ Vad: 'Moms utan försäljning.', Verifikat: 'A1, A2' }),
      expect.objectContaining({ Vad: 'Inte bokförda.', Fakturor: '1007, 2026-08-11' }),
    ])
    expect(rows('Blankettens rader').find((row) => row.Vad === 'Att få tillbaka')).toMatchObject({ 'Moms (EUR)': 120 })
    expect(rows('Utanför siffrorna').map((row) => row['Varför'])).toEqual(['Momsavräkning, känd på beloppet', 'Momsavräkning'])
  })

  it('is no file while a SIE import has put only some of the books in', async () => {
    lease.mockRejectedValue(codedRefusal('SIE_IMPORT_UNFINISHED', 'An SIE import of the company is not finished.'))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await GET_XLSX(createMockRequest(`/api/reports/vat-registration/xlsx?${QUERY}`), routeCtx),
    )
    expect([status, body.error.code]).toEqual([409, 'SIE_IMPORT_UNFINISHED'])
    expect(lease).toHaveBeenCalledWith('company-1', 'report_export', expect.any(Function))
    expect(load).not.toHaveBeenCalled()
  })
})
