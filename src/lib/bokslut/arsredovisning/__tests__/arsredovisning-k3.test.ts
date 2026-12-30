/**
 * Integration tests for the K3 årsredovisning end-to-end:
 *   - buildArsredovisningData produces the K3 noter + kassaflöde + equity
 *     statement when accounting_framework is 'k3'
 *   - K2 byte-equivalence: when framework is 'k2' the existing structure is
 *     unchanged (no kassaflodesanalys, no equity_changes_statement, K2 noter)
 *   - The K3 PDF template renders without errors against the resulting data
 *
 * Mocks the three report generators (income statement, balance sheet, trial
 * balance, kassaflöde) so the test can plant deterministic inputs.
 */
import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/reports/income-statement', () => ({
  generateIncomeStatement: vi.fn(),
}))
vi.mock('@/lib/reports/balance-sheet', () => ({
  generateBalanceSheet: vi.fn(),
}))
vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: vi.fn(),
  fetchTrialBalanceChart: vi.fn(async () => []),
}))
vi.mock('@/lib/reports/kassaflodesanalys', () => ({
  generateKassaflodesanalysWithStatement: vi.fn(),
}))
vi.mock('@/lib/bokslut/assets/asset-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/assets/asset-service')>()),
  listAssets: vi.fn().mockResolvedValue([]),
}))
const mockFetchAllRows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/fetch-all', () => ({
  fetchAllRows: mockFetchAllRows,
}))
// The registers in Avtal och åtaganden (lib/commitments): nothing registered
// unless a test plants it, so every other test reads the narrative alone.
const mockRegisterNotes = vi.hoisted(() => vi.fn())
vi.mock('@/lib/commitments/disclosures', () => ({
  loadRegisterNotes: mockRegisterNotes,
}))

import {
  buildArsredovisningData, buildArsredovisningReport, longTermDebtNote, medelantalNote,
  K3_CASH_FLOW_FAILED_WARNING, K3_CASH_FLOW_TAX_ALLOCATION_WARNING,
} from '../build-data'
import { balanceFileEquityIssues } from '../equity-specification'
import { K3_DEFERRED_TAX_PRINCIPLE } from '../k3-noter-builder'
import { DISCLOSURE_REQUIREMENTS, evaluateRequirement } from '../disclosures'
import { CAPITALISED_LEASING_PRINCIPLE, OPERATIONAL_LEASES_PRINCIPLE, RELIEF_LEASING_PRINCIPLE } from '../disclosures/k3-leasing'
import { generateIncomeStatement } from '@/lib/reports/income-statement'
import { generateBalanceSheet } from '@/lib/reports/balance-sheet'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { generateKassaflodesanalysWithStatement } from '@/lib/reports/kassaflodesanalys'
import { cashFlowYear } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-fixtures'
import { CashFlowTaxAllocationError } from '@/lib/reports/cash-flow-tax'
import { listAssets } from '@/lib/bokslut/assets/asset-service'
import { k3NoteOrder } from '../k3-note-order'
import { TRANSITION_DESCRIPTION } from '@/lib/bokslut/k3-transition/transition'
import { k3TransitionIssue } from '../eligibility'
import type { TrialBalanceRowLike } from '@/lib/bokslut/ixbrl/k2-mapper'
import { CURRENT, PREVIOUS } from '@/lib/bokslut/ixbrl/__tests__/fixtures'
import type { TrialBalanceRow } from '@/types'
import type { ArsredovisningData } from '../types'
// Captured from the sequential (pre-dedupe) implementation: the parallel
// TB-pair fetch must reproduce it byte for byte.
import multiYearSnapshot from './arsredovisning-k3-multiyear-snapshot.json'

interface ChainableMock {
  from: ReturnType<typeof vi.fn>
  rpc: ReturnType<typeof vi.fn>
  storage: { from: () => { download: (path: string) => Promise<unknown> } }
}

function makeSupabase(opts: {
  accountingFramework: 'k2' | 'k3'
  entityType?: string
  aktiekapital?: number | null
  antalAktier?: number | null
  agmDate?: string | null
  previousPeriodId?: string | null
  /** The current period's dates; the comparison year must end the day before it starts. */
  period?: { name: string; period_start: string; period_end: string }
  medelantalOverride?: number | null
  noteOverrides?: Record<string, string>
  /** The stored K3 disclosure answers (disclosure_answers), by requirement id. */
  disclosureAnswers?: Record<string, unknown>
  /** K2: the rows of the anläggningstillgångar note the user stated (k2-fixed-asset-note.ts). */
  fixedAssetNoteRows?: Record<string, Record<string, number>>
  /** K2: the stated rows of every year with a narrative, as listFixedAssetNoteRows reads them. */
  fixedAssetNoteRowsByPeriod?: Record<string, Record<string, Record<string, number>>>
  /** The read of the year's narrative fails with this message. */
  narrativeError?: string
  omitCashFlow?: boolean
  registeredOffice?: string | null
  city?: string | null
  /** Verifikat on equity accounts, as get_entries_with_account_lines answers them. */
  equityEntries?: unknown[]
  /** The year's own row in fiscal_period_frameworks; absent means none (company default). */
  yearFramework?: { framework: 'k2' | 'k3'; source?: string; change_reason?: string | null }
  /** The rows of fiscal_period_frameworks by fiscal period, for a company whose years differ. */
  frameworkByPeriod?: Record<string, 'k2' | 'k3'>
  /** sie_imports rows in place for the years asked about (balance-file-year.ts); none unless planted. */
  sieImports?: unknown[]
  /** The archived SIE files by storage path. */
  sieFiles?: Record<string, string>
  /** More columns of the year's narrative row (a narrative is read when set). */
  narrativeFields?: Record<string, unknown>
  /** Posted year_end vouchers with their lines, as deferredTaxPostingYears reads them; none unless planted. */
  deferredTaxVouchers?: unknown[]
  /** The company's k3_transitions row, as loadK3TransitionForYear reads it; none unless planted. */
  k3Transition?: Record<string, unknown> | null
  /** The register of finansiella leasingavtal (finance_leases rows); empty unless planted. */
  financeLeases?: unknown[]
  /** The register booked the year's finansiella leasingavtal (a finance_lease_postings row for fp1, the only year since the leases began). */
  financeLeaseYearsBooked?: boolean
  /** company_settings.finance_lease_capitalisation: the company chose capitalisation, against the relief of K3 20.29. */
  financeLeaseCapitalisation?: boolean
  /** The pågående arbeten register's bookings of the year, newest first; none unless planted. */
  contractRevenueBookings?: unknown[]
  /** The pågående arbeten register's method (contract_revenue_settings); none unless planted. */
  contractRevenueSettings?: { method: string; revenue_account: string }
  /** The pågående arbeten register's uppdrag (contract_revenue_contracts) as they stand; none unless planted. */
  contractRows?: unknown[]
  /** companies.development_expenditure_model; none recorded unless planted. */
  developmentModel?: 'expense' | 'capitalise'
  /** The pågående arbeten register (contract_revenue_settings and _contracts); empty unless planted. */
  contractRevenue?: { settings: { method: 'successiv' | 'fardigstallande'; revenue_account: string }; contracts: unknown[] }
}): ChainableMock {
  const from = vi.fn((table: string) => {
    if (table === 'k3_transitions') {
      return {
        select: () => ({
          eq: () => ({ maybeSingle: () => Promise.resolve({ data: opts.k3Transition ?? null, error: null }) }),
        }),
      }
    }
    if (table === 'finance_leases') {
      // listFinanceLeases: select().eq(company_id).order(start_date)
      const query = {
        select: () => query,
        eq: () => query,
        order: () => Promise.resolve({ data: opts.financeLeases ?? [], error: null }),
      }
      return query
    }
    if (table === 'finance_lease_postings') {
      // leaseYearsBooked: select().eq(company_id).in(fiscal_period_id)
      const query = {
        select: () => query,
        eq: () => query,
        in: () => Promise.resolve({ data: opts.financeLeaseYearsBooked ? [{ fiscal_period_id: 'fp1' }] : [], error: null }),
      }
      return query
    }
    if (table === 'contract_revenue_settings') {
      // getContractRevenueSettings: select().eq(company_id).maybeSingle()
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: () => Promise.resolve({ data: opts.contractRevenueSettings ?? opts.contractRevenue?.settings ?? null, error: null }),
      }
      return query
    }
    if (table === 'contract_revenue_contracts') {
      // listContracts: select().eq(company_id).order(created_at)
      const query = {
        select: () => query,
        eq: () => query,
        order: () => Promise.resolve({ data: opts.contractRows ?? opts.contractRevenue?.contracts ?? [], error: null }),
      }
      return query
    }
    if (table === 'contract_revenue_bookings') {
      // bookedContractRevenueYear: select().eq().eq().order(created_at desc).limit(1)
      const query = {
        select: () => query,
        eq: () => query,
        order: () => query,
        limit: () => Promise.resolve({ data: (opts.contractRevenueBookings ?? []).slice(0, 1), error: null }),
      }
      return query
    }
    if (table === 'sie_imports') {
      // whereSieImportInPlace(select().eq(company_id)).in(fiscal_period_id)
      const query = {
        select: () => query,
        eq: () => query,
        or: () => query,
        in: (_column: string, ids: string[]) =>
          Promise.resolve({
            data: ((opts.sieImports ?? []) as Array<{ fiscal_period_id: string }>).filter((row) =>
              ids.includes(row.fiscal_period_id),
            ),
            error: null,
          }),
      }
      return query
    }
    if (table === 'annual_report_versions') {
      // yearsWithLockedReport: select().eq(company_id).in(fiscal_period_id).in(status)
      // statedMedelantal: the registered version of one year.
      const query = {
        select: () => query,
        eq: () => query,
        in: (column: string): unknown => (column === 'status' ? Promise.resolve({ data: [], error: null }) : query),
        order: () => query,
        limit: () => query,
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
      }
      return query
    }
    if (table === 'fiscal_period_frameworks' && opts.frameworkByPeriod) {
      const byPeriod = opts.frameworkByPeriod
      return {
        select: () => ({
          eq: () => ({
            eq: (_column: string, fiscalPeriodId: string) => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: byPeriod[fiscalPeriodId]
                    ? { fiscal_period_id: fiscalPeriodId, framework: byPeriod[fiscalPeriodId], source: 'election', decided_at: '2026-01-10T10:00:00Z' }
                    : null,
                  error: null,
                }),
            }),
          }),
        }),
      }
    }
    if (table === 'journal_entries') {
      // deferredTaxPostingYears: select().eq(company_id).eq(source_type)
      // .eq(status).order(id), paged (pageReadsThroughTheMock).
      const query = {
        select: () => query,
        eq: () => query,
        order: () => query,
        range: () => Promise.resolve({ data: opts.deferredTaxVouchers ?? [], error: null }),
        // The leasing register's verifikat (standingEntryIds): all posted.
        in: (_column: string, ids: string[]) => Promise.resolve({ data: ids.map((id) => ({ id, status: 'posted' })), error: null }),
      }
      return query
    }
    if (table === 'fiscal_period_frameworks' && opts.yearFramework) {
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: {
                    fiscal_period_id: 'fp1',
                    source: 'election',
                    previous_framework: null,
                    change_reason: null,
                    previously_applied_k2: null,
                    special_reasons_confirmed: null,
                    decided_at: '2026-01-10T10:00:00Z',
                    ...opts.yearFramework,
                  },
                  error: null,
                }),
            }),
          }),
        }),
      }
    }
    if (table === 'fiscal_periods') {
      return {
        select: () => ({
          eq: () => ({
            // The equity specification reads the years' ingående balans
            // verifikat ids: none in these books.
            in: () => Promise.resolve({ data: [], error: null }),
            // leaseYearsBooked: the years since the leases began, this one.
            lte: () => ({ gte: () => Promise.resolve({ data: [{ id: 'fp1' }], error: null }) }),
            eq: () => {
              const year = {
                id: 'fp1',
                name: '2025',
                period_start: '2025-01-01',
                period_end: '2025-12-31',
                ...opts.period,
                previous_period_id: opts.previousPeriodId ?? null,
                closing_entry_id: null,
                // An open year: the K3 deferred tax step's way back reads these.
                is_closed: false,
                locked_at: null,
                closed_externally: false,
              }
              return {
                single: () => Promise.resolve({ data: year, error: null }),
                maybeSingle: () => Promise.resolve({ data: year, error: null }),
              }
            },
          }),
        }),
      }
    }
    if (table === 'company_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({
                data: {
                  company_name: 'Testbolaget AB',
                  org_number: '556677-8899',
                  address: { city: 'Stockholm' },
                  registered_office: opts.registeredOffice ?? null,
                  city: opts.city ?? null,
                  entity_type: opts.entityType ?? 'aktiebolag',
                  aktiekapital: opts.aktiekapital ?? null,
                  finance_lease_capitalisation: opts.financeLeaseCapitalisation ?? false,
                  antal_aktier:
                    opts.antalAktier !== undefined
                      ? opts.antalAktier
                      : opts.aktiekapital
                        ? 500
                        : null,
                },
                error: null,
              }),
          }),
        }),
      }
    }
    if (table === 'companies') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({
                data: {
                  entity_type: opts.entityType ?? 'aktiebolag',
                  accounting_framework: opts.accountingFramework,
                  ...(opts.developmentModel ? { development_expenditure_model: opts.developmentModel } : {}),
                },
                error: null,
              }),
          }),
        }),
      }
    }
    if (table === 'arsredovisning_narratives') {
      return {
        select: () => ({
          eq: () => ({
            // Awaited as it stands by the read of every year's stated rows.
            then: (resolve: (value: unknown) => void) =>
              resolve({
                data: Object.entries(opts.fixedAssetNoteRowsByPeriod ?? {}).map(([fiscal_period_id, fixed_asset_note_rows]) => ({
                  fiscal_period_id,
                  fixed_asset_note_rows,
                })),
                error: null,
              }),
            eq: () => ({
              maybeSingle: () =>
                opts.narrativeError
                  ? Promise.resolve({ data: null, error: { message: opts.narrativeError, code: '08006' } })
                  : Promise.resolve({
                  data:
                    opts.agmDate || opts.medelantalOverride != null || opts.noteOverrides || opts.omitCashFlow || opts.fixedAssetNoteRows || opts.disclosureAnswers || opts.narrativeFields
                      ? {
                          ...(opts.narrativeFields ?? {}),
                          ...(opts.disclosureAnswers ? { disclosure_answers: opts.disclosureAnswers } : {}),
                          note_overrides: opts.noteOverrides ?? {},
                          fixed_asset_note_rows: opts.fixedAssetNoteRows ?? {},
                          omit_kassaflodesanalys: opts.omitCashFlow ?? false,
                          kassaflodesanalys_omission_confirmed: false,
                          agm_date: opts.agmDate ?? null,
                          description: null,
                          important_events: null,
                          resultatdisposition: null,
                          medelantal_anstallda_override: opts.medelantalOverride ?? null,
                        }
                      : null,
                  error: null,
                }),
            }),
          }),
        }),
      }
    }
    if (table === 'employees') {
      return {
        select: () => ({
          eq: () => ({
            eq: () => Promise.resolve({ count: 0, error: null }),
          }),
        }),
      }
    }
    return {
      select: () => ({
        eq: () => ({
          eq: () => ({
            single: () => Promise.resolve({ data: null, error: null }),
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
          }),
        }),
      }),
    }
  })
  // get_entries_with_account_lines: the equity verifikat of the year. The
  // tests that read the specification plant their own (opts.equityEntries).
  // Like the RPC: a verifikat is returned, with all its lines, when one of
  // them is on an account asked for.
  const rpc = vi.fn(async (name: string, args: { p_start?: string; p_end?: string; p_accounts?: string[] } = {}) =>
    name === 'get_entries_with_account_lines'
      ? {
          data: ((opts.equityEntries ?? []) as Array<{ entry_date: string; lines?: Array<{ account_number: string }> }>).filter(
            (entry) =>
              (!args.p_start || entry.entry_date >= args.p_start)
              && (!args.p_end || entry.entry_date <= args.p_end)
              && (!args.p_accounts || !entry.lines || entry.lines.some((line) => args.p_accounts?.includes(line.account_number))),
          ),
          error: null,
        }
      : { data: null, error: { message: `unexpected rpc ${name}` } },
  )
  const storage = {
    from: () => ({
      download: async (path: string) =>
        opts.sieFiles?.[path] !== undefined
          ? { data: new Blob([opts.sieFiles[path]]), error: null }
          : { data: null, error: { message: 'not found' } },
    }),
  }
  return { from, rpc, storage }
}

const mockedIncomeStatement = vi.mocked(generateIncomeStatement)
const mockedBalanceSheet = vi.mocked(generateBalanceSheet)
const mockedTrialBalance = vi.mocked(generateTrialBalance)
const mockedKassaflode = vi.mocked(generateKassaflodesanalysWithStatement)
const mockedListAssets = vi.mocked(listAssets)

function plantStandardReports() {
  mockedIncomeStatement.mockResolvedValue({
    revenue_sections: [
      {
        title: 'Rörelsens intäkter',
        rows: [{ account_number: '3001', account_name: 'Försäljning 25%', amount: 500_000 }],
        subtotal: 500_000,
      },
    ],
    total_revenue: 500_000,
    expense_sections: [
      {
        title: 'Rörelsens kostnader',
        rows: [{ account_number: '4010', account_name: 'Inköp material', amount: 200_000 }],
        subtotal: 200_000,
      },
    ],
    total_expenses: 200_000,
    financial_sections: [],
    total_financial: 0,
    net_result: 300_000,
    period: { start: '2025-01-01', end: '2025-12-31' },
  })
  mockedBalanceSheet.mockResolvedValue({
    asset_sections: [
      {
        title: 'Omsättningstillgångar',
        rows: [{ account_number: '1930', account_name: 'Bank', amount: 600_000 }],
        subtotal: 600_000,
      },
    ],
    total_assets: 600_000,
    equity_liability_sections: [
      {
        title: 'Eget kapital',
        rows: [
          { account_number: '2081', account_name: 'Aktiekapital', amount: 50_000 },
          { account_number: '2099', account_name: 'Årets resultat', amount: 300_000 },
          { account_number: '2098', account_name: 'Balanserade vinstmedel', amount: 250_000 },
        ],
        subtotal: 600_000,
      },
    ],
    total_equity_liabilities: 600_000,
    period: { start: '2025-01-01', end: '2025-12-31' },
  })
  mockedTrialBalance.mockResolvedValue({
    rows: [
      {
        account_number: '2240',
        account_name: 'Uppskjuten skatteskuld',
        account_class: 2,
        opening_debit: 0,
        opening_credit: 50_000,
        period_debit: 0,
        period_credit: 20_600,
        closing_debit: 0,
        closing_credit: 70_600,
      },
      {
        account_number: '8940',
        account_name: 'Uppskjuten skatt',
        account_class: 8,
        opening_debit: 0,
        opening_credit: 0,
        period_debit: 20_600,
        period_credit: 0,
        closing_debit: 20_600,
        closing_credit: 0,
      },
    ],
    totalDebit: 20_600,
    totalCredit: 20_600,
    isBalanced: true,
  })
  mockedKassaflode.mockResolvedValue({
    fiscal_period_id: 'fp1',
    period_start: '2025-01-01',
    period_end: '2025-12-31',
    lopande: {
      resultat_efter_finansiella_poster: 300_000,
      avskrivningar: 0,
      ovriga_ej_kassaflodesposter: 0,
      delta_kortfristiga_fordringar: 0,
      delta_varulager: 0,
      delta_kortfristiga_skulder: 0,
      skatt_betald: 0,
      koncernbidrag: 0,
      ovriga_poster: 0,
      total: 300_000,
    },
    investerings: {
      forvarv_anlaggningar: 0,
      avyttring_anlaggningar: 0,
      kortfristiga_placeringar: 0,
      total: 0,
    },
    finansierings: {
      delta_lan: 0,
      utdelningar: 0,
      nyemission: 0,
      erhallna_aktieagartillskott: 0,
      koncernbidrag: 0,
      total: 0,
    },
    total_cash_flow: 300_000,
    unclassified_accounts: [],
    reconciliation: {
      opening_cash_1xxx: 300_000,
      closing_cash_1xxx: 600_000,
      delta_actual: 300_000,
      delta_calculated: 300_000,
      mismatch_amount: 0,
      is_reconciled: true,
    },
    // The K3 kapitel 7 statement the årsredovisning carries: rörelseresultat
    // 300 000 kr, the whole change in likvida medel 1930.
    statement: {
      method: 'indirect',
      current: cashFlowYear({ start: '2025-01-01', end: '2025-12-31', ib: 300_000, lines: { rorelseresultat: 300_000 } }),
      previous: null,
      previous_status: 'no_previous_period',
    },
  })
  mockedListAssets.mockResolvedValue([])
}

beforeEach(() => {
  vi.clearAllMocks()
  mockFetchAllRows.mockResolvedValue([])
  mockRegisterNotes.mockResolvedValue(null)
  plantStandardReports()
})

describe('buildArsredovisningData: the registers in Avtal och åtaganden', () => {
  const registers = {
    securities_pledged: 'Företagsinteckningar 500 000 kr.',
    contingent_liabilities: 'Borgensförbindelser 300 000 kr.',
    parent_company: { name: 'Ägarbolaget AB', org_number: '559000-0000', city: 'Stockholm' },
  }

  /** The same register as amounts per type (commitments/note-text.ts, securityNoteSums). */
  const sums = {
    securities_pledged: [{ kind: 'foretagsinteckning', label: 'Företagsinteckningar', for_group_company: false, for_own_agreement: true, amount: 500_000 }],
    contingent_liabilities: [{ kind: 'borgen', label: 'Borgensförbindelser', for_group_company: false, for_own_agreement: false, amount: 300_000 }],
  }
  const plain = (text: string | undefined) => text?.replace(/\u00a0/g, ' ')

  it.each(['k2', 'k3'] as const)('%s: writes the säkerheter, eventualförpliktelser and parent notes from the registers', async (framework) => {
    mockRegisterNotes.mockResolvedValue({ texts: registers, sums })
    const supabase = makeSupabase({ accountingFramework: framework })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(mockRegisterNotes).toHaveBeenCalledWith(supabase, 'co1', '2025-12-31')
    // K2 gives the register's sentence; K3 the same amounts per type with their sum.
    expect(plain(data.noter.find((n) => n.title === 'Ställda säkerheter')?.body)).toBe(
      framework === 'k2'
        ? 'Företagsinteckningar 500 000 kr.'
        : 'För egna skulder och avsättningar\n  Företagsinteckningar: 500 000 kr\nSumma ställda säkerheter: 500 000 kr',
    )
    expect(plain(data.noter.find((n) => n.title === 'Eventualförpliktelser')?.body)).toBe(
      framework === 'k2'
        ? 'Borgensförbindelser 300 000 kr.'
        : 'Borgensförbindelser: 300 000 kr\nSumma eventualförpliktelser: 300 000 kr',
    )
    expect(data.noter.find((n) => n.title === 'Koncernförhållanden')?.body).toBe(
      'Moderföretag: Ägarbolaget AB. Organisationsnummer: 559000-0000. Säte: Stockholm.',
    )
    expect(data.disclosures.from_registers).toEqual(registers)
    // The narrative fields stay what the person wrote (here nothing).
    expect(data.disclosures.securities_pledged).toBeNull()
  })

  it('k3: a text of the company\'s own prints as written, with no amounts read out of it', async () => {
    mockRegisterNotes.mockResolvedValue({ texts: registers, sums })
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      narrativeFields: { securities_pledged: 'Företagsinteckning om 700 000 kr till banken.' },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const pledged = data.noter.find((n) => n.title === 'Ställda säkerheter')
    expect(pledged?.body).toBe('Företagsinteckning om 700 000 kr till banken.')
    expect(pledged).not.toHaveProperty('figures')
    expect(data.noter.find((n) => n.title === 'Eventualförpliktelser')).toHaveProperty('figures')
  })

  it.each([
    ['k2', undefined],
    ['k3', 'Inga.'],
  ] as const)('%s: nothing registered and nothing written prints %s', async (framework, body) => {
    const supabase = makeSupabase({ accountingFramework: framework })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    for (const title of ['Ställda säkerheter', 'Eventualförpliktelser']) {
      const note = data.noter.find((n) => n.title === title)
      expect(note?.body).toBe(body)
      expect(note?.figures).toBeUndefined()
    }
    expect(data.noter.find((n) => n.title === 'Koncernförhållanden')).toBeUndefined()
    expect(data.disclosures).not.toHaveProperty('from_registers')
  })
})

describe('buildArsredovisningData: medelantal anställda override (ÅRL 5:20 §)', () => {
  it.each(['k2', 'k3'] as const)(
    '%s: without an override the note reports no employees',
    async (framework) => {
      const supabase = makeSupabase({ accountingFramework: framework })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Medelantal anställda')
      expect(note?.body).toContain('inte haft några anställda')
      expect(data.disclosures.medelantal_anstallda_override).toBeNull()
    },
  )

  it.each(['k2', 'k3'] as const)(
    '%s: a manual figure on the narrative replaces the computed note',
    async (framework) => {
      const supabase = makeSupabase({ accountingFramework: framework, medelantalOverride: 1 })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Medelantal anställda')
      expect(note?.body).toBe('Under räkenskapsåret har medeltalet anställda uppgått till 1.')
      expect(data.disclosures.medelantal_anstallda_override).toBe(1)
    },
  )
})

