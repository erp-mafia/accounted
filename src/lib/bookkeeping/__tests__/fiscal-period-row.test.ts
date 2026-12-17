/**
 * A period read by id comes back with a row, with no such period for this
 * company, or failed. Some builders threw one plain Error for the last two, a
 * 500 at most doors; others answered both with an empty report. Here each builder's real code runs against a company
 * that does not have the period, and against a read that timed out.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// The SIE read lease has tests of its own.
vi.mock('@/lib/import/sie-period-read', () => ({
  withSIEPeriodRead: (_s: unknown, _c: unknown, _p: unknown, read: () => Promise<unknown>) => read(),
}))

import { createTableMockSupabase } from '@/tests/helpers'
import { classifyError } from '@/lib/errors/get-structured-error'
import { buildAccrualsProposal } from '@/lib/bokslut/accruals/accrual-detector'
import { buildArsredovisningReport } from '@/lib/bokslut/arsredovisning/build-data'
import { proposeAnnualPostings } from '@/lib/bokslut/assets/depreciation-engine'
import { loadTaxDepreciationView } from '@/lib/bokslut/assets/tax-depreciation-service'
import { bolagsskattOnLedger, buildDispositionsProposal } from '@/lib/bokslut/dispositions-proposal-builder'
import { loadNeDeclarationInputs } from '@/lib/bokslut/enskild-firma/declaration-inputs'
import { computeEfDeclarationPreview } from '@/lib/bokslut/enskild-firma/ef-declaration-preview'
import { planResultAppropriation } from '@/lib/core/bookkeeping/result-appropriation-service'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { generateBalansrapport } from '@/lib/reports/balansrapport'
import { generateBalanceSheet } from '@/lib/reports/balance-sheet'
import { validateBalanceContinuity } from '@/lib/reports/continuity-check'
import { generateDimensionCross } from '@/lib/reports/dimension-cross'
import { generateDimensionPnl } from '@/lib/reports/dimension-pnl'
import { generateFullArchive } from '@/lib/reports/full-archive-export'
import { generateGeneralLedger, generateGeneralLedgerAccountPage, generateGeneralLedgerOverview } from '@/lib/reports/general-ledger'
import { generateIncomeStatement } from '@/lib/reports/income-statement'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { generateInk3Underlag } from '@/lib/reports/ink3/ink3-engine'
import { generateJournalRegister, generateJournalRegisterPage } from '@/lib/reports/journal-register'
import { generateKassaflodesanalysWithStatement } from '@/lib/reports/kassaflodesanalys'
import { generateMonthlyBreakdown } from '@/lib/reports/monthly-breakdown'
import { generateNEDeclaration } from '@/lib/reports/ne-bilaga/ne-engine'
import { generateResultatrapport } from '@/lib/reports/resultatrapport'
import { generateResultatrapportMonths } from '@/lib/reports/resultatrapport-months'
import { generateSIEExport } from '@/lib/reports/sie-export'
import { reconcileStatements } from '@/lib/reports/statement-reconciliation'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { closePeriod, lockPeriod, reopenExternallyClosedPeriod, unlockPeriod } from '@/lib/core/bookkeeping/period-service'
import { fiscalPeriodOrNull, requireFiscalPeriod } from '../fiscal-period-row'

const NO_ROW = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains 0 rows' }
const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }

/** A company with settings and nothing else, whose period read by id answers `periodError`. */
function companyWithout(periodError: { code: string; message: string }, entityType: string): SupabaseClient {
  const settings = { entity_type: entityType, company_name: 'Testbolaget', org_number: '556677-8899' }
  const { supabase } = createTableMockSupabase({
    company_settings: { data: settings },
    companies: { data: settings },
    fiscal_periods: (calls) =>
      calls.some((call) => call.method === 'eq' && call.args[0] === 'id') ? { data: null, error: periodError } : { data: [] },
  })
  return supabase as unknown as SupabaseClient
}

const C = 'company-1'
const P = '11111111-1111-4111-8111-111111111111'

