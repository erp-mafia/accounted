import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  createMockRouteParams,
  createQueuedMockSupabase,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

const mockGenerateBgLb = vi.fn()
vi.mock('@/lib/salary/payment/bg-lb-generator', () => ({
  generateBankgiroPaymentBgLb: (...args: unknown[]) => mockGenerateBgLb(...args),
}))

const mockGeneratePain001 = vi.fn()
vi.mock('@/lib/payments/pain001-supplier', () => ({
  generateSupplierPain001: (...args: unknown[]) => mockGeneratePain001(...args),
}))

const mockResolveBatchDebtor = vi.fn()
vi.mock('@/lib/payments/batch-service', async (importOriginal) => {
  // The real ISO 2.0 rule and debtor mapping; only the settings read is mocked.
  const actual = await importOriginal<typeof import('@/lib/payments/batch-service')>()
  return {
    paysThroughSwedbankIso2: actual.paysThroughSwedbankIso2,
    supplierPain001Debtor: actual.supplierPain001Debtor,
    resolveBatchDebtor: (...args: unknown[]) => mockResolveBatchDebtor(...args),
  }
})

vi.mock('@/lib/branding/service', () => ({
  getBranding: () => ({ appName: 'Accounted' }),
}))

vi.mock('@/lib/skatteverket/skattekonto-ocr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-ocr')>()),
  resolveSkattekontoOcr: vi.fn().mockResolvedValue('1655446688087'),
}))

vi.mock('@/lib/bankgiro/luhn', () => ({
  validateBankgiroNumber: vi.fn().mockReturnValue(true),
}))

// Today's Stockholm day: a file made after the day before the due day leaves
// on the first banking day from today, so the tests name the day.
const mockToday = vi.fn()
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: (...args: unknown[]) => mockToday(...args),
}))

// The paying-side check (crm#1768): may be paid unless a test says otherwise;
// the crm#1768 block below runs the real one against queued reads.
const mockReadConflict = vi.fn()
vi.mock('@/lib/deadlines/agi-payable-declaration', () => ({
  readAgiPaymentPeriodConflict: (...args: unknown[]) => mockReadConflict(...args),
}))

import { GET } from '../route'
import { ReportedOcrUnreadError, resolveSkattekontoOcr } from '@/lib/skatteverket/skattekonto-ocr'
import { FilingIdentityError } from '@/lib/invariants/org-number'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'