describe('buildArsredovisningData: the note on långfristiga skulder (ÅRL 5 kap. 13 §)', () => {
  /** A bank loan on 2350 (a post under Långfristiga skulder) and the cash it brought. */
  const plantLoan = () => {
    const balance = (account: string, name: string, debit: number, credit: number) => ({
      account_number: account,
      account_name: name,
      account_class: Number(account[0]),
      opening_debit: debit,
      opening_credit: credit,
      period_debit: 0,
      period_credit: 0,
      closing_debit: debit,
      closing_credit: credit,
    })
    mockedTrialBalance.mockResolvedValue({
      rows: [balance('1930', 'Bank', 100_000, 0), balance('2350', 'Banklån', 0, 100_000)],
      totalDebit: 100_000,
      totalCredit: 100_000,
      isBalanced: true,
    } as never)
  }
  const titles = (data: { noter: Array<{ title: string }> }) => data.noter.map((note) => note.title)

  it.each(['k2', 'k3'] as const)(
    '%s: left out when the balansräkning has no långfristiga skulder, the notes numbered on without a gap',
    async (framework) => {
      const supabase = makeSupabase({ accountingFramework: framework, aktiekapital: 25_000 })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      expect(titles(data)).not.toContain('Långfristiga skulder')
      expect(data.noter.map((note) => note.number)).toEqual(data.noter.map((_note, index) => index + 1))
      // The other notes stay. K2 prints ställda säkerheter and
      // eventualförpliktelser only when there is something to state.
      const others = ['Redovisnings- och värderingsprinciper', 'Medelantal anställda']
      expect(titles(data)).toEqual(
        expect.arrayContaining(framework === 'k3' ? [...others, 'Ställda säkerheter', 'Eventualförpliktelser'] : others),
      )
    },
  )

  it.each(['k2', 'k3'] as const)('%s: printed when a post under the rubrik has an amount', async (framework) => {
    plantLoan()
    const supabase = makeSupabase({ accountingFramework: framework, aktiekapital: 25_000 })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Långfristiga skulder')
    expect(note?.body).toBe('Inga skulder förfaller till betalning senare än fem år efter balansdagen.')
    expect(data.noter.map((n) => n.number)).toEqual(data.noter.map((_note, index) => index + 1))
  })

  it.each(['k2', 'k3'] as const)('%s: printed when an amount due after five years is stated', async (framework) => {
    const supabase = makeSupabase({
      accountingFramework: framework,
      narrativeFields: { long_term_debt_over_five_years: 40_000 },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.noter.find((n) => n.title === 'Långfristiga skulder')?.body).toBe(
      'Av långfristiga skulder förfaller 40\u00a0000 kr till betalning senare än fem år efter balansdagen.',
    )
  })
})

describe('longTermDebtNote', () => {
  it('no note without posts under the rubrik and without a stated amount', () => {
    expect(longTermDebtNote(null, false)).toBeNull()
    expect(longTermDebtNote(0, false)).toBeNull()
  })

  it('the posts printed: none falling due after five years unless an amount is stated', () => {
    expect(longTermDebtNote(null, true)).toEqual({
      title: 'Långfristiga skulder',
      body: 'Inga skulder förfaller till betalning senare än fem år efter balansdagen.',
    })
    expect(longTermDebtNote(250_000, true)?.body).toBe(
      'Av långfristiga skulder förfaller 250\u00a0000 kr till betalning senare än fem år efter balansdagen.',
    )
  })
})

describe('buildArsredovisningData: säte', () => {
  it('prints registered_office as säte, never the postal town', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2', registeredOffice: 'Sateskommunen', city: 'Postorten' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.company.registered_office).toBe('Sateskommunen')
  })

  it('carries no säte when none is stored: the postal town never stands in', async () => {
    for (const registeredOffice of [null, '  ']) {
      const supabase = makeSupabase({ accountingFramework: 'k2', registeredOffice, city: 'Postorten' })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      expect(data.company.registered_office).toBeNull()
      expect(JSON.stringify(data)).not.toContain('Postorten')
    }
  })
})

describe('buildArsredovisningData: the årsstämma limit (ABL 7 kap. 10 §)', () => {
  // The last day of the sixth month after the year's end, as the deadline
  // calendar and the page's own deadline line count it.
  async function limitWarnings(period: { name: string; period_start: string; period_end: string }, agmDate: string) {
    const supabase = makeSupabase({ accountingFramework: 'k2', agmDate, period })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    return data.warnings.filter((warning) => warning.includes('6-månadersgränsen'))
  }

  it('a calendar year runs to 30 June, so a stämma on 1 July is late', async () => {
    const warnings = await limitWarnings({ name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }, '2026-07-01')
    expect(warnings).toEqual([expect.stringContaining('6-månadersgränsen (2026-06-30)')])
  })

  it('a year ending 31 October runs to 30 April, never into May', async () => {
    const warnings = await limitWarnings({ name: '2024/2025', period_start: '2024-11-01', period_end: '2025-10-31' }, '2026-05-01')
    expect(warnings).toEqual([expect.stringContaining('6-månadersgränsen (2026-04-30)')])
  })

  it('a year ending 30 April runs to 31 October, so a stämma that day is in time', async () => {
    expect(await limitWarnings({ name: '2025/2026', period_start: '2025-05-01', period_end: '2026-04-30' }, '2026-10-31')).toEqual([])
    expect(await limitWarnings({ name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }, '2026-06-30')).toEqual([])
  })
})

describe('buildArsredovisningData: K3', () => {
  it('records accounting_framework=k3 in the output', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient: chainable mock isn't fully typed
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.accounting_framework).toBe('k3')
  })

  it('includes a kassaflödesanalys when framework is K3', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.kassaflodesanalys).toBeDefined()
    expect(data.kassaflodesanalys?.statement.current.amounts.arets_kassaflode).toBe(300_000)
    expect(data.kassaflodesanalys?.statement.current.reconciliation.is_reconciled).toBe(true)
    // The previous year is asked for, to stand beside the year when there is one.
    expect(mockedKassaflode).toHaveBeenCalledWith(supabase, 'co1', 'fp1', {
      includePreviousYear: true,
      detailsByPost: expect.any(Function),
    })
    // The parts of its lines are told apart by the posts of the K3 balansräkning.
    const { detailsByPost } = mockedKassaflode.mock.calls[0][3]!
    expect(['1510', '1310', '2440', '1370'].map((account) => detailsByPost!(account))).toEqual([
      'Kundfordringar', 'AndelarKoncernforetag', 'Leverantorsskulder', 'UppskjutenSkattefordran',
    ])
  })

  it('carries the statement in whole kronor, as the PDF and the iXBRL file print it', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    // The planted trial balance has no result accounts, so the
    // resultaträkning's 0 kr is no rounding of the statement's 300 000 kr:
    // the statement keeps its own figure (k3-cash-flow-kronor.ts).
    expect(data.kassaflodesanalys?.kronor.current).toMatchObject({
      rorelseresultat: 300_000,
      arets_kassaflode: 300_000,
      likvida_medel_ib: 300_000,
      likvida_medel_ub: 600_000,
    })
    expect(data.kassaflodesanalys?.kronor.previous).toBeNull()
  })

  it('preserves an unallocatable tax explanation instead of blaming bank balances', async () => {
    vi.mocked(generateKassaflodesanalysWithStatement).mockRejectedValueOnce(new CashFlowTaxAllocationError())
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock is not a complete SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.kassaflodesanalys).toBeUndefined()
    expect(data.warnings).toContain(K3_CASH_FLOW_TAX_ALLOCATION_WARNING)
    expect(data.warnings).not.toContain(K3_CASH_FLOW_FAILED_WARNING)
  })

  describe('the comparison year of the kassaflödesanalys', () => {
    const PERIODS = [
      { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
      { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
    ]

    beforeEach(() => {
      mockFetchAllRows.mockResolvedValue(PERIODS)
      const standard = mockedKassaflode.getMockImplementation()!
      mockedKassaflode.mockImplementation(async (...args) => {
        const report = await standard(...args)
        return {
          ...report,
          statement: {
            ...report.statement,
            previous: cashFlowYear({ start: '2024-01-01', end: '2024-12-31', ib: 200_000, lines: { rorelseresultat: 100_000 } }),
            previous_status: 'included',
          },
        }
      })
    })

    it('stays beside the year when both years are read', async () => {
      const supabase = makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0', period: PERIODS[0] })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      expect(data.previous_period?.name).toBe('2024')
      expect(data.kassaflodesanalys?.statement.previous_status).toBe('included')
      expect(data.kassaflodesanalys?.statement.previous?.amounts.arets_kassaflode).toBe(100_000)
      expect(data.kassaflodesanalys?.kronor.previous?.arets_kassaflode).toBe(100_000)
    })

    it('is left out with the report\'s own comparison year, when that year\'s trial balance cannot be read', async () => {
      const standard = mockedTrialBalance.getMockImplementation()!
      mockedTrialBalance.mockImplementation(async (client, companyId, periodId, opts) => {
        if (periodId === 'fp0') throw new Error('read failed')
        return standard(client, companyId, periodId, opts)
      })
      const supabase = makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0', period: PERIODS[0] })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      expect(data.previous_period).toBeNull()
      expect(data.errors).toEqual([expect.stringContaining('Bokföringen för räkenskapsåret 2024 kunde inte hämtas')])
      // No column without its year: the PDF, the flow and the iXBRL file read the same statement.
      expect(data.kassaflodesanalys?.statement.previous).toBeNull()
      expect(data.kassaflodesanalys?.statement.previous_status).toBe('unavailable')
      expect(data.kassaflodesanalys?.kronor.previous).toBeNull()
      expect(data.kassaflodesanalys?.kronor.current.arets_kassaflode).toBe(300_000)
    })
  })

  it('prints the equity specification in förvaltningsberättelsen by default, never the old residual statement', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.equity_specification?.placement).toBe('management_report')
    expect(data.equity_changes_statement).toBeUndefined()
    // A K3 report names the K3 taxonomy's rows, and reads the matrix's own movements.
    expect(data.equity_specification?.row_labels).toBe('k3')
  })

  it('carries the comment on the changes in equity a K3 user wrote under its requirement, never into a K2 report', async () => {
    const disclosureAnswers = { 'fb.eget_kapital': { text: 'Fonden avser bolagets eget utvecklingsarbete.' } }
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const k3 = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k3', disclosureAnswers }), 'co1', 'fp1')
    expect(k3.equity_specification?.comment).toBe('Fonden avser bolagets eget utvecklingsarbete.')
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const k2 = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2', disclosureAnswers }), 'co1', 'fp1')
    expect(k2.equity_specification).toBeDefined()
    expect(k2.equity_specification).not.toHaveProperty('comment')
  })

  it('emits the K3-style redovisningsprinciper note with framework citation', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const principles = data.noter.find((n) => n.title.startsWith('Redovisnings'))
    expect(principles).toBeDefined()
    expect(principles!.body).toContain('BFNAR 2012:1')
  })

  it('prints no note on uppskjuten skatt: a mindre företag discloses none (ÅRL 5 kap. 36 §, K3 29.34-29.36)', async () => {
    // The planted trial balance carries a skatteskuld (2240) and the year's
    // change (8940): the balance sheet shows the post, no note repeats it.
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.noter.find((n) => /uppskjut/i.test(n.title))).toBeUndefined()
    // The document names the posts, never the accounts: no note names one.
    for (const note of data.noter) expect(note.body).not.toMatch(/\b(2240|1370|8940)\b/)
  })

  it('states the K3 principle for uppskjuten skatt, with or without deferred tax in the books', async () => {
    const principlesOf = async () => {
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
      return data.noter.find((n) => n.title.startsWith('Redovisnings'))!.body
    }
    const withBalance = await principlesOf()
    mockedTrialBalance.mockResolvedValue({ rows: [], totalDebit: 0, totalCredit: 0, isBalanced: true })
    const withoutBalance = await principlesOf()
    for (const body of [withBalance, withoutBalance]) {
      expect(body.split('\n\n')).toContain(K3_DEFERRED_TAX_PRINCIPLE)
    }
  })

  /**
   * Runs every paged read (fetchAllRows) against the table mock: the posted
   * year_end vouchers answer, and any other paged read, which the mock does
   * not chain, answers nothing, as it does by default.
   */
  function pageReadsThroughTheMock() {
    mockFetchAllRows.mockImplementation(
      async (queryFn: (range: { from: number; to: number }) => PromiseLike<{ data: unknown[] | null }>) => {
        try {
          return (await queryFn({ from: 0, to: 999 })).data ?? []
        } catch {
          return []
        }
      },
    )
  }

  it("hands the K3 scope checks the balance sheet's deferred tax against the year's computation now, the year's own posting only as its basis", async () => {
    pageReadsThroughTheMock()
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      deferredTaxVouchers: [
        {
          id: 'je-dt',
          fiscal_period_id: 'fp1',
          fiscal_period: { period_end: '2025-12-31' },
          lines: [{ account_number: '8940' }, { account_number: '2240' }],
        },
      ],
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const build = await buildArsredovisningReport(supabase, 'co1', 'fp1')
    // Posted, but no inputs are saved and the register holds nothing: the
    // step computes nothing for the year now, whatever the posting held.
    expect(build.k3?.deferredTax).toEqual({
      balanceSheet: { liability: 70_600, asset: 0 },
      basis: 'posted',
      computed: 0,
      access: { lockedThrough: null, year: null },
      withoutTaxPlan: [],
      laterTaxPlan: [],
    })
    // The posted items are not what the year is held against.
    expect(supabase.from.mock.calls.map(([table]) => table)).not.toContain('deferred_tax_items')
  })

  it('reads a skattefordran with neither a posting nor inputs for the year as one nothing was computed for', async () => {
    mockedTrialBalance.mockResolvedValue({
      rows: [
        {
          account_number: '1370',
          account_name: 'Uppskjuten skattefordran',
          account_class: 1,
          opening_debit: 10_000,
          opening_credit: 0,
          period_debit: 30_900,
          period_credit: 0,
          closing_debit: 40_900,
          closing_credit: 0,
        },
      ],
      totalDebit: 30_900,
      totalCredit: 30_900,
      isBalanced: true,
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const build = await buildArsredovisningReport(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
    expect(build.k3?.deferredTax).toEqual({
      balanceSheet: { liability: 0, asset: 40_900 },
      basis: 'none',
      computed: 0,
      access: { lockedThrough: null, year: null },
      withoutTaxPlan: [],
      laterTaxPlan: [],
    })
  })

  it('names a building in the register with no tax plan stated', async () => {
    // The register's notes read the year list (fetchAllRows answers every paged read with it).
    mockFetchAllRows.mockResolvedValue([{ id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }])
    mockedListAssets.mockResolvedValue([
      {
        id: 'b-1',
        name: 'Kontorshus',
        category: 'building',
        acquisition_date: '2020-01-01',
        acquisition_cost: 1_000_000,
        disposed_at: null,
        components: [],
        value_adjustments: [],
        k3_components: null,
        tax_depreciation_rate: null,
        tax_depreciation_from: null,
        tax_primary_allowance: false,
        tax_plan_applies_from: null,
      },
    ] as never)
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const build = await buildArsredovisningReport(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
    expect(build.k3?.deferredTax.withoutTaxPlan).toEqual(['Kontorshus'])
  })

  it('reads no deferred tax for a K2 report', async () => {
    pageReadsThroughTheMock()
    const supabase = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const build = await buildArsredovisningReport(supabase, 'co1', 'fp1')
    expect(build.k3 ?? null).toBeNull()
    const tables = supabase.from.mock.calls.map(([table]) => table)
    expect(tables).not.toContain('deferred_tax_items')
    expect(tables).not.toContain('deferred_tax_assessments')
  })

  // ── Leasing paragraph: which leases contradict "all leases operational" ──
  //
  // The principle on leasing is the disclosure matrix's
  // (disclosures/k3-leasing.ts): a lease the register capitalised in the
  // year, or leased assets on 1217 or 1227 it did not book
  // (leasing/register.ts), make it the capitalised one; otherwise the
  // company says whether it has leasingavtal, and only then is the relief of
  // K3 20.29 stated. An account's name decides nothing.
  function plantTbRow(row: {
    account_number: string
    account_name: string
    closing_debit?: number
    closing_credit?: number
  }) {
    mockedTrialBalance.mockResolvedValue({
      rows: [
        {
          account_number: row.account_number,
          account_name: row.account_name,
          account_class: 1,
          opening_debit: 0,
          opening_credit: 0,
          period_debit: 0,
          period_credit: 0,
          closing_debit: row.closing_debit ?? 0,
          closing_credit: row.closing_credit ?? 0,
        },
      ],
      totalDebit: row.closing_debit ?? 0,
      totalCredit: row.closing_credit ?? 0,
      isBalanced: true,
    })
  }

  /**
   * A lease in the register (finance_leases) from 2025-01-01: three yearly
   * payments of 40 000 kr in arrears at 10 %, so the asset is the present
   * value 99 474,08 kr, depreciated over the 36 months of the lease.
   */
  const registerLease = (overrides: Record<string, unknown> = {}) => ({
    id: 'lease-1',
    company_id: 'co1',
    name: 'Grävmaskin',
    start_date: '2025-01-01',
    fair_value: '100000.00',
    payment: '40000.00',
    number_of_payments: 3,
    periods_per_year: 1,
    payments_in_advance: false,
    guaranteed_residual: '0',
    annual_rate_percent: '10',
    direct_costs: '0',
    useful_life_months: 60,
    ownership_transfers: false,
    asset_account: '1227',
    accumulated_depreciation_account: '1229',
    liability_account: '2399',
    lease_cost_account: '5220',
    interest_account: '8419',
    accrued_interest_account: '2960',
    depreciation_account: '7836',
    direct_cost_account: null,
    initial_entry_id: 'je-lease-start',
    ...overrides,
  })

  async function leasing(
    opts: { financeLeases?: unknown[]; disclosureAnswers?: Record<string, unknown>; financeLeaseCapitalisation?: boolean } = {},
  ) {
    const supabase = makeSupabase({ accountingFramework: 'k3', ...opts })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const report = await buildArsredovisningReport(supabase, 'co1', 'fp1')
    const evaluate = (id: string) =>
      evaluateRequirement(DISCLOSURE_REQUIREMENTS.find((requirement) => requirement.id === id)!, {
        framework: 'k3',
        size: 'smaller',
        facts: { ...report.k3!.facts, publicCompany: false },
        answers: report.k3!.answers,
        firstYear: 'not_first',
      })
    return {
      leasedAssets: report.k3!.facts.leasedAssets,
      principles: report.data.noter.find((n) => n.title.startsWith('Redovisnings'))!.body,
      principle: evaluate('pr.leasing'),
      books: evaluate('pr.leasing_bokforing'),
    }
  }

  it('states the capitalised leases for a lease the register holds, booked, and asks nothing', async () => {
    plantTbRow({ account_number: '1227', account_name: 'Inventarier', closing_debit: 99_474.08 })
    const read = await leasing({ financeLeases: [registerLease()] })
    expect(read.leasedAssets).toEqual({ capitalised: true, onBalansdag: true, outsideRegister: [], capitalisationChosen: false })
    expect(read.principle).toMatchObject({ applicability: 'applies', status: 'met', content: CAPITALISED_LEASING_PRINCIPLE })
    expect(read.books.status).toBe('not_applicable')
    // The builder's note 1 leaves leasing to the matrix.
    expect(read.principles).not.toMatch(/Leasing/)
  })

  it('states the capitalised leases for leased assets on 1227 the register does not hold, and has the company confirm them', async () => {
    plantTbRow({ account_number: '1227', account_name: 'Finansiellt leasade inventarier', closing_debit: 180_000 })
    const read = await leasing({ disclosureAnswers: { 'pr.leasing': { applies: true } } })
    expect(read.leasedAssets).toEqual({
      capitalised: true,
      onBalansdag: true,
      outsideRegister: [{ account: '1227', amount: 180_000 }],
      capitalisationChosen: false,
    })
    expect(read.principle.content).toBe(CAPITALISED_LEASING_PRINCIPLE)
    expect(read.principle.content).not.toMatch(/20\.29/)
    expect(read.books).toMatchObject({ applicability: 'applies', status: 'missing', code: 'AR-K3-PRINCIPLES-LEASING-BOOKS' })
  })

  it('asks while the register has not booked the start of the lease and the books hold no leased asset', async () => {
    const read = await leasing({ financeLeases: [registerLease({ initial_entry_id: null })] })
    expect(read.leasedAssets).toEqual({ capitalised: false, onBalansdag: false, outsideRegister: [], capitalisationChosen: false })
    expect(read.principle).toMatchObject({ applicability: 'ask', status: 'missing', code: 'AR-K3-PRINCIPLES-LEASING' })
  })

  it('asks for a lease that starts after the balansdag, and states the relief of K3 20.29 once the company says it has leasingavtal', async () => {
    const read = await leasing({ financeLeases: [registerLease({ start_date: '2026-02-01' })], disclosureAnswers: { 'pr.leasing': { applies: true } } })
    expect(read.leasedAssets?.capitalised).toBe(false)
    expect(read.principle).toMatchObject({ status: 'met', content: RELIEF_LEASING_PRINCIPLE })
  })

  it('asks for a lease whose term ended before the year, whose initial asset 1227 still holds', async () => {
    // From 2021-01-01 for 36 months: the term ended 2024-01-01.
    plantTbRow({ account_number: '1227', account_name: 'Inventarier', closing_debit: 99_474.08 })
    const read = await leasing({ financeLeases: [registerLease({ start_date: '2021-01-01' })] })
    expect(read.leasedAssets).toEqual({ capitalised: false, onBalansdag: false, outsideRegister: [], capitalisationChosen: false })
    expect(read.principle.applicability).toBe('ask')
  })

  it('never states the relief of K3 20.29 for a company that chose capitalisation, its leases in the year being operationella', async () => {
    plantTbRow({ account_number: '1227', account_name: 'Inventarier', closing_debit: 99_474.08 })
    const read = await leasing({
      financeLeases: [registerLease({ start_date: '2021-01-01' })],
      financeLeaseCapitalisation: true,
      disclosureAnswers: { 'pr.leasing': { applies: true } },
    })
    expect(read.leasedAssets).toEqual({ capitalised: false, onBalansdag: false, outsideRegister: [], capitalisationChosen: true })
    expect(read.principle).toMatchObject({ status: 'met', content: OPERATIONAL_LEASES_PRINCIPLE })
  })

  it('hands the register\'s capitalised leases to the disclosure matrix per balance sheet post, and whether the year is booked', async () => {
    const facts = async (opts: { financeLeases?: unknown[]; financeLeaseYearsBooked?: boolean } = {}) => {
      const supabase = makeSupabase({ accountingFramework: 'k3', ...opts })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      return (await buildArsredovisningReport(supabase, 'co1', 'fp1')).k3?.facts
    }
    expect((await facts({ financeLeases: [registerLease()], financeLeaseYearsBooked: true }))?.financeLeases).toEqual({
      yearsBooked: true,
      posts: [{ post: 'InventarierVerktygInstallationer', label: 'Inventarier, verktyg och installationer', amount: 66_316.05 }],
    })
    expect((await facts({ financeLeases: [registerLease()] }))?.financeLeases?.yearsBooked).toBe(false)
    expect((await facts())?.financeLeases).toBeUndefined()
  })

  // ── Pågående arbeten: the gross amounts behind 1620 and 2450 (ÅRL 5 kap. 5 §, K3 23.27) ──

  /** The register's booking of 2025: uppdrag A on 1620 (200 000 kr net), B on 2450 (60 000 kr net). */
  const CONTRACT_BOOKING = {
    method: 'successiv',
    balansdag: '2025-12-31',
    contracts: [
      { id: 'A', name: 'Uppdrag A', kind: 'fast_pris', fakturerat: '300000.00', innehallna_belopp: '0', vasentligen_fullgjort: false },
      { id: 'B', name: 'Uppdrag B', kind: 'fast_pris', fakturerat: '160000.00', innehallna_belopp: '0', vasentligen_fullgjort: false },
    ],
    positions: [
      { id: 'A', name: 'Uppdrag A', upparbetad_intakt: '500000.00', netto: '200000.00', befarad_forlust: 0 },
      { id: 'B', name: 'Uppdrag B', upparbetad_intakt: '100000.00', netto: '-60000.00', befarad_forlust: 0 },
    ],
  }

  async function contractRevenueBuild(
    accrued: number,
    bookings: unknown[] = [CONTRACT_BOOKING],
    register: { contractRevenueSettings?: { method: string; revenue_account: string }; contractRows?: unknown[] } = {},
  ) {
    const tbRow = (account_number: string, account_name: string, closing_debit: number, closing_credit: number) => ({
      account_number,
      account_name,
      account_class: Number(account_number[0]),
      opening_debit: 0,
      opening_credit: 0,
      period_debit: 0,
      period_credit: 0,
      closing_debit,
      closing_credit,
    })
    mockedTrialBalance.mockResolvedValue({
      rows: [
        tbRow('1620', 'Upparbetad men ej fakturerad intäkt', accrued, 0),
        tbRow('1930', 'Företagskonto', 60_000, 0),
        tbRow('2450', 'Fakturerad men ej upparbetad intäkt', 0, 60_000),
        tbRow('2091', 'Balanserad vinst eller förlust', 0, accrued),
      ],
      totalDebit: accrued + 60_000,
      totalCredit: accrued + 60_000,
      isBalanced: true,
    })
    const supabase = makeSupabase({ accountingFramework: 'k3', contractRevenueBookings: bookings, ...register })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    return buildArsredovisningReport(supabase, 'co1', 'fp1')
  }

  /** An uppdrag of the register as it stands (contract_revenue_contracts), stated for 2025-12-31, half done by its costs. */
  const contractRow = (id: string, contractValue: number, billed: number) => ({
    id,
    company_id: 'co1',
    name: `Uppdrag ${id}`,
    kind: 'fast_pris',
    figures_as_of: '2025-12-31',
    contract_value: String(contractValue),
    expected_total_cost: '100000.00',
    costs_to_date: '50000.00',
    billed_to_date: String(billed),
    retained_amounts: '0',
    reliable_outcome: true,
    grade_method: 'utgifter',
    stated_grade: null,
    reimbursable_costs: null,
    value_worked: null,
    substantially_complete: false,
  })

  it('prints the gross amounts behind 1620 and 2450 from the register\'s booking of the year', async () => {
    const { data } = await contractRevenueBuild(200_000)
    expect(data.errors ?? []).toEqual([])
    const figures = (title: string) =>
      data.noter
        .find((note) => note.title === title)
        ?.figures?.rows.map((row) => (row.kind === 'amount' ? [row.concept, row.amount] : row.label))
    expect(figures('Upparbetad men ej fakturerad intäkt')).toEqual([
      ['UpparbetadEjFaktureradIntaktUpparbetat', 500_000],
      ['UpparbetadEjFaktureradIntaktFakturerat', 300_000],
      ['UpparbetadEjFaktureradIntakt', 200_000],
    ])
    expect(figures('Fakturerad men ej upparbetad intäkt')).toEqual([
      ['FaktureradEjUpparbetadIntaktFakturerat', 160_000],
      ['FaktureradEjUpparbetadIntaktUpparbetat', 100_000],
      ['FaktureradEjUpparbetadIntakt', 60_000],
    ])
    // Each where the K3 element list puts it: after the notes on the assets, and the other after the
    // slot of Långfristiga skulder. The fixture has no långfristiga skulder, so that note is omitted.
    const titles = data.noter.map((note) => note.title)
    expect(titles).not.toContain('Långfristiga skulder')
    expect(titles.indexOf('Upparbetad men ej fakturerad intäkt')).toBeGreaterThan(titles.indexOf('Anläggningstillgångar'))
    expect(titles.indexOf('Fakturerad men ej upparbetad intäkt')).toBeGreaterThan(titles.indexOf('Upparbetad men ej fakturerad intäkt'))
    expect(data.noter.map((note) => note.number)).toEqual(data.noter.map((_, index) => index + 1))
  })

  it('prints the register\'s figures as they stand when a restatement left each net unchanged, which books nothing', async () => {
    // Uppdrag A worked and invoiced 50 000 kr more than its booking says: still 200 000 kr net.
    const { data } = await contractRevenueBuild(200_000, [CONTRACT_BOOKING], {
      contractRevenueSettings: { method: 'successiv', revenue_account: '3090' },
      contractRows: [contractRow('A', 1_100_000, 350_000), contractRow('B', 200_000, 160_000)],
    })
    expect(data.errors ?? []).toEqual([])
    const amounts = (title: string) =>
      data.noter.find((note) => note.title === title)?.figures?.rows.map((row) => (row.kind === 'amount' ? row.amount : null))
    expect(amounts('Upparbetad men ej fakturerad intäkt')).toEqual([550_000, 350_000, 200_000])
    expect(amounts('Fakturerad men ej upparbetad intäkt')).toEqual([160_000, 100_000, 60_000])
  })

  it('applies the principle on pågående uppdrag (K3 23.29) when the register\'s uppdrag are on 1620 and 2450 only', async () => {
    const report = await contractRevenueBuild(200_000)
    // Nothing on 1470-1479 or 2430-2439: the register's two uppdrag count.
    expect(report.k3!.facts.contractsInProgress).toBe(2)
    const principle = evaluateRequirement(DISCLOSURE_REQUIREMENTS.find((requirement) => requirement.id === 'pr.intakter_uppdrag')!, {
      framework: 'k3',
      size: 'smaller',
      facts: { ...report.k3!.facts, publicCompany: false },
      answers: {},
      firstYear: 'not_first',
    })
    // The principle reads the register's year the notes give: nothing is asked.
    expect(principle).toMatchObject({ applicability: 'applies', status: 'met', from_facts: true })
    expect(principle.content).toMatch(/successiv vinstavräkning/)
    expect((await contractRevenueBuild(200_000, [])).k3!.facts.contractsInProgress).toBe(0)
  })

  it('stops the document when 1620 holds other than the register booked', async () => {
    const { data } = await contractRevenueBuild(225_000)
    expect(data.errors).toEqual([
      expect.stringMatching(/^Upparbetad men ej fakturerad intäkt: balansräkningen tar upp 225000 kr men registret över pågående arbeten anger 200000 kr\./),
    ])
  })

  it('prints no pågående arbeten note for a year the register did not book', async () => {
    const { data } = await contractRevenueBuild(200_000, [])
    expect(data.noter.map((note) => note.title)).not.toContain('Upparbetad men ej fakturerad intäkt')
    expect(data.errors ?? []).toEqual([])
  })

  it('emits an Eventualförpliktelser note', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.noter.find((n) => n.title === 'Eventualförpliktelser')).toBeDefined()
  })

  it('leaves Väsentliga händelser efter balansdagen to the disclosure matrix, never a default "Inga"', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    // ÅRL 5 kap. 22 §: the user answers it (disclosures/k3-mindre.ts); the
    // model prints the answer once the size class is known.
    expect(
      data.noter.find((n) => n.title === 'Väsentliga händelser efter balansdagen'),
    ).toBeUndefined()
  })

  it('derives kvotvärde in the aktiekapital note instead of reading a stored column', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3', aktiekapital: 25_000 })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Aktiekapital')
    expect(note).toBeDefined()
    // 25 000 kr / 500 aktier per the settings mock (ABL 1 kap 6 §).
    expect(note!.body).toContain('Antal aktier: 500.')
    expect(note!.body).toContain('Kvotvärde per aktie: 50 kr.')
  })

  it('warns instead of emitting an aktiekapital note when settings are empty', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.noter.find((n) => n.title === 'Aktiekapital')).toBeUndefined()
    // ÅRL 5 kap. 34 § binds a större företag only: the note is voluntary for a mindre one.
    const warning = data.warnings.find((w) => w.startsWith('Aktiekapitalnoten utelämnas'))
    expect(warning).toContain('För ett mindre företag är noten frivillig')
    expect(warning).toContain('ÅRL 5 kap. 34 §')
  })

  it('treats a partial share-capital pair as missing (warns, no note) for K3', async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      aktiekapital: 25_000,
      antalAktier: null,
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.noter.find((n) => n.title === 'Aktiekapital')).toBeUndefined()
    expect(data.warnings.find((w) => w.startsWith('Aktiekapitalnoten utelämnas'))).toBeDefined()
  })

  it.each(['k2', 'k3'] as const)('%s: hands over the share capital behind the Aktiekapital note, for the iXBRL document to tag', async (framework) => {
    const supabase = makeSupabase({ accountingFramework: framework, aktiekapital: 25_000 })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const build = await buildArsredovisningReport(supabase, 'co1', 'fp1')
    expect(build.shareCapital).toEqual({ aktiekapital: 25_000, antalAktier: 500 })
    const partial = makeSupabase({ accountingFramework: framework, aktiekapital: 25_000, antalAktier: null })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    expect((await buildArsredovisningReport(partial, 'co1', 'fp1')).shareCapital).toBeNull()
  })

  it('puts the notes in K3\'s order, numbered from 1 (ÅRL 5 kap. 3 §, K3 8.2)', async () => {
    mockRegisterNotes.mockResolvedValue({
      texts: {
        securities_pledged: 'Företagsinteckningar 500 000 kr.',
        contingent_liabilities: 'Borgensförbindelser 300 000 kr.',
        parent_company: { name: 'Moderbolaget AB', org_number: '559000-0000', city: 'Sundsvall' },
      },
      sums: { securities_pledged: [], contingent_liabilities: [] },
    })
    // A stated amount due after five years: the long-term debt note prints.
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      aktiekapital: 25_000,
      narrativeFields: { long_term_debt_over_five_years: 100_000 },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const titles = data.noter.map((n) => n.title)
    expect(data.noter.map((n) => n.number)).toEqual(titles.map((_title, index) => index + 1))
    // Every note the builder wrote has its place, and they stand in it.
    expect(titles).toEqual(k3NoteOrder().filter((title) => titles.includes(title)))
    const at = (title: string) => titles.indexOf(title)
    expect(at('Redovisnings- och värderingsprinciper')).toBe(0)
    // Medelantalet anställda is the resultaträkning's (the note Personal), before the notes on the balansräkning.
    expect(at('Medelantal anställda')).toBeLessThan(at('Aktiekapital'))
    expect(at('Aktiekapital')).toBeLessThan(at('Långfristiga skulder'))
    // ÅRL 5 kap. 14 and 15 §§, in the order of the law and of the element list.
    expect(at('Långfristiga skulder')).toBeLessThan(at('Ställda säkerheter'))
    expect(at('Ställda säkerheter')).toBeLessThan(at('Eventualförpliktelser'))
    expect(at('Koncernförhållanden')).toBe(titles.length - 1)
  })

  it('never queries depreciation_schedules when the asset register is empty', async () => {
    // buildRollforwardAssets skips the posted-schedules fetch entirely for
    // an empty register: pinning this keeps the makeSupabase mock (which has
    // no depreciation_schedules branch) honest.
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    await buildArsredovisningData(supabase, 'co1', 'fp1')
    const tables = supabase.from.mock.calls.map((call) => call[0])
    expect(tables).not.toContain('depreciation_schedules')
  })

  it('DROPS the old "K3 noter need manual augmentation" warning text', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    // The warning should no longer say the K3 noter need manual augmentation
    expect(
      data.warnings.find((w) =>
        /finns ännu inte i mallen och behöver kompletteras manuellt/.test(w),
      ),
    ).toBeUndefined()
  })

  // Note 1's principles are built from the company's facts (K3 8.3): the
  // model recorded for own development (18.7), the register's uppdrag for
  // the balansdag (23.29), the year's nedskrivningar (27) and the
  // finansiella instrument the books hold (11).
  describe('the facts note 1 is built from', () => {
    const tbRow = (account_number: string, account_name: string, opening: number, closing: number) => ({
      account_number,
      account_name,
      account_class: Number(account_number[0]),
      opening_debit: opening > 0 ? opening : 0,
      opening_credit: opening < 0 ? -opening : 0,
      period_debit: closing - opening > 0 ? closing - opening : 0,
      period_credit: closing - opening < 0 ? opening - closing : 0,
      closing_debit: closing > 0 ? closing : 0,
      closing_credit: closing < 0 ? -closing : 0,
    })
    const contract = (overrides: Record<string, unknown> = {}) => ({
      id: 'c1',
      company_id: 'co1',
      name: 'Ombyggnad',
      kind: 'fast_pris',
      figures_as_of: '2025-12-31',
      contract_value: '1000000.00',
      expected_total_cost: '800000.00',
      costs_to_date: '400000.00',
      billed_to_date: '300000.00',
      retained_amounts: '0',
      reliable_outcome: true,
      grade_method: 'utgifter',
      stated_grade: null,
      reimbursable_costs: null,
      value_worked: null,
      substantially_complete: false,
      ...overrides,
    })

    it("reads the company's development model, the register for the balansdag, the year's nedskrivningar and offentliga bidrag", async () => {
      mockedTrialBalance.mockResolvedValue({
        rows: [
          tbRow('1118', 'Ackumulerade nedskrivningar på byggnader', -40_000, -40_000),
          tbRow('3985', 'Erhållna statliga bidrag', 0, -40_000),
        ],
        totalDebit: 0,
        totalCredit: 0,
        isBalanced: true,
      })
      const supabase = makeSupabase({
        accountingFramework: 'k3',
        developmentModel: 'expense',
        contractRevenue: {
          settings: { method: 'successiv', revenue_account: '3090' },
          contracts: [contract()],
        },
      })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const build = await buildArsredovisningReport(supabase, 'co1', 'fp1')
      expect(build.k3?.facts).toMatchObject({
        developmentModel: 'kostnadsforingsmodellen',
        impairments: true,
        publicGrants: true,
        contractRevenue: { method: 'successiv', fixedPrice: true, runningAccount: false, completionMethods: ['utgifter'] },
      })
      // An uppdrag stated for another day: the register's figures are not
      // the year's, as the notes on 1620 and 2450 read them, and without a
      // booking the principle is asked.
      const mixed = makeSupabase({
        accountingFramework: 'k3',
        contractRevenue: {
          settings: { method: 'successiv', revenue_account: '3090' },
          contracts: [contract(), contract({ id: 'c2', name: 'Tak', figures_as_of: '2024-12-31', grade_method: 'fysisk' })],
        },
      })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      expect((await buildArsredovisningReport(mixed, 'co1', 'fp1')).k3?.facts.contractRevenue).toBeNull()
    })

    // A closed year: the full trial balance (closingEntry 'include') carries
    // the resultatavslut, which books every result account back to zero
    // against 2099. What the year booked on them is read without it.
    it('reads what the year booked on the result accounts in a closed year, before the resultatavslut', async () => {
      const year = [
        tbRow('3010', 'Försäljning', 0, -300_000),
        tbRow('3985', 'Erhållna statliga bidrag', 0, -40_000),
        tbRow('7411', 'Premier för kollektiva pensionsförsäkringar', 0, 20_000),
        tbRow('8012', 'Utdelning på andelar i dotterföretag', 0, -500_000),
        tbRow('8310', 'Ränteintäkter från omsättningstillgångar', 0, -2_000),
      ]
      // The resultatavslut moves each account the other way by what the year booked on it.
      const closed = year.map((row) => {
        const booked = row.period_debit + row.period_credit
        return { ...row, period_debit: booked, period_credit: booked, closing_debit: 0, closing_credit: 0 }
      })
      mockedTrialBalance.mockImplementation(async (_client, _companyId, _periodId, opts) => ({
        rows: opts?.closingEntry === 'include' ? [...closed, tbRow('2099', 'Årets resultat', 0, -822_000)] : year,
        totalDebit: 0,
        totalCredit: 0,
        isBalanced: true,
      }))
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const build = await buildArsredovisningReport(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
      expect(build.k3?.facts).toMatchObject({
        netRevenue: true,
        publicGrants: true,
        pensions: 'premiums',
        financialIncome: { interest: true, dividends: true },
      })
    })

    it('leaves the model unknown and the register empty when neither holds anything', async () => {
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const build = await buildArsredovisningReport(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
      expect(build.k3?.facts.developmentModel).toBeUndefined()
      expect(build.k3?.facts.contractRevenue).toBeNull()
      expect(build.k3?.facts.impairments).toBe(false)
      expect(build.k3?.facts.publicGrants).toBe(false)
    })

    it('reads none of it for a K2 report', async () => {
      const supabase = makeSupabase({ accountingFramework: 'k2' })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      await buildArsredovisningReport(supabase, 'co1', 'fp1')
      const tables = supabase.from.mock.calls.map(([table]) => table)
      expect(tables).not.toContain('contract_revenue_settings')
      expect(tables).not.toContain('contract_revenue_contracts')
    })

    it('names in note 1 the finansiella instrument the books hold', async () => {
      mockedTrialBalance.mockResolvedValue({
        rows: [tbRow('1510', 'Kundfordringar', 0, 25_000), tbRow('2350', 'Andra långfristiga skulder till kreditinstitut', -100_000, -80_000)],
        totalDebit: 0,
        totalCredit: 0,
        isBalanced: true,
      })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
      const principles = data.noter.find((note) => note.key === 'redovisningsprinciper')
      const instruments = principles?.conceptTexts?.find((part) => part.concept === 'RedovisningsprinciperFinansiellaInstrument')?.text
      expect(instruments).toContain('Kundfordringar värderas till det belopp som beräknas inflyta, med hänsyn till befarade förluster.')
      expect(instruments).toContain('Långfristiga skulder värderas till upplupet anskaffningsvärde.')
      expect(instruments).not.toContain('Kortfristiga placeringar')
      expect(instruments).not.toContain('Långfristiga fordringar')
    })
  })
})

