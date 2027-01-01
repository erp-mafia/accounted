import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import type { AccountMapping, SIEVoucher } from '../types'

const helpers = vi.hoisted(() => ({
  populateTemplatesFromSieVouchers: vi.fn(),
  suggestPartiesForCompany: vi.fn(),
  findUntransferredResults: vi.fn(),
  readFirstYearStartDifference: vi.fn(),
}))

vi.mock('@/lib/bookkeeping/counterparty-templates', () => ({
  populateTemplatesFromSieVouchers: helpers.populateTemplatesFromSieVouchers,
}))
vi.mock('@/lib/parties/suggest', () => ({ suggestPartiesForCompany: helpers.suggestPartiesForCompany }))
vi.mock('@/lib/reports/imbalance-diagnosis', () => ({ findUntransferredResults: helpers.findUntransferredResults }))

vi.mock('@/lib/company/first-year-start', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/first-year-start')>()),
  readFirstYearStartDifference: helpers.readFirstYearStartDifference,
}))

import {
  diagnoseFirstYearStart,
  diagnoseUntransferredResults,
  learnFromCompletedSIEImport,
  vouchersForLearning,
} from '../sie-import-learning'

const supabase = {} as SupabaseClient

function voucher(description: string, accounts: [string, string], amount = 100): SIEVoucher {
  return {
    series: 'A',
    number: 1,
    date: new Date('2026-02-01'),
    description,
    lines: [
      { account: accounts[0], amount, description: 'line' },
      { account: accounts[1], amount: -amount },
    ],
  }
}

function mapping(sourceAccount: string, targetAccount: string): AccountMapping {
  return { sourceAccount, targetAccount, sourceName: sourceAccount, targetName: targetAccount, confidence: 1, matchType: 'exact', isOverride: false } as AccountMapping
}

const completedJob = {
  id: 'import-1',
  company_id: 'company-1',
  user_id: 'user-1',
  execution_actor_id: null,
  job_state: 'completed' as const,
  job_kind: 'import' as const,
}

const partySummary = { observed: 3, suggested: 2, skipped: 1, created: 2, attached: 0, identities: 0, facts: 0, merged: 0 }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('diagnoseFirstYearStart', () => {
  it.each([
    ['registration', 'sie_first_year_starts_before_registration'],
    ['annual_report', 'sie_first_year_start_unlike_annual_report'],
  ] as const)('says a start unlike the register (%s) as text and as a notice in both languages', async (source, code) => {
    helpers.readFirstYearStartDifference.mockResolvedValue({ recorded: '2025-01-01', registered: '2025-03-17', source })

    const found = await diagnoseFirstYearStart(supabase, 'company-1', 'period-1')

    expect(helpers.readFirstYearStartDifference).toHaveBeenCalledWith(supabase, 'company-1', 'period-1')
    expect(found.warnings).toEqual([expect.stringContaining('2025-03-17')])
    expect(found.notices).toEqual([
      { code, severity: 'action', params: { recorded: '2025-01-01', registered: '2025-03-17' } },
    ])
    for (const messages of [sv, en]) {
      const text = (messages.import_notices as Record<string, string>)[code]
      expect(text).toContain('{recorded}')
      expect(text).toContain('{registered}')
    }
  })

  it('says nothing when the register agrees', async () => {
    helpers.readFirstYearStartDifference.mockResolvedValue(null)

    expect(await diagnoseFirstYearStart(supabase, 'company-1', 'period-1')).toEqual({ warnings: [], notices: [] })
  })

  it('never fails the import: a failed read says that the start was not checked', async () => {
    helpers.readFirstYearStartDifference.mockRejectedValue(new Error('timeout'))

    const found = await diagnoseFirstYearStart(supabase, 'company-1', 'period-1')

    expect(found.warnings).toEqual([expect.stringMatching(/^Räkenskapsårets startdatum kunde inte jämföras/)])
    expect(found.notices).toEqual([{ code: 'sie_first_year_start_not_checked', severity: 'action' }])
    for (const messages of [sv, en]) expect(messages.import_notices).toHaveProperty('sie_first_year_start_not_checked')
  })
})

