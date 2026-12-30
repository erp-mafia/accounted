/**
 * Tests for GET/POST /api/bookkeeping/fiscal-periods/[id]/arsredovisning/narrative.
 *
 * Regression focus: the narrative must stay editable after the fiscal period
 * is closed/locked (Verkställ bokslut). The normal flow closes the books
 * BEFORE the årsredovisning text is written, so gating the save on the
 * period lock made every legitimate save fail. Edits are refused only once
 * a Bolagsverket submission for the period is registrerad.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

// The comparison year's rows are tied against the report: only those tests read it.
vi.mock('@/lib/bokslut/arsredovisning/model', () => ({ buildCanonicalAnnualReport: vi.fn() }))

import { GET, POST } from '../route'
import { buildCanonicalAnnualReport } from '@/lib/bokslut/arsredovisning/model'

const idParams = { params: Promise.resolve({ id: PERIOD_1 }) }

const narrativeRow = {
  id: 'narrative-1',
  company_id: 'company-1',
  fiscal_period_id: PERIOD_1,
  description: 'Bolaget bedriver konsultverksamhet.',
  important_events: null,
  resultatdisposition: null,
  agm_date: null,
  long_term_debt_over_five_years: null,
  securities_pledged: null,
  contingent_liabilities: null,
  parent_company_name: null,
  parent_company_org_number: null,
  parent_company_city: null,
  updated_at: '2026-01-15T10:00:00Z',
}

function setupSupabase() {
  const mock = createQueuedMockSupabase()
  requireAuthMock.mockResolvedValue({
    user: { id: 'user-1' },
    supabase: mock.supabase,
    error: null,
  })
  return mock
}

beforeEach(() => {
  vi.clearAllMocks()
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('GET /api/bookkeeping/fiscal-periods/[id]/arsredovisning/narrative', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await GET(createMockRequest('/x'), idParams)
    expect(res.status).toBe(401)
  })

  it('returns 404 when the period does not belong to the company', async () => {
    const { enqueue } = setupSupabase()
    enqueue({ data: null }) // fiscal_periods ownership check
    const res = await GET(createMockRequest('/x'), idParams)
    expect(res.status).toBe(404)
  })

  it('returns the persisted narrative', async () => {
    const { enqueue } = setupSupabase()
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: narrativeRow }) // getNarrative
    const { status, body } = await parseJsonResponse<{ data: typeof narrativeRow }>(
      await GET(createMockRequest('/x'), idParams),
    )
    expect(status).toBe(200)
    expect(body.data.description).toBe('Bolaget bedriver konsultverksamhet.')
  })
})

describe('POST /api/bookkeeping/fiscal-periods/[id]/arsredovisning/narrative', () => {
  const postReq = (body: unknown) => createMockRequest('/x', { method: 'POST', body })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await POST(postReq({ description: 'x' }), idParams)
    expect(res.status).toBe(401)
  })

  it('returns 403 when the caller lacks write permission', async () => {
    setupSupabase()
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'forbidden' }, { status: 403 }),
    })
    const res = await POST(postReq({ description: 'x' }), idParams)
    expect(res.status).toBe(403)
  })

  it('returns 400 on invalid payload', async () => {
    setupSupabase()
    const res = await POST(postReq({ agm_date: '2026-13-99' }), idParams)
    expect(res.status).toBe(400)
  })

  it('returns 400 for a personnummer-shaped parent company org number', async () => {
    setupSupabase()
    const res = await POST(postReq({ parent_company_org_number: '19850101-1234' }), idParams)
    expect(res.status).toBe(400)
  })

  it('accepts a foreign parent company registration identifier', async () => {
    const { enqueue } = setupSupabase()
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: null }) // no registrerad submission
    enqueue({ data: { ...narrativeRow, parent_company_org_number: 'CHE-123.456.789' } }) // upsert
    enqueue({ data: null }) // clear narrative confirmation
    const { status, body } = await parseJsonResponse<{ data: typeof narrativeRow }>(
      await POST(postReq({ parent_company_org_number: 'CHE-123.456.789' }), idParams),
    )
    expect(status).toBe(200)
    expect(body.data.parent_company_org_number).toBe('CHE-123.456.789')
  })

  it('saves the ÅRL 6 kap. 3 § member disclosures and rejects a negative amount', async () => {
    const { enqueue } = setupSupabase()
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: null }) // no registrerad submission
    enqueue({
      data: {
        ...narrativeRow,
        member_count_change: 'Medlemsantalet ökade från 40 till 52.',
        insatser_repayable_next_year: 25_000,
      },
    }) // upsert
    enqueue({ data: null }) // clear narrative confirmation
    const { status, body } = await parseJsonResponse<{
      data: typeof narrativeRow & { member_count_change: string | null; insatser_repayable_next_year: number | null }
    }>(
      await POST(
        postReq({ member_count_change: 'Medlemsantalet ökade från 40 till 52.', insatser_repayable_next_year: 25_000 }),
        idParams,
      ),
    )
    expect(status).toBe(200)
    expect(body.data.member_count_change).toBe('Medlemsantalet ökade från 40 till 52.')
    expect(body.data.insatser_repayable_next_year).toBe(25_000)

    setupSupabase()
    expect((await POST(postReq({ forlagsinsatser_redeemable_two_years: -1 }), idParams)).status).toBe(400)
  })

  it('returns 400 for a fractional or negative medelantal anställda override', async () => {
    setupSupabase()
    expect((await POST(postReq({ medelantal_anstallda_override: 1.5 }), idParams)).status).toBe(400)
    setupSupabase()
    expect((await POST(postReq({ medelantal_anstallda_override: -1 }), idParams)).status).toBe(400)
  })

  it('saves a whole-number medelantal anställda override and lets null clear it', async () => {
    const { enqueue } = setupSupabase()
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: null }) // no registrerad submission
    enqueue({ data: { ...narrativeRow, medelantal_anstallda_override: 1 } }) // upsert
    enqueue({ data: null }) // clear narrative confirmation
    const { status, body } = await parseJsonResponse<{
      data: typeof narrativeRow & { medelantal_anstallda_override: number | null }
    }>(await POST(postReq({ medelantal_anstallda_override: 1 }), idParams))
    expect(status).toBe(200)
    expect(body.data.medelantal_anstallda_override).toBe(1)

    const cleared = setupSupabase()
    cleared.enqueue({ data: { id: PERIOD_1 } })
    cleared.enqueue({ data: null })
    cleared.enqueue({ data: { ...narrativeRow, medelantal_anstallda_override: null } })
    cleared.enqueue({ data: null })
    const res = await POST(postReq({ medelantal_anstallda_override: null }), idParams)
    expect(res.status).toBe(200)
  })

  it('returns 400 for a note override on a note that is not editable', async () => {
    setupSupabase()
    const res = await POST(
      postReq({ note_overrides: { medelantal_anstallda: 'Tio anställda.' } }),
      idParams,
    )
    expect(res.status).toBe(400)
  })

  it('returns 400 for a note override longer than the cap', async () => {
    setupSupabase()
    const res = await POST(
      postReq({ note_overrides: { redovisningsprinciper: 'x'.repeat(8001) } }),
      idParams,
    )
    expect(res.status).toBe(400)
  })

  it('saves note overrides with blank or null entries dropped, plus the cash-flow choice', async () => {
    const { enqueue, findCall } = setupSupabase()
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: null }) // no registrerad submission
    enqueue({ data: null }) // no narrative stored yet
    enqueue({
      data: {
        ...narrativeRow,
        note_overrides: { redovisningsprinciper: 'Egen text.' },
        omit_kassaflodesanalys: true,
        kassaflodesanalys_omission_confirmed: true,
      },
    }) // insert
    enqueue({ data: null }) // clear narrative confirmation
    const res = await POST(
      postReq({
        note_overrides: {
          redovisningsprinciper: 'Egen text.',
          vasentliga_handelser_efter_balansdagen: '   ',
        },
        omit_kassaflodesanalys: true,
        kassaflodesanalys_omission_confirmed: true,
      }),
      idParams,
    )
    expect(res.status).toBe(200)
    const insertArgs = findCall('arsredovisning_narratives', 'insert')
    expect(insertArgs?.[0]).toMatchObject({
      note_overrides: { redovisningsprinciper: 'Egen text.' },
      omit_kassaflodesanalys: true,
      kassaflodesanalys_omission_confirmed: true,
    })
    expect(
      (insertArgs?.[0] as { note_overrides: Record<string, string> }).note_overrides,
    ).not.toHaveProperty('vasentliga_handelser_efter_balansdagen')
  })

  it("returns 400 for a stated movement of the comparison year's equity with öre, or of a row that is not stated", async () => {
    // The ties against the report are the service's (the v1 narrative tests run them through a door).
    for (const rows of [{ BalanseratResultat: { utdelning: -100.5 } }, { BalanseratResultat: { ovrigt: 100 } }, { Kassa: { utdelning: -1 } }]) {
      setupSupabase()
      expect((await POST(postReq({ previous_year_equity_movements: rows }), idParams)).status).toBe(400)
    }
  })

  it('returns 400 when flerarsoversikt_tkr is not a boolean', async () => {
    for (const value of ['tkr', 1, null]) {
      setupSupabase()
      expect((await POST(postReq({ flerarsoversikt_tkr: value }), idParams)).status).toBe(400)
    }
  })

  it('saves the choice to state the flerårsöversikt in tkr, and to state it in kronor again', async () => {
    for (const tkr of [true, false]) {
      const { enqueue, findCall } = setupSupabase()
      enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
      enqueue({ data: null }) // no registrerad submission
      enqueue({ data: { ...narrativeRow, flerarsoversikt_tkr: tkr } }) // upsert
      enqueue({ data: null }) // clear narrative confirmation
      const { status, body } = await parseJsonResponse<{ data: typeof narrativeRow & { flerarsoversikt_tkr: boolean } }>(
        await POST(postReq({ flerarsoversikt_tkr: tkr }), idParams),
      )
      expect(status).toBe(200)
      expect(body.data.flerarsoversikt_tkr).toBe(tkr)
      expect(findCall('arsredovisning_narratives', 'upsert')?.[0]).toMatchObject({ flerarsoversikt_tkr: tkr })
    }
  })

  it('saves the texts in the minutes before the flerarsoversikt_tkr column exists', async () => {
    // The editor sends the choice with every save. Off is what a database
    // without the column holds, so the save goes through without it (and
    // without the columns after it, which such a database lacks too).
    const { enqueue, findCalls } = setupSupabase()
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: null }) // no registrerad submission
    const missing = Object.assign(new Error("Could not find the 'flerarsoversikt_tkr' column"), { code: 'PGRST204' })
    enqueue({ error: missing })
    enqueue({ error: missing }) // without flerarsoversikt_years
    enqueue({ error: missing }) // without comparison_figures
    enqueue({ error: missing }) // without previous_year_equity_movements
    enqueue({ data: { ...narrativeRow, description: 'Ny text.' } }) // upsert without the column
    enqueue({ data: null }) // clear narrative confirmation
    const { status, body } = await parseJsonResponse<{ data: typeof narrativeRow }>(
      await POST(postReq({ description: 'Ny text.', flerarsoversikt_tkr: false }), idParams),
    )
    expect(status).toBe(200)
    expect(body.data.description).toBe('Ny text.')
    const writes = findCalls('arsredovisning_narratives', 'upsert').map((args) => args[0])
    expect(writes).toHaveLength(5)
    expect(writes[4]).toMatchObject({ description: 'Ny text.' })
    expect(writes[4]).not.toHaveProperty('flerarsoversikt_tkr')
  })

  describe('the years of the flerårsöversikt typed in by hand', () => {
    const year = (period_start: string, figures: Record<string, unknown> = {}) => ({
      period_start,
      net_revenue: 1_234_567,
      result_after_financial: -48_210,
      soliditet_pct: 41.5,
      ...figures,
    })
    const Y2023 = year('2023-01-01')
    const Y2022 = year('2022-01-01')
    /** The report of 2025 with 2024 in the books and nothing before it. */
    const reportOf2025 = (accounting_framework: 'k2' | 'k3' = 'k2') =>
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
        report: {
          accounting_framework,
          fiscal_period: { id: PERIOD_1, name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
        },
        overview_years: {
          missing: [],
          previous_year_missing: false,
          unplaced: [],
          recorded: [
            { id: 'fp-2024', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31', has_figures: true, first: false },
          ],
        },
      } as never)

    it('returns 400 for a year that is not whole, or holds a figure the table cannot print, and reads no report', async () => {
      const { soliditet_pct: _missing, ...half } = Y2023
      for (const years of [
        { '2023-12-31': half },
        { '2023-12-31': { ...Y2023, soliditet_pct: null } },
        { '2023-12-31': { ...Y2023, net_revenue: 1_234_567.5 } },
        { '2023-12-31': { ...Y2023, soliditet_pct: 41.55 } },
        { '2023-12-31': { ...Y2023, soliditet_pct: 100.1 } },
        { '2023-12-31': { ...Y2023, balance_sheet_total: -1 } },
        { '2023-12-31': { ...Y2023, comment: 'x' } },
        { '2023-12-31': year('2023-02-30') },
        { '2023-01-01': year('2023-12-31') },
        { '2023': Y2023 },
        { '2023-02-30': year('2022-01-01') },
        [Y2023],
      ]) {
        const { calls } = setupSupabase()
        expect((await POST(postReq({ flerarsoversikt_years: years }), idParams)).status).toBe(400)
        expect(calls.filter((call) => call.table === 'arsredovisning_narratives')).toEqual([])
      }
      expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    })

    it('returns 400 with the rule for a year the flerårsöversikt is not missing, and writes nothing', async () => {
      for (const [years, details, framework] of [
        [{ '2024-12-31': year('2024-01-01') }, { rule: 'not_the_missing_year', expected: { period_end: '2023-12-31' } }],
        [{ '2022-12-31': Y2022 }, { rule: 'not_the_missing_year', expected: { period_end: '2023-12-31' } }],
        [{ '2023-12-31': Y2023, '2022-12-31': year('2021-06-01') }, { rule: 'exceeds_18_months' }],
        [{ '2023-12-31': Y2023 }, { rule: 'balance_sheet_total_missing' }, 'k3'],
      ] as const) {
        const { enqueue, findCall } = setupSupabase()
        reportOf2025(framework)
        enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
        enqueue({ data: null }) // no registrerad submission
        enqueue({ data: narrativeRow }) // the years stated before
        const { status, body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(
          await POST(postReq({ flerarsoversikt_years: years }), idParams),
        )
        expect(status).toBe(400)
        expect(body.error.code).toBe('VALIDATION_ERROR')
        expect(body.error.details).toMatchObject({ field: 'flerarsoversikt_years', ...details })
        expect(findCall('arsredovisning_narratives', 'update')).toBeUndefined()
      }
    })

    it('saves the year sent and leaves the one stated before, which a page opened earlier may not show', async () => {
      const { enqueue, findCall } = setupSupabase()
      reportOf2025()
      const stored = { ...narrativeRow, flerarsoversikt_years: { '2023-12-31': Y2023 } }
      enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
      enqueue({ data: null }) // no registrerad submission
      enqueue({ data: stored }) // the years stated before, for the check
      enqueue({ data: stored }) // the row the save merges into
      enqueue({ data: { ...stored, flerarsoversikt_years: { '2023-12-31': Y2023, '2022-12-31': Y2022 } } }) // update
      enqueue({ data: null }) // clear narrative confirmation
      const res = await POST(postReq({ flerarsoversikt_years: { '2022-12-31': Y2022 } }), idParams)
      expect(res.status).toBe(200)
      expect(findCall('arsredovisning_narratives', 'update')?.[0]).toMatchObject({
        flerarsoversikt_years: { '2023-12-31': Y2023, '2022-12-31': Y2022 },
      })
      // What is typed is approved with the texts: the save takes the confirmation back.
      expect(findCall('annual_report_profiles', 'update')?.[0]).toEqual({ narrative_confirmed_at: null })
    })

    it('takes away one year or all of them without a check: that states nothing', async () => {
      const stored = { ...narrativeRow, flerarsoversikt_years: { '2023-12-31': Y2023, '2022-12-31': Y2022 } }
      for (const [sent, left] of [
        [{ '2022-12-31': null }, { '2023-12-31': Y2023 }],
        [null, {}],
      ] as const) {
        const { enqueue, findCall } = setupSupabase()
        enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
        enqueue({ data: null }) // no registrerad submission
        enqueue({ data: stored }) // the row the save merges into
        enqueue({ data: { ...stored, flerarsoversikt_years: left } }) // update
        enqueue({ data: null }) // clear narrative confirmation
        expect((await POST(postReq({ flerarsoversikt_years: sent }), idParams)).status).toBe(200)
        expect((findCall('arsredovisning_narratives', 'update')?.[0] as { flerarsoversikt_years: unknown }).flerarsoversikt_years).toEqual(left)
      }
      expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    })

    it('refuses them once the årsredovisning is registered at Bolagsverket', async () => {
      const { enqueue } = setupSupabase()
      enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
      enqueue({ data: { id: 'submission-1' } }) // registrerad submission exists
      expect((await POST(postReq({ flerarsoversikt_years: { '2023-12-31': Y2023 } }), idParams)).status).toBe(409)
    })
  })

  it('returns 400 when the payload contains an unknown field', async () => {
    setupSupabase()
    const res = await POST(
      postReq({ description: 'x', annual_report_version_id: 'forged-version' }),
      idParams,
    )
    expect(res.status).toBe(400)
  })

  it('returns 404 when the period does not belong to the company', async () => {
    const { enqueue } = setupSupabase()
    enqueue({ data: null }) // fiscal_periods ownership check
    const res = await POST(postReq({ description: 'x' }), idParams)
    expect(res.status).toBe(404)
  })

  it('saves the narrative for a closed/locked period (regression)', async () => {
    const { enqueue } = setupSupabase()
    // The ownership check no longer selects lock columns: a closed period
    // (Verkställ bokslut done) must still accept narrative saves.
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: null }) // no registrerad submission
    enqueue({ data: narrativeRow }) // upsert
    enqueue({ data: null }) // clear narrative confirmation
    const { status, body } = await parseJsonResponse<{ data: typeof narrativeRow }>(
      await POST(postReq({ description: 'Bolaget bedriver konsultverksamhet.' }), idParams),
    )
    expect(status).toBe(200)
    expect(body.data.description).toBe('Bolaget bedriver konsultverksamhet.')
  })

  it('refuses the save once the årsredovisning is registered at Bolagsverket', async () => {
    const { enqueue } = setupSupabase()
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: { id: 'submission-1' } }) // registrerad submission exists
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(postReq({ description: 'x' }), idParams),
    )
    expect(status).toBe(409)
    expect(body.error.code).toBe('ARSREDOVISNING_REGISTERED')
  })
})