// R2: write-downs are offered to K2 and K3 alike, and ÅRL 5 kap. 8 § p. 5
// asks for årets nedskrivningar in the note. A note that leaves them out
// neither says so nor ties to the balansräkning.
describe('buildArsredovisningData: write-downs in the anläggningar note (ÅRL 5:8 § p. 5)', () => {
  const PERIODS = [{ id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }]
  const adjustment = (id: string, kind: 'impairment' | 'reversal', date: string, amount: number) => ({
    id,
    asset_id: 'mark-1',
    component_id: null,
    kind,
    adjustment_date: date,
    fiscal_period_id: 'fp1',
    amount,
    recoverable_amount: null,
    reason: 'Värdenedgång',
    expense_account: '7720',
    accumulated_account: '1118',
    journal_entry_id: `je-${id}`,
    created_at: '2025-06-30T00:00:00Z',
    journal_entry: { status: 'posted' },
  })
  // Mark for 900 000: 100 000 written down in 2024, 50 000 more in 2025 and
  // 20 000 of it reversed. Utgående nedskrivningar 130 000, redovisat värde 770 000.
  const mark = {
    id: 'mark-1',
    name: 'Tomt',
    category: 'land',
    acquisition_date: '2020-01-01',
    acquisition_cost: 900_000,
    salvage_value: 0,
    useful_life_months: 0,
    depreciation_method: 'linear',
    bas_asset_account: '1130',
    bas_accumulated_account: '1118',
    bas_expense_account: '7820',
    disposed_at: null,
    k3_components: null,
    components: [],
    value_adjustments: [
      adjustment('w1', 'impairment', '2024-12-31', 100_000),
      adjustment('w2', 'impairment', '2025-06-30', 50_000),
      adjustment('r1', 'reversal', '2025-12-31', 20_000),
    ],
  }
  /**
   * A ledger row as the trial balance reports it: the year opens with
   * `opening` (net debit), `debit` and `credit` move it, the closing follows.
   */
  const ledgerRow = (account: string, opening: number, debit = 0, credit = 0) => {
    const closing = opening + debit - credit
    return {
      account_number: account,
      account_name: account,
      account_class: 1,
      opening_debit: Math.max(opening, 0),
      opening_credit: Math.max(-opening, 0),
      period_debit: debit,
      period_credit: credit,
      closing_debit: Math.max(closing, 0),
      closing_credit: Math.max(-closing, 0),
    }
  }
  const plantLedger = (rows: unknown[], assets: unknown[] = [mark], periods: unknown[] = PERIODS) => {
    mockFetchAllRows.mockResolvedValue(periods)
    mockedListAssets.mockResolvedValue(assets as never)
    mockedTrialBalance.mockResolvedValue({ rows, totalDebit: 0, totalCredit: 0, isBalanced: true } as never)
  }
  /**
   * The land on 1130 and its write-downs on 1118, which opened with the
   * 100 000 of 2024 and was credited the 50 000 of 2025; the debit is what
   * leaves `writtenDownOnBooks` (the 20 000 reversal when the books agree).
   */
  function plantMark(writtenDownOnBooks: number) {
    plantLedger([ledgerRow('1130', 900_000), ledgerRow('1118', -100_000, 150_000 - writtenDownOnBooks, 50_000)])
  }
  const landWithoutWriteDowns = { ...mark, value_adjustments: [] }

  for (const framework of ['k2', 'k3'] as const) {
    it(`${framework.toUpperCase()}: shows the year's write-down and reversal and ties to the books`, async () => {
      plantMark(130_000)
      const supabase = makeSupabase({ accountingFramework: framework })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
      // K2 and K3 print the note per balance sheet post with the taxonomy's
      // row names (k2-fixed-asset-note.ts), the tables the iXBRL tags.
      expect(note?.body).toContain('Byggnader och mark')
      expect(note?.body).toMatch(/Ingående nedskrivningar: \u2212100\s000 kr/)
      expect(note?.body).toMatch(/Årets nedskrivningar: \u221250\s000 kr/)
      expect(note?.body).toMatch(/Återförda nedskrivningar: 20\s000 kr/)
      expect(note?.body).toMatch(/Utgående nedskrivningar: \u2212130\s000 kr/)
      expect(note?.body).toMatch(/Redovisat värde: 770\s000 kr/)
      expect(note?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([['ByggnaderMark', 770_000]])
      expect(data.errors).toBeUndefined()
      expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
    })

    it(`${framework.toUpperCase()}: blocks a note that does not tie while the register holds write-downs`, async () => {
      // The reversal never reached 1118: the books say 150 000.
      plantMark(150_000)
      const supabase = makeSupabase({ accountingFramework: framework })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      expect(data.errors).toEqual([expect.stringMatching(/^Anläggningsnotens .*innan årsredovisningen kan låsas/)])
      expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
    })
  }

  // K2: the rows neither the register nor the ledger can tell apart, as the
  // user states them for the year. They print in the note and must leave it
  // tied to the books.
  it('K2: prints the rows the user stated and carries the tables for the iXBRL tags', async () => {
    // An omräkningsdifferens of 200 000 was booked on 1130 in the year.
    plantLedger([ledgerRow('1130', 900_000, 200_000), ledgerRow('1118', -100_000, 20_000, 50_000)])
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      fixedAssetNoteRows: { ByggnaderMark: { 'cost.omrakningsdifferenser': 200_000 } },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.body).toMatch(/Ingående anskaffningsvärden: 900\s000 kr/)
    expect(note?.body).toMatch(/Omräkningsdifferenser: 200\s000 kr/)
    expect(note?.body).toMatch(/Utgående anskaffningsvärden: 1\s100\s000 kr/)
    expect(note?.body).toMatch(/Redovisat värde: 970\s000 kr/)
    expect(note?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([['ByggnaderMark', 970_000]])
    expect(data.errors).toBeUndefined()
    expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
  })

  it('K2: blocks stated rows that leave the note untied to the books', async () => {
    // The same omräkningsdifferens stated, but never booked: 1130 still holds 900 000.
    plantMark(130_000)
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      fixedAssetNoteRows: { ByggnaderMark: { 'cost.omrakningsdifferenser': 200_000 } },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.errors).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: redovisat värde \(970\s000 kr\) .*\(770\s000 kr\)\. Noten har rader som angetts för året eller tidigare år.*innan årsredovisningen kan låsas/),
    ])
    expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
  })

  // K3 only: an uppskrivning, which the register does not hold (ÅRL 4 kap. 6 §).
  const written = (accountingFramework: 'k2' | 'k3', rows: Record<string, number>, earlier?: Record<string, number>) =>
    buildArsredovisningData(
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      makeSupabase({
        accountingFramework,
        fixedAssetNoteRows: { ByggnaderMark: rows },
        ...(earlier ? { fixedAssetNoteRowsByPeriod: { fp0: { ByggnaderMark: earlier } } } : {}),
      }),
      'co1',
      'fp1',
    )

  it('K3: prints an uppskrivning booked on the post\'s account, tied to the balance sheet', async () => {
    plantLedger([ledgerRow('1130', 900_000, 300_000)], [landWithoutWriteDowns])
    const data = await written('k3', { 'revaluation.arets': 300_000 })
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.body).toMatch(/Utgående anskaffningsvärden: 900\s000 kr/)
    expect(note?.body).toMatch(/Årets uppskrivningar: 300\s000 kr/)
    expect(note?.body).toMatch(/Utgående uppskrivningar: 300\s000 kr/)
    expect(note?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([['ByggnaderMark', 1_200_000]])
    expect((data.errors ?? []).filter((e) => e.startsWith('Anläggningsnot'))).toEqual([])
  })

  it('K3: opens the year with the uppskrivning an earlier year stated', async () => {
    plantLedger([ledgerRow('1130', 1_200_000)], [landWithoutWriteDowns], [
      { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
      { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    ])
    const data = await written('k3', {}, { 'revaluation.arets': 300_000 })
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.body).toMatch(/Ingående uppskrivningar: 300\s000 kr/)
    expect((data.errors ?? []).filter((e) => e.startsWith('Anläggningsnot'))).toEqual([])
  })

  it('K3: blocks an uppskrivning that was never booked, also when an avskrivning on it cancels the amount', async () => {
    plantLedger([ledgerRow('1130', 900_000)], [landWithoutWriteDowns])
    const unbooked = await written('k3', { 'revaluation.arets': 300_000 })
    expect(unbooked.errors).toEqual([expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: redovisat värde .*\(uppskrivningar, /)])
    const cancelling = await written('k3', { 'revaluation.arets': 50_000, 'revaluation.avskrivningar': 50_000 })
    expect(cancelling.errors).toEqual([expect.stringMatching(/de angivna raderna ökar uppskrivningarna med 50\s000 kr/)])
  })

  it('K3: blocks omräkningsdifferenser that were never booked, also in a year with an avskrivning on uppskrivet belopp', async () => {
    plantLedger([ledgerRow('1130', 1_200_000), { ...ledgerRow('1119', 0, 0, 20_000), account_name: 'Ackumulerade avskrivningar på byggnader' }], [landWithoutWriteDowns], [
      { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
      { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    ])
    const earlier = { 'revaluation.arets': 300_000 }
    const booked = await written('k3', { 'revaluation.avskrivningar': 20_000 }, earlier)
    expect((booked.errors ?? []).filter((e) => e.startsWith('Anläggningsnot'))).toEqual([])
    const invented = { 'cost.omrakningsdifferenser': 50_000, 'depreciation.omrakningsdifferenser': -50_000 }
    const data = await written('k3', { 'revaluation.avskrivningar': 20_000, ...invented }, earlier)
    expect(data.errors).toEqual([
      expect.stringMatching(/omräkningsdifferensen i anskaffningsvärdena är angiven till/),
      expect.stringMatching(/omräkningsdifferensen i avskrivningarna är angiven till/),
    ])
  })

  it('K3: says when an uppskrivning is stated net of the avskrivning on it', async () => {
    plantLedger([ledgerRow('1130', 900_000, 300_000), { ...ledgerRow('1119', 0, 0, 30_000), account_name: 'Ackumulerade avskrivningar på byggnader' }], [landWithoutWriteDowns])
    const notices = (data: Awaited<ReturnType<typeof written>>) => data.warnings.filter((w) => w.startsWith('Uppskrivningar, '))
    expect(notices(await written('k3', { 'revaluation.arets': 270_000 }))).toEqual([
      expect.stringMatching(/ökat med 300\s000 kr .* ökar uppskrivningarna med 270\s000 kr/),
    ])
    expect(notices(await written('k3', { 'revaluation.arets': 300_000, 'revaluation.avskrivningar': 30_000 }))).toEqual([])
  })

  it('K3: asks what the uppskrivning of the year was used for, and only that year', async () => {
    plantLedger([ledgerRow('1130', 900_000, 300_000)], [landWithoutWriteDowns])
    const factsOf = async (rows: Record<string, number>) => {
      const supabase = makeSupabase({ accountingFramework: 'k3', fixedAssetNoteRows: { ByggnaderMark: rows } })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      return (await buildArsredovisningReport(supabase, 'co1', 'fp1')).k3?.facts
    }
    expect((await factsOf({ 'revaluation.arets': 300_000 }))?.revaluedInYear).toBe(true)
    plantLedger([ledgerRow('1130', 900_000)], [landWithoutWriteDowns])
    const without = await factsOf({})
    expect(without).toBeDefined()
    expect(without?.revaluedInYear).toBeUndefined()
  })

  it('K2: never prints uppskrivningar stored while the year was reported under K3', async () => {
    plantLedger([ledgerRow('1130', 900_000)], [landWithoutWriteDowns])
    const data = await written('k2', { 'revaluation.arets': 300_000 })
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.body).not.toContain('ppskrivningar')
    expect(note?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([['ByggnaderMark', 900_000]])
    expect(data.errors).toBeUndefined()
  })

  // K2 over two years: what an earlier year stated is still on the post's
  // accounts, so the next year opens with it.
  const TWO_YEARS = [
    { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
    { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
  ]
  const STATED_IN_2024 = { fp0: { ByggnaderMark: { 'cost.omrakningsdifferenser': 200_000 } } }

  it('K2: opens the year with what an earlier year stated, without anyone restating it', async () => {
    // 1130 opened 2025 with the 200 000 that 2024 booked and stated.
    plantLedger([ledgerRow('1130', 1_100_000), ledgerRow('1118', -100_000, 20_000, 50_000)], [mark], TWO_YEARS)
    const supabase = makeSupabase({ accountingFramework: 'k2', fixedAssetNoteRowsByPeriod: STATED_IN_2024 })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.body).toMatch(/Ingående anskaffningsvärden: 1\s100\s000 kr/)
    expect(note?.body).not.toMatch(/Omräkningsdifferenser/)
    expect(note?.body).toMatch(/Utgående anskaffningsvärden: 1\s100\s000 kr/)
    expect(note?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([['ByggnaderMark', 970_000]])
    expect(data.errors).toBeUndefined()
    expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
  })

  // Pinned whole, as the base commit builds it: the K2 note of a year that
  // opens with a row an earlier year stated (the sim company states none).
  it('K2: the note of a year opening with an earlier year\'s stated row, pinned whole', async () => {
    plantLedger([ledgerRow('1130', 1_100_000), ledgerRow('1118', -100_000, 20_000, 50_000)], [mark], TWO_YEARS)
    const supabase = makeSupabase({ accountingFramework: 'k2', fixedAssetNoteRowsByPeriod: STATED_IN_2024 })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect({ note, errors: data.errors, warnings: data.warnings.filter((w) => w.startsWith('Anläggningsnot')) }).toMatchInlineSnapshot(`
      {
        "errors": undefined,
        "note": {
          "body": "Byggnader och mark
        Ingående anskaffningsvärden: 1 100 000 kr
        Utgående anskaffningsvärden: 1 100 000 kr
        Ingående nedskrivningar: −100 000 kr
        Återförda nedskrivningar: 20 000 kr
        Årets nedskrivningar: −50 000 kr
        Utgående nedskrivningar: −130 000 kr
        Redovisat värde: 970 000 kr",
          "fixedAssets": [
            {
              "blocks": [
                {
                  "contra": false,
                  "key": "cost",
                  "rows": [
                    {
                      "amount": 1100000,
                      "effect": 1,
                      "key": "cost.opening",
                      "kind": "opening",
                      "label": "Ingående anskaffningsvärden",
                    },
                    {
                      "amount": 1100000,
                      "effect": 1,
                      "key": "cost.closing",
                      "kind": "closing",
                      "label": "Utgående anskaffningsvärden",
                    },
                  ],
                },
                {
                  "contra": true,
                  "key": "impairment",
                  "rows": [
                    {
                      "amount": 100000,
                      "effect": 1,
                      "key": "impairment.opening",
                      "kind": "opening",
                      "label": "Ingående nedskrivningar",
                    },
                    {
                      "amount": 20000,
                      "effect": -1,
                      "key": "impairment.aterforda",
                      "kind": "movement",
                      "label": "Återförda nedskrivningar",
                    },
                    {
                      "amount": 50000,
                      "effect": 1,
                      "key": "impairment.arets",
                      "kind": "movement",
                      "label": "Årets nedskrivningar",
                    },
                    {
                      "amount": 130000,
                      "effect": 1,
                      "key": "impairment.closing",
                      "kind": "closing",
                      "label": "Utgående nedskrivningar",
                    },
                  ],
                },
              ],
              "carrying": 970000,
              "label": "Byggnader och mark",
              "post": "ByggnaderMark",
            },
          ],
          "number": 4,
          "title": "Anläggningstillgångar",
        },
        "warnings": [],
      }
    `)
  })

  it('K2: reads only the years before this one for the opening balances', async () => {
    // The year's own rows are among the rows read; they must not open the year too.
    plantLedger([ledgerRow('1130', 900_000, 200_000), ledgerRow('1118', -100_000, 20_000, 50_000)], [mark], TWO_YEARS)
    const rows = { ByggnaderMark: { 'cost.omrakningsdifferenser': 200_000 } }
    const supabase = makeSupabase({ accountingFramework: 'k2', fixedAssetNoteRows: rows, fixedAssetNoteRowsByPeriod: { fp1: rows } })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.body).toMatch(/Ingående anskaffningsvärden: 900\s000 kr/)
    expect(note?.body).toMatch(/Omräkningsdifferenser: 200\s000 kr/)
    expect(note?.fixedAssets?.[0].carrying).toBe(970_000)
    expect(data.errors).toBeUndefined()
  })

  it('K2: blocks a later year whose books do not hold what an earlier year stated', async () => {
    // 2024 stated 200 000 that 1130 never held: 2025 cannot open with it.
    plantMark(130_000)
    mockFetchAllRows.mockResolvedValue(TWO_YEARS)
    const supabase = makeSupabase({ accountingFramework: 'k2', fixedAssetNoteRowsByPeriod: STATED_IN_2024 })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.errors).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: redovisat värde \(970\s000 kr\) .*\(770\s000 kr\)\. Noten har rader som angetts för året eller tidigare år/),
    ])
  })

  // K2: the opening balance of a post is tied to the books too.
  it('K2: reports an opening balance the books did not hold, when the note closes right', async () => {
    // The land was bought and booked in 2025 but is registered as acquired
    // in 2020: the note opens with 900 000 and shows no inköp.
    plantLedger([ledgerRow('1130', 0, 900_000)], [landWithoutWriteDowns])
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    expect(data.errors).toBeUndefined()
    expect(data.warnings.filter((w) => w.startsWith('Anläggningsnoten'))).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: ingående redovisat värde \(900\s000 kr\) stämmer inte med postens bokförda värde vid årets ingång \(0 kr\)\..*anskaffningsdatum/),
    ])
  })

  it('K2: blocks an opening balance the books did not hold on a post with stated rows', async () => {
    plantLedger([ledgerRow('1130', 0, 910_000)], [landWithoutWriteDowns])
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      fixedAssetNoteRows: { ByggnaderMark: { 'cost.omrakningsdifferenser': 10_000 } },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.errors).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: ingående redovisat värde \(900\s000 kr\) .*\(0 kr\)\. Noten har rader som angetts för året eller tidigare år.*innan årsredovisningen kan låsas/),
    ])
  })

  it('K2: blocks an omräkningsdifferens in each block that cancel in the post\'s value and are not booked', async () => {
    // Land of 900 000. 20 000 more anskaffningsvärde and 20 000 more
    // avskrivningar leave the post's value where it was.
    const stated = { ByggnaderMark: { 'cost.omrakningsdifferenser': 20_000, 'depreciation.omrakningsdifferenser': -20_000 } }
    const buildWith = async (ledger: unknown[]) => {
      plantLedger(ledger, [landWithoutWriteDowns])
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      return buildArsredovisningData(makeSupabase({ accountingFramework: 'k2', fixedAssetNoteRows: stated }), 'co1', 'fp1')
    }
    // Nothing moved on the post's accounts: its value ties, the rows are in no account.
    const unbooked = await buildWith([ledgerRow('1130', 900_000)])
    expect(unbooked.errors).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: omräkningsdifferensen i anskaffningsvärdena är angiven till 20\s000 kr, men postens anskaffningskonton har under året ändrats med 0 kr/),
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: omräkningsdifferensen i avskrivningarna är angiven till \u221220\s000 kr/),
    ])
    // Booked on the anskaffningskonto and on an account of accumulated avskrivningar, the same rows stand.
    const booked = await buildWith([
      ledgerRow('1130', 900_000, 20_000),
      { ...ledgerRow('1119', 0, 0, 20_000), account_name: 'Ackumulerade avskrivningar på byggnader' },
    ])
    expect(booked.errors).toBeUndefined()
    expect(booked.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
    const body = booked.noter.find((n) => n.title === 'Anläggningstillgångar')?.body ?? ''
    expect(body).toMatch(/Utgående anskaffningsvärden: 920\s000 kr/)
    expect(body).toMatch(/Utgående avskrivningar: \u221220\s000 kr/)
    expect(body).toMatch(/Redovisat värde: 900\s000 kr/)
  })

  it('K2: ties each post with stated rows to its own post, not only the note to the books', async () => {
    // An omräkningsdifferens stated on two posts with opposite signs and
    // never booked: the note's total still ties, each post is 70 000 off.
    plantMark(130_000)
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      fixedAssetNoteRows: {
        ByggnaderMark: { 'cost.omrakningsdifferenser': 70_000 },
        MaskinerAndraTekniskaAnlaggningar: { 'cost.omrakningsdifferenser': -70_000 },
      },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.errors).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: redovisat värde \(840\s000 kr\) .*\(770\s000 kr\)/),
      expect.stringMatching(/^Anläggningsnoten för Maskiner och andra tekniska anläggningar: redovisat värde \(-70\s000 kr\) .*\(0 kr\)/),
    ])
  })

  it('K2: names a post the register alone fills only when the note as a whole ties', async () => {
    // 100 000 of the land is booked on a machine account: the note ties in
    // total, and each post is 100 000 off.
    plantLedger([ledgerRow('1130', 800_000), ledgerRow('1210', 100_000)], [landWithoutWriteDowns])
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    expect(data.errors).toBeUndefined()
    expect(data.warnings.filter((w) => w.startsWith('Anläggningsnoten'))).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: redovisat värde \(900\s000 kr\) .*\(800\s000 kr\)\. Kontrollera att tillgångarna/),
    ])
  })

  it('K2: reports the note as a whole, not each post, when it does not tie', async () => {
    plantLedger([ledgerRow('1130', 800_000)], [landWithoutWriteDowns])
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    expect(data.warnings.filter((w) => w.startsWith('Anläggningsnoten'))).toEqual([expect.stringMatching(/^Anläggningsnotens utgående redovisade värde/)])
  })

  it('K2: prints the balance sheet post as the redovisat värde of a note that ties to it', async () => {
    // The books hold 60 öre more than the register: within the krona the
    // tie allows, and the balance sheet rounds the post to 900 001.
    plantLedger([ledgerRow('1130', 900_000.6)], [landWithoutWriteDowns])
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.fixedAssets?.[0].carrying).toBe(900_001)
    expect(note?.body).toMatch(/Redovisat värde: 900\s001 kr/)
    expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
  })

  it('K2: reports an opening balance the books did not hold beside a note that is off as a whole', async () => {
    // The land is registered too early (the opening is 900 000 too high) and
    // the machine's account holds 10 000 less than the register: two causes.
    const machine = {
      ...landWithoutWriteDowns,
      id: 'machine-1',
      name: 'Svarv',
      category: 'machinery',
      acquisition_cost: 400_000,
      useful_life_months: 120,
      bas_asset_account: '1210',
      bas_accumulated_account: '1219',
      bas_expense_account: '7831',
    }
    plantLedger([ledgerRow('1130', 0, 900_000), ledgerRow('1210', 390_000)], [landWithoutWriteDowns, machine])
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    expect(data.errors).toBeUndefined()
    expect(data.warnings.filter((w) => w.startsWith('Anläggningsnoten'))).toEqual([
      expect.stringMatching(/^Anläggningsnotens utgående redovisade värde/),
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: ingående redovisat värde \(900\s000 kr\)/),
    ])
  })

  it('K2: prints the balance sheet figure when the note ties to the accounts, whatever the rounding of the post', async () => {
    // 900 000,61 in the register and 900 001,60 on the account are within
    // the krona; the balance sheet prints 900 002.
    plantLedger([ledgerRow('1130', 900_001.6)], [{ ...landWithoutWriteDowns, acquisition_cost: 900_000.61 }])
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.fixedAssets?.[0].carrying).toBe(900_002)
    expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
  })

  it('fails the build when the year\'s narrative cannot be read: its stated rows would be missing from a note that still ties', async () => {
    plantMark(130_000)
    const supabase = makeSupabase({ accountingFramework: 'k2', narrativeError: 'connection reset' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    await expect(buildArsredovisningData(supabase, 'co1', 'fp1')).rejects.toMatchObject({ message: 'connection reset' })
  })

  it('K2: the Avskrivningar note carries its rows per balance sheet post, for the tagged table', async () => {
    const machine = {
      ...landWithoutWriteDowns,
      id: 'machine-1',
      name: 'Svarv',
      category: 'machinery',
      acquisition_cost: 400_000,
      useful_life_months: 120,
      bas_asset_account: '1210',
      bas_accumulated_account: '1219',
      bas_expense_account: '7831',
    }
    plantLedger([ledgerRow('1130', 900_000), ledgerRow('1210', 400_000)], [landWithoutWriteDowns, machine])
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Avskrivningar')
    expect(note?.body.split('\n')).toEqual([
      'Avskrivningar görs linjärt över bedömd nyttjandeperiod:',
      '• Maskiner: 10 år',
      'Mark skrivs inte av.',
    ])
    expect(note?.depreciationPrinciples).toEqual([
      { label: 'Maskiner', period: '10 år', post: 'MaskinerAndraTekniskaAnlaggningar' },
    ])
  })

  it('K2: the Avskrivningar note reads the register as it stood on the balance sheet date', async () => {
    const depreciable = (overrides: Record<string, unknown>) => ({
      ...landWithoutWriteDowns,
      category: 'equipment',
      acquisition_cost: 60_000,
      useful_life_months: 60,
      bas_asset_account: '1220',
      bas_accumulated_account: '1229',
      bas_expense_account: '7832',
      ...overrides,
    })
    plantLedger(
      [ledgerRow('1130', 900_000), ledgerRow('1220', 60_000)],
      [
        landWithoutWriteDowns,
        // Sold after the year: it was on the books at the balance sheet date.
        depreciable({ id: 'sold-later', name: 'Dator', disposed_at: '2026-01-15' }),
        // Bought after the year: not in this year's report.
        depreciable({ id: 'bought-later', name: 'Svarv', category: 'machinery', useful_life_months: 120, bas_asset_account: '1210', bas_accumulated_account: '1219', acquisition_date: '2026-02-01' }),
        // Sold during the year: no row, as before.
        depreciable({ id: 'sold-in-year', name: 'Bil', category: 'vehicle', useful_life_months: 96, bas_asset_account: '1240', bas_accumulated_account: '1249', disposed_at: '2025-11-30' }),
      ],
    )
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Avskrivningar')
    expect(note?.depreciationPrinciples).toEqual([
      { label: 'Inventarier', period: '5 år', post: 'InventarierVerktygInstallationer' },
    ])
    expect(note?.body).not.toContain('Maskiner')
  })

  it('K3: the Avskrivningar note gives the grund of an asset sold during the year, whose avskrivningar are the year\'s', async () => {
    // The car was the only asset of its category: sold in November, it was
    // depreciated for eleven months of the year (ÅRL 5 kap. 8 § andra stycket).
    const depreciable = (overrides: Record<string, unknown>) => ({
      ...landWithoutWriteDowns,
      category: 'equipment',
      acquisition_cost: 60_000,
      useful_life_months: 60,
      bas_asset_account: '1220',
      bas_accumulated_account: '1229',
      bas_expense_account: '7832',
      ...overrides,
    })
    plantLedger(
      [ledgerRow('1130', 900_000), ledgerRow('1220', 60_000)],
      [
        landWithoutWriteDowns,
        depreciable({ id: 'equipment-1', name: 'Dator' }),
        depreciable({ id: 'sold-in-year', name: 'Bil', category: 'vehicle', useful_life_months: 96, bas_asset_account: '1240', bas_accumulated_account: '1249', disposed_at: '2025-11-30' }),
        depreciable({ id: 'sold-before', name: 'Svarv', category: 'machinery', useful_life_months: 120, bas_asset_account: '1210', bas_accumulated_account: '1219', disposed_at: '2024-06-30' }),
      ],
    )
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Avskrivningar')
    expect(note?.depreciationPrinciples).toEqual([
      { label: 'Inventarier', period: '5 år', post: 'InventarierVerktygInstallationer' },
      { label: 'Fordon', period: '8 år', post: 'InventarierVerktygInstallationer' },
    ])
    expect(note?.body).not.toContain('Maskiner')
  })

  it('K3: note 1 explains komponentavskrivning when the Avskrivningar note gives components, an asset sold during the year included, and a life of months prints in months', async () => {
    const component = (id: string, name: string, months: number, sortOrder: number) => ({
      id,
      asset_id: 'building-1',
      name,
      cost: 500_000,
      useful_life_months: months,
      salvage_value: 0,
      acquisition_date: '2020-01-01',
      depreciation_start_date: null,
      opening_accumulated_depreciation: 0,
      opening_depreciation_date: null,
      replaces_component_id: null,
      derecognised_at: null,
      derecognition_journal_entry_id: null,
      derecognition_depreciation: 0,
      sort_order: sortOrder,
      created_at: '2020-01-01T00:00:00Z',
    })
    const building = (disposedAt: string) => ({
      ...landWithoutWriteDowns,
      id: 'building-1',
      name: 'Lager',
      category: 'building',
      acquisition_cost: 1_000_000,
      useful_life_months: 600,
      bas_asset_account: '1110',
      bas_accumulated_account: '1119',
      bas_expense_account: '7820',
      disposed_at: disposedAt,
      components: [component('c1', 'Stomme', 600, 0), component('c2', 'Ställning', 3, 1)],
    })
    const build = async (disposedAt: string) => {
      plantLedger([ledgerRow('1130', 900_000)], [landWithoutWriteDowns, building(disposedAt)])
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      return buildArsredovisningData(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
    }
    const soldInYear = await build('2025-11-30')
    expect(soldInYear.noter[0].body).toContain('Komponentavskrivning:')
    expect(soldInYear.noter.find((n) => n.title === 'Avskrivningar')?.depreciationPrinciples).toEqual([
      { label: 'Byggnader', period: '3 månader-50 år', post: 'ByggnaderMark' },
    ])
    const soldBefore = await build('2024-06-30')
    expect(soldBefore.noter[0].body).not.toContain('Komponentavskrivning:')
    expect(soldBefore.noter.find((n) => n.title === 'Avskrivningar')?.depreciationPrinciples).toBeUndefined()
  })

  it('K2: a company with mark only has the sentence and no rows', async () => {
    plantLedger([ledgerRow('1130', 900_000)], [landWithoutWriteDowns])
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Avskrivningar')
    expect(note?.body).toBe('Mark skrivs inte av.')
    expect(note && 'depreciationPrinciples' in note).toBe(false)
  })

  it('K3: prints the rows the user stated, on its post, tied to the books as under K2', async () => {
    // An omräkningsdifferens of 200 000 was booked on 1130 in the year.
    plantLedger([ledgerRow('1130', 900_000, 200_000), ledgerRow('1118', -100_000, 20_000, 50_000)])
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      fixedAssetNoteRows: { ByggnaderMark: { 'cost.omrakningsdifferenser': 200_000 } },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect(note?.body).toMatch(/Omräkningsdifferenser: 200\s000 kr/)
    expect(note?.body).toMatch(/Redovisat värde: 970\s000 kr/)
    expect(note?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([['ByggnaderMark', 970_000]])
    expect(data.errors).toBeUndefined()
    expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
  })

  it('K3: blocks a stated row the books do not hold', async () => {
    plantMark(130_000)
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      fixedAssetNoteRows: { ByggnaderMark: { 'cost.omrakningsdifferenser': 200_000 } },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.errors).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: redovisat värde \(970\s000 kr\) .*\(770\s000 kr\)\. Noten har rader som angetts/),
    ])
  })

  describe('K3: balanserade utgifter för utvecklingsarbeten (1010-1019), a post of its own', () => {
    // Developed in the year: 300 000 over five years, a whole year's 60 000.
    // A licence from 2020: 100 000 over ten years, 50 000 depreciated before.
    const development = {
      ...landWithoutWriteDowns,
      id: 'dev-1',
      name: 'Plattform',
      category: 'immaterial',
      acquisition_date: '2025-01-01',
      acquisition_cost: 300_000,
      useful_life_months: 60,
      bas_asset_account: '1012',
      bas_accumulated_account: '1019',
      bas_expense_account: '7810',
    }
    const licence = {
      ...development,
      id: 'lic-1',
      name: 'Licens',
      acquisition_date: '2020-01-01',
      acquisition_cost: 100_000,
      useful_life_months: 120,
      bas_asset_account: '1020',
      bas_accumulated_account: '1029',
    }
    const plantIntangibles = () =>
      plantLedger(
        [
          ledgerRow('1012', 0, 300_000),
          ledgerRow('1019', 0, 0, 60_000),
          ledgerRow('1020', 100_000),
          ledgerRow('1029', -50_000, 0, 10_000),
          ledgerRow('1130', 900_000),
        ],
        [landWithoutWriteDowns, development, licence],
      )

    it('gets a table of its own, first in K3\'s order, with "Aktiverade utgifter" and the K3 balance sheet\'s figure', async () => {
      plantIntangibles()
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
      expect(note?.fixedAssets?.map((table) => [table.post, table.label, table.carrying])).toEqual([
        ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 'Balanserade utgifter för utvecklingsarbeten och liknande arbeten', 240_000],
        ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 'Koncessioner, patent, licenser, varumärken samt liknande rättigheter', 40_000],
        ['ByggnaderMark', 'Byggnader och mark', 900_000],
      ])
      expect(note?.body).toMatch(/^Balanserade utgifter för utvecklingsarbeten och liknande arbeten\n {2}Ingående anskaffningsvärden: 0 kr\n {2}Aktiverade utgifter: 300\s000 kr\n/)
      expect(note?.body).not.toContain('Inköp')
      expect(data.errors).toBeUndefined()
      expect(data.warnings.filter((w) => w.startsWith('Anläggningsnot'))).toEqual([])
      // The roll-forward per register category and the component note are gone.
      expect(data.noter.map((n) => n.title)).not.toContain('Materiella anläggningstillgångar')
    })

    it('has its own row in the Avskrivningar note, intangibles included, for its tuple', async () => {
      plantIntangibles()
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Avskrivningar')
      expect(note?.depreciationPrinciples).toEqual([
        {
          label: 'Immateriella anläggningstillgångar (Balanserade utgifter för utvecklingsarbeten och liknande arbeten)',
          period: '5 år',
          post: 'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten',
        },
        {
          label: 'Immateriella anläggningstillgångar (Koncessioner, patent, licenser, varumärken samt liknande rättigheter)',
          period: '10 år',
          post: 'KoncessionerPatentLicenserVarumarkenLiknandeRattigheter',
        },
      ])
      expect(note?.body.split('\n').at(-1)).toBe('Mark skrivs inte av.')
    })

    // K2's koncessioner holds 1010-1019 (BFNAR 2016:10 punkt 4.7): a row a K2
    // year stated on it is read by its accounts in a K3 year.
    describe('what a K2 year stated on koncessioner, in a K3 year', () => {
      const YEARS = [
        { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
        { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
      ]
      // A program bought 2023-01-01 for 100 000 over ten years on 1012. In
      // 2024, a K2 year, an omräkningsdifferens of 5 000 raised it on the
      // books, stated on koncessioner, the K2 post of 1010-1019.
      const program = {
        ...development,
        id: 'prog-1',
        name: 'Program',
        acquisition_date: '2023-01-01',
        acquisition_cost: 100_000,
        useful_life_months: 120,
      }
      const programBooks = [ledgerRow('1012', 105_000), ledgerRow('1019', -20_000, 0, 10_000)]
      const licenceBooks = [ledgerRow('1020', 100_000), ledgerRow('1029', -50_000, 0, 10_000)]
      const STATED_IN_K2_YEAR = { KoncessionerPatentLicenserVarumarkenLiknandeRattigheter: { 'cost.omrakningsdifferenser': 5_000 } }
      const noteOf = (data: Awaited<ReturnType<typeof buildArsredovisningData>>) =>
        data.noter.find((n) => n.title === 'Anläggningstillgångar')
      const fixedAssetErrors = (data: Awaited<ReturnType<typeof buildArsredovisningData>>) =>
        (data.errors ?? []).filter((e) => e.startsWith('Anläggningsnot'))
      const fixedAssetWarnings = (data: Awaited<ReturnType<typeof buildArsredovisningData>>) =>
        data.warnings.filter((w) => w.startsWith('Anläggningsnot'))

      it('lands on balanserade utgifter when the register\'s assets on koncessioner\'s accounts were all on 1010-1019 that year', async () => {
        plantLedger(programBooks, [program], YEARS)
        const supabase = makeSupabase({
          accountingFramework: 'k3',
          frameworkByPeriod: { fp0: 'k2', fp1: 'k3' },
          fixedAssetNoteRowsByPeriod: { fp0: STATED_IN_K2_YEAR },
        })
        // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
        const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
        expect(noteOf(data)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 75_000],
        ])
        expect(noteOf(data)?.body).toMatch(/Ingående anskaffningsvärden: 105\s000 kr/)
        expect(fixedAssetErrors(data)).toEqual([])
        expect(fixedAssetWarnings(data)).toEqual([])
      })

      it('K2: the same year under K2 keeps the row on koncessioner, as before', async () => {
        plantLedger(programBooks, [program], YEARS)
        const supabase = makeSupabase({ accountingFramework: 'k2', fixedAssetNoteRowsByPeriod: { fp0: STATED_IN_K2_YEAR } })
        // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
        const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
        expect(noteOf(data)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 75_000],
        ])
        expect(data.errors).toBeUndefined()
      })

      it('when the register cannot tell, says so, and the split rows place it', async () => {
        // A licence on 1020 too: the register held assets on both K3 posts.
        plantLedger([...programBooks, ...licenceBooks], [program, licence], YEARS)
        const build = (rows?: Record<string, Record<string, number>>) =>
          buildArsredovisningData(
            // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
            makeSupabase({
              accountingFramework: 'k3',
              frameworkByPeriod: { fp0: 'k2', fp1: 'k3' },
              fixedAssetNoteRowsByPeriod: { fp0: STATED_IN_K2_YEAR },
              ...(rows ? { fixedAssetNoteRows: rows } : {}),
            }),
            'co1',
            'fp1',
          )
        const unplaced = await build()
        expect(fixedAssetWarnings(unplaced)).toEqual([
          expect.stringMatching(/^Anläggningsnoten: de år som redovisades enligt K2 angavs omräkningsdifferenser på posten Koncessioner.*, sammanlagt anskaffningsvärden 5\s000 kr\..*För anskaffningsvärden 5\s000 kr visar anläggningsregistret inte.*k2\.cost\.omrakningsdifferenser/),
        ])
        expect(fixedAssetWarnings(unplaced)[0]).not.toContain('Efter anläggningsregistret visas')
        // On koncessioner it does not tie: the document stays blocked until it is placed.
        expect(fixedAssetErrors(unplaced)).toEqual([
          expect.stringMatching(/^Anläggningsnoten för Koncessioner, patent, licenser, varumärken samt liknande rättigheter: redovisat värde \(45\s000 kr\)/),
        ])

        const placed = await build({ BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'k2.cost.omrakningsdifferenser': 5_000 } })
        expect(noteOf(placed)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 75_000],
          ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 40_000],
        ])
        expect(fixedAssetErrors(placed)).toEqual([])
        expect(fixedAssetWarnings(placed)).toEqual([])
      })

      it('replaces the register\'s placement for every K2 year by the split rows, so the warning gives all K2 years\' amounts and following it ties', async () => {
        // 2023 (K2) held only the program and stated 3 000 on koncessioner,
        // which the register places on balanserade utgifter. 2024 (K2) held
        // a licence on 1020 too and stated 5 000, 2 000 of it on 1012: the
        // register cannot tell. The books hold 1012 at 105 000 and 1020 at
        // 103 000.
        const years = [
          { id: 'fpa', name: '2023', period_start: '2023-01-01', period_end: '2023-12-31' },
          { id: 'fpb', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
          { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
        ]
        const licenceOf2024 = { ...licence, id: 'lic-2', acquisition_date: '2024-01-01' }
        plantLedger(
          [...programBooks, ledgerRow('1020', 103_000), ledgerRow('1029', -10_000, 0, 10_000)],
          [program, licenceOf2024],
          years,
        )
        const build = (rows?: Record<string, Record<string, number>>) =>
          buildArsredovisningData(
            // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
            makeSupabase({
              accountingFramework: 'k3',
              frameworkByPeriod: { fpa: 'k2', fpb: 'k2', fp1: 'k3' },
              fixedAssetNoteRowsByPeriod: {
                fpa: { KoncessionerPatentLicenserVarumarkenLiknandeRattigheter: { 'cost.omrakningsdifferenser': 3_000 } },
                fpb: { KoncessionerPatentLicenserVarumarkenLiknandeRattigheter: { 'cost.omrakningsdifferenser': 5_000 } },
              },
              ...(rows ? { fixedAssetNoteRows: rows } : {}),
            }),
            'co1',
            'fp1',
          )
        const split = (cost: number) => ({ BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'k2.cost.omrakningsdifferenser': cost } })

        const unplaced = await build()
        const [warning] = fixedAssetWarnings(unplaced)
        expect(warning).toMatch(/sammanlagt anskaffningsvärden 8\s000 kr\./)
        expect(warning).toMatch(/Efter anläggningsregistret visas anskaffningsvärden 3\s000 kr på posten Balanserade utgifter för utvecklingsarbeten och liknande arbeten\./)
        expect(warning).toMatch(/För anskaffningsvärden 5\s000 kr visar anläggningsregistret inte/)
        expect(warning).toContain('med raden k2.cost.omrakningsdifferenser, där ett positivt belopp betyder detsamma som på K2-årens rader.')
        expect(warning).toContain('Raden ersätter placeringen efter anläggningsregistret för alla K2-år')
        expect(fixedAssetErrors(unplaced)).not.toEqual([])

        // Only the 2 000 of 2024 on balanserade utgifter: the 3 000 of 2023
        // is no longer placed by the register, and neither post ties.
        const yearOnly = await build(split(2_000))
        expect(noteOf(yearOnly)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 72_000],
          ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 86_000],
        ])
        expect(fixedAssetErrors(yearOnly)).toHaveLength(2)

        // As the warning says: the 1010-1019 part of all K2 years, 3 000 and 2 000.
        const followed = await build(split(5_000))
        expect(noteOf(followed)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 75_000],
          ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 83_000],
        ])
        expect(fixedAssetErrors(followed)).toEqual([])
        expect(fixedAssetWarnings(followed)).toEqual([])
      })

      it('reads the split rows of an earlier K3 year in the years after it', async () => {
        const threeYears = [
          { id: 'fpk2', name: '2023', period_start: '2023-01-01', period_end: '2023-12-31' },
          { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
          { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
        ]
        plantLedger([...programBooks, ...licenceBooks], [program, licence], threeYears)
        const supabase = makeSupabase({
          accountingFramework: 'k3',
          frameworkByPeriod: { fpk2: 'k2', fp0: 'k3', fp1: 'k3' },
          fixedAssetNoteRowsByPeriod: {
            fpk2: STATED_IN_K2_YEAR,
            fp0: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'k2.cost.omrakningsdifferenser': 5_000 } },
          },
        })
        // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
        const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
        expect(noteOf(data)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 75_000],
          ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 40_000],
        ])
        expect(fixedAssetErrors(data)).toEqual([])
        expect(fixedAssetWarnings(data)).toEqual([])
      })

      it('reads a split row stated as 0 in a later year as a statement, not as the earlier year\'s row', async () => {
        const threeYears = [
          { id: 'fpk2', name: '2023', period_start: '2023-01-01', period_end: '2023-12-31' },
          { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
          { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
        ]
        plantLedger([...programBooks, ...licenceBooks], [program, licence], threeYears)
        const supabase = makeSupabase({
          accountingFramework: 'k3',
          frameworkByPeriod: { fpk2: 'k2', fp0: 'k3', fp1: 'k3' },
          fixedAssetNoteRowsByPeriod: {
            fpk2: STATED_IN_K2_YEAR,
            fp0: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'k2.cost.omrakningsdifferenser': 5_000 } },
          },
          fixedAssetNoteRows: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'k2.cost.omrakningsdifferenser': 0 } },
        })
        // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
        const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
        // Nothing of the K2 year on balanserade utgifter now: the books disagree, and say so.
        expect(noteOf(data)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 70_000],
          ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 45_000],
        ])
        // Koncessioner carries the whole K2 amount, so it blocks; the split of
        // 0 puts nothing of its own on balanserade utgifter.
        expect(fixedAssetErrors(data)).toEqual([
          expect.stringMatching(/^Anläggningsnoten för Koncessioner, patent, licenser, varumärken samt liknande rättigheter: redovisat värde \(45\s000 kr\)/),
        ])
      })

      it('gives balanserade utgifter no table for a split row of 0 when nothing else is on the post', async () => {
        // Only the licence on 1020: the register places the K2 year's row on koncessioner.
        plantLedger([ledgerRow('1020', 105_000), ledgerRow('1029', -50_000, 0, 10_000)], [licence], YEARS)
        const supabase = makeSupabase({
          accountingFramework: 'k3',
          frameworkByPeriod: { fp0: 'k2', fp1: 'k3' },
          fixedAssetNoteRowsByPeriod: { fp0: STATED_IN_K2_YEAR },
          fixedAssetNoteRows: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'k2.cost.omrakningsdifferenser': 0 } },
        })
        // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
        const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
        expect(noteOf(data)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 45_000],
        ])
        expect(fixedAssetErrors(data)).toEqual([])
      })

      it('refuses a split row when no K2 year stated an omräkningsdifferens to split, which no tie to the books can see, and says what to do', async () => {
        // The books hold no omräkningsdifferens and no K2 year stated one.
        const booksWithout = [ledgerRow('1012', 100_000), ledgerRow('1019', -20_000, 0, 10_000)]
        plantLedger(booksWithout, [program], YEARS)
        const build = (rows: Record<string, Record<string, number>>) =>
          buildArsredovisningData(
            // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
            makeSupabase({ accountingFramework: 'k3', frameworkByPeriod: { fp0: 'k2', fp1: 'k3' }, fixedAssetNoteRows: rows }),
            'co1',
            'fp1',
          )
        const DEVELOPMENT = 'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten'
        // Two rows that cancel in the post's value: each post still ties.
        const cancelling = await build({ [DEVELOPMENT]: { 'k2.cost.omrakningsdifferenser': 5_000, 'k2.depreciation.omrakningsdifferenser': -5_000 } })
        expect(fixedAssetErrors(cancelling)).toEqual([
          'Anläggningsnoten: raden k2.cost.omrakningsdifferenser på posten Balanserade utgifter för utvecklingsarbeten och liknande arbeten anger 5\u00a0000 kr, men inget år som redovisades enligt K2 angav omräkningsdifferenser på posten Koncessioner, patent, licenser, varumärken samt liknande rättigheter. Raden fördelar bara sådana belopp: ta bort den för året eller ange den med 0.',
          'Anläggningsnoten: raden k2.depreciation.omrakningsdifferenser på posten Balanserade utgifter för utvecklingsarbeten och liknande arbeten anger -5\u00a0000 kr, men inget år som redovisades enligt K2 angav omräkningsdifferenser på posten Koncessioner, patent, licenser, varumärken samt liknande rättigheter. Raden fördelar bara sådana belopp: ta bort den för året eller ange den med 0.',
        ])
        const zero = await build({ [DEVELOPMENT]: { 'k2.cost.omrakningsdifferenser': 0, 'k2.depreciation.omrakningsdifferenser': 0 } })
        expect(fixedAssetErrors(zero)).toEqual([])
        expect(fixedAssetWarnings(zero)).toEqual([])
      })

      describe('split rows whose posts tie on value: the parts against the books', () => {
        // 2024 (K2) held the program on 1012 and the licence on 1020, so the
        // register cannot tell where its koncessioner rows belong.
        const DEVELOPMENT = 'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten'
        const build = (stated: Record<string, number>, split: Record<string, number>) =>
          buildArsredovisningData(
            // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
            makeSupabase({
              accountingFramework: 'k3',
              frameworkByPeriod: { fp0: 'k2', fp1: 'k3' },
              fixedAssetNoteRowsByPeriod: { fp0: { KoncessionerPatentLicenserVarumarkenLiknandeRattigheter: stated } },
              fixedAssetNoteRows: { [DEVELOPMENT]: split },
            }),
            'co1',
            'fp1',
          )
        const plain = (texts: string[]) => texts.map((text) => text.replace(/\u00a0/g, ' '))

        // 2024 stated anskaffningsvärden +5 000 and avskrivningar -1 000 on
        // koncessioner: 1012 +2 000 and 1019 400 more, the rest on 1020 and 1029.
        const plantWithBothRows = () =>
          plantLedger(
            [
              ledgerRow('1012', 102_000),
              ledgerRow('1019', -20_400, 0, 10_000),
              ledgerRow('1020', 103_000),
              ledgerRow('1029', -50_600, 0, 10_000),
            ],
            [program, licence],
            YEARS,
          )
        const STATED = { 'cost.omrakningsdifferenser': 5_000, 'depreciation.omrakningsdifferenser': -1_000 }

        it('warns, without blocking, when a split ties each post on value but not its parts', async () => {
          plantWithBothRows()
          // 1 600 and 0: each post's value is right, its anskaffningsvärden and avskrivningar are not.
          const data = await build(STATED, { 'k2.cost.omrakningsdifferenser': 1_600, 'k2.depreciation.omrakningsdifferenser': 0 })
          expect(noteOf(data)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
            [DEVELOPMENT, 71_600],
            ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 42_400],
          ])
          expect(fixedAssetErrors(data)).toEqual([])
          const warnings = plain(fixedAssetWarnings(data))
          expect(warnings).toHaveLength(2)
          expect(warnings[0]).toMatch(
            /^Anläggningsnoten för Balanserade utgifter för utvecklingsarbeten och liknande arbeten: ingående redovisat värde stämmer med bokföringen, men inte dess delar: ingående anskaffningsvärden 101 600 kr mot bokförda 102 000 kr och ingående avskrivningar 20 000 kr mot bokförda 20 400 kr\. /,
          )
          expect(warnings[0]).toContain('raderna k2.cost.omrakningsdifferenser och k2.depreciation.omrakningsdifferenser, och delningen kan vara fel')
          expect(warnings[1]).toMatch(
            /^Anläggningsnoten för Koncessioner, patent, licenser, varumärken samt liknande rättigheter: ingående redovisat värde stämmer med bokföringen, men inte dess delar: ingående anskaffningsvärden 103 400 kr mot bokförda 103 000 kr och ingående avskrivningar 51 000 kr mot bokförda 50 600 kr\. /,
          )
        })

        it('says nothing when the split is the books\' own: 2 000 and -400', async () => {
          plantWithBothRows()
          const data = await build(STATED, { 'k2.cost.omrakningsdifferenser': 2_000, 'k2.depreciation.omrakningsdifferenser': -400 })
          expect(fixedAssetErrors(data)).toEqual([])
          expect(fixedAssetWarnings(data)).toEqual([])
        })

        it('takes a part on 1010-1019 of the other sign than the year\'s total, with no block and no warning', async () => {
          // 2024 stated -1 000: 1012 -3 000 and 1020 +2 000.
          plantLedger(
            [ledgerRow('1012', 97_000), ledgerRow('1019', -20_000, 0, 10_000), ledgerRow('1020', 102_000), ledgerRow('1029', -50_000, 0, 10_000)],
            [program, licence],
            YEARS,
          )
          const data = await build({ 'cost.omrakningsdifferenser': -1_000 }, { 'k2.cost.omrakningsdifferenser': -3_000 })
          expect(noteOf(data)?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
            [DEVELOPMENT, 67_000],
            ['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter', 42_000],
          ])
          expect(fixedAssetErrors(data)).toEqual([])
          expect(fixedAssetWarnings(data)).toEqual([])
        })
      })

      it('does not carry rows on balanserade utgifter that a year now under K2 holds from when it was K3; a year that stayed K3 carries them', async () => {
        plantLedger(programBooks, [program], YEARS)
        const build = (framework: 'k2' | 'k3') =>
          buildArsredovisningData(
            // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
            makeSupabase({
              accountingFramework: 'k3',
              frameworkByPeriod: { fp0: framework, fp1: 'k3' },
              fixedAssetNoteRowsByPeriod: {
                fp0: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'cost.omrakningsdifferenser': 5_000 } },
              },
            }),
            'co1',
            'fp1',
          )
        expect(noteOf(await build('k3'))?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 75_000],
        ])
        // Its K2 report never showed the row: the K3 year opens without it.
        expect(noteOf(await build('k2'))?.fixedAssets?.map((table) => [table.post, table.carrying])).toEqual([
          ['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', 70_000],
        ])
      })
    })
  })
})

