import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * A company set up without its org number gets it with the company information
 * from the previous system. A company stores the number twice, and the import
 * wrote company_settings alone: the bokslutsbilagor, the systemdokumentation
 * and the signeringsbevis, which read the company row, printed none.
 */

vi.mock('@/lib/providers/resolve-consent', () => ({
  resolveConsent: vi.fn().mockResolvedValue({
    consent: { provider: 'fortnox' },
    accessToken: 'tok',
    providerCompanyId: null,
  }),
}))
vi.mock('@/lib/providers/provider-data-fetcher', () => ({ fetchCompanyInfoDirect: vi.fn() }))

import { fetchCompanyInfoDirect } from '@/lib/providers/provider-data-fetcher'
import { executeMigration } from '../lib/migration-orchestrator'
import { createTableMockSupabase } from '@/tests/helpers'

interface Before {
  entityType?: string
  /** company_settings.org_number before the import. */
  stored?: string | null
  companyWriteError?: { message: string } | null
}

async function importCompanyInfo(
  providerNumber: string,
  { entityType = 'aktiebolag', stored = null, companyWriteError = null }: Before = {},
) {
  ;(fetchCompanyInfoDirect as Mock).mockResolvedValue({
    companyName: 'Bolaget AB',
    organizationNumber: providerNumber,
    address: {},
  })
  const db = createTableMockSupabase({
    company_settings: { data: { company_name: null, org_number: stored, vat_number: null, entity_type: entityType } },
    company_members: { data: { role: 'owner' } },
    companies: { data: null, error: companyWriteError },
  })
  const results = await executeMigration({
    consentId: 'consent-1',
    companyId: 'company-1',
    userId: 'user-1',
    supabase: db.supabase as unknown as SupabaseClient,
    importAssets: false,
    reconcileVouchers: false,
    suggestParties: false,
  })
  return { db, results, settings: db.payloads('company_settings', 'update')[0], companyRow: db.payloads('companies', 'update') }
}

describe('the org number an import brings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('goes to the company row too, as ten digits', async () => {
    const { db, results, settings, companyRow } = await importCompanyInfo('556012-5790')

    expect(settings).toMatchObject({ company_name: 'Bolaget AB', org_number: '556012-5790' })
    expect(companyRow).toEqual([{ org_number: '5560125790' }])
    expect(db.findCall('companies', 'eq')).toEqual(['id', 'company-1'])
    expect(results.companyInfo).toEqual({ imported: true })
  })

  it("keeps a sole trader's century in the settings, which a filing reads", async () => {
    const { settings, companyRow } = await importCompanyInfo('19840601-2388', { entityType: 'enskild_firma' })

    expect(settings).toMatchObject({ org_number: '19840601-2388' })
    expect(companyRow).toEqual([{ org_number: '8406012388' }])
  })

  it('never replaces a number the company row holds', async () => {
    const { db } = await importCompanyInfo('556012-5790')

    expect(db.findCall('companies', 'or')).toEqual(['org_number.is.null,org_number.eq.'])
  })

  it("is the company's own where the settings have one: an earlier import left it there alone", async () => {
    const { settings, companyRow } = await importCompanyInfo('556012-5790', { stored: '559171-5734' })

    expect(settings).not.toHaveProperty('org_number')
    expect(companyRow).toEqual([{ org_number: '5591715734' }])
  })

  it.each([
    ['its check digit is wrong', '556012-5791', 'aktiebolag'],
    ["it is a person's and the company is an aktiebolag", '19840601-2388', 'aktiebolag'],
    ["it is a legal person's and the company is an enskild firma", '556012-5790', 'enskild_firma'],
  ])('stays in the settings alone when %s', async (_why, providerNumber, entityType) => {
    const { db, settings, companyRow } = await importCompanyInfo(providerNumber, { entityType })

    expect(db.findCall('company_settings', 'select')?.[0]).toContain('entity_type')
    expect(settings).toMatchObject({ org_number: providerNumber })
    expect(companyRow).toEqual([])
  })

  it("is not written over the company's own when that could not be read, nor is anything else", async () => {
    // Read as "the settings are empty", the provider's name, org number and
    // VAT number replaced the company's own.
    ;(fetchCompanyInfoDirect as Mock).mockResolvedValue({ companyName: 'Bolaget AB', organizationNumber: '556012-5790', address: {} })
    const db = createTableMockSupabase({
      company_settings: { error: { message: 'TypeError: fetch failed', code: '' } },
      company_members: { data: { role: 'owner' } },
    })

    const results = await executeMigration({
      consentId: 'consent-1',
      companyId: 'company-1',
      userId: 'user-1',
      supabase: db.supabase as unknown as SupabaseClient,
      importAssets: false,
      reconcileVouchers: false,
      suggestParties: false,
    })

    expect(db.payloads('company_settings', 'update')).toEqual([])
    expect(db.payloads('companies', 'update')).toEqual([])
    expect(results.companyInfo).toEqual({ imported: false })
    // Ours to say, not the provider's error.
    expect(results.stepErrors).toEqual([
      { step: 'companyInfo', code: null, message: 'Företagsinformationen kunde inte sparas.' },
    ])
  })

  it('is imported also when the company row could not be written', async () => {
    const { results, settings } = await importCompanyInfo('556012-5790', { companyWriteError: { message: 'connection reset' } })

    expect(settings).toMatchObject({ org_number: '556012-5790' })
    expect(results.companyInfo).toEqual({ imported: true })
    expect(results.stepErrors).toBeUndefined()
  })
})