describe('diagnoseUntransferredResults', () => {
  it('turns each untransferred year into a Swedish warning and a structured notice', async () => {
    helpers.findUntransferredResults.mockResolvedValue([
      { fiscal_period_id: 'p-2024', period_name: 'Räkenskapsår 2024', pl_net: 12345.5 },
    ])

    const diagnosis = await diagnoseUntransferredResults(supabase, 'company-1', '2025-01-01')

    expect(helpers.findUntransferredResults).toHaveBeenCalledWith(supabase, 'company-1', { beforePeriodStart: '2025-01-01' })
    expect(diagnosis.results).toEqual([{ fiscal_period_id: 'p-2024', period_name: 'Räkenskapsår 2024', pl_net: 12345.5 }])
    expect(diagnosis.warnings).toHaveLength(1)
    expect(diagnosis.warnings[0]).toMatch(/^Resultatet för Räkenskapsår 2024 \(.+\) har inte förts om till eget kapital/)
    expect(diagnosis.notices).toEqual([
      { code: 'sie_untransferred_result', severity: 'notice', params: { period: 'Räkenskapsår 2024', amount: expect.any(String) } },
    ])
  })

  it('says of a year closed without its class 9 that the amount is there, not that the result is not transferred', async () => {
    helpers.findUntransferredResults.mockResolvedValue([
      { fiscal_period_id: 'p-2023', period_name: 'Räkenskapsår 2023', pl_net: -250, class_9_only: true },
      { fiscal_period_id: 'p-2024', period_name: 'Räkenskapsår 2024', pl_net: 97 },
    ])

    const { results, warnings, notices } = await diagnoseUntransferredResults(supabase, 'company-1', '2025-01-01')

    // The result step's own row says "inte omfört": only the year that lacks it.
    expect(results.map((year) => year.period_name)).toEqual(['Räkenskapsår 2024'])
    expect(warnings.map((text) => text.replace(/\s/g, ' '))).toEqual([
      expect.stringContaining('Resultatet för Räkenskapsår 2024 (97,00 kr) har inte förts om'),
      // Debit-positive, as the import of that year named it.
      'Klass 9 har saldot 250,00 kr i Räkenskapsår 2023, som inte ingår i årets resultat. Året efter öppnar med beloppet i eget kapital.',
    ])
    expect(notices.map(({ code, params }) => [code, params?.period])).toEqual([
      ['sie_untransferred_result', 'Räkenskapsår 2024'], ['sie_class9_outside_result', 'Räkenskapsår 2023'],
    ])
    for (const messages of [sv, en]) for (const { code } of notices) expect(messages.import_notices).toHaveProperty(code)
  })

  it('checks every earlier year when the import has no year start', async () => {
    helpers.findUntransferredResults.mockResolvedValue([])

    const diagnosis = await diagnoseUntransferredResults(supabase, 'company-1', null)

    expect(helpers.findUntransferredResults).toHaveBeenCalledWith(supabase, 'company-1', undefined)
    expect(diagnosis).toEqual({ results: [], warnings: [], notices: [] })
  })

  it('never fails the import: a failed check says that it was not made', async () => {
    helpers.findUntransferredResults.mockRejectedValue(new Error('trial balance timed out'))

    const { results, warnings, notices } = await diagnoseUntransferredResults(supabase, 'company-1', '2025-01-01')

    expect(results).toEqual([])
    expect(warnings).toEqual([expect.stringMatching(/^Det gick inte att kontrollera om tidigare års resultat är omförda/)])
    expect(notices).toEqual([{ code: 'sie_untransferred_result_not_checked', severity: 'notice' }])
    for (const messages of [sv, en]) expect(messages.import_notices).toHaveProperty('sie_untransferred_result_not_checked')
  })
})

describe('vouchersForLearning', () => {
  it('moves each line onto the company account and keeps the rest of the voucher', () => {
    const learnable = vouchersForLearning([voucher('Telia', ['6212', '1930'])], [mapping('6212', '6211'), mapping('1930', '1930')])

    expect(learnable).toHaveLength(1)
    expect(learnable[0].description).toBe('Telia')
    expect(learnable[0].date).toEqual(new Date('2026-02-01'))
    expect(learnable[0].lines).toEqual([
      { account: '6211', amount: 100, description: 'line' },
      { account: '1930', amount: -100 },
    ])
  })

  it('leaves out a voucher with a line on an unmapped account, as the import did', () => {
    const learnable = vouchersForLearning(
      [voucher('Telia', ['6212', '1930']), voucher('Okänd', ['9999', '1930'])],
      [mapping('6212', '6212'), mapping('1930', '1930'), mapping('9999', '')],
    )

    expect(learnable.map((v) => v.description)).toEqual(['Telia'])
  })

  it('marks what a top-up did not book by its place in the file, unmapped vouchers counted', () => {
    const file = [voucher('Telia', ['6212', '1930']), voucher('Okänd', ['9999', '1930']), voucher('Hyra', ['5010', '1930'])]
    const mappings = ['6212', '1930', '5010'].map((account) => mapping(account, account))

    const learnable = vouchersForLearning(file, mappings, new Set([2]))

    expect(learnable.map((v) => [v.description, v.alreadyInBooks])).toEqual([['Telia', true], ['Hyra', undefined]])
    // Any other import booked every voucher of its file.
    expect(vouchersForLearning(file, mappings).some((v) => v.alreadyInBooks)).toBe(false)
  })
})