// An opening amount dated inside the year (in-year-opening.ts): the part the
// books took in during the year is årets avskrivningar (ÅRL 5 kap. 8 §
// första stycket 4), and the note opens with what the books closed the year
// before with (2 kap. 4 § första stycket 7).
describe('buildArsredovisningData: an opening amount dated inside the year', () => {
  const PERIODS = [{ id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }]
  // 60 000 kr over 60 months from 2023-01-01, taken over with 30 000 kr
  // depreciated per 2025-06-30: the books opened 2025 with 24 000 on 1229 and
  // the previous system booked 6 000 more before July.
  const machine = {
    id: 'a1',
    name: 'Maskin',
    category: 'equipment',
    acquisition_date: '2023-01-01',
    acquisition_cost: 60_000,
    salvage_value: 0,
    useful_life_months: 60,
    depreciation_method: 'linear',
    bas_asset_account: '1220',
    bas_accumulated_account: '1229',
    bas_expense_account: '7832',
    disposed_at: null,
    k3_components: null,
    components: [],
    value_adjustments: [],
    opening_accumulated_depreciation: 30_000,
    opening_depreciation_date: '2025-06-30',
  }
  const ledgerRow = (account: string, opening: number, debit = 0, credit = 0) => {
    const closing = opening + debit - credit
    return {
      account_number: account,
      account_name: account,
      account_class: 1,
      opening_debit: Math.max(opening, 0),
      opening_credit: Math.max(-opening, 0),
      period_debit: debit,
      period_credit: credit,
      closing_debit: Math.max(closing, 0),
      closing_credit: Math.max(-closing, 0),
    }
  }
  /** 1229 credited `booked` in the year: 12 049 is the previous system's 6 000 and the plan's 6 049 from July. */
  function plant(booked: number) {
    mockFetchAllRows.mockResolvedValue(PERIODS)
    mockedListAssets.mockResolvedValue([machine] as never)
    mockedTrialBalance.mockResolvedValue({
      rows: [ledgerRow('1220', 60_000), ledgerRow('1229', -24_000, 0, booked)],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    } as never)
  }
  const noteWarnings = (warnings: string[]) => warnings.filter((warning) => warning.startsWith('Anläggningsnot'))

  // K2 and K3 print the same tables per balance sheet post, tied post by post.
  for (const framework of ['k2', 'k3'] as const) {
    const opening = 'Ingående avskrivningar'

    it(`${framework.toUpperCase()}: opens at the books and shows the whole year's avskrivningar`, async () => {
      plant(12_049)
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(makeSupabase({ accountingFramework: framework }), 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
      expect(note?.body).toMatch(new RegExp(`${opening}: \\u221224\\s000 kr`))
      expect(note?.body).toMatch(/Årets avskrivningar: −12\s049 kr/)
      expect(noteWarnings(data.warnings)).toEqual([])
    })

    it(`${framework.toUpperCase()}: keeps the register's figures, with a warning, when the year's end does not agree with the books`, async () => {
      // The year is not booked to its end: 1229 holds only the first half.
      plant(6_000)
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(makeSupabase({ accountingFramework: framework }), 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
      expect(note?.body).toMatch(new RegExp(`${opening}: \\u221230\\s000 kr`))
      expect(note?.body).toMatch(/Årets avskrivningar: −6\s049 kr/)
      const warnings = noteWarnings(data.warnings)
      expect(warnings).toContainEqual(expect.stringMatching(/^Anläggningsnotens utgående redovisade värde/))
      expect(warnings).toHaveLength(1)
    })

    it(`${framework.toUpperCase()}: warns when the post's anskaffningsvärden differ from the books while the move is made`, async () => {
      // The books also held a machine of 10 000 with 4 000 depreciated that
      // the register lacks, sold in the year: the year's rows net it.
      mockFetchAllRows.mockResolvedValue(PERIODS)
      mockedListAssets.mockResolvedValue([machine] as never)
      mockedTrialBalance.mockResolvedValue({
        rows: [ledgerRow('1220', 70_000, 0, 10_000), ledgerRow('1229', -28_000, 4_000, 12_049)],
        totalDebit: 0,
        totalCredit: 0,
        isBalanced: true,
      } as never)
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(makeSupabase({ accountingFramework: framework }), 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
      expect(note?.body).toMatch(new RegExp(`${opening}: \\u221228\\s000 kr`))
      expect(noteWarnings(data.warnings)).toEqual([
        expect.stringMatching(/^Anläggningsnoten för Inventarier, verktyg och installationer: ingående redovisat värde \(32\s000 kr\) stämmer inte med postens bokförda värde vid årets ingång \(42\s000 kr\)/),
      ])
    })
  }

  it('K3: names a post whose anskaffningsvärden and avskrivningar differ from the books by the same amount, which its value cannot show; K2 as before', async () => {
    // The books opened with 54 000 on 1220 and 24 000 on 1229, the register
    // with 60 000 and 30 000: the same value. Both took 6 049 in the year, so
    // nothing moves and the post ties at both ends.
    mockFetchAllRows.mockResolvedValue(PERIODS)
    mockedListAssets.mockResolvedValue([machine] as never)
    mockedTrialBalance.mockResolvedValue({
      rows: [ledgerRow('1220', 54_000), ledgerRow('1229', -24_000, 0, 6_049)],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    } as never)
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const k3 = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k3' }), 'co1', 'fp1')
    expect(noteWarnings(k3.warnings)).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Inventarier, verktyg och installationer: ackumulerade avskrivningar vid årets ingång \(30\s000 kr\) stämmer inte med postens bokförda \(24\s000 kr\)\./),
    ])
    expect(k3.errors).toBeUndefined()
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const k2 = await buildArsredovisningData(makeSupabase({ accountingFramework: 'k2' }), 'co1', 'fp1')
    expect(noteWarnings(k2.warnings)).toEqual([])
  })
})

