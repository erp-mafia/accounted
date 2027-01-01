import { describe, expect, it, vi } from 'vitest'
import { classifyError, errorResponse } from '@/lib/errors/get-structured-error'
import type { CanonicalAnnualReport } from '../compliance-types'
import {
  annualReportContentHash,
  createAnnualReportVersion,
  listAnnualReportVersions,
} from '../version-service'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { makeInput } from '../../ixbrl/__tests__/fixtures'
import { mapTrialBalancesToK2 } from '../../ixbrl/k2-mapper'
import { buildBrRows, buildRrRows } from '../statement-rows'

function model(signedAt: string | null): CanonicalAnnualReport {
  const full = [
    { account_number: '1930', account_name: 'Bank', closing_debit: 100, closing_credit: 0 },
    { account_number: '2081', account_name: 'Share capital', closing_debit: 0, closing_credit: 80 },
    { account_number: '2099', account_name: 'Current result', closing_debit: 0, closing_credit: 20 },
    { account_number: '3010', account_name: 'Revenue', closing_debit: 20, closing_credit: 20 },
  ]
  const preClosing = [
    { account_number: '1930', account_name: 'Bank', closing_debit: 100, closing_credit: 0 },
    { account_number: '2081', account_name: 'Share capital', closing_debit: 0, closing_credit: 80 },
    { account_number: '3010', account_name: 'Revenue', closing_debit: 0, closing_credit: 20 },
  ]
  const mapping = mapTrialBalancesToK2({ full, preClosing }, null)
  const balanceRows = buildBrRows(mapping)
  return {
    schema_version: '1.0',
    generated_at: '2026-07-21T10:00:00Z',
    company_id: 'company-1',
    fiscal_period_id: 'period-1',
    entity_type: 'aktiebolag',
    report: {
      company: { entity_type: 'aktiebolag' },
      accounting_framework: 'k2',
      signatures: [{ role: 'Styrelseledamot', name: 'Anna Andersson', signed_at: signedAt }],
      resultatrakning: buildRrRows(mapping),
      balansrakning: {
        assets: balanceRows.assets,
        equity_liabilities: balanceRows.equityLiabilities,
        total_assets: 100,
        total_equity_liabilities: 100,
      },
      forvaltningsberattelse: {
        resultatdisposition_amounts: { current_year_result: 20 },
      },
    },
    profile: { reporting_currency: 'SEK' },
    disclosures: {},
    eligibility: {
      digital_filing_eligible: true,
      digital_issues: [],
    },
    validation: { ok: true },
    ixbrl: {
      entryPointId: 'k2-ab-risbs-2024-09-12',
      rr: mapping.rr,
      br: mapping.br,
      totals: mapping.totals,
      underskrifter: {
        dateringsdatum: signedAt,
        signers: [
          {
            firstName: 'Anna',
            lastName: 'Andersson',
            role: 'Styrelseledamot',
            signedDate: signedAt,
          },
        ],
      },
      faststallelseintyg: {
        signerFirstName: 'Anna',
        signerLastName: 'Andersson',
        signerRole: 'Styrelseledamot',
        genereratDatum: '2026-07-21',
      },
    },
  } as unknown as CanonicalAnnualReport
}

describe('annualReportContentHash: form-only fields', () => {
  it('ignores absent form-only fields, so an aktiebolag report hashes exactly as before', () => {
    const base = model(null)
    const withUndefined = {
      ...base,
      report: {
        ...base.report,
        forvaltningsberattelse: { ...base.report.forvaltningsberattelse, member_disclosures: undefined },
      },
    } as typeof base
    expect(annualReportContentHash(withUndefined)).toBe(annualReportContentHash(base))
    const forening = {
      ...base,
      report: {
        ...base.report,
        forvaltningsberattelse: {
          ...base.report.forvaltningsberattelse,
          member_disclosures: {
            member_count_change: 'Oförändrat',
            insatser_repayable_next_year: null,
            forlagsinsatser_dividend_right: null,
            forlagsinsatser_redeemable_two_years: null,
          },
        },
      },
    } as typeof base
    expect(annualReportContentHash(forening)).not.toBe(annualReportContentHash(base))
  })
})