describe('learnFromCompletedSIEImport', () => {
  const vouchers = [voucher('Telia', ['6212', '1930'])]

  it('learns templates from the vouchers and suggests parties for a completed import', async () => {
    helpers.populateTemplatesFromSieVouchers.mockResolvedValue(4)
    helpers.suggestPartiesForCompany.mockResolvedValue(partySummary)

    const summary = await learnFromCompletedSIEImport(supabase, { ...completedJob, execution_actor_id: 'actor-1' }, vouchers)

    expect(helpers.populateTemplatesFromSieVouchers).toHaveBeenCalledWith(supabase, 'company-1', vouchers)
    expect(helpers.suggestPartiesForCompany).toHaveBeenCalledWith(supabase, 'company-1', 'actor-1')
    expect(summary).toEqual({ templates: 4, parties: partySummary })
  })

  it('learns the templates but starts no party suggestions once its deadline has passed', async () => {
    helpers.populateTemplatesFromSieVouchers.mockResolvedValue(4)

    const summary = await learnFromCompletedSIEImport(supabase, completedJob, vouchers, Date.now() - 1)

    // The vouchers exist only in this invocation; the suggestions can be run again.
    expect(helpers.populateTemplatesFromSieVouchers).toHaveBeenCalledTimes(1)
    expect(helpers.suggestPartiesForCompany).not.toHaveBeenCalled()
    expect(summary).toEqual({ templates: 4, parties: null })
  })

  it('suggests parties on behalf of the importing user when no separate actor ran the job', async () => {
    helpers.populateTemplatesFromSieVouchers.mockResolvedValue(0)
    helpers.suggestPartiesForCompany.mockResolvedValue(partySummary)

    await learnFromCompletedSIEImport(supabase, completedJob, vouchers)

    expect(helpers.suggestPartiesForCompany).toHaveBeenCalledWith(supabase, 'company-1', 'user-1')
  })

  it('still suggests parties when template learning fails, and never throws', async () => {
    helpers.populateTemplatesFromSieVouchers.mockRejectedValue(new Error('template write refused'))
    helpers.suggestPartiesForCompany.mockResolvedValue(partySummary)

    await expect(learnFromCompletedSIEImport(supabase, completedJob, vouchers))
      .resolves.toEqual({ templates: null, parties: partySummary })
    expect(helpers.suggestPartiesForCompany).toHaveBeenCalledTimes(1)
  })

  it('keeps the learned templates when the party suggestions fail', async () => {
    helpers.populateTemplatesFromSieVouchers.mockResolvedValue(2)
    helpers.suggestPartiesForCompany.mockRejectedValue(new Error('apply_party_suggestions failed'))

    await expect(learnFromCompletedSIEImport(supabase, completedJob, vouchers))
      .resolves.toEqual({ templates: 2, parties: null })
  })

  it.each([
    ['an undone import', { job_state: 'undone' as const }],
    ['a failed import', { job_state: 'failed' as const }],
    ['a duplicate repair', { job_kind: 'duplicate_repair' as const }],
  ])('learns nothing from %s', async (_label, override) => {
    const summary = await learnFromCompletedSIEImport(supabase, { ...completedJob, ...override }, vouchers)

    expect(summary).toEqual({ templates: null, parties: null, skipped: 'not_a_completed_import' })
    expect(helpers.populateTemplatesFromSieVouchers).not.toHaveBeenCalled()
    expect(helpers.suggestPartiesForCompany).not.toHaveBeenCalled()
  })

  it('learns nothing from an import without vouchers', async () => {
    const summary = await learnFromCompletedSIEImport(supabase, completedJob, [])

    expect(summary).toEqual({ templates: null, parties: null, skipped: 'no_vouchers' })
    expect(helpers.populateTemplatesFromSieVouchers).not.toHaveBeenCalled()
    expect(helpers.suggestPartiesForCompany).not.toHaveBeenCalled()
  })
})