// K3 35.18: "Materiella anläggningstillgångar, som enligt punkt 17.4 ska
// delas upp på komponenter, får inte räknas om retroaktivt. Det redovisade
// värdet för dessa tillgångar ska, per tidpunkten för övergång, delas upp på
// betydande komponenter." The first K3 year after K2 opens a split asset at
// what the split carried into its components, not at a recomputation of them.
describe('buildArsredovisningData: a component asset split at the transition to K3 (K3 35.18)', () => {
  const PERIODS = [
    { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
    { id: 'fpm1', name: '2023', period_start: '2023-01-01', period_end: '2023-12-31' },
  ]
  const component = (id: string, name: string, cost: number, opening: number, months: number, sortOrder: number) => ({
    id,
    asset_id: 'press-1',
    name,
    cost,
    useful_life_months: months,
    salvage_value: 0,
    acquisition_date: '2023-01-01',
    depreciation_start_date: '2023-01-01',
    opening_accumulated_depreciation: opening,
    opening_depreciation_date: '2024-12-31',
    replaces_component_id: null,
    derecognised_at: null,
    derecognition_journal_entry_id: null,
    derecognition_depreciation: 0,
    sort_order: sortOrder,
    created_at: '2025-01-01T00:00:00Z',
  })
  // Bought 2023-01-01 for 146 000 kr, 29 200 kr a year booked under K2 in
  // 2023 and 2024. Split on 2025-01-01: the 87 600 kr carrying amount on a
  // frame of 70 080 kr and a motor of 17 520 kr, the 58 400 kr depreciated
  // carried into their openings; the register holds their sum.
  const press = {
    id: 'press-1',
    name: 'Press',
    category: 'machinery',
    acquisition_date: '2023-01-01',
    acquisition_cost: 146_000,
    salvage_value: 0,
    useful_life_months: 60,
    depreciation_method: 'linear',
    bas_asset_account: '1210',
    bas_accumulated_account: '1219',
    bas_expense_account: '7831',
    disposed_at: null,
    k3_components: null,
    value_adjustments: [],
    opening_accumulated_depreciation: 58_400,
    opening_depreciation_date: '2024-12-31',
    components: [component('c1', 'Stomme', 116_800, 46_720, 120, 0), component('c2', 'Motor', 29_200, 11_680, 36, 1)],
  }
  const split = {
    asset_id: 'press-1',
    split_date: '2025-01-01',
    original_cost: '146000.00',
    original_opening: '0.00',
    original_opening_date: null,
    original_salvage: '0.00',
  }
  const posted = (fiscalPeriodId: string, amount: number) => ({
    id: `schedule-${fiscalPeriodId}`,
    asset_id: 'press-1',
    fiscal_period_id: fiscalPeriodId,
    planned_depreciation: amount,
    journal_entry_id: `je-${fiscalPeriodId}`,
  })
  const ledgerRow = (account: string, opening: number, debit = 0, credit = 0) => {
    const closing = opening + debit - credit
    return {
      account_number: account,
      account_name: account,
      account_class: 1,
      opening_debit: Math.max(opening, 0),
      opening_credit: Math.max(-opening, 0),
      period_debit: debit,
      period_credit: credit,
      closing_debit: Math.max(closing, 0),
      closing_credit: Math.max(-closing, 0),
    }
  }
  /** The paginated reads by the table each reads: the years, the posted schedules, the splits per component and at the transition. */
  function plant(tables: Record<string, unknown[]>) {
    mockFetchAllRows.mockImplementation(async (page: unknown) => {
      const source = String(page)
      return Object.entries(tables).find(([table]) => source.includes(`'${table}'`) || source.includes(`"${table}"`))?.[1] ?? []
    })
    mockedListAssets.mockResolvedValue([press] as never)
    // 2025: the components' 8 760 + 17 520 kr on what is left of their lives (96 and 12 months).
    mockedTrialBalance.mockResolvedValue({
      rows: [ledgerRow('1210', 146_000), ledgerRow('1219', -58_400, 0, 26_280)],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    } as never)
  }
  const schedules = [posted('fpm1', 29_200), posted('fp0', 29_200), posted('fp1', 26_280)]
  // Posted under K2 on the asset as a whole; 2025 per component.
  const componentSplits = [
    { schedule_id: 'schedule-fp1', component_id: 'c1', amount: 8_760 },
    { schedule_id: 'schedule-fp1', component_id: 'c2', amount: 17_520 },
  ]
  const build = () =>
    buildArsredovisningData(
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0', frameworkByPeriod: { fp0: 'k2', fp1: 'k3' } }),
      'co1',
      'fp1',
    )
  const rowsOf = (data: Awaited<ReturnType<typeof build>>) => {
    const table = data.noter.find((n) => n.title === 'Anläggningstillgångar')?.fixedAssets?.find(
      (t) => t.post === 'MaskinerAndraTekniskaAnlaggningar',
    )
    return {
      rows: Object.fromEntries((table?.blocks ?? []).flatMap((block) => block.rows.map((row) => [row.key, row.amount]))),
      carrying: table?.carrying,
    }
  }

  it('opens the first K3 year at the split: the cost unchanged and the depreciation carried into the components', async () => {
    plant({
      fiscal_periods: PERIODS,
      depreciation_schedules: schedules,
      depreciation_schedule_components: componentSplits,
      asset_transition_splits: [split],
    })
    const data = await build()

    expect(rowsOf(data)).toEqual({
      rows: {
        'cost.opening': 146_000,
        'cost.closing': 146_000,
        'depreciation.opening': 58_400,
        'depreciation.arets': 26_280,
        'depreciation.closing': 84_680,
      },
      carrying: 61_320,
    })
    // Tied to the books of the post at both ends.
    expect(data.warnings.filter((w) => w.startsWith('Anläggningsnot'))).toEqual([])
    expect(data.errors).toBeUndefined()
    // The grund for the year's avskrivningar: the components' useful lives (K3 17.13, 17.23).
    expect(data.noter.find((n) => n.title === 'Avskrivningar')?.depreciationPrinciples).toEqual([
      expect.objectContaining({ period: '3-10 år', post: 'MaskinerAndraTekniskaAnlaggningar' }),
    ])
  })

  it('reads the K2 depreciation once when the record of the split is gone', async () => {
    // Deleting the transition voucher deletes the transition and its split
    // row and leaves the components: the rows posted on the asset as a whole
    // are still in their openings.
    plant({
      fiscal_periods: PERIODS,
      depreciation_schedules: schedules,
      depreciation_schedule_components: componentSplits,
      asset_transition_splits: [],
    })
    const data = await build()
    expect(rowsOf(data).rows).toMatchObject({ 'depreciation.opening': 58_400, 'depreciation.arets': 26_280 })
    expect(data.warnings.filter((w) => w.startsWith('Anläggningsnot'))).toEqual([])
  })

  it('K2: the K2 year before the transition reads the asset as K2 reports always have, also when the record of the split is gone', async () => {
    // The same state: the split row gone, the components kept. A K2 report
    // passes no split ids, so 2024 reads the registered asset, its opening
    // (the 58 400 kr the split set) and the 2023 row on top of it. That
    // counts 2023's depreciation twice; the K2 report keeps that reading here,
    // and only deleting the transition voucher leads to it.
    plant({
      fiscal_periods: PERIODS,
      depreciation_schedules: schedules,
      depreciation_schedule_components: componentSplits,
      asset_transition_splits: [],
    })
    mockedTrialBalance.mockResolvedValue({
      rows: [ledgerRow('1210', 146_000), ledgerRow('1219', -29_200, 0, 29_200)],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    } as never)
    const data = await buildArsredovisningData(
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fpm1', frameworkByPeriod: { fpm1: 'k2', fp0: 'k2' } }),
      'co1',
      'fp0',
    )
    expect(rowsOf(data).rows).toMatchObject({ 'depreciation.opening': 87_600, 'depreciation.arets': 29_200 })
  })
})

// The merge of Phases 1 and 2: each nedskrivning has one source. Posted
// through the register, it is in the roll-forward; the ledger's write-down
// accounts beyond that (booked by hand, or before Accounted) are in the
// ledger note. Never both, and the tie-out counts each once.
describe('buildArsredovisningData: one source per nedskrivning', () => {
  const PERIODS = [{ id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }]
  const IMPAIRMENT_ACCOUNT = 'Ackumulerade nedskrivningar på byggnader och mark'
  const adjustment = (id: string, kind: 'impairment' | 'reversal', date: string, amount: number) => ({
    id,
    asset_id: 'mark-1',
    component_id: null,
    kind,
    adjustment_date: date,
    fiscal_period_id: 'fp1',
    amount,
    recoverable_amount: null,
    reason: 'Värdenedgång',
    expense_account: '7720',
    accumulated_account: '1118',
    journal_entry_id: `je-${id}`,
    created_at: '2025-06-30T00:00:00Z',
    journal_entry: { status: 'posted' },
  })
  const mark = (valueAdjustments: unknown[]) => ({
    id: 'mark-1',
    name: 'Tomt',
    category: 'land',
    acquisition_date: '2020-01-01',
    acquisition_cost: 900_000,
    salvage_value: 0,
    useful_life_months: 0,
    depreciation_method: 'linear',
    bas_asset_account: '1130',
    bas_accumulated_account: '1118',
    bas_expense_account: '7820',
    disposed_at: null,
    k3_components: null,
    components: [],
    value_adjustments: valueAdjustments,
  })
  // Through the register before 2025 only: 130 000.
  const REGISTER_BEFORE_2025 = [adjustment('w0', 'impairment', '2024-12-31', 130_000)]
  // Through the register: 100 000 in 2024; in 2025 50 000 more and 20 000 reversed.
  const REGISTER = [
    adjustment('w1', 'impairment', '2024-12-31', 100_000),
    adjustment('w2', 'impairment', '2025-06-30', 50_000),
    adjustment('r1', 'reversal', '2025-12-31', 20_000),
  ]
  function plant(adjustments: unknown[], ledger: { opening: number; written: number; released: number }) {
    const closing = ledger.opening + ledger.written - ledger.released
    mockFetchAllRows.mockResolvedValue(PERIODS)
    mockedListAssets.mockResolvedValue([mark(adjustments)] as never)
    mockedTrialBalance.mockResolvedValue({
      rows: [
        {
          account_number: '1130', account_name: 'Mark', account_class: 1,
          opening_debit: 900_000, opening_credit: 0, period_debit: 0, period_credit: 0,
          closing_debit: 900_000, closing_credit: 0,
        },
        {
          account_number: '1118', account_name: IMPAIRMENT_ACCOUNT, account_class: 1,
          opening_debit: 0, opening_credit: ledger.opening, period_debit: ledger.released, period_credit: ledger.written,
          closing_debit: 0, closing_credit: closing,
        },
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    } as never)
  }
  async function build(framework: 'k2' | 'k3') {
    const supabase = makeSupabase({ accountingFramework: framework })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    return {
      data,
      rollforward: data.noter.find((n) => n.title === 'Anläggningstillgångar')?.body ?? '',
      ledger: data.noter.find((n) => n.title === 'Nedskrivningar av anläggningstillgångar')?.body,
    }
  }
  const tiesOut = (data: { errors?: string[]; warnings: string[] }) => {
    expect(data.errors).toBeUndefined()
    expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
  }

  for (const framework of ['k3', 'k2'] as const) {
    it(`${framework.toUpperCase()}: a write-down posted through the register is shown once, in the roll-forward`, async () => {
      plant(REGISTER, { opening: 100_000, written: 50_000, released: 20_000 })
      const { data, rollforward, ledger } = await build(framework)
      expect(rollforward).toMatch(/Årets nedskrivningar: \u221250\s000 kr/)
      expect(rollforward).toMatch(/Redovisat värde: 770\s000 kr/)
      expect(ledger).toBeUndefined()
      tiesOut(data)
    })

    // K2 and K3 show every nedskrivning of a post in the post's table
    // (k2-fixed-asset-note.ts), a write-down booked by hand included.
    it(`${framework.toUpperCase()}: a write-down booked by hand is shown once, in the post's table`, async () => {
      plant([], { opening: 0, written: 40_000, released: 0 })
      const { data, rollforward, ledger } = await build(framework)
      expect(rollforward).toMatch(/Årets nedskrivningar: \u221240\s000 kr/)
      expect(rollforward).toMatch(/Redovisat värde: 860\s000 kr/)
      expect(ledger).toBeUndefined()
      tiesOut(data)
    })

    it(`${framework.toUpperCase()}: with both, what the register did not book is shown once beside it`, async () => {
      // 30 000 more booked by hand on 1118 in 2025, beside the register's.
      plant(REGISTER, { opening: 100_000, written: 80_000, released: 20_000 })
      const { data, rollforward, ledger } = await build(framework)
      expect(rollforward).toMatch(/Årets nedskrivningar: \u221280\s000 kr/)
      expect(rollforward).toMatch(/Utgående nedskrivningar: \u2212160\s000 kr/)
      expect(ledger).toBeUndefined()
      tiesOut(data)
    })
  }

  // K2: a nedskrivning on a stated row (taken over in a fusion) is on 1118
  // without having gone through the register. The roll-forward discloses it,
  // so the ledger note and the tie-out must not count it again.
  async function buildStated(rows: Record<string, number>) {
    const supabase = makeSupabase({ accountingFramework: 'k2', fixedAssetNoteRows: { ByggnaderMark: rows } })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    return {
      data,
      rollforward: data.noter.find((n) => n.title === 'Anläggningstillgångar')?.body ?? '',
      ledger: data.noter.find((n) => n.title === 'Nedskrivningar av anläggningstillgångar')?.body,
    }
  }

  it('K2: a nedskrivning taken over in a fusion is shown once, on its stated row', async () => {
    // The register's 50 000 and 11 000 from the fusion were booked on 1118 in 2025.
    plant(REGISTER, { opening: 100_000, written: 61_000, released: 20_000 })
    const { data, rollforward, ledger } = await buildStated({ 'impairment.fusion': 11_000 })
    expect(rollforward).toMatch(/Fusion: \u221211\s000 kr/)
    expect(rollforward).toMatch(/Utgående nedskrivningar: \u2212141\s000 kr/)
    expect(rollforward).toMatch(/Redovisat värde: 759\s000 kr/)
    expect(ledger).toBeUndefined()
    tiesOut(data)
  })

  it('K2: beside a stated row, what was booked by hand is in the same table', async () => {
    // 11 000 from the fusion and 30 000 more by hand, beside the register's 50 000.
    plant(REGISTER, { opening: 100_000, written: 91_000, released: 20_000 })
    const { data, rollforward, ledger } = await buildStated({ 'impairment.fusion': 11_000 })
    expect(rollforward).toMatch(/Fusion: \u221211\s000 kr/)
    expect(rollforward).toMatch(/Årets nedskrivningar: \u221280\s000 kr/)
    expect(rollforward).toMatch(/Utgående nedskrivningar: \u2212171\s000 kr/)
    expect(ledger).toBeUndefined()
    tiesOut(data)
  })

  // Pinned whole, as the base commit builds it: the K2 note of a stated
  // nedskrivning row beside the register's and one booked by hand (the sim
  // company has neither).
  it('K2: the note of a stated row beside nedskrivningar, pinned whole', async () => {
    plant(REGISTER, { opening: 100_000, written: 91_000, released: 20_000 })
    const { data } = await buildStated({ 'impairment.fusion': 11_000 })
    const note = data.noter.find((n) => n.title === 'Anläggningstillgångar')
    expect({ note, errors: data.errors, warnings: data.warnings.filter((w) => w.startsWith('Anläggningsnot')) }).toMatchInlineSnapshot(`
      {
        "errors": undefined,
        "note": {
          "body": "Byggnader och mark
        Ingående anskaffningsvärden: 900 000 kr
        Utgående anskaffningsvärden: 900 000 kr
        Ingående nedskrivningar: −100 000 kr
        Fusion: −11 000 kr
        Återförda nedskrivningar: 20 000 kr
        Årets nedskrivningar: −80 000 kr
        Utgående nedskrivningar: −171 000 kr
        Redovisat värde: 729 000 kr",
          "fixedAssets": [
            {
              "blocks": [
                {
                  "contra": false,
                  "key": "cost",
                  "rows": [
                    {
                      "amount": 900000,
                      "effect": 1,
                      "key": "cost.opening",
                      "kind": "opening",
                      "label": "Ingående anskaffningsvärden",
                    },
                    {
                      "amount": 900000,
                      "effect": 1,
                      "key": "cost.closing",
                      "kind": "closing",
                      "label": "Utgående anskaffningsvärden",
                    },
                  ],
                },
                {
                  "contra": true,
                  "key": "impairment",
                  "rows": [
                    {
                      "amount": 100000,
                      "effect": 1,
                      "key": "impairment.opening",
                      "kind": "opening",
                      "label": "Ingående nedskrivningar",
                    },
                    {
                      "amount": 11000,
                      "effect": 1,
                      "key": "impairment.fusion",
                      "kind": "movement",
                      "label": "Fusion",
                    },
                    {
                      "amount": 20000,
                      "effect": -1,
                      "key": "impairment.aterforda",
                      "kind": "movement",
                      "label": "Återförda nedskrivningar",
                    },
                    {
                      "amount": 80000,
                      "effect": 1,
                      "key": "impairment.arets",
                      "kind": "movement",
                      "label": "Årets nedskrivningar",
                    },
                    {
                      "amount": 171000,
                      "effect": 1,
                      "key": "impairment.closing",
                      "kind": "closing",
                      "label": "Utgående nedskrivningar",
                    },
                  ],
                },
              ],
              "carrying": 729000,
              "label": "Byggnader och mark",
              "post": "ByggnaderMark",
            },
          ],
          "number": 4,
          "title": "Anläggningstillgångar",
        },
        "warnings": [],
      }
    `)
  })

  it('K2: the year after, the note opens with what the stated row closed with', async () => {
    // Last year's fusion nedskrivning is on 1118 beyond the register's 130 000.
    plant(REGISTER_BEFORE_2025, { opening: 141_000, written: 0, released: 0 })
    const { data, rollforward, ledger } = await build('k2')
    expect(rollforward).toMatch(/Ingående nedskrivningar: \u2212141\s000 kr/)
    expect(rollforward).toMatch(/Utgående nedskrivningar: \u2212141\s000 kr/)
    expect(ledger).toBeUndefined()
    tiesOut(data)
  })

  it('K2: a nedskrivning from before, moved out of the post and stated, leaves the post at what its accounts hold', async () => {
    // 11 000 booked by hand before the year; debited in the year by the omklassificering.
    plant([], { opening: 11_000, written: 0, released: 11_000 })
    const { data, rollforward, ledger } = await buildStated({ 'impairment.omklassificeringar': 11_000 })
    expect(rollforward).toMatch(/Ingående nedskrivningar: \u221211\s000 kr/)
    expect(rollforward).toMatch(/Omklassificeringar: 11\s000 kr/)
    expect(rollforward).toMatch(/Utgående nedskrivningar: 0 kr/)
    expect(rollforward).toMatch(/Redovisat värde: 900\s000 kr/)
    expect(ledger).toBeUndefined()
    tiesOut(data)
  })

  it('K2: a stated decrease of nedskrivningar that the accounts never held blocks', async () => {
    plant([], { opening: 0, written: 0, released: 0 })
    const { data } = await buildStated({ 'impairment.omklassificeringar': 11_000 })
    expect(data.errors).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: de angivna raderna minskar nedskrivningarna med 11\s000 kr, men postens nedskrivningskonton har debiterats 0 kr/),
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: redovisat värde \(911\s000 kr\) .*\(900\s000 kr\)/),
    ])
  })

  it('K2: a stated nedskrivning that is not on the books blocks', async () => {
    plant(REGISTER, { opening: 100_000, written: 50_000, released: 20_000 })
    const { data } = await buildStated({ 'impairment.fusion': 11_000 })
    expect(data.errors).toEqual([
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: de angivna raderna ökar nedskrivningarna med 11\s000 kr, men postens nedskrivningskonton har krediterats 0 kr/),
      expect.stringMatching(/^Anläggningsnoten för Byggnader och mark: .*innan årsredovisningen kan låsas/),
    ])
  })

  it('K2: stated rows that cancel in the closing balance block when the accounts support neither', async () => {
    // 50 000 from before; the year credited 10 000 and debited nothing. A
    // fusion of 20 000 and a försäljning of 10 000 close at the same 60 000.
    plant([], { opening: 50_000, written: 10_000, released: 0 })
    const { data, rollforward } = await buildStated({ 'impairment.fusion': 20_000, 'impairment.forsaljningar': 10_000 })
    expect(rollforward).toMatch(/Utgående nedskrivningar: \u221260\s000 kr/)
    expect(data.errors).toEqual([
      expect.stringMatching(/ökar nedskrivningarna med 20\s000 kr, men postens nedskrivningskonton har krediterats 10\s000 kr/),
      expect.stringMatching(/minskar nedskrivningarna med 10\s000 kr, men postens nedskrivningskonton har debiterats 0 kr/),
    ])
  })

  it('K2: says when the write-down accounts released an amount beyond the register that prints as an återföring', async () => {
    // 30 000 booked by hand before the year, 12 000 of it debited in 2025.
    plant([], { opening: 30_000, written: 0, released: 12_000 })
    const { data, rollforward } = await build('k2')
    expect(rollforward).toMatch(/Återförda nedskrivningar: 12\s000 kr/)
    tiesOut(data)
    expect(data.warnings.filter((w) => w.startsWith('Nedskrivningar utanför anläggningsregistret'))).toEqual([
      expect.stringMatching(/Byggnader och mark: postens nedskrivningskonton har debiterats 12\s000 kr under året utöver registret/),
    ])
    // Stated as having left with a sold asset, nothing is left to say.
    plant([], { opening: 30_000, written: 0, released: 12_000 })
    const stated = await buildStated({ 'impairment.forsaljningar': 12_000 })
    expect(stated.rollforward).toMatch(/Försäljningar\/utrangeringar: 12\s000 kr/)
    expect(stated.rollforward).not.toMatch(/Återförda nedskrivningar/)
    expect(stated.data.warnings.find((w) => w.startsWith('Nedskrivningar utanför anläggningsregistret'))).toBeUndefined()
    tiesOut(stated.data)
  })

  it('K2: a write-down posted through the register and reversed by storno is no nedskrivning and no återföring', async () => {
    // The register's adjustment is gone with its verifikat; the ledger holds
    // the credit and the debit of the storno.
    plant([{ ...adjustment('w9', 'impairment', '2025-06-30', 40_000), journal_entry: { status: 'reversed' } }], {
      opening: 0,
      written: 40_000,
      released: 40_000,
    })
    const entry = (id: string, lines: Array<[string, number, number]>, extra: Record<string, unknown>) => ({
      id,
      voucher_series: 'A',
      voucher_number: 1,
      entry_date: '2025-06-30',
      description: null,
      status: 'posted',
      source_type: 'system',
      source_id: null,
      reverses_id: null,
      correction_of_id: null,
      lines: lines.map(([account_number, debit_amount, credit_amount], index) => ({ id: `${id}-${index}`, account_number, debit_amount, credit_amount })),
      ...extra,
    })
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      equityEntries: [
        entry('je-w9', [['7720', 40_000, 0], ['1118', 0, 40_000]], { status: 'reversed' }),
        entry('je-w9-storno', [['1118', 40_000, 0], ['7720', 0, 40_000]], { source_type: 'storno', reverses_id: 'je-w9' }),
      ],
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(supabase.rpc).toHaveBeenCalledWith(
      'get_entries_with_account_lines',
      expect.objectContaining({ p_accounts: expect.arrayContaining(['1118']) }),
    )
    const body = data.noter.find((n) => n.title === 'Anläggningstillgångar')?.body ?? ''
    expect(body).not.toMatch(/nedskrivningar/i)
    expect(body).toMatch(/Redovisat värde: 900\s000 kr/)
    expect(data.noter.find((n) => n.title === 'Nedskrivningar av anläggningstillgångar')).toBeUndefined()
    expect(data.warnings.find((w) => w.startsWith('Nedskrivningar utanför anläggningsregistret'))).toBeUndefined()
    tiesOut(data)
  })

  describe('K2: a register write-down that the ledger holds on another account of the post', () => {
    // 130 000 written down through the register on 1118 in 2024 and moved by
    // hand to 1158 before 2025.
    const account = (account_number: string, account_name: string, opening: number) => ({
      account_number, account_name, account_class: 1,
      opening_debit: Math.max(opening, 0), opening_credit: Math.max(-opening, 0),
      period_debit: 0, period_credit: 0,
      closing_debit: Math.max(opening, 0), closing_credit: Math.max(-opening, 0),
    })
    const plantMoved = (rows: unknown[]) => {
      mockFetchAllRows.mockResolvedValue(PERIODS)
      mockedListAssets.mockResolvedValue([mark(REGISTER_BEFORE_2025)] as never)
      mockedTrialBalance.mockResolvedValue({ rows, totalDebit: 0, totalCredit: 0, isBalanced: true } as never)
    }
    const MOVED = [account('1130', 'Mark', 900_000), account('1158', 'Ackumulerade nedskrivningar på markanläggningar', -130_000)]

    it.each([
      ['with the emptied account still in the trial balance', [...MOVED, account('1118', IMPAIRMENT_ACCOUNT, 0)]],
      ['with the emptied account gone from the trial balance', MOVED],
    ])('is shown once, in the table, and ties (%s)', async (_name, rows) => {
      plantMoved(rows)
      const { data, rollforward, ledger } = await build('k2')
      expect(rollforward).toMatch(/Ingående nedskrivningar: \u2212130\s000 kr/)
      expect(rollforward).toMatch(/Utgående nedskrivningar: \u2212130\s000 kr/)
      expect(rollforward).toMatch(/Redovisat värde: 770\s000 kr/)
      expect(ledger).toBeUndefined()
      tiesOut(data)
    })
  })

  it('K2: a movement between two write-down accounts of the post, and a verifikat with its storno, are no nedskrivning and no återföring', async () => {
    // 30 000 written down by hand before 2025. In 2025 10 000 of it was
    // moved from 1118 to 1158, and a write-down of 5 000 was booked on 1118
    // and reversed again by storno.
    const account = (account_number: string, account_name: string, opening: number, debit: number, credit: number) => {
      const closing = opening + debit - credit
      return {
        account_number, account_name, account_class: 1,
        opening_debit: Math.max(opening, 0), opening_credit: Math.max(-opening, 0),
        period_debit: debit, period_credit: credit,
        closing_debit: Math.max(closing, 0), closing_credit: Math.max(-closing, 0),
      }
    }
    mockFetchAllRows.mockResolvedValue(PERIODS)
    mockedListAssets.mockResolvedValue([mark([])] as never)
    mockedTrialBalance.mockResolvedValue({
      rows: [
        account('1130', 'Mark', 900_000, 0, 0),
        account('1118', IMPAIRMENT_ACCOUNT, -30_000, 15_000, 5_000),
        account('1158', 'Ackumulerade nedskrivningar på markanläggningar', 0, 0, 10_000),
      ],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    } as never)
    const voucher = (id: string, entry_date: string, lines: Array<[string, number, number]>, extra: Record<string, unknown> = {}) => ({
      id,
      voucher_series: 'A',
      voucher_number: 1,
      entry_date,
      description: null,
      status: 'posted',
      source_type: 'manual',
      source_id: null,
      reverses_id: null,
      correction_of_id: null,
      lines: lines.map(([account_number, debit_amount, credit_amount], index) => ({ id: `${id}-${index}`, account_number, debit_amount, credit_amount })),
      ...extra,
    })
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      equityEntries: [
        voucher('v-move', '2025-03-01', [['1118', 10_000, 0], ['1158', 0, 10_000]]),
        voucher('v-write-down', '2025-05-01', [['7720', 5_000, 0], ['1118', 0, 5_000]], { status: 'reversed' }),
        voucher('v-storno', '2025-05-02', [['1118', 5_000, 0], ['7720', 0, 5_000]], { source_type: 'storno', reverses_id: 'v-write-down' }),
      ],
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(supabase.rpc).toHaveBeenCalledWith(
      'get_entries_with_account_lines',
      expect.objectContaining({ p_accounts: expect.arrayContaining(['1118', '1158']) }),
    )
    const body = data.noter.find((n) => n.title === 'Anläggningstillgångar')?.body ?? ''
    expect(body).toMatch(/Ingående nedskrivningar: \u221230\s000 kr/)
    expect(body).not.toMatch(/Årets nedskrivningar/)
    expect(body).not.toMatch(/Återförda nedskrivningar/)
    expect(body).toMatch(/Utgående nedskrivningar: \u221230\s000 kr/)
    expect(body).toMatch(/Redovisat värde: 870\s000 kr/)
    expect(data.errors).toBeUndefined()
    expect(data.warnings.find((w) => w.startsWith('Anläggningsnoten'))).toBeUndefined()
    // The ledger note has nothing left to say about the post.
    expect(data.noter.find((n) => n.title === 'Nedskrivningar av anläggningstillgångar')).toBeUndefined()
  })
})