describe('GET /api/skatteverket/tax-payments/[period]/payment-file', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
    requireWriteMock.mockResolvedValue({ ok: true })
    mockReadConflict.mockResolvedValue({ ok: true, conflict: null })
    mockToday.mockReturnValue('2026-01-02')
    mockGenerateBgLb.mockReturnValue({ content: 'LB-FILE', filename: 'skatt-2026-04.txt' })
    mockGeneratePain001.mockReturnValue('<Document/>')
    mockResolveBatchDebtor.mockResolvedValue({
      ok: true,
      debtor: {
        name: 'Test AB',
        org_number: '5566778899',
        iban: 'SE3550000000054910000003',
        bic: 'ESSESESS',
        bankgiro: '1234567',
        city: 'Stockholm',
      },
    })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )
    expect(response.status).toBe(401)
  })

  it('returns 403 for a viewer without write permission', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )
    expect(response.status).toBe(403)
  })

  it('generates the LB file (happy path)', async () => {
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/plain; charset=iso-8859-1')
    expect(response.headers.get('Content-Disposition')).toContain('skatt-2026-04.txt')
    expect(mockGenerateBgLb).toHaveBeenCalledTimes(1)
    expect(mockGenerateBgLb.mock.calls[0][1]).toMatchObject({ amount: 1500 })
  })

  it.each([
    [
      'the bank does not find a payment of the same amount to the skattekonto that nobody has looked for',
      { code: '23514', message: 'the bank does not find a payment of the same amount to the skattekonto', hint: 'same_payment_not_found_at_bank' },
      409,
      'SAME_PAYMENT_NOT_FOUND_AT_BANK',
    ],
    ['it cannot be stamped on the declaration', { code: '42501', message: 'permission denied' }, 403, 'FORBIDDEN'],
  ])('hands out no file when %s', async (_name, stampError, status, code) => {
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: null, error: stampError }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(status)
    expect((await response.json()).error.code).toBe(code)
  })

  it('hands out no file when the declaration no longer has the amounts it was made with, or is gone', async () => {
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: [] }) // update tax_payment_file_generated_at: no such declaration any more

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(409)
    expect((await response.json()).error).toMatchObject({
      code: 'AGI_GENERATION_CONFLICT',
      message: 'Arbetsgivardeklarationen för perioden ändrades medan betalfilen skapades. Ladda om och försök igen.',
    })
    // The database compares the amounts it holds then (refuse_tax_payment_file_like_not_found_at_bank): they are the file's.
    const amounts = findCalls('agi_declarations', 'eq').filter(([column]) => String(column).startsWith('total_'))
    expect(amounts).toEqual([['total_tax', 1000], ['total_avgifter', 500]])
  })

  it.each([
    ['the AGI', 0],
    ['the company', 1],
    ['the bankgiro', 4],
  ])('makes no file and stamps nothing when %s cannot be read', async (_name, failAt) => {
    const reads = [
      { data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }, // agi
      { data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }, // companies
      { data: { org_number: '5566778899' } }, // company_settings: the number's reader
      { data: { vat_registered: true, vat_taxable_base_over_40m: false } }, // company_settings: the due day's inputs
      { data: { bankgiro: '123-4567' } }, // company_settings
    ]
    reads[failAt] = { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } } as never
    for (const read of reads.slice(0, failAt + 1)) enqueue(read)

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(mockGenerateBgLb).not.toHaveBeenCalled()
    expect(findCalls('agi_declarations', 'update')).toEqual([])
  })

  it('makes no file when the OCR Skatteverket reported could not be read', async () => {
    vi.mocked(resolveSkattekontoOcr).mockRejectedValueOnce(new ReportedOcrUnreadError({ message: 'statement timeout', code: '57014' }))
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(mockGenerateBgLb).not.toHaveBeenCalled()
  })

  // The money leaves the banking day before the period's due day
  // (getAgiPaymentDueDate), the day Betala via banken picks. The file used to
  // say the 12th for every period.
  it.each([
    ['2026-04', false, '2026-05-11', 'due Tuesday 12 May'],
    ['2026-11', false, '2026-12-11', 'due Monday 14 December: the 12th is a Saturday'],
    ['2026-12', false, '2027-01-15', 'due Monday 18 January: the 17th is a Sunday'],
    ['2026-07', false, '2026-08-14', 'due Monday 17 August'],
    ['2026-07', true, '2026-08-11', 'above 40 MSEK August is due the 12th'],
  ])('dates the payment of %s (over 40 MSEK: %s) on %s: %s', async (period, over40m, expected) => {
    mockToday.mockReturnValue('2026-01-02')
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: over40m } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest(`/api/skatteverket/tax-payments/${period}/payment-file`),
      createMockRouteParams({ period }),
    )

    expect(response.status).toBe(200)
    expect(mockGenerateBgLb.mock.calls[0][2]).toMatchObject({ paymentDate: expected, periodLabel: period })
  })

  it('a file made after that day leaves on the first banking day from today', async () => {
    // April's tax was due 12 May; the file is made on Saturday 16 May.
    mockToday.mockReturnValue('2026-05-16')
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
    expect(mockGenerateBgLb.mock.calls[0][2]).toMatchObject({ paymentDate: '2026-05-18' })
  })

  it('makes no file when the settings that decide the due day cannot be read', async () => {
    // Read as "a small company", a failed read would date a 40 MSEK
    // company's August payment five days late.
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: null, error: { message: 'connection reset', code: '08006' } }) // company_settings: the due day's inputs

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-07/payment-file'),
      createMockRouteParams({ period: '2026-07' }),
    )

    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(mockGenerateBgLb).not.toHaveBeenCalled()
    expect(mockGeneratePain001).not.toHaveBeenCalled()
  })

  it('reads a number held in settings alone, where the company row is empty', async () => {
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
  })

  it('answers 400 SKV_ORG_NUMBER_MISSING when neither stored copy holds a number: where it is filled in, in either language; no file, nothing stamped', async () => {
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: null, entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: null } }) // company_settings
    enqueue({ data: { org_number: null, entity_type: 'aktiebolag' } }) // companies: the number's reader

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    const entry = getErrorEntry('SKV_ORG_NUMBER_MISSING')!
    expect(body.error).toMatchObject({ code: 'SKV_ORG_NUMBER_MISSING', message: entry.message_sv, message_en: entry.message_en })
    // The panel's download words it through getErrorMessage, in the viewer's language.
    expect(getErrorMessage(body, { locale: 'sv' })).toBe(entry.message_sv)
    expect(getErrorMessage(body, { locale: 'en' })).toBe(entry.message_en)
    expect(resolveSkattekontoOcr).not.toHaveBeenCalled()
    expect(findCalls('agi_declarations', 'update')).toHaveLength(0)
  })

  it('pays the declared whole-krona totals as-is for new-era declarations', async () => {
    // Declarations generated since the whole-krona change store the declared
    // integers (what Skatteverket computes from the underlag and draws), and
    // the matching salary booking credited 2731 with the same number: the
    // payment must be exactly their sum.
    enqueue({ data: { id: 'agi-1', total_tax: 12268, total_avgifter: 16073 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
    expect(mockGenerateBgLb.mock.calls[0][1]).toMatchObject({ amount: 28341 })
  })

  it('keeps paying öre-exact for legacy öre-bearing declarations', async () => {
    // Legacy rows predate the whole-krona storage: their salary bookings
    // credited 2731 with the öre, so the payment keeps clearing 2731 in full
    // (the öre parks as a small skattekonto överskott, the pre-existing
    // equilibrium). Truncating here would strand the öre on 2731 instead.
    enqueue({ data: { id: 'agi-1', total_tax: 12268, total_avgifter: 16073.84 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
    expect(mockGenerateBgLb.mock.calls[0][1]).toMatchObject({ amount: 28341.84 })
  })

  it('asks for the OCR under the legal form: a sole trader is not 16 + the number', async () => {
    const soleTrader = { name: 'Testfirman', org_number: '8003740118', entity_type: 'enskild_firma' }
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: soleTrader }) // companies
    enqueue({ data: { org_number: '8003740118' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
    expect(vi.mocked(resolveSkattekontoOcr)).toHaveBeenCalledWith(mockSupabase, 'company-1', '8003740118', 'enskild_firma')
  })

  it('answers a number that fits no filing with the way out, not a file', async () => {
    vi.mocked(resolveSkattekontoOcr).mockRejectedValueOnce(new FilingIdentityError())
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '198003740118', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '198003740118' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatch(/kontakta supporten/)
    expect(mockGenerateBgLb).not.toHaveBeenCalled()
  })

  it('keeps the message id a 12-digit company row has always given: a re-download stays one message', async () => {
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '165566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
    expect(mockGeneratePain001.mock.calls[0][2]).toMatchObject({ messageId: 'SKATT-2026-04-165566778899' })
  })

  it('generates a pain.001 file when format=pain001', async () => {
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/xml; charset=utf-8')
    expect(response.headers.get('Content-Disposition')).toContain('pain001_skatt_2026-04.xml')
    expect(mockGenerateBgLb).not.toHaveBeenCalled()
    expect(mockGeneratePain001).toHaveBeenCalledTimes(1)
    const [debtor, payments] = mockGeneratePain001.mock.calls[0]
    expect(debtor).toMatchObject({ iban: 'SE3550000000054910000003', bic: 'ESSESESS' })
    expect(payments).toHaveLength(1)
    expect(payments[0]).toMatchObject({
      payee: { type: 'bankgiro', bankgiro: '50501055' },
      payeeName: 'Skatteverket',
      amount: 1500,
      reference: { type: 'ocr', value: '1655446688087' },
    })
  })

  // The payee is Skatteverket's bankgiro, so the file is a bankgiro payment
  // and the debtor bank's rule for one applies. These two run the real
  // generator behind the route.
  async function pain001ThroughRealGenerator(): Promise<string> {
    const actual = await vi.importActual<typeof import('@/lib/payments/pain001-supplier')>(
      '@/lib/payments/pain001-supplier',
    )
    mockGeneratePain001.mockImplementation(
      (...args: Parameters<typeof actual.generateSupplierPain001>) => actual.generateSupplierPain001(...args),
    )
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )
    expect(response.status).toBe(200)
    return response.text()
  }

  it('debits the IBAN for the tax payment when the company banks with Danske Bank', async () => {
    mockResolveBatchDebtor.mockResolvedValue({
      ok: true,
      debtor: {
        name: 'Test AB',
        org_number: '5566778899',
        iban: 'SE7212000000012200111878',
        bic: 'DABASESX',
        bankgiro: '1234567',
        city: 'Stockholm',
      },
    })

    const xml = await pain001ThroughRealGenerator()

    // The route hands the generator the BIC that decides the rule, and the bankgiro it then leaves out.
    expect(mockGeneratePain001.mock.calls[0][0]).toMatchObject({ bic: 'DABASESX', bankgiro: '1234567' })
    const debtorAccounts = xml.match(/<DbtrAcct>[\s\S]*?<\/DbtrAcct>/g) ?? []
    expect(debtorAccounts).toHaveLength(1)
    expect(debtorAccounts[0]).toContain('<IBAN>SE7212000000012200111878</IBAN>')
    expect(debtorAccounts[0]).not.toContain('BGNR')
    expect(xml).toContain('<BIC>DABASESX</BIC>')
    // Still a payment to Skatteverket's bankgiro with the skattekonto OCR.
    const creditorAccount = xml.match(/<CdtrAcct>[\s\S]*?<\/CdtrAcct>/)![0]
    expect(creditorAccount).toContain('<Id>50501055</Id>')
    expect(creditorAccount).toContain('<SchmeNm><Prtry>BGNR</Prtry></SchmeNm>')
    expect(xml).toContain('<Ref>1655446688087</Ref>')
    expect(xml).toContain('<InstdAmt Ccy="SEK">1500.00</InstdAmt>')
  })

  it('keeps debiting the company bankgiro for the tax payment at every other bank', async () => {
    // The default debtor of this suite: SEB, with a company bankgiro.
    const xml = await pain001ThroughRealGenerator()

    const debtorAccounts = xml.match(/<DbtrAcct>[\s\S]*?<\/DbtrAcct>/g) ?? []
    expect(debtorAccounts).toHaveLength(1)
    expect(debtorAccounts[0]).toContain('<Id>1234567</Id>')
    expect(debtorAccounts[0]).toContain('<SchmeNm><Prtry>BGNR</Prtry></SchmeNm>')
    expect(xml).toContain('<BIC>ESSESESS</BIC>')
  })

  // Swedbank's ISO 2.0 file service pays to bank accounts only, and
  // Skatteverket is paid on its bankgiro (crm#1156): no file, whether the
  // company saved its Swedbank ids or not.
  it.each([
    [
      'with its Swedbank ids',
      {
        ok: true,
        debtor: {
          name: 'Test AB',
          org_number: '5566778899',
          iban: 'SE3580000832790000012345',
          bic: 'SWEDSESS',
          bankgiro: '1234567',
          city: 'Stockholm',
          swedbank_signer_id: '123456789ORI0001',
          swedbank_corporate_pay_id: '123456789CPO0001',
        },
      },
    ],
    ['without them', { ok: false, missing: 'swedbank_ids' }],
  ])('returns 400 for a Swedbank company %s: ISO 2.0 does not pay to a bankgiro', async (_case, resolution) => {
    mockResolveBatchDebtor.mockResolvedValue(resolution)
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe(
      'Swedbanks ISO 2.0-avtal betalar bara till bankkonton, och Skatteverket tar bara emot betalningar på bankgiro. Betala skatten i internetbanken.',
    )
    expect(mockGeneratePain001).not.toHaveBeenCalled()
  })

  it('returns 400 asking for the Signer ID when a Nordea company has not entered it (crm#1530)', async () => {
    mockResolveBatchDebtor.mockResolvedValue({ ok: false, missing: 'nordea_signer_id' })
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toContain('Nordea kräver företagets Signer ID')
    expect(body.error).toContain('Inställningar → Källor → Betalningar via banken')
    expect(mockGeneratePain001).not.toHaveBeenCalled()
  })

  it('returns 400 asking for the CCM agreement id when a Nordea company has only the Signer ID (crm#1530)', async () => {
    mockResolveBatchDebtor.mockResolvedValue({ ok: false, missing: 'nordea_agreement_id' })
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toContain('Nordea kräver företagets avtals-ID')
    expect(body.error).toContain('Inställningar → Källor → Betalningar via banken')
    expect(mockGeneratePain001).not.toHaveBeenCalled()
  })

  it("names a Nordea company's Signer ID as the sender and its agreement id as the debtor of the tax payment file", async () => {
    mockResolveBatchDebtor.mockResolvedValue({
      ok: true,
      debtor: {
        name: 'Test AB',
        org_number: '5566778899',
        iban: 'SE4530000000031234567890',
        bic: 'NDEASESS',
        bankgiro: '1234567',
        city: 'Stockholm',
        nordea_signer_id: 'NB10000123456',
        nordea_agreement_id: 'NB123456',
      },
    })
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
    enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(200)
    expect(mockGeneratePain001.mock.calls[0][0]).toMatchObject({
      bic: 'NDEASESS',
      nordeaSignerId: 'NB10000123456',
      nordeaAgreementId: 'NB123456',
    })
  })

  it('keeps the period in every id, so two months never share an EndToEndId', async () => {
    const actual = await vi.importActual<typeof import('@/lib/payments/pain001-supplier')>(
      '@/lib/payments/pain001-supplier',
    )
    mockGeneratePain001.mockImplementation(
      (...args: Parameters<typeof actual.generateSupplierPain001>) => actual.generateSupplierPain001(...args),
    )
    const endToEndIds: string[] = []
    for (const period of ['2026-04', '2026-05']) {
      enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
      enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
      enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
      enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
      enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at
      const response = await GET(
        createMockRequest(`/api/skatteverket/tax-payments/${period}/payment-file`, {
          searchParams: { format: 'pain001' },
        }),
        createMockRouteParams({ period }),
      )
      const xml = await response.text()
      expect(xml).toContain(`<MsgId>SKATT-${period}-5566778899</MsgId>`)
      endToEndIds.push(xml.match(/<EndToEndId>(.*?)<\/EndToEndId>/)![1])
    }
    expect(endToEndIds[0]).toContain('2026-04')
    expect(endToEndIds[1]).toContain('2026-05')
    expect(endToEndIds[0]).not.toBe(endToEndIds[1])
  })

  it('returns 400 when the pain.001 debtor is missing an IBAN', async () => {
    mockResolveBatchDebtor.mockResolvedValue({ ok: false, missing: 'iban' })
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(JSON.stringify(body)).toContain('IBAN')
    expect(mockGeneratePain001).not.toHaveBeenCalled()
  })

  it('returns 400 naming the paying account when it has no IBAN (crm#1483)', async () => {
    mockResolveBatchDebtor.mockResolvedValue({
      ok: false,
      missing: 'iban',
      account: { cash_account_id: 'ca-1930', name: 'Företagskonto', ledger_account: '1930', iban_last4: null },
    })
    enqueue({ data: { id: 'agi-1', total_tax: 1000, total_avgifter: 500 } }) // agi
    enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
    enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs

    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'pain001' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )

    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe(
      'Betalfilen betalar från Företagskonto (1930), men kontot saknar IBAN. Fyll i kontots IBAN under Inställningar → Fakturor, Bankkonton för kundfakturor.',
    )
    expect(mockGeneratePain001).not.toHaveBeenCalled()
  })

  it('returns 400 for an unknown format', async () => {
    const response = await GET(
      createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', {
        searchParams: { format: 'csv' },
      }),
      createMockRouteParams({ period: '2026-04' }),
    )
    expect(response.status).toBe(400)
    expect(mockGenerateBgLb).not.toHaveBeenCalled()
    expect(mockGeneratePain001).not.toHaveBeenCalled()
  })
  describe('a declaration holding one run of its month (crm#1768)', () => {
    const OWN = { id: 'run-own', status: 'booked', period_year: 2026, period_month: 4, payment_date: '2026-04-25', corrects_run_id: null }
    const OTHER = { id: 'run-other', status: 'booked', period_year: 2026, period_month: 3, payment_date: '2026-04-05', corrects_run_id: null }

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('@/lib/deadlines/agi-payable-declaration')>(
        '@/lib/deadlines/agi-payable-declaration',
      )
      mockReadConflict.mockImplementation(actual.readAgiPaymentPeriodConflict)
    })

    it('refuses with 409 naming the other run, generates no file and stamps nothing', async () => {
      enqueue({ data: { id: 'agi-1', status: 'generated', salary_run_id: 'run-own', total_tax: 1000, total_avgifter: 500 } }) // agi
      enqueue({ data: { id: 'run-own', corrects_run_id: null } }) // salary_runs: the declaration's run
      enqueue({ data: [OWN, OTHER] }) // salary_runs: live runs paid out in April

      for (const format of ['bg_lb', 'pain001']) {
        if (format === 'pain001') {
          enqueue({ data: { id: 'agi-1', status: 'generated', salary_run_id: 'run-own', total_tax: 1000, total_avgifter: 500 } })
          enqueue({ data: { id: 'run-own', corrects_run_id: null } })
          enqueue({ data: [OWN, OTHER] })
        }
        const response = await GET(
          createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file', { searchParams: { format } }),
          createMockRouteParams({ period: '2026-04' }),
        )
        const body = await response.json()

        expect(response.status).toBe(409)
        expect(body.error.code).toBe('AGI_PAYMENT_PERIOD_CONFLICT')
        expect(body.error.message).toBe(
          'Lönekörningen för 2026-03 med utbetalning 2026-04-05 hör också till redovisningsperiod 2026-04. ' +
            'Arbetsgivardeklarationen som Accounted har för 2026-04 räknar bara med en av körningarna, så dess belopp betalas inte från Accounted. ' +
            'Lämna in deklarationen för 2026-04 med summan av körningarna i Skatteverkets e-tjänst och betala det belopp den ger.',
        )
        expect(body.error.message_en).toMatch(/^The salary run for 2026-03 paid out 2026-04-05 also belongs to reporting period 2026-04\./)
        expect(body.error.details).toMatchObject({ period: '2026-04', other_salary_run_id: 'run-other' })
      }
      expect(mockGenerateBgLb).not.toHaveBeenCalled()
      expect(mockGeneratePain001).not.toHaveBeenCalled()
      expect(findCalls('agi_declarations', 'update')).toEqual([])
      expect(findCalls('companies', 'select')).toEqual([])
    })

    it('generates the file as before for a single-run month', async () => {
      enqueue({ data: { id: 'agi-1', status: 'generated', salary_run_id: 'run-own', total_tax: 1000, total_avgifter: 500 } }) // agi
      enqueue({ data: { id: 'run-own', corrects_run_id: null } }) // salary_runs: the declaration's run
      enqueue({ data: [OWN] }) // salary_runs: live runs paid out in April
      enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
      enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
      enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
      enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
      enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

      const response = await GET(
        createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
        createMockRouteParams({ period: '2026-04' }),
      )

      expect(response.status).toBe(200)
      expect(mockGenerateBgLb.mock.calls[0][1]).toMatchObject({ amount: 1500 })
      expect(findCalls('agi_declarations', 'update')).toHaveLength(1)
    })

    it('generates the file as before for a filed declaration, without reading the runs', async () => {
      enqueue({ data: { id: 'agi-1', status: 'accepted', salary_run_id: 'run-own', total_tax: 1000, total_avgifter: 500 } }) // agi
      enqueue({ data: { name: 'Test AB', org_number: '5566778899', entity_type: 'aktiebolag' } }) // companies
      enqueue({ data: { org_number: '5566778899' } }) // company_settings: the number's reader
      enqueue({ data: { vat_registered: true, vat_taxable_base_over_40m: false } }) // company_settings: the due day's inputs
      enqueue({ data: { bankgiro: '123-4567' } }) // company_settings
      enqueue({ data: [{ id: 'agi-1' }] }) // update tax_payment_file_generated_at

      const response = await GET(
        createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
        createMockRouteParams({ period: '2026-04' }),
      )

      expect(response.status).toBe(200)
      expect(mockGenerateBgLb).toHaveBeenCalledTimes(1)
      expect(findCalls('salary_runs', 'select')).toEqual([])
    })

    it('refuses when the runs cannot be read, and stamps nothing', async () => {
      enqueue({ data: { id: 'agi-1', status: 'generated', salary_run_id: 'run-own', total_tax: 1000, total_avgifter: 500 } }) // agi
      enqueue({ data: null, error: { message: 'connection reset', code: '08006' } }) // salary_runs: the declaration's run

      const response = await GET(
        createMockRequest('/api/skatteverket/tax-payments/2026-04/payment-file'),
        createMockRouteParams({ period: '2026-04' }),
      )

      expect(response.status).toBeGreaterThanOrEqual(500)
      expect(mockGenerateBgLb).not.toHaveBeenCalled()
      expect(findCalls('agi_declarations', 'update')).toEqual([])
    })
  })
})