describe('POST narrative: what the nine steps send leaves the rest of the stored answers', () => {
  const postReq = (body: unknown) => createMockRequest('/x', { method: 'POST', body })
  const stored = (fields: Record<string, unknown>) => ({ data: { ...narrativeRow, ...fields, updated_at: 'x' } })
  /** A merged save: the ownership check, the registration check, the read it merges into, the write, the confirmation. */
  const mergedSave = (enqueue: (result: { data?: unknown }) => void, row: { data: unknown }) => {
    enqueue({ data: { id: PERIOD_1 } })
    enqueue({ data: null })
    enqueue(row)
    enqueue({ data: narrativeRow })
    enqueue({ data: null })
  }

  it('returns 400 for a malformed field change, and writes nothing', async () => {
    for (const fields of [
      { 'okand.fraga': { applies: true } },
      { 'fb.agare': { applies: 'ja' } },
      { 'fb.agare': { svar: true } },
      { 'fb.agare': { text: 'x'.repeat(8001) } },
      { 'fb.agare': null },
    ]) {
      const { findCall } = setupSupabase()
      expect((await POST(postReq({ disclosure_answer_fields: fields }), idParams)).status).toBe(400)
      expect(findCall('arsredovisning_narratives', 'update')).toBeUndefined()
    }
  })

  it('returns 404 when the period does not belong to the company', async () => {
    const { enqueue } = setupSupabase()
    enqueue({ data: null }) // fiscal_periods ownership check
    const res = await POST(postReq({ disclosure_answer_fields: { 'fb.agare': { applies: false } } }), idParams)
    expect(res.status).toBe(404)
  })

  it('changes only the fields sent: a Nej keeps a text another view changed since the step read it', async () => {
    const { enqueue, findCall, calls } = setupSupabase()
    mergedSave(
      enqueue,
      stored({
        disclosure_answers: {
          'fb.agare': { applies: true, text: 'Ägare B.' },
          'not.handelser_efter_balansdagen': { applies: true, text: 'Händelse.' },
          'pr.varulager': { choice: 'fifo' },
        },
      }),
    )
    const res = await POST(
      postReq({
        disclosure_answer_fields: {
          'fb.agare': { applies: false },
          'fb.agarstruktur': { text: 'Struktur C.' },
          'not.handelser_efter_balansdagen': { applies: null, text: null },
        },
      }),
      idParams,
    )
    expect(res.status).toBe(200)
    // Written on the row the merge was made from only.
    expect(calls).toContainEqual({ table: 'arsredovisning_narratives', method: 'eq', args: ['updated_at', 'x'] })
    expect((findCall('arsredovisning_narratives', 'update')?.[0] as { disclosure_answers: unknown }).disclosure_answers).toEqual({
      'fb.agare': { applies: false, text: 'Ägare B.' },
      'fb.agarstruktur': { text: 'Struktur C.' },
      'pr.varulager': { choice: 'fifo' },
    })
  })

  it("keeps the one-page view's whole answers: an answer sent without its text clears it, null removes the answer", async () => {
    const { enqueue, findCall } = setupSupabase()
    mergedSave(
      enqueue,
      stored({
        disclosure_answers: {
          'fb.agare': { applies: true, text: 'Ägare.' },
          'not.handelser_efter_balansdagen': { applies: true, text: 'Händelse.' },
        },
      }),
    )
    const res = await POST(
      postReq({ disclosure_answers: { 'fb.agare': { applies: true }, 'not.handelser_efter_balansdagen': null } }),
      idParams,
    )
    expect(res.status).toBe(200)
    expect((findCall('arsredovisning_narratives', 'update')?.[0] as { disclosure_answers: unknown }).disclosure_answers).toEqual({
      'fb.agare': { applies: true },
    })
  })

  it("keeps a comparison-year post another editor stated: a save names only the posts it changes", async () => {
    vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
      report: {
        equity_specification: {
          previous: {
            balance_file: {
              posts: [
                { concept: 'Aktiekapital', label: 'Aktiekapital', unexplained: 5_000, unexplained_exact: 5_000 },
                { concept: 'BalanseratResultat', label: 'Balanserat resultat', unexplained: -2_000, unexplained_exact: -2_000 },
              ],
            },
          },
        },
      },
    } as never)
    const rows = {
      previous_year_equity_movements: {
        Aktiekapital: { nyemission: 5_000 },
        BalanseratResultat: { andrad_redovisningsprincip: -2_000 },
      },
    }
    const { enqueue, findCall } = setupSupabase()
    enqueue({ data: { id: PERIOD_1 } }) // fiscal_periods ownership check
    enqueue({ data: null }) // no registrerad submission
    enqueue(stored(rows)) // the rows the save is tied with
    enqueue({ data: { fiscal_period_id: PERIOD_1, framework: 'k3', source: 'user' } }) // a K3 year
    enqueue(stored(rows)) // the read the save merges into
    enqueue({ data: narrativeRow }) // the write
    enqueue({ data: null }) // clear narrative confirmation
    const res = await POST(
      postReq({ previous_year_equity_movements: { BalanseratResultat: { utdelning: -2_000, andrad_redovisningsprincip: null } } }),
      idParams,
    )
    expect(res.status).toBe(200)
    expect(
      (findCall('arsredovisning_narratives', 'update')?.[0] as { previous_year_equity_movements: unknown })
        .previous_year_equity_movements,
    ).toEqual({ Aktiekapital: { nyemission: 5_000 }, BalanseratResultat: { utdelning: -2_000 } })
  })
})