describe('buildArsredovisningData: note overrides', () => {
  it('K3: replaces note 1 with the user text and keeps the generated text for reset', async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      noteOverrides: { redovisningsprinciper: 'Egen principtext.' },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const principles = data.noter.find((n) => n.key === 'redovisningsprinciper')
    expect(principles?.number).toBe(1)
    expect(principles?.body).toBe('Egen principtext.')
    expect(principles?.generated_body).toContain('BFNAR 2012:1')
  })

  it('K3: a text written for the events-after note before the matrix stands as its answer', async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      noteOverrides: { vasentliga_handelser_efter_balansdagen: 'Bolaget sålde sin fastighet i mars.' },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.disclosures.disclosure_answers?.['not.handelser_efter_balansdagen']).toEqual({
      applies: true,
      text: 'Bolaget sålde sin fastighet i mars.',
    })
  })

  it('K3: ignores unknown keys stored in the column', async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k3',
      noteOverrides: { medelantal_anstallda: 'Tio.' },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Medelantal anställda')
    expect(note?.body).not.toBe('Tio.')
  })

  it('K2: a text written for a K3 year is not applied, note 1 has a key of its own', async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      noteOverrides: { redovisningsprinciper: 'Egen principtext.' },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const principles = data.noter.find((n) => n.title.startsWith('Redovisnings'))
    expect(principles?.body).toContain('BFNAR 2016:10')
    expect(principles?.key).toBe('redovisningsprinciper_k2')
    expect(principles?.generated_body).toBeUndefined()
  })

  it('carries the cash-flow omission choice without deciding it (model.ts does)', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3', omitCashFlow: true })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.disclosures.omit_kassaflodesanalys).toBe(true)
    expect(data.kassaflodesanalys).toBeDefined()
  })
})