const BUILDERS: [string, string, (db: SupabaseClient) => Promise<unknown>][] = [
  ['INK2', 'aktiebolag', (db) => generateINK2Declaration(db, C, P)],
  ['NE-bilaga', 'enskild_firma', (db) => generateNEDeclaration(db, C, P)],
  ['INK3', 'ideell_forening', (db) => generateInk3Underlag(db, C, P)],
  ['kassaflödesanalys', 'aktiebolag', (db) => generateKassaflodesanalysWithStatement(db, C, P)],
  ['trial balance', 'aktiebolag', (db) => generateTrialBalance(db, C, P, { closingEntry: 'include' })],
  ['income statement', 'aktiebolag', (db) => generateIncomeStatement(db, C, P)],
  ['balance sheet', 'aktiebolag', (db) => generateBalanceSheet(db, C, P)],
  ['general ledger', 'aktiebolag', (db) => generateGeneralLedger(db, C, P)],
  ['general ledger overview', 'aktiebolag', (db) => generateGeneralLedgerOverview(db, C, P)],
  ['general ledger account page', 'aktiebolag', (db) => generateGeneralLedgerAccountPage(db, C, P, '1930')],
  ['journal register', 'aktiebolag', (db) => generateJournalRegister(db, C, P)],
  ['journal register page', 'aktiebolag', (db) => generateJournalRegisterPage(db, C, P)],
  ['monthly breakdown', 'aktiebolag', (db) => generateMonthlyBreakdown(db, C, P)],
  ['resultatrapport', 'aktiebolag', (db) => generateResultatrapport(db, C, P)],
  ['resultatrapport per month', 'aktiebolag', (db) => generateResultatrapportMonths(db, C, P)],
  ['balansrapport', 'aktiebolag', (db) => generateBalansrapport(db, C, P)],
  ['resultat per dimension', 'aktiebolag', (db) => generateDimensionPnl(db, C, P, '6')],
  ['resultat across two dimensions', 'aktiebolag', (db) => generateDimensionCross(db, C, P, { dimA: '1', dimB: '6' })],
  ['statement reconciliation', 'aktiebolag', (db) => reconcileStatements(db, C, P)],
  ['continuity check', 'aktiebolag', (db) => validateBalanceContinuity(db, C, P)],
  ['SIE export', 'aktiebolag', (db) => generateSIEExport(db, C, { fiscal_period_id: P, company_name: 'Testbolaget', org_number: null })],
  ['full archive of one year', 'aktiebolag', (db) => generateFullArchive(db, C, { scope: 'period', period_id: P })],
  ['accruals', 'aktiebolag', (db) => buildAccrualsProposal(db, C, P)],
  ['årsredovisning', 'aktiebolag', (db) => buildArsredovisningReport(db, C, P)],
  ['depreciation', 'aktiebolag', (db) => proposeAnnualPostings(db, C, P)],
  ['tax depreciation', 'aktiebolag', (db) => loadTaxDepreciationView(db, C, P)],
  ['dispositions', 'aktiebolag', (db) => buildDispositionsProposal(db, C, P)],
  ['bolagsskatt on the ledger', 'aktiebolag', (db) => bolagsskattOnLedger(db, C, P)],
  ['NE inputs', 'enskild_firma', (db) => loadNeDeclarationInputs(db, C, P)],
  ['NE preview', 'enskild_firma', (db) => computeEfDeclarationPreview(db, C, P)],
  ['omföring of the prior result', 'aktiebolag', (db) => planResultAppropriation(db, C, P)],
  ['year-end close', 'aktiebolag', (db) => executeYearEndClosing(db, C, 'user-1', P)],
  ['lock', 'aktiebolag', (db) => lockPeriod(db, C, 'user-1', P)],
  ['unlock', 'aktiebolag', (db) => unlockPeriod(db, C, 'user-1', P)],
  ['close', 'aktiebolag', (db) => closePeriod(db, C, 'user-1', P)],
  ['reopen', 'aktiebolag', (db) => reopenExternallyClosedPeriod(db, C, 'user-1', P)],
]

const thrownBy = (run: Promise<unknown>) => run.then(() => null, (err: unknown) => err)

describe.each(BUILDERS)('%s', (_name, entityType, build) => {
  it('refuses a period the company does not have as PERIOD_NOT_FOUND', async () => {
    const err = await thrownBy(build(companyWithout(NO_ROW, entityType)))
    expect(err).toMatchObject({ code: 'PERIOD_NOT_FOUND', message: 'Fiscal period not found' })
  })

  it('does not call a period read that timed out "not found"', async () => {
    const err = await thrownBy(build(companyWithout(TIMEOUT, entityType)))
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).not.toMatch(/not found/i)
    expect(classifyError(err).code).toBe('TRANSIENT_ERROR')
  })
})

describe('fiscalPeriodOrNull and requireFiscalPeriod', () => {
  it('answer the row', () => {
    expect(requireFiscalPeriod({ data: { id: P }, error: null })).toEqual({ id: P })
    expect(fiscalPeriodOrNull({ data: { id: P }, error: null })).toEqual({ id: P })
  })

  it.each([null, NO_ROW, { code: '22P02', message: 'invalid input syntax for type uuid' }])(
    'read %j as no such period',
    (error) => {
      expect(fiscalPeriodOrNull({ data: null, error })).toBeNull()
      expect(() => requireFiscalPeriod({ data: null, error })).toThrow('Fiscal period not found')
    },
  )
})
