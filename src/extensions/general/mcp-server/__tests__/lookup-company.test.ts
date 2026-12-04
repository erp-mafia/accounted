/**
 * gnubok_lookup_company: the org-number-first onboarding entry point. Tests
 * the fact-vs-question split mirrored from lib/onboarding-journey/reducer.ts:
 * registry facts are presented for confirmation, VAT is a fact only when
 * positively registered, moms period and accounting method are always asked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { TICAPIError } from '@/extensions/general/tic/lib/tic-types'
import type { CompanyLookupResult } from '@/lib/company-lookup/types'

const mocks = vi.hoisted(() => ({
  lookupCompanyByOrgNumber: vi.fn(),
}))

vi.mock('@/extensions/general/tic/lib/lookup', () => ({
  lookupCompanyByOrgNumber: (...args: unknown[]) => mocks.lookupCompanyByOrgNumber(...args),
}))

import { tools } from '../server'
import { isCompanyDependentTool } from '../company-routing'

const tool = tools.find((t) => t.name === 'gnubok_lookup_company')!

function found(overrides: Partial<CompanyLookupResult> = {}): CompanyLookupResult {
  return {
    companyName: 'Testbolaget AB',
    isCeased: false,
    address: { street: 'Storgatan 1', postalCode: '111 22', city: 'Stockholm' },
    registration: { fTax: true, vat: true },
    bankAccounts: [],
    email: null,
    phone: null,
    sniCodes: [{ code: '62010', name: 'Dataprogrammering' }],
    fiscalYear: { startMonthDay: '01-01', endMonthDay: '12-31' },
    legalEntityType: 'AB',
    registrationDate: Date.UTC(2018, 2, 1),
    ...overrides,
  }
}

async function run(orgNumber: string) {
  return (await tool.execute({ org_number: orgNumber }, '', 'user-1', {} as never)) as Record<
    string,
    unknown
  >
}

describe('gnubok_lookup_company', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('is a companies:read, company-independent read tool', () => {
    expect(tool).toBeDefined()
    expect(TOOL_SCOPE_MAP.gnubok_lookup_company).toBe('companies:read')
    expect(isCompanyDependentTool('gnubok_lookup_company')).toBe(false)
    expect(tool.annotations.readOnlyHint).toBe(true)
  })

  it('rejects a malformed organisationsnummer without spending a registry call', async () => {
    await expect(run('12345')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(mocks.lookupCompanyByOrgNumber).not.toHaveBeenCalled()
  })

  it('treats a VAT-registered AB as facts: prefill everything, ask only period and method', async () => {
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(found())
    const result = await run('556000-0001')

    expect(result.status).toBe('found')
    expect(result.warnings).toEqual([])
    expect(result.suggested_create_company_input).toMatchObject({
      name: 'Testbolaget AB',
      entity_type: 'aktiebolag',
      org_number: '5560000001',
      f_skatt: true,
      vat_registered: true,
      address_line1: 'Storgatan 1',
      postal_code: '111 22',
      city: 'Stockholm',
      fiscal_year_start_month: 1,
    })

    const ask = result.still_to_ask as string[]
    expect(ask.some((q) => q.startsWith('moms_period ('))).toBe(true)
    // accounting_method defaults by form in create_company (flagged in its
    // preview) and is deliberately not a question here.
    expect(ask.some((q) => q.startsWith('accounting_method'))).toBe(false)
    // The two flow questions (E2E #5): bank for the direct consent link,
    // previous system for the import-before-bank ordering.
    expect(ask.some((q) => q.startsWith('bank ('))).toBe(true)
    expect(ask.some((q) => q.startsWith('previous_system'))).toBe(true)
    // Registry facts are confirmed, never re-asked.
    expect(ask.some((q) => q.startsWith('entity_type'))).toBe(false)
    expect(ask.some((q) => q.startsWith('vat_registered'))).toBe(false)
    expect(ask.some((q) => q.startsWith('name'))).toBe(false)
    // The known fiscal year becomes a confirmation, not an open question.
    expect(ask.some((q) => q.includes('stämmer detta?'))).toBe(true)
  })

  it('never silently defaults VAT: absence of registration is a question, not a fact', async () => {
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(
      found({ registration: { fTax: false, vat: false } })
    )
    const result = await run('5560000001')

    const suggested = result.suggested_create_company_input as Record<string, unknown>
    expect('vat_registered' in suggested).toBe(false)
    // f_skatt=false IS a fact (the registry answered), unlike vat=false.
    expect(suggested.f_skatt).toBe(false)

    const ask = result.still_to_ask as string[]
    expect(ask.some((q) => q.startsWith('vat_registered'))).toBe(true)
  })

  it('lets the user pick the enskild firma verksamhetsnamn instead of assuming the registered name', async () => {
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(
      found({ legalEntityType: 'EF', companyName: 'Anna Andersson' })
    )
    const result = await run('5560000001')

    const ask = result.still_to_ask as string[]
    expect(ask.some((q) => q.startsWith('name'))).toBe(true)
    // The registered name still arrives as the suggestion.
    expect((result.suggested_create_company_input as Record<string, unknown>).name).toBe(
      'Anna Andersson'
    )
  })

  it('flags an unsupported legal form and asks for the entity type', async () => {
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(found({ legalEntityType: 'HB' }))
    const result = await run('5560000001')

    expect((result.warnings as string[]).some((w) => w.includes('not supported'))).toBe(true)
    const suggested = result.suggested_create_company_input as Record<string, unknown>
    expect('entity_type' in suggested && suggested.entity_type !== undefined).toBe(false)
    expect((result.still_to_ask as string[]).some((q) => q.startsWith('entity_type'))).toBe(true)
  })

  it('warns about a ceased company but lets the flow continue', async () => {
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(found({ isCeased: true }))
    const result = await run('5560000001')

    expect(result.status).toBe('found')
    expect((result.warnings as string[]).some((w) => w.includes('CEASED'))).toBe(true)
  })

  it('suggests a first fiscal year for a recently registered company with no closed period', async () => {
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(
      found({ fiscalYear: null, registrationDate: Date.now() - 60 * 24 * 60 * 60 * 1000 })
    )
    const result = await run('5560000001')

    const ask = result.still_to_ask as string[]
    expect(ask.some((q) => q.includes('first fiscal year') || q.includes('first_fiscal_year'))).toBe(
      true
    )
    const suggested = result.suggested_create_company_input as Record<string, unknown>
    expect('fiscal_year_start_month' in suggested).toBe(false)
  })

  it('treats no-closed-period as first year up to 18 months after registration (extended first year)', async () => {
    // A real case: registered 13 months ago, no annual report filed, first
    // räkenskapsår runs to 31 Dec under the BFL 3 kap 3 § 18-month cap.
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(
      found({ fiscalYear: null, registrationDate: Date.now() - 396 * 24 * 60 * 60 * 1000 })
    )
    const result = await run('5560000001')

    const ask = result.still_to_ask as string[]
    expect(ask.some((q) => q.includes('first_fiscal_year'))).toBe(true)
    expect(ask.some((q) => q.includes('calendar year or broken year'))).toBe(false)
  })

  it('returns not_found with the full question list when no company matches', async () => {
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(null)
    const result = await run('5560000001')

    expect(result.status).toBe('not_found')
    expect(result.suggested_create_company_input).toBeNull()
    expect((result.still_to_ask as string[]).length).toBeGreaterThanOrEqual(6)
  })

  it('degrades to unavailable on a TIC error instead of failing the onboarding', async () => {
    mocks.lookupCompanyByOrgNumber.mockRejectedValue(
      new TICAPIError('not configured', undefined, 'NOT_CONFIGURED')
    )
    const result = await run('5560000001')

    expect(result.status).toBe('unavailable')
    expect((result.warnings as string[])[0]).toContain('NOT_CONFIGURED')
    expect((result.still_to_ask as string[]).length).toBeGreaterThanOrEqual(6)
  })

  it('rethrows non-TIC errors', async () => {
    mocks.lookupCompanyByOrgNumber.mockRejectedValue(new Error('boom'))
    await expect(run('5560000001')).rejects.toThrow('boom')
  })
  it('charges the lookup to mcp_lookup and to the calling API key', async () => {
    mocks.lookupCompanyByOrgNumber.mockResolvedValue(found())
    await tool.execute({ org_number: '5560000001' }, '', 'user-1', {} as never, { type: 'api_key', id: 'key-9' })
    expect(mocks.lookupCompanyByOrgNumber).toHaveBeenCalledWith('5560000001', {
      purpose: 'mcp_lookup',
      subject: 'key-9',
    })

    // No key id (a session caller): the user is the subject.
    await run('5560000001')
    expect(mocks.lookupCompanyByOrgNumber).toHaveBeenLastCalledWith('5560000001', {
      purpose: 'mcp_lookup',
      subject: 'user-1',
    })
  })

  it('degrades to unavailable when the key daily cap or the budget is spent', async () => {
    mocks.lookupCompanyByOrgNumber.mockRejectedValue(
      new TICAPIError('TIC call budget exhausted (subject)', 429, 'RATE_LIMIT_EXCEEDED')
    )
    const result = await run('5560000001')

    expect(result.status).toBe('unavailable')
    expect((result.warnings as string[])[0]).toContain('RATE_LIMIT_EXCEEDED')
    expect((result.still_to_ask as string[]).length).toBeGreaterThanOrEqual(6)
  })

  describe('a refusal of our own budget says which cap and when it frees', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('names the key\'s daily cap and the next Swedish midnight', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      // 23:30 in Stockholm on 2026-12-01 (UTC+1).
      vi.setSystemTime(new Date('2026-12-01T22:30:00Z'))
      mocks.lookupCompanyByOrgNumber.mockRejectedValue(
        new TICAPIError('TIC call budget exhausted (subject)', 429, 'RATE_LIMIT_EXCEEDED', 'subject')
      )
      const result = await run('5560000001')

      expect(result.status).toBe('unavailable')
      const warning = (result.warnings as string[])[0]
      expect(warning).toContain('Daily lookup limit reached')
      expect(warning).toContain('20 registry lookups')
      expect(warning).toContain('00:00 Swedish time (Europe/Stockholm) on 2026-12-02')
      expect(result.instructions).toMatch(/^Do not retry before 2026-12-02 00:00 Swedish time/)
      expect((result.still_to_ask as string[]).length).toBeGreaterThanOrEqual(6)
    })

    it('counts the day in Stockholm, not UTC', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      // Still 2026-12-01 in UTC, already 00:30 on 2026-12-02 in Stockholm.
      vi.setSystemTime(new Date('2026-12-01T23:30:00Z'))
      mocks.lookupCompanyByOrgNumber.mockRejectedValue(
        new TICAPIError('TIC call budget exhausted (subject)', 429, 'RATE_LIMIT_EXCEEDED', 'subject')
      )
      const result = await run('5560000001')

      expect((result.warnings as string[])[0]).toContain('on 2026-12-03')
    })

    it('names the first day of the next cycle when the shared budget is spent', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-01T10:00:00Z'))
      mocks.lookupCompanyByOrgNumber.mockRejectedValue(
        new TICAPIError('TIC call budget exhausted (purpose)', 429, 'RATE_LIMIT_EXCEEDED', 'purpose')
      )
      const result = await run('5560000001')

      expect(result.status).toBe('unavailable')
      expect((result.warnings as string[])[0]).toContain('open again on 2026-12-22')
      expect(result.instructions).toMatch(/^Do not retry before 2026-12-22/)
    })
  })

  it('states the daily cap in its description', () => {
    expect(tool.description).toContain('Max 20 lookups per key a day, reset 00:00 Swedish time.')
    expect(tool.description.length).toBeLessThanOrEqual(280)
  })
})