describe('buildArsredovisningData: K2 byte-equivalence', () => {
  it('keeps tax and appropriations in the statutory pre-closing balance', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    await buildArsredovisningData(supabase, 'co1', 'fp1')

    expect(mockedTrialBalance).toHaveBeenCalledWith(
      expect.anything(),
      'co1',
      'fp1',
      expect.objectContaining({ closingEntry: 'exclude-final' }),
    )
    expect(mockedTrialBalance).not.toHaveBeenCalledWith(
      expect.anything(),
      'co1',
      'fp1',
      expect.objectContaining({ closingEntry: 'exclude-all-year-end' }),
    )
  })

  it('reuses the current-period mapping in the multi-year overview', async () => {
    mockFetchAllRows.mockResolvedValueOnce([
      {
        id: 'fp1',
        name: '2025',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
      },
    ])
    const supabase = makeSupabase({ accountingFramework: 'k2' })

    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    await buildArsredovisningData(supabase, 'co1', 'fp1')

    const currentPeriodCalls = mockedTrialBalance.mock.calls.filter((call) => call[2] === 'fp1')
    expect(currentPeriodCalls).toHaveLength(2)
  })

  it('records accounting_framework=k2', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.accounting_framework).toBe('k2')
  })

  it('OMITS kassaflödesanalys when framework is K2', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.kassaflodesanalys).toBeUndefined()
  })

  it('carries the same equity specification for K2 (ÅRL 6 kap. 2 § andra stycket)', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.equity_changes_statement).toBeUndefined()
    expect(data.equity_specification?.current.totals.closing).toBe(
      data.balansrakning.equity_liabilities.find((r) => r.semantic_key === 'balance_sheet_equity_total')?.current,
    )
    // A K2 report says it prints the K2 taxonomy's row labels, so the PDF of
    // a version locked before those labels can tell it is not one of them.
    expect(data.equity_specification?.row_labels).toBe('k2')
  })

  it('emits the K2-style redovisningsprinciper note (BFNAR 2016:10)', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const principles = data.noter.find((n) => n.title.startsWith('Redovisnings'))
    expect(principles).toBeDefined()
    expect(principles!.body).toContain('BFNAR 2016:10')
  })

  it('derives kvotvärde in the K2 aktiekapital note', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2', aktiekapital: 25_000 })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const note = data.noter.find((n) => n.title === 'Aktiekapital')
    expect(note).toBeDefined()
    expect(note!.body).toContain('Antal aktier: 500.')
    expect(note!.body).toContain('Kvotvärde per aktie: 50 kr.')
  })

  it('treats a partial share-capital pair as missing (warns, no note) for K2', async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      aktiekapital: 25_000,
      antalAktier: null,
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.noter.find((n) => n.title === 'Aktiekapital')).toBeUndefined()
    // K2 is a mindre företag's framework: ÅRL 5 kap. 34 § binds a större
    // företag only, so the K2 document says what the K3 one says.
    const shareCapitalWarnings = data.warnings.filter((w) => w.startsWith('Aktiekapitalnoten'))
    expect(shareCapitalWarnings).toHaveLength(1)
    expect(shareCapitalWarnings[0]).toContain('För ett mindre företag är noten frivillig')
    expect(shareCapitalWarnings[0]).toContain('ÅRL 5 kap. 34 §')
    expect(shareCapitalWarnings[0]).not.toContain('kräver')
  })

  it('does NOT call generateKassaflodesanalysWithStatement for K2', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(mockedKassaflode).not.toHaveBeenCalled()
  })
})

describe('buildArsredovisningData: K3 balance sheet posts (K3 4.3, ÅRL bilaga 1)', () => {
  beforeEach(() => {
    plantStandardReports()
  })

  it('K3: shows the deferred tax liability (2240) as a post of its own, with the totals unchanged', async () => {
    const k3 = makeSupabase({ accountingFramework: 'k3' })
    const k2 = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const k3Data = await buildArsredovisningData(k3, 'co1', 'fp1')
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const k2Data = await buildArsredovisningData(k2, 'co1', 'fp1')
    const label = (rows: { label: string; current: number | null }[], name: string) =>
      rows.find((r) => r.label === name)?.current
    expect(label(k3Data.balansrakning.equity_liabilities, 'Uppskjuten skatteskuld')).toBe(70_600)
    expect(label(k3Data.balansrakning.equity_liabilities, 'Övriga avsättningar')).toBeUndefined()
    expect(label(k2Data.balansrakning.equity_liabilities, 'Uppskjuten skatteskuld')).toBeUndefined()
    expect(label(k2Data.balansrakning.equity_liabilities, 'Övriga avsättningar')).toBe(70_600)
    expect(k3Data.balansrakning.total_equity_liabilities).toBe(k2Data.balansrakning.total_equity_liabilities)
    expect(label(k3Data.balansrakning.equity_liabilities, 'Summa avsättningar')).toBe(
      label(k2Data.balansrakning.equity_liabilities, 'Summa avsättningar'),
    )
  })
})

describe('buildArsredovisningData: framework per räkenskapsår (BFNAR 2012:4)', () => {
  it('builds the year under its own framework, not the company default', async () => {
    // The company has since moved to K3; this year was prepared under K2.
    const supabase = makeSupabase({ accountingFramework: 'k3', yearFramework: { framework: 'k2' } })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.accounting_framework).toBe('k2')
    expect(data.kassaflodesanalys).toBeUndefined()
  })

  it('states the reasons for a switch from K3 to K2 in the principles note (punkt 3)', async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k2',
      yearFramework: { framework: 'k2', change_reason: 'Verksamheten har minskat och bolaget är ett mindre företag.' },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const principles = data.noter.find((n) => n.title.startsWith('Redovisnings'))!
    expect(principles.body).toContain('BFNAR 2016:10')
    expect(principles.body).toContain('Byte av regelverk')
    expect(principles.body).toContain('Verksamheten har minskat och bolaget är ett mindre företag.')
  })

  it('leaves the K2 principles note unchanged without a switch', async () => {
    const withRow = makeSupabase({ accountingFramework: 'k2', yearFramework: { framework: 'k2' } })
    const without = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const a = await buildArsredovisningData(withRow, 'co1', 'fp1')
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const b = await buildArsredovisningData(without, 'co1', 'fp1')
    expect(a.noter[0]).toEqual(b.noter[0])
  })
})

describe('buildArsredovisningData: prior-period TB dedupe (multi-year)', () => {
  // Current period + previous year + 2 older years: exercises both the
  // comparative pair and the full flerårsöversikt window at once.
  const FOUR_PERIODS = [
    { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
    { id: 'fpA', name: '2023', period_start: '2023-01-01', period_end: '2023-12-31' },
    { id: 'fpB', name: '2022', period_start: '2022-01-01', period_end: '2022-12-31' },
  ]

  it('fetches each prior-period TB pair exactly once (previous year is no longer fetched twice)', async () => {
    mockFetchAllRows.mockResolvedValue(FOUR_PERIODS)
    const supabase = makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fp0' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    await buildArsredovisningData(supabase, 'co1', 'fp1')

    const callsFor = (periodId: string) =>
      mockedTrialBalance.mock.calls.filter((call) => call[2] === periodId)
    // Current period: full + statutory pre-closing from the statement batch.
    expect(callsFor('fp1')).toHaveLength(2)
    // Previous year: ONE pair, shared by the comparatives and the overview
    // (the sequential version fetched it twice: 4 calls).
    expect(callsFor('fp0')).toHaveLength(2)
    // Each older overview year: one pair.
    expect(callsFor('fpA')).toHaveLength(2)
    expect(callsFor('fpB')).toHaveLength(2)
    expect(mockedTrialBalance).toHaveBeenCalledTimes(8)
  })

  it('K3: drops the duplicate noter TB fetch and keeps output byte-identical', async () => {
    mockFetchAllRows.mockResolvedValue(FOUR_PERIODS)
    const supabase = makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    // buildK3Noter used to fetch the current-period full TB a third time;
    // it now reuses the statement batch's rows.
    const currentPeriodCalls = mockedTrialBalance.mock.calls.filter((call) => call[2] === 'fp1')
    expect(currentPeriodCalls).toHaveLength(2)

    // Deep-equality against the output captured from the sequential
    // implementation: same rows, same note numbering, same warning order.
    expect(data.forvaltningsberattelse.flerarsoversikt).toEqual(
      multiYearSnapshot.flerarsoversikt,
    )
    expect(data.noter).toEqual(multiYearSnapshot.noter)
    expect(data.warnings).toEqual(multiYearSnapshot.warnings)
  })
})

describe('buildArsredovisningData: an overview year whose trial balance fails to load (K3)', () => {
  const FOUR_PERIODS = [
    { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
    { id: 'fpA', name: '2023', period_start: '2023-01-01', period_end: '2023-12-31' },
    { id: 'fpB', name: '2022', period_start: '2022-01-01', period_end: '2022-12-31' },
  ]

  it('leaves that year\'s figures out and keeps a year\'s real 0', async () => {
    mockFetchAllRows.mockResolvedValue(FOUR_PERIODS)
    const standard = mockedTrialBalance.getMockImplementation()!
    mockedTrialBalance.mockImplementation(async (client, companyId, periodId, opts) => {
      if (periodId === 'fpB') throw new Error('trial balance failed')
      return standard(client, companyId, periodId, opts)
    })
    const supabase = makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    const year = (name: string) => data.forvaltningsberattelse.flerarsoversikt.find((row) => row.year === name)
    // 2022 failed to load: no figures, so the PDF prints "-" and the iXBRL
    // document tags none. 2023 loaded with no assets: a real 0.
    expect(year('2022')).toEqual({ year: '2022', net_revenue: null, result_after_financial: null, soliditet_pct: null })
    expect(year('2023')).toMatchObject({ balance_sheet_total: 0 })
  })
})

describe('buildArsredovisningData: the resultatdisposition beside the balance sheet', () => {
  // 137 000 kr balanserade vinstmedel (2098) and a fond för verkligt värde
  // (2096) of 700.50 kr: K2 presents them as one post, K3 as two.
  const tbRow = (account: string, debitNet: number): TrialBalanceRow => ({
    account_number: account,
    account_name: account,
    account_class: Number(account[0]),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: 0,
    period_credit: 0,
    closing_debit: Math.max(debitNet, 0),
    closing_credit: Math.max(-debitNet, 0),
  })
  const BALANCES = [tbRow('1930', 199_999.5), tbRow('2081', -25_000), tbRow('2096', -700.5), tbRow('2098', -137_000)]

  beforeEach(() => {
    mockedTrialBalance.mockImplementation(async (_client, _companyId, _periodId, opts) => ({
      rows: [...BALANCES, opts?.closingEntry === 'include' ? tbRow('2099', -37_299) : tbRow('3001', -37_299)],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))
  })

  const equityRow = (data: ArsredovisningData, label: string) =>
    data.balansrakning.equity_liabilities.find((row) => row.label === label)?.current

  it('K3: states the balanserat resultat of the K3 balance sheet, the one value the iXBRL document tags', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(equityRow(data, 'Fond för verkligt värde')).toBe(701)
    expect(equityRow(data, 'Balanserat resultat')).toBe(137_000)
    expect(data.forvaltningsberattelse.resultatdisposition_amounts).toMatchObject({
      retained_earnings: 137_000,
      current_year_result: 37_299,
      total: equityRow(data, 'Summa fritt eget kapital'),
    })
  })

  it('K2: states the one post that holds both', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(equityRow(data, 'Balanserat resultat')).toBe(137_701)
    expect(data.forvaltningsberattelse.resultatdisposition_amounts).toMatchObject({
      retained_earnings: 137_701,
      current_year_result: 37_299,
      total: 175_000,
    })
  })
})

describe('buildArsredovisningData: comparison year without bookkeeping', () => {
  // A previous year that exists but holds no entries in Accounted (done in
  // another system, klarmarkerad here) gives an all-zero comparison column.
  // ÅRL 3 kap. 5 § requires the prior year's amount per post, so the report
  // must say why the column reads 0 kr and where the fix lives.
  const TWO_PERIODS = [
    { id: 'fp1', name: 'Räkenskapsår 2025/2026', period_start: '2025-09-01', period_end: '2026-08-31' },
    { id: 'fp0', name: 'Räkenskapsår 2024/2025', period_start: '2024-06-03', period_end: '2025-08-31' },
  ]
  const EMPTY_TB = { rows: [], totalDebit: 0, totalCredit: 0, isBalanced: true }

  it('warns when the previous year has no entries at all', async () => {
    mockFetchAllRows.mockResolvedValue(TWO_PERIODS)
    const standard = await mockedTrialBalance.getMockImplementation()
    mockedTrialBalance.mockImplementation(async (client, companyId, periodId, opts) =>
      periodId === 'fp0' ? EMPTY_TB : standard!(client, companyId, periodId, opts),
    )
    const supabase = makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fp0', period: TWO_PERIODS[0] })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    const warning = data.warnings.find((w) => w.startsWith('Föregående räkenskapsår'))
    expect(warning).toBeDefined()
    expect(warning).toContain('Räkenskapsår 2024/2025')
    expect(warning).toContain('saknar bokföring i Accounted')
    expect(warning).toContain('Inställningar > Bokföring och skatt > Räkenskapsår')
    // The comparison year is still there: the column reads 0 kr, not "none".
    expect(data.previous_period?.name).toBe('Räkenskapsår 2024/2025')
  })

  it('stays silent when the previous year carries balances', async () => {
    mockFetchAllRows.mockResolvedValue(TWO_PERIODS)
    const supabase = makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fp0', period: TWO_PERIODS[0] })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    expect(data.warnings.find((w) => w.startsWith('Föregående räkenskapsår'))).toBeUndefined()
  })
})

describe('buildArsredovisningData: comparison year never closed in the books (crm#1080)', () => {
  // 2024 was closed in another system and came in without its closing entry:
  // the 40 000 kr result is still on the result accounts, 2099 is empty. 2025
  // is closed here. Every consumer below reads the one mapping, so the
  // statements, the flerårsöversikt and the K3 equity statement agree.
  const TWO_YEARS = [
    { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
  ]
  const NEVER_CLOSED = { full: PREVIOUS.preClosing, preClosing: PREVIOUS.preClosing }
  // Equity at each year's start (credit): 2024 opened on 25 000 + 60 000; 2025
  // opened with the 2024 result still on 2099, as the other system's IB left it.
  const EQUITY_OPENING: Record<string, Record<string, number>> = {
    fp0: { '2081': 25_000, '2091': 60_000 },
    fp1: { '2081': 25_000, '2091': 60_000, '2099': 40_000 },
  }
  const tbRows = (rows: TrialBalanceRowLike[], periodId: string): TrialBalanceRow[] =>
    rows.map((r) => ({
      ...r,
      account_class: Number(r.account_number[0]),
      opening_debit: 0,
      opening_credit: EQUITY_OPENING[periodId]?.[r.account_number] ?? 0,
      period_debit: 0,
      period_credit: 0,
    }))
  // 2025's equity verifikat: last year's result balanced, the year closed.
  const EQUITY_ENTRIES = [
    {
      id: 'je-disp',
      voucher_series: 'A',
      voucher_number: 1,
      entry_date: '2025-01-01',
      description: 'Resultatdisposition',
      status: 'posted',
      source_type: 'result_appropriation',
      source_id: null,
      reverses_id: null,
      correction_of_id: null,
      lines: [
        { id: 'l1', account_number: '2099', debit_amount: 40_000, credit_amount: 0 },
        { id: 'l2', account_number: '2091', debit_amount: 0, credit_amount: 40_000 },
      ],
    },
    {
      id: 'je-close',
      voucher_series: 'A',
      voucher_number: 99,
      entry_date: '2025-12-31',
      description: 'Årets resultat',
      status: 'posted',
      source_type: 'year_end',
      source_id: null,
      reverses_id: null,
      correction_of_id: null,
      lines: [
        { id: 'l3', account_number: '8999', debit_amount: 120_000, credit_amount: 0 },
        { id: 'l4', account_number: '2099', debit_amount: 0, credit_amount: 120_000 },
      ],
    },
  ]

  beforeEach(() => {
    mockFetchAllRows.mockResolvedValue(TWO_YEARS)
    mockedTrialBalance.mockImplementation(async (_client, _companyId, periodId, opts) => {
      const pair = periodId === 'fp0' ? NEVER_CLOSED : CURRENT
      return {
        rows: tbRows(opts.closingEntry === 'include' ? pair.full : pair.preClosing, periodId),
        totalDebit: 0,
        totalCredit: 0,
        isBalanced: true,
      }
    })
  })

  it('K2: the comparison column shows the result and balances, with one notice', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fp0' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    expect(data.balansrakning.total_assets_previous).toBe(253_000)
    expect(data.balansrakning.total_equity_liabilities_previous).toBe(253_000)
    const equityRow = (key: string) =>
      data.balansrakning.equity_liabilities.find((r) => r.semantic_key === key)
    expect(equityRow('balance_sheet_current_year_result')).toMatchObject({
      current: 120_000,
      previous: 40_000,
    })
    expect(equityRow('balance_sheet_equity_total')).toMatchObject({
      current: 245_000,
      previous: 125_000,
    })
    expect(
      data.resultatrakning.find((r) => r.semantic_key === 'income_statement_result'),
    ).toMatchObject({ current: 120_000, previous: 40_000 })
    expect(data.warnings.filter((w) => w.includes('ämförelse'))).toEqual([
      'Jämförelseåret avslutades aldrig i bokföringen: årets resultat (40000 kr) står kvar på resultatkontona. Årets resultat i jämförelseårets balansräkning är därför hämtat från resultaträkningen. Stäm av jämförelsetalen mot föregående års fastställda årsredovisning.',
    ])
    // The current year is as booked: nothing to demand, nothing derived.
    expect(data.balansrakning.total_assets).toBe(380_000)
    expect(data.balansrakning.total_equity_liabilities).toBe(380_000)
    expect(data.warnings.some((w) => w.startsWith('Årets resultat enligt'))).toBe(false)
  })

  it('K2: the flerårsöversikt computes soliditet for that year on the same equity', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fp0' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    // 2024: (125 000 eget kapital + 79,4 % of 30 000 periodiseringsfond) /
    // 253 000. On the booked equity (85 000) it read 43,0 %.
    expect(data.forvaltningsberattelse.flerarsoversikt).toEqual([
      { year: '2024', net_revenue: 500_000, result_after_financial: 60_000, soliditet_pct: 58.8 },
      { year: '2025', net_revenue: 1_000_000, result_after_financial: 151_340, soliditet_pct: 72.8 },
    ])
  })

  it('K3: the flerårsöversikt adds each year\'s balansomslutning, and K2\'s rows stay without it', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    // Summa tillgångar of each year (K3 element list, Förvaltningsberättelse row 59).
    expect(data.forvaltningsberattelse.flerarsoversikt).toEqual([
      { year: '2024', net_revenue: 500_000, result_after_financial: 60_000, soliditet_pct: 58.8, balance_sheet_total: 253_000 },
      { year: '2025', net_revenue: 1_000_000, result_after_financial: 151_340, soliditet_pct: 72.8, balance_sheet_total: 380_000 },
    ])
    expect(data.balansrakning.total_assets).toBe(380_000)

    const k2 = makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fp0' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const k2Data = await buildArsredovisningData(k2, 'co1', 'fp1')
    expect(k2Data.forvaltningsberattelse.flerarsoversikt.every((row) => !('balance_sheet_total' in row))).toBe(true)
  })

  it('K3: reads the transition voucher as the effect of a change of principle, and hands the transition to the checks (K3 35.11)', async () => {
    const transitionVoucher = {
      id: 'je-k3',
      voucher_series: 'A',
      voucher_number: 2,
      entry_date: '2025-01-01',
      description: 'Övergång till K3',
      status: 'posted',
      source_type: 'system',
      source_id: null,
      reverses_id: null,
      correction_of_id: null,
      // An adjustment of 12 500 kr with its opening deferred tax on 2240
      // (20,6 %, 2 575 kr), so 9 925 kr reaches equity (K3 35.11).
      lines: [
        { id: 'l5', account_number: '1790', debit_amount: 12_500, credit_amount: 0 },
        { id: 'l6', account_number: '2091', debit_amount: 0, credit_amount: 9_925 },
        { id: 'l7', account_number: '2240', debit_amount: 0, credit_amount: 2_575 },
      ],
    }
    const equityEntries = [...EQUITY_ENTRIES, transitionVoucher]
    const row = {
      id: 'transition-1',
      fiscal_period_id: 'fp1',
      deferred_tax_relief: false,
      relief_rules: ['35.22'],
      changed_principles: 'Byggnader skrivs av per komponent.',
      journal_entry_id: 'je-k3',
      opening_deferred_tax: 2_575,
      deferred_tax_items: [{ kind: 'manual', label: 'Pågående arbeten', carrying_amount: 12_500, tax_value: 0, temporary_difference: 12_500, tax_rate: 0.206, deferred_tax: 2_575 }],
      committed_at: '2025-02-01T00:00:00Z',
      journal_entry: { status: 'posted', entry_date: '2025-01-01' },
    }
    const build = (k3Transition: Record<string, unknown> | null, accountingFramework: 'k2' | 'k3' = 'k3') =>
      buildArsredovisningReport(
        // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
        makeSupabase({ accountingFramework, previousPeriodId: 'fp0', equityEntries, k3Transition }),
        'co1',
        'fp1',
      )

    // Not a transition the books record: the person classifies it.
    const unread = await build(null)
    expect(unread.data.equity_specification!.current.unclassified.map((entry) => entry.journal_entry_id)).toEqual(['je-k3'])
    expect(unread.k3?.facts.transition).toBeNull()

    const read = await build(row)
    const spec = read.data.equity_specification!
    expect(spec.current.unclassified).toEqual([])
    expect(spec.current.posts.find((post) => post.concept === 'BalanseratResultat')?.movements).toMatchObject({
      andrad_redovisningsprincip: 9_925,
    })
    expect(read.k3?.facts.equityKinds).toContain('andrad_redovisningsprincip')
    expect(read.k3?.facts.transition).toEqual({
      this_year: true,
      earlier: false,
      year_name: null,
      committed: true,
      journal_entry_id: 'je-k3',
      voucher_date: '2025-01-01',
      transition_date: '2025-01-01',
      deferred_tax_relief: false,
      relief_rules: ['35.22'],
      changed_principles: 'Byggnader skrivs av per komponent.',
    })
    expect(k3TransitionIssue(read.k3!.facts.transition)).toBeNull()

    // A K2 report reads no transition: the verifikat reads as it did.
    const k2 = await build(row, 'k2')
    expect(k2.k3 ?? null).toBeNull()
    expect(k2.data.equity_specification!.current.posts.some((post) => 'andrad_redovisningsprincip' in post.movements)).toBe(false)

    // Its voucher moved to 1 July by an inline rättelse of its date: no
    // adjustment of the opening balance, and the year waits for a storno and
    // the transition booked again (K3 35.7 andra stycket, 35.11).
    const movedVoucher = { ...transitionVoucher, entry_date: '2025-07-01' }
    const moved = await buildArsredovisningReport(
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      makeSupabase({
        accountingFramework: 'k3',
        previousPeriodId: 'fp0',
        equityEntries: [...EQUITY_ENTRIES, movedVoucher],
        k3Transition: { ...row, journal_entry: { status: 'posted', entry_date: '2025-07-01' } },
      }),
      'co1',
      'fp1',
    )
    const movedSpec = moved.data.equity_specification!
    expect(movedSpec.current.unclassified.map((entry) => entry.journal_entry_id)).toEqual(['je-k3'])
    expect(movedSpec.current.posts.some((post) => 'andrad_redovisningsprincip' in post.movements)).toBe(false)
    expect(moved.k3?.facts.transition).toMatchObject({ committed: true, voucher_date: '2025-07-01', transition_date: '2025-01-01' })
    const waits = k3TransitionIssue(moved.k3!.facts.transition)
    expect(waits).toMatchObject({ code: 'AR-K3-TRANSITION-MISSING', severity: 'error', section: 'scope' })
    expect(waits?.message).toMatch(/verifikat daterat 2025-07-01, men övergången görs per räkenskapsårets första dag, 2025-01-01 \(K3 punkt 35\.7 andra stycket\)/)
    expect(waits?.remediation).toBe('Vänd verifikatet med storno och bokför sedan övergången på nytt i bokslutet, steg Kontroll.')
  })

  it('K3: reads a transition reversed and booked again as one change of principle, its first voucher and that storno netting to nothing (K3 35.11)', async () => {
    // Booked, reversed with storno (which opens the transition again) and
    // booked again: the transition records only the second voucher
    // (commit_k3_transition); the first carries the marks every transition
    // voucher carries, and its storno takes its kind.
    const voucher = (id: string, fields: Record<string, unknown>, lines: Array<[string, number, number]>) => ({
      id,
      voucher_series: 'A',
      voucher_number: null,
      entry_date: '2025-01-01',
      description: TRANSITION_DESCRIPTION,
      status: 'posted',
      source_type: 'system',
      source_id: null,
      reverses_id: null,
      correction_of_id: null,
      lines: lines.map(([account_number, debit_amount, credit_amount], index) => ({
        id: `${id}-${index}`,
        account_number,
        debit_amount,
        credit_amount,
      })),
      ...fields,
    })
    const first = voucher('je-k3-first', { voucher_number: 2, status: 'reversed' }, [['1790', 10_000, 0], ['2091', 0, 10_000]])
    const storno = voucher(
      'je-k3-first-storno',
      { voucher_number: 3, entry_date: '2025-02-01', source_type: 'storno', description: `Storno: ${TRANSITION_DESCRIPTION}`, reverses_id: 'je-k3-first' },
      [['1790', 0, 10_000], ['2091', 10_000, 0]],
    )
    const again = voucher('je-k3', { voucher_number: 4 }, [['1790', 12_500, 0], ['2091', 0, 9_925], ['2240', 0, 2_575]])
    const row = {
      id: 'transition-1',
      fiscal_period_id: 'fp1',
      deferred_tax_relief: false,
      relief_rules: [],
      changed_principles: 'Byggnader skrivs av per komponent.',
      journal_entry_id: 'je-k3',
      opening_deferred_tax: 2_575,
      deferred_tax_items: [{ kind: 'manual', label: 'Pågående arbeten', carrying_amount: 12_500, tax_value: 0, temporary_difference: 12_500, tax_rate: 0.206, deferred_tax: 2_575 }],
      committed_at: '2025-03-01T00:00:00Z',
      journal_entry: { status: 'posted', entry_date: '2025-01-01' },
    }
    const report = await buildArsredovisningReport(
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0', equityEntries: [...EQUITY_ENTRIES, first, storno, again], k3Transition: row }),
      'co1',
      'fp1',
    )
    const spec = report.data.equity_specification!
    expect(spec.current.unclassified).toEqual([])
    expect(report.k3?.facts.equityUnclassified).toEqual([])
    expect(spec.current.posts.find((post) => post.concept === 'BalanseratResultat')?.movements).toMatchObject({
      andrad_redovisningsprincip: 9_925,
    })
  })

  it('K3: the equity specification opens on the derived equity and reads the year from its verifikat', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0', equityEntries: EQUITY_ENTRIES })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    // Opening on the comparison column (the 40 000 kr result derived for
    // 2024); the year's movements from its two verifikat. Read as booked the
    // opening was 85 000 and the old statement printed the gap as a
    // nyemission that never took place.
    const spec = data.equity_specification!
    expect(spec.current.posts.map(({ concept, opening, movements, closing }) => ({ concept, opening, movements, closing }))).toEqual([
      { concept: 'Aktiekapital', opening: 25_000, movements: {}, closing: 25_000 },
      { concept: 'BalanseratResultat', opening: 60_000, movements: { resultatdisposition: 40_000 }, closing: 100_000 },
      {
        concept: 'AretsResultatEgetKapital',
        opening: 40_000,
        movements: { resultatdisposition: -40_000, arets_resultat: 120_000 },
        closing: 120_000,
      },
    ])
    expect(spec.current.totals).toMatchObject({ opening: 125_000, closing: 245_000 })
    // 2024 was never closed here: its result is the derived one.
    expect(spec.previous?.derived).toBe(true)
    expect(spec.previous?.totals.movements).toEqual({ arets_resultat: 40_000 })
    expect(spec.integrity_issues).toEqual([])
  })
})

