/**
 * The live iXBRL document (the preview, the export and the pre-flight,
 * file-service.ts) is the one a version locked now would freeze: the
 * canonical model's iXBRL input (model.ts), built from the report after the
 * steps that need the size class. Over the in-memory ledger, with the
 * aktiebolag's books on K3 and the company's K3 switch on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { resetCompanyFeatureSnapshot } from '@/lib/company-features/rollout'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { runPreflightChecks } from '@/lib/bokslut/ixbrl/validate/rules'
import { K3_IXBRL_DISABLED_MESSAGE } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'
import { buildCanonicalAnnualReport } from '../model'
import { getArsredovisningIxbrlFile, validateArsredovisningIxbrl } from '../file-service'

const PERIOD = 'fp-2025'

function books(framework: 'k2' | 'k3', narrative: Record<string, unknown> = {}) {
  const tables = reportBooks('aktiebolag')
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: framework }))
  tables.arsredovisning_narratives = tables.arsredovisning_narratives.map((row) => ({ ...row, ...narrative }))
  return createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables }).supabase as never
}

function context(supabase: never) {
  return { supabase, companyId: BOOKS_COMPANY_ID, userId: 'user-1', log: { warn: vi.fn() } } as never
}

/** The live document as the preview route and the v1 download answer it. */
async function liveXhtml(supabase: never, proposedDividend?: number): Promise<string> {
  const file = await getArsredovisningIxbrlFile(
    context(supabase),
    { fiscal_period_id: PERIOD, ...(proposedDividend !== undefined ? { proposed_dividend: proposedDividend } : {}) },
    { leaseLiveRead: false },
  )
  if (!file.ok || file.dryRun) throw new Error(`live iXBRL failed: ${JSON.stringify(file)}`)
  return new TextDecoder().decode(file.data.bytes)
}

/** The document of the iXBRL input the canonical model hands a version to freeze. */
async function frozenXhtml(supabase: never, proposedDividend?: number): Promise<string> {
  const model = await buildCanonicalAnnualReport(supabase, BOOKS_COMPANY_ID, PERIOD, {
    stage: 'draft',
    ...(proposedDividend !== undefined ? { proposedDividend } : {}),
  })
  if (!model.ixbrl) throw new Error('the canonical model built no iXBRL input')
  return generateIxbrlDocument(model.ixbrl).xhtml
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', BOOKS_COMPANY_ID)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('the live K3 iXBRL document', () => {
  it('leaves out the kassaflödesanalys a mindre företag chose to leave out, as the locked version does', async () => {
    const supabase = books('k3', { omit_kassaflodesanalys: true, kassaflodesanalys_omission_confirmed: true })
    const model = await buildCanonicalAnnualReport(supabase, BOOKS_COMPANY_ID, PERIOD, { stage: 'draft' })
    expect(model.report.kassaflodesanalys_omission?.omitted).toBe(true)
    expect(model.ixbrl?.k3?.cashFlow).toBeNull()

    const live = await liveXhtml(supabase)
    expect(live).not.toContain('KassaflodeLopandeVerksamheten')
    expect(live).toBe(await frozenXhtml(supabase))
  })

  it('carries the principle paragraphs and the answers the disclosure matrix prints, as the locked version does', async () => {
    const supabase = books('k3', {
      disclosure_answers: { 'fb.externa_faktorer': { applies: true, text: 'Höjda räntor har ökat räntekostnaderna.' } },
    })
    const live = await liveXhtml(supabase)
    expect(live).toContain('Höjda räntor har ökat räntekostnaderna.')
    expect(live).toBe(await frozenXhtml(supabase))
  })

  it('states the dividend the preview asks for, as a version locked with it would', async () => {
    const supabase = books('k3')
    expect(await liveXhtml(supabase, 1000)).toBe(await frozenXhtml(supabase, 1000))
  })

  it('runs the pre-flight on the document the locked version would file', async () => {
    const supabase = books('k3', { omit_kassaflodesanalys: true, kassaflodesanalys_omission_confirmed: true })
    const model = await buildCanonicalAnnualReport(supabase, BOOKS_COMPANY_ID, PERIOD, { stage: 'draft' })
    const validation = await validateArsredovisningIxbrl(context(supabase), { fiscal_period_id: PERIOD })
    if (!validation.ok || validation.dryRun) throw new Error(`validation failed: ${JSON.stringify(validation)}`)
    const expected = runPreflightChecks(model.ixbrl!).issues
    expect(validation.data.issues.slice(0, expected.length)).toEqual(expected)
  })

  it('is refused, as before, while the K3 document is not switched on for the company', async () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'another-company')
    const file = await getArsredovisningIxbrlFile(context(books('k3')), { fiscal_period_id: PERIOD }, { leaseLiveRead: false })
    expect(file.ok).toBe(false)
    if (!file.ok) {
      expect(file.code).toBe('UNKNOWN_ERROR')
      expect((file as { error?: Error }).error?.message).toBe(K3_IXBRL_DISABLED_MESSAGE)
    }
  })
})

describe('the live K2 iXBRL document', () => {
  it('is the canonical model\'s, with the same dividend', async () => {
    const supabase = books('k2')
    expect(await liveXhtml(supabase)).toBe(await frozenXhtml(supabase))
    expect(await liveXhtml(supabase, 1000)).toBe(await frozenXhtml(supabase, 1000))
  })
})