describe('annualReportContentHash', () => {
  it('does not change when evidence dates are overlaid after locking', () => {
    expect(annualReportContentHash(model(null))).toBe(
      annualReportContentHash(model('2026-03-01T10:00:00Z')),
    )
  })

  it('changes when signed content changes', () => {
    const original = model(null)
    const changed = model(null)
    changed.report.signatures[0].name = 'Bertil Andersson'
    expect(annualReportContentHash(changed)).not.toBe(annualReportContentHash(original))
  })

  it('locks the digital eligibility decision into the validation snapshot', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ id: 'version-1', version_number: 1, status: 'draft' }],
      error: null,
    })
    await createAnnualReportVersion({ rpc } as never, 'user-1', model(null), false)
    expect(rpc).toHaveBeenCalledWith(
      'create_annual_report_version',
      expect.objectContaining({
        p_validation_summary: expect.objectContaining({
          digital_filing_eligible: true,
          digital_issues: [],
          profile: expect.objectContaining({ reporting_currency: 'SEK' }),
          disclosures: {},
          eligibility: expect.objectContaining({ digital_filing_eligible: true }),
        }),
      }),
    )
  })

  it('refuses to snapshot inconsistent financial statements', async () => {
    const rpc = vi.fn()
    const inconsistent = model(null)
    inconsistent.report.resultatrakning.find(
      (row) => row.label === 'Årets resultat',
    )!.current = 21
    inconsistent.validation = { ...inconsistent.validation, ok: true, issues: [] }

    await expect(
      createAnnualReportVersion({ rpc } as never, 'user-1', inconsistent, false),
    ).rejects.toThrow('inconsistent financial statements')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('refuses a PDF and iXBRL line reclassification with unchanged totals', async () => {
    const rpc = vi.fn()
    const inconsistent = model(null)
    inconsistent.ixbrl!.rr = {
      ...inconsistent.ixbrl!.rr,
      Nettoomsattning: { current: 0, previous: null },
      OvrigaRorelseintakter: { current: 20, previous: null },
    }

    await expect(
      createAnnualReportVersion({ rpc } as never, 'user-1', inconsistent, false),
    ).rejects.toThrow('inconsistent financial statements')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('refuses a mutated visible balance-sheet result row', async () => {
    const rpc = vi.fn()
    const inconsistent = model(null)
    inconsistent.report.balansrakning.equity_liabilities.find(
      (row) => row.label === 'Årets resultat',
    )!.current = 19

    await expect(
      createAnnualReportVersion({ rpc } as never, 'user-1', inconsistent, false),
    ).rejects.toThrow('inconsistent financial statements')
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('createAnnualReportVersion: the lock refused by the database', () => {
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }

  async function refusal(error: { code: string; message: string } | null, data: unknown = null): Promise<unknown> {
    const rpc = vi.fn().mockResolvedValue({ data, error })
    try {
      await createAnnualReportVersion({ rpc } as never, 'user-1', model(null), true)
    } catch (thrown) {
      return thrown
    }
    throw new Error('the lock was not refused')
  }

  it.each([
    ['23514', 'Annual report signer roster must be confirmed against the current company representatives', 'ARSREDOVISNING_INCOMPLETE', 409],
    ['23514', 'Annual report version requires at least one signer slot', 'ARSREDOVISNING_INCOMPLETE', 409],
    ['23514', 'Annual report finalization requires a complete server validation snapshot', 'INTERNAL_ERROR', 500],
    ['23514', 'Annual report version is not ready for signatures', 'ARSREDOVISNING_VERSION_NOT_SIGNABLE', 409],
    ['42501', 'Final annual report versions may only be created by the trusted application service', 'DB_PERMISSION_DENIED', 500],
    ['23514', 'Annual report payload does not match its company framework or fiscal period', 'INTERNAL_ERROR', 500],
  ])('answers %s "%s" as %s', async (sqlstate, message, code, status) => {
    // It reached the person as a plain Error: "Något gick fel".
    const thrown = await refusal({ code: sqlstate, message })
    expect(thrown).toMatchObject({ code, message: `Failed to create annual report version: ${message}` })
    expect(classifyError(thrown).code).toBe(code)
    const response = errorResponse(thrown, log)
    expect(response.status).toBe(status)
    expect((await response.json()).error.code).toBe(code)
  })

  it('keeps any other SQLSTATE, so a timeout still reads as transient', async () => {
    const thrown = await refusal({ code: '57014', message: 'canceling statement due to statement timeout' })
    expect(thrown).toMatchObject({ code: '57014' })
    expect(classifyError(thrown).code).toBe('TRANSIENT_ERROR')
  })

  it('still fails without a code when the database answers neither a row nor an error', async () => {
    const thrown = await refusal(null)
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as { code?: string }).code).toBeUndefined()
    expect((thrown as Error).message).toBe('Failed to create annual report version: unknown')
  })
})

describe('listAnnualReportVersions: who signs the fastställelseintyg', () => {
  async function signerOf(first: string, last: string) {
    const ixbrl = makeInput()
    ixbrl.faststallelseintyg.signerFirstName = first
    ixbrl.faststallelseintyg.signerLastName = last
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'v-1', version_number: 1, status: 'signed', ixbrl_data: ixbrl }] })
    const [version] = await listAnnualReportVersions(supabase as never, 'company-1', 'period-1')
    return version?.certificate_signer
  }

  it('turns a name frozen in the company register order the right way round', async () => {
    expect(await signerOf('Lindqvist, Karl', 'Erik')).toMatchObject({ first_name: 'Karl Erik', last_name: 'Lindqvist' })
    expect(await signerOf('Berg Holm,', 'Nils')).toMatchObject({ first_name: 'Nils', last_name: 'Berg Holm' })
    expect(await signerOf('Lindqvist,Karl', 'Lindqvist,Karl')).toMatchObject({ first_name: 'Karl', last_name: 'Lindqvist' })
    expect(await signerOf('Berg', 'Holm,Karl')).toMatchObject({ first_name: 'Karl', last_name: 'Berg Holm' })
  })

  it('leaves the names a version froze apart as they are', async () => {
    expect(await signerOf('Nils Olof', 'Berg Holm')).toMatchObject({ first_name: 'Nils Olof', last_name: 'Berg Holm' })
  })
})