describe('buildArsredovisningData: comparison year from an SIE balance file', () => {
  // 2024 came in as a Fortnox saldofil: #IB, #UB and #RES, no #VER. The books
  // hold its ingående balans and nothing else, so read from the books the
  // comparison column would end where 2024 began. Its figures come from the
  // file instead, the same as PREVIOUS (the year as booked elsewhere).
  const TWO_YEARS = [
    { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' },
  ]
  const FILE = [
    '#FLAGGA 0', '#PROGRAM "Fortnox" 3.0', '#SIETYP 4', '#FNAMN "Testbolaget AB"', '#RAR 0 20240101 20241231',
    '#KONTO 1220 "Inventarier"', '#KONTO 1229 "Ack avskrivningar"', '#KONTO 1910 "Bank"',
    '#KONTO 2081 "Aktiekapital"', '#KONTO 2091 "Balanserad vinst"', '#KONTO 2110 "Periodiseringsfond"',
    '#KONTO 2440 "Leverantörsskulder"', '#KONTO 2510 "Skatteskulder"', '#KONTO 2610 "Utgående moms"',
    '#KONTO 2941 "Upplupna sociala avgifter"', '#KONTO 3010 "Försäljning"', '#KONTO 4310 "Inköp"',
    '#KONTO 5010 "Lokalhyra"', '#KONTO 7010 "Löner"', '#KONTO 7832 "Avskrivningar"',
    '#KONTO 8410 "Räntekostnader"', '#KONTO 8910 "Skatt"',
    '#IB 0 1910 85000.00', '#IB 0 2081 -25000.00', '#IB 0 2091 -60000.00',
    '#UB 0 1220 80000.00', '#UB 0 1229 -12000.00', '#UB 0 1910 185000.00', '#UB 0 2081 -25000.00',
    '#UB 0 2091 -60000.00', '#UB 0 2110 -30000.00', '#UB 0 2440 -25000.00', '#UB 0 2510 -15000.00',
    '#UB 0 2610 -8000.00', '#UB 0 2941 -50000.00',
    '#RES 0 3010 -500000.00', '#RES 0 4310 200000.00', '#RES 0 5010 80000.00', '#RES 0 7010 150000.00',
    '#RES 0 7832 8000.00', '#RES 0 8410 2000.00', '#RES 0 8910 20000.00',
  ].join('\n')
  const HASH = createHash('sha256').update(FILE).digest('hex')
  const PATH = `co1/sie-jobs/${HASH}.se`
  const SOURCE_ACCOUNTS = ['1220', '1229', '1910', '2081', '2091', '2110', '2440', '2510', '2610', '2941',
    '3010', '4310', '5010', '7010', '7832', '8410', '8910']
  const IMPORT = {
    id: 'imp0',
    company_id: 'co1',
    fiscal_period_id: 'fp0',
    filename: 'saldo-2024.se',
    job_state: 'completed',
    // The import's own ingående balans verifikat.
    transactions_count: 1,
    file_storage_path: PATH,
    file_hash: HASH,
    manifest: {
      input: {
        sourceHash: HASH,
        mappings: SOURCE_ACCOUNTS.map((account) => ({
          sourceAccount: account, sourceName: account, targetAccount: account === '1910' ? '1930' : account,
          targetName: account, confidence: 1, matchType: 'exact', isOverride: false,
        })),
      },
    },
  }
  // The year's books: the import's ingående balans, no activity.
  const IB_ONLY: TrialBalanceRow[] = [
    ['1930', 'Bank', 85_000, 0],
    ['2081', 'Aktiekapital', 0, 25_000],
    ['2091', 'Balanserad vinst', 0, 60_000],
  ].map(([account_number, account_name, debit, credit]) => ({
    account_number: account_number as string,
    account_name: account_name as string,
    account_class: 1,
    opening_debit: debit as number,
    opening_credit: credit as number,
    period_debit: 0,
    period_credit: 0,
    closing_debit: debit as number,
    closing_credit: credit as number,
  }))

  beforeEach(() => {
    mockFetchAllRows.mockResolvedValue(TWO_YEARS)
    mockedTrialBalance.mockImplementation(async (_client, _companyId, periodId, opts) => ({
      rows:
        periodId === 'fp0'
          ? IB_ONLY
          : (opts.closingEntry === 'include' ? CURRENT.full : CURRENT.preClosing).map((r) => ({
              ...r,
              account_class: Number(r.account_number[0]),
              opening_debit: 0,
              opening_credit: 0,
              period_debit: 0,
              period_credit: 0,
            })),
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))
  })

  it("reads the comparison column from the file's closing balances and result, and says so", async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k2', previousPeriodId: 'fp0', sieImports: [IMPORT], sieFiles: { [PATH]: FILE },
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    expect(data.balansrakning.total_assets_previous).toBe(253_000)
    expect(data.balansrakning.total_equity_liabilities_previous).toBe(253_000)
    const equityRow = (key: string) =>
      data.balansrakning.equity_liabilities.find((r) => r.semantic_key === key)
    expect(equityRow('balance_sheet_current_year_result')).toMatchObject({ previous: 40_000 })
    expect(equityRow('balance_sheet_equity_total')).toMatchObject({ previous: 125_000 })
    expect(
      data.resultatrakning.find((r) => r.semantic_key === 'income_statement_result'),
    ).toMatchObject({ current: 120_000, previous: 40_000 })
    expect(data.warnings).toContain(
      "Räkenskapsåret 2024 har bara ingående balanser i Accounted, så dess belopp är hämtade ur den importerade SIE-filens utgående balanser och resultat (saldo-2024.se). Stäm av jämförelsesiffrorna mot föregående års fastställda årsredovisning.",
    )
  })

  it('keeps the books when the year has no balance-file import in place', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fp0' })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    expect(data.balansrakning.total_assets_previous).toBe(85_000)
    expect(data.warnings.some((w) => w.includes('SIE-filen'))).toBe(false)
  })

  it('blocks the report when the archived file cannot be read', async () => {
    const supabase = makeSupabase({ accountingFramework: 'k2', previousPeriodId: 'fp0', sieImports: [IMPORT] })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    expect(data.errors).toContain(
      'Den importerade SIE-filen för räkenskapsåret 2024 (saldo-2024.se) kunde inte läsas, så årets jämförelsesiffror kan inte tas fram. Försök igen, och kontakta supporten om felet kvarstår.',
    )
  })

  it("says why when the year's import cannot give its figures", async () => {
    const supabase = makeSupabase({
      accountingFramework: 'k2', previousPeriodId: 'fp0', sieImports: [IMPORT, { ...IMPORT, id: 'imp1' }],
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')

    expect(data.balansrakning.total_assets_previous).toBe(85_000)
    expect(data.errors).toBeUndefined()
    expect(data.warnings).toContain(
      'Räkenskapsåret 2024 har bara ingående balanser i Accounted, så dess belopp visar årets ingående balanser och ett resultat på 0 kr. Den importerade SIE-filen (saldo-2024.se, saldo-2024.se) kan inte användas i stället: flera importer ligger kvar för året. Bokför året eller importera det med verifikationer innan årsredovisningen lämnas in.',
    )
  })

  describe("the comparison year's changes in equity (K3 prints them, K2 does not)", () => {
    // 2024 in a balance file with what moved its equity: 2023's result of
    // 30 000 (#RES -1) balanced in ny räkning, a dividend of 12 000 paid from
    // 2091, an aktieägartillskott of 10 000 on 2093, a nyemission of 5 000,
    // and the year's result of 40 000 closed to 2099 (8999).
    const EQUITY_FILE = [
      '#FLAGGA 0', '#PROGRAM "Fortnox" 3.0', '#SIETYP 4', '#FNAMN "Testbolaget AB"', '#RAR 0 20240101 20241231',
      '#RAR -1 20230101 20231231',
      '#KONTO 1910 "Bank"', '#KONTO 2081 "Aktiekapital"', '#KONTO 2091 "Balanserad vinst"',
      '#KONTO 2093 "Erhållna aktieägartillskott"', '#KONTO 2099 "Årets resultat"', '#KONTO 3010 "Försäljning"',
      '#KONTO 5010 "Lokalhyra"', '#KONTO 8999 "Årets resultat"',
      '#IB 0 1910 85000.00', '#IB 0 2081 -20000.00', '#IB 0 2091 -35000.00', '#IB 0 2099 -30000.00',
      '#UB 0 1910 128000.00', '#UB 0 2081 -25000.00', '#UB 0 2091 -53000.00', '#UB 0 2093 -10000.00',
      '#UB 0 2099 -40000.00',
      '#RES 0 3010 -100000.00', '#RES 0 5010 60000.00', '#RES 0 8999 40000.00',
      '#RES -1 3010 -80000.00', '#RES -1 5010 50000.00', '#RES -1 8999 30000.00',
    ].join('\n')
    const EQUITY_HASH = createHash('sha256').update(EQUITY_FILE).digest('hex')
    const EQUITY_PATH = `co1/sie-jobs/${EQUITY_HASH}.se`
    const EQUITY_IMPORT = {
      ...IMPORT,
      file_storage_path: EQUITY_PATH,
      file_hash: EQUITY_HASH,
      manifest: {
        input: {
          sourceHash: EQUITY_HASH,
          mappings: ['1910', '2081', '2091', '2093', '2099', '3010', '5010', '8999'].map((account) => ({
            sourceAccount: account, sourceName: account, targetAccount: account === '1910' ? '1930' : account,
            targetName: account, confidence: 1, matchType: 'exact', isOverride: false,
          })),
        },
      },
    }
    const EQUITY_IB: TrialBalanceRow[] = [
      ['1930', 'Bank', 85_000, 0],
      ['2081', 'Aktiekapital', 0, 20_000],
      ['2091', 'Balanserad vinst', 0, 35_000],
      ['2099', 'Årets resultat', 0, 30_000],
    ].map(([account_number, account_name, debit, credit]) => ({
      account_number: account_number as string,
      account_name: account_name as string,
      account_class: Number((account_number as string)[0]),
      opening_debit: debit as number,
      opening_credit: credit as number,
      period_debit: 0,
      period_credit: 0,
      closing_debit: debit as number,
      closing_credit: credit as number,
    }))
    const STATED = {
      Aktiekapital: { nyemission: 5_000 },
      BalanseratResultat: { utdelning: -12_000, aktieagartillskott: 10_000 },
    }
    const build = async (accountingFramework: 'k2' | 'k3', narrativeFields: Record<string, unknown>) => {
      const supabase = makeSupabase({
        accountingFramework, previousPeriodId: 'fp0', sieImports: [EQUITY_IMPORT], sieFiles: { [EQUITY_PATH]: EQUITY_FILE },
        narrativeFields,
      })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      return buildArsredovisningData(supabase, 'co1', 'fp1')
    }
    const movementsOf = (year: { posts: Array<{ concept: string; movements: object }> } | null | undefined) =>
      Object.fromEntries((year?.posts ?? []).map((post) => [post.concept, post.movements]))
    const comparisonWarnings = (warnings: string[]) => warnings.filter((w) => w.includes('(2024)'))

    beforeEach(() => {
      mockedTrialBalance.mockImplementation(async (_client, _companyId, periodId, opts) => ({
        rows:
          periodId === 'fp0'
            ? EQUITY_IB
            : (opts.closingEntry === 'include' ? CURRENT.full : CURRENT.preClosing).map((r) => ({
                ...r,
                account_class: Number(r.account_number[0]),
                opening_debit: 0,
                opening_credit: 0,
                period_debit: 0,
                period_credit: 0,
              })),
        totalDebit: 0,
        totalCredit: 0,
        isBalanced: true,
      }))
    })

    it("K3: derives the year's result and the disposition from the file, and asks for the rest per post", async () => {
      const data = await build('k3', { equity_statement_separate: true })
      const previous = data.equity_specification?.previous
      expect(movementsOf(previous)).toEqual({
        Aktiekapital: { ovrigt: 5_000 },
        BalanseratResultat: { resultatdisposition: 30_000, ovrigt: -2_000 },
        AretsResultatEgetKapital: { resultatdisposition: -30_000, arets_resultat: 40_000 },
      })
      expect(previous?.balance_file?.posts.map((post) => [post.concept, post.unexplained])).toEqual([
        ['Aktiekapital', 5_000],
        ['BalanseratResultat', -2_000],
      ])
      // One coded issue per post (completeness.ts raises them, the nine steps show them in Noter), no report warning.
      expect(comparisonWarnings(data.warnings)).toEqual([])
      const issues = balanceFileEquityIssues(data.equity_specification)
      expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-EQUITY-PREVIOUS-YEAR-UNSTATED', 'AR-K3-EQUITY-PREVIOUS-YEAR-UNSTATED'])
      expect(issues[0].message).toContain('Aktiekapital (2024): 5\u00a0000 kr av årets förändring framgår inte av SIE-filen')
      expect(issues[1].message).toContain('Balanserat resultat (2024): \u22122\u00a0000 kr av årets förändring framgår inte av SIE-filen')
      expect(issues[1].remediation).toContain('Jämförelseårets förändringar i eget kapital')
      expect(data.disclosures).not.toHaveProperty('previous_year_equity_movements')
    })

    it('K3: shows the stated movements once each post ties, with nothing left to warn about', async () => {
      const data = await build('k3', { equity_statement_separate: true, previous_year_equity_movements: STATED })
      expect(movementsOf(data.equity_specification?.previous)).toEqual({
        Aktiekapital: { nyemission: 5_000 },
        BalanseratResultat: { resultatdisposition: 30_000, utdelning: -12_000, aktieagartillskott: 10_000 },
        AretsResultatEgetKapital: { resultatdisposition: -30_000, arets_resultat: 40_000 },
      })
      expect(comparisonWarnings(data.warnings)).toEqual([])
      expect(balanceFileEquityIssues(data.equity_specification)).toEqual([])
      expect(data.disclosures.previous_year_equity_movements).toEqual(STATED)
    })

    it('K3: raises nothing of the comparison year while the specification sits in the förvaltningsberättelse', async () => {
      const data = await build('k3', { equity_statement_separate: false })
      expect(comparisonWarnings(data.warnings)).toEqual([])
      expect(balanceFileEquityIssues(data.equity_specification)).toEqual([])
      expect(data.equity_specification?.previous?.balance_file?.posts).toHaveLength(2)
    })

    it('K2 (pin: K2 output does not change): reads the year as before and ignores stated movements', async () => {
      const data = await build('k2', { previous_year_equity_movements: STATED })
      const previous = data.equity_specification?.previous
      expect(movementsOf(previous)).toEqual({
        Aktiekapital: { ovrigt: 5_000 },
        BalanseratResultat: { ovrigt: 28_000 },
        AretsResultatEgetKapital: { ovrigt: 10_000 },
      })
      expect(previous).not.toHaveProperty('balance_file')
      expect(balanceFileEquityIssues(data.equity_specification)).toEqual([])
      expect(comparisonWarnings(data.warnings)).toEqual([
        'Aktiekapital (2024): 5\u00a0000 kr av årets förändring kunde inte knytas till något verifikat och visas som Övriga förändringar. Kontrollera bokföringen av eget kapital.',
        'Balanserat resultat (2024): 28\u00a0000 kr av årets förändring kunde inte knytas till något verifikat och visas som Övriga förändringar. Kontrollera bokföringen av eget kapital.',
        'Årets resultat (2024): 10\u00a0000 kr av årets förändring kunde inte knytas till något verifikat och visas som Övriga förändringar. Kontrollera bokföringen av eget kapital.',
      ])
      expect(data.disclosures).not.toHaveProperty('previous_year_equity_movements')
    })
  })

  it("tells K3's size class (eligibility.ts) when the year's figures are not its own", async () => {
    const gap = async (sieImports: unknown[], sieFiles?: Record<string, string>) => {
      const supabase = makeSupabase({ accountingFramework: 'k3', previousPeriodId: 'fp0', sieImports, sieFiles })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      return (await buildArsredovisningReport(supabase, 'co1', 'fp1')).k3?.previousYearGap
    }
    // The file cannot be used: the year reads as it began, with a result of 0 kr.
    expect(await gap([IMPORT, { ...IMPORT, id: 'imp1' }])).toBe('opening_balances')
    expect(await gap([IMPORT])).toBe('unreadable')
    // The file gives the year's figures.
    expect(await gap([IMPORT], { [PATH]: FILE })).toBeNull()
  })
})

describe('buildArsredovisningData: medelantal anställda missing vs zero (feedback seq 366434)', () => {
  /** A year's salary on 7210, which the closing entry has taken to 0 in the full trial balance. */
  function plantSalaryYear() {
    mockedTrialBalance.mockImplementation(async (_supabase, _companyId, _periodId, options) => {
      const closed = options?.closingEntry === 'include'
      return {
        rows: [
          {
            account_number: '7210',
            account_name: 'Löner till tjänstemän',
            account_class: 7,
            opening_debit: 0,
            opening_credit: 0,
            period_debit: 480_000,
            period_credit: closed ? 480_000 : 0,
            closing_debit: closed ? 0 : 480_000,
            closing_credit: 0,
          },
        ],
        totalDebit: 480_000,
        totalCredit: 480_000,
        isBalanced: true,
      }
    })
  }

  it.each(['k2', 'k3'] as const)(
    '%s: salary posted, no employees, no override: the note says the figure is missing',
    async (framework) => {
      plantSalaryYear()
      const supabase = makeSupabase({ accountingFramework: framework })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Medelantal anställda')
      expect(note?.body).toBe(
        'Uppgift om medelantal anställda saknas: ange antalet under Årsredovisning (not Medelantal anställda).',
      )
    },
  )

  it.each(['k2', 'k3'] as const)(
    '%s: an explicit override of 0 next to posted salary is the user\'s figure: the note says 0, not that nobody was employed',
    async (framework) => {
      plantSalaryYear()
      const supabase = makeSupabase({ accountingFramework: framework, medelantalOverride: 0 })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Medelantal anställda')
      expect(note?.body).toBe('Under räkenskapsåret har medeltalet anställda uppgått till 0.')
    },
  )

  it.each(['k2', 'k3'] as const)(
    '%s: no salary posted and no employees still reads "inga anställda"',
    async (framework) => {
      const supabase = makeSupabase({ accountingFramework: framework })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Medelantal anställda')
      expect(note?.body).toBe('Bolaget har inte haft några anställda under räkenskapsåret.')
    },
  )

  it('medelantalNote: an average of 0 with someone employed in the year is a figure, not "inga anställda"', () => {
    expect(medelantalNote({ figure: 0, employed: true }, 'aktiebolag')?.body).toBe(
      'Under räkenskapsåret har medeltalet anställda uppgått till 0.',
    )
    expect(medelantalNote({ figure: 0, employed: false }, 'ekonomisk_forening')?.body).toBe(
      'Föreningen har inte haft några anställda under räkenskapsåret.',
    )
  })

  it('medelantalNote: a form that prepares no årsredovisning has it only with a figure to give', () => {
    expect(medelantalNote({ figure: 2, employed: true }, 'enskild_firma')?.body).toContain('uppgått till 2.')
    expect(medelantalNote({ figure: 0, employed: false }, 'enskild_firma')).toBeNull()
    expect(medelantalNote({ figure: null, employed: true }, 'enskild_firma')).toBeNull()
  })
})

describe('buildArsredovisningData: finansiella anläggningstillgångar (ÅRL 5 kap. 8 §)', () => {
  const plain = (text: string | undefined) => text?.replace(/\u00a0/g, ' ')

  function row(account_number: string, account_name: string, opening: number, debit: number, credit: number): TrialBalanceRow {
    const closing = opening + debit - credit
    return {
      account_number,
      account_name,
      account_class: 1,
      opening_debit: Math.max(0, opening),
      opening_credit: Math.max(0, -opening),
      period_debit: debit,
      period_credit: credit,
      closing_debit: Math.max(0, closing),
      closing_credit: Math.max(0, -closing),
    }
  }

  function plantYear(rows: TrialBalanceRow[]) {
    mockedTrialBalance.mockResolvedValue({ rows, totalDebit: 0, totalCredit: 0, isBalanced: true })
  }

  it.each(['k2', 'k3'] as const)(
    '%s: a kapitalförsäkring partly withdrawn and written down has its note, tied to the balansräkning and referred to there',
    async (framework) => {
      plantYear([
        row('1385', 'Kapitalförsäkring', 100_000, 0, 90_000),
        row('1389', 'Ackumulerade nedskrivningar av andra långfristiga fordringar', 0, 0, 1_500),
      ])
      const supabase = makeSupabase({ accountingFramework: framework })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      const note = data.noter.find((n) => n.title === 'Finansiella anläggningstillgångar')
      expect(plain(note?.body)).toBe(
        [
          'Andra långfristiga fordringar',
          '  Ingående anskaffningsvärde: 100 000 kr',
          '  Tillkommande: 0 kr',
          '  Avgående: \u221290 000 kr',
          '  Utgående anskaffningsvärde: 10 000 kr',
          '  Ingående nedskrivningar: 0 kr',
          '  Årets nedskrivningar: \u22121 500 kr',
          '  Återförda och avgående nedskrivningar: 0 kr',
          '  Utgående nedskrivningar: \u22121 500 kr',
          '  Utgående redovisat värde: 8 500 kr',
        ].join('\n'),
      )
      expect(note?.posts).toEqual(['AndraLangfristigaFordringar'])
      expect(data.noter.map((n) => n.number)).toEqual(data.noter.map((_, index) => index + 1))
    },
  )

  it.each(['k2', 'k3'] as const)(
    '%s: a verifikat and its storno in the year are neither an acquisition nor a disposal',
    async (framework) => {
      plantYear([row('1385', 'Kapitalförsäkring', 100_000, 45_000, 5_000)])
      const voucher = (id: string, lines: Array<[string, number, number]>, more: Record<string, unknown> = {}) => ({
        id,
        voucher_series: 'A',
        voucher_number: 1,
        entry_date: '2025-05-02',
        description: null,
        source_type: 'manual',
        status: 'posted',
        reverses_id: null,
        lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
        ...more,
      })
      const supabase = makeSupabase({
        accountingFramework: framework,
        equityEntries: [
          voucher('v-wrong', [['1385', 5_000, 0], ['1930', 0, 5_000]], { status: 'reversed' }),
          voucher('v-storno', [['1385', 0, 5_000], ['1930', 5_000, 0]], { source_type: 'storno', reverses_id: 'v-wrong' }),
          voucher('v-right', [['1385', 40_000, 0], ['1930', 0, 40_000]]),
        ],
      })
      // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
      const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
      const body = plain(data.noter.find((n) => n.title === 'Finansiella anläggningstillgångar')?.body)
      expect(body).toContain('  Tillkommande: 40 000 kr')
      expect(body).toContain('  Avgående: 0 kr')
      expect(body).toContain('  Utgående anskaffningsvärde: 140 000 kr')
    },
  )

  it.each(['k2', 'k3'] as const)('%s: a balance moved within the post is no movement, and the report says how it was read', async (framework) => {
    plantYear([row('1380', 'Andra långfristiga fordringar', 500, 0, 500), row('1385', 'Kapitalförsäkring', 0, 500, 0)])
    const supabase = makeSupabase({
      accountingFramework: framework,
      equityEntries: [
        {
          id: 'v-move',
          voucher_series: 'A',
          voucher_number: 12,
          entry_date: '2025-05-02',
          description: null,
          source_type: 'manual',
          status: 'posted',
          reverses_id: null,
          lines: [
            { account_number: '1385', debit_amount: 500, credit_amount: 0 },
            { account_number: '1380', debit_amount: 0, credit_amount: 500 },
          ],
        },
      ],
    })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    const body = plain(data.noter.find((n) => n.title === 'Finansiella anläggningstillgångar')?.body)
    expect(body).toContain('  Tillkommande: 0 kr\n  Avgående: 0 kr')
    expect(data.warnings.filter((w) => w.includes('omföring inom posten'))).toEqual([expect.stringContaining('A12')])
  })

  it.each(['k2', 'k3'] as const)('%s: a company without financial fixed assets has no such note', async (framework) => {
    plantYear([row('1930', 'Företagskonto', 1_000, 500, 0)])
    const supabase = makeSupabase({ accountingFramework: framework })
    // @ts-expect-error: chainable mock isn't fully typed as SupabaseClient
    const data = await buildArsredovisningData(supabase, 'co1', 'fp1')
    expect(data.noter.some((n) => n.title === 'Finansiella anläggningstillgångar')).toBe(false)
  })
})
