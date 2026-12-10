import { describe, it, expect, vi, beforeEach } from 'vitest'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const PERIOD_1 = '967b285e-2dcb-5661-91f6-68a799845858'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
// The live draft's iXBRL input is the canonical model's (file-service.ts).
vi.mock('@/lib/bokslut/arsredovisning/model', () => ({
  buildCanonicalAnnualReport: vi.fn(),
}))

import { createClient } from '@/lib/supabase/server'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { buildCanonicalAnnualReport } from '@/lib/bokslut/arsredovisning/model'
import { makeInput } from '@/lib/bokslut/ixbrl/__tests__/fixtures'
import { GET } from '../route'
import { GET as GET_VALIDATE } from '../validate/route'

function mkReq(query = '') {
  return new Request(
    `http://localhost/api/bookkeeping/fiscal-periods/${PERIOD_1}/arsredovisning/ixbrl${query}`,
  )
}

function mkParams(id = PERIOD_1) {
  return { params: Promise.resolve({ id }) }
}

/** The canonical model of the live draft, with this iXBRL input. */
function liveDraft(input: ReturnType<typeof makeInput>) {
  vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({ ixbrl: input } as never)
}

function authedSupabase() {
  const { supabase } = createQueuedMockSupabase()
  supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } } })
  supabase.rpc.mockImplementation(async (name: string) => ({
    data: name === 'acquire_sie_period_read' ? 'lease-1' : null, error: null,
  }))
  vi.mocked(createClient).mockResolvedValue(supabase as never)
  return supabase
}

describe('GET /api/bookkeeping/fiscal-periods/[id]/arsredovisning/ixbrl', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 401 when unauthenticated', async () => {
    const { supabase } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    vi.mocked(createClient).mockResolvedValue(supabase as never)

    const res = await GET(mkReq(), mkParams())
    expect(res.status).toBe(401)
  })

  it('returns 404 when the period is missing', async () => {
    authedSupabase()
    vi.mocked(buildCanonicalAnnualReport).mockRejectedValue(new Error('Fiscal period not found'))

    const res = await GET(mkReq(), mkParams())
    expect(res.status).toBe(404)
  })

  it('answers 404 for an id that is not a uuid, before it reads or leases the ledger', async () => {
    // Postgres refused `new` in the period filter, and the route answered 500.
    const supabase = authedSupabase()

    const res = await GET(mkReq(), mkParams('new'))

    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PERIOD_NOT_FOUND')
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalledWith('acquire_sie_period_read', expect.anything())
  })

  it('returns the generated XHTML inline for iframe preview', async () => {
    authedSupabase()
    liveDraft(makeInput())

    const res = await GET(mkReq(), mkParams())
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('application/xhtml+xml')
    expect(res.headers.get('Content-Disposition')).toContain('inline')
    expect(res.headers.get('Cache-Control')).toContain('no-store')
    const body = await res.text()
    expect(body).toContain('<?xml version="1.0" encoding="utf-8"?>')
    expect(body).toContain('se-k2-ab-risbs-2024-09-12.xsd')
    expect(body).toContain('ID_DATUM_UNDERTECKNANDE_FASTSTALLELSEINTYG')
  })

  it('serves as attachment with ?download=1 and forwards utdelning', async () => {
    authedSupabase()
    liveDraft(makeInput())

    const res = await GET(mkReq('?download=1&utdelning=50000'), mkParams())
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toContain('attachment')
    expect(res.headers.get('Content-Disposition')).toContain('arsredovisning-2025-12-31.xhtml')
    expect(vi.mocked(buildCanonicalAnnualReport)).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      PERIOD_1,
      { stage: 'draft', proposedDividend: 50000 },
    )
  })

  it.each([
    ['a version that is no uuid', '?version=abc'],
    ['a negative dividend', '?utdelning=-50000'],
    ['a dividend that is no number', '?utdelning=abc'],
  ])('answers 400 for %s, as v1 does, before it builds anything', async (_, query) => {
    // The version answered 500, the negative dividend went into the
    // document and a dividend that was no number was dropped silently.
    authedSupabase()
    liveDraft(makeInput())

    const res = await GET(mkReq(query), mkParams())
    expect(res.status).toBe(400)
    expect((await res.json()).type).toBe('validation_error')
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('reads an empty utdelning or version as none, as before', async () => {
    authedSupabase()
    liveDraft(makeInput())

    const res = await GET(mkReq('?version=&utdelning='), mkParams())
    expect(res.status).toBe(200)
    expect(vi.mocked(buildCanonicalAnnualReport).mock.calls[0][3]?.proposedDividend).toBeUndefined()
  })

  it('returns 500 envelope when generation explodes', async () => {
    authedSupabase()
    const broken = makeInput()
    broken.entryPointId = 'okant-entry-point'
    liveDraft(broken)

    const res = await GET(mkReq(), mkParams())
    expect(res.status).toBe(500)
  })
})

describe('GET /api/bookkeeping/fiscal-periods/[id]/arsredovisning/ixbrl/validate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns ok with no errors for the happy-path fixture', async () => {
    authedSupabase()
    const input = makeInput()
    // Keep date rules deterministic: the fixture period ends 2025-12-31 and
    // AGM is 2026-03-15, both in the past relative to the suite's clock.
    liveDraft(input)

    const res = await GET_VALIDATE(mkReq('/validate'), mkParams())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.ok).toBe(true)
    expect(body.data.error_count).toBe(0)
    expect(body.data.generated_bytes).toBeGreaterThan(10_000)
    expect(body.data.entry_point).toBe('k2-ab-risbs-2024-09-12')
  })

  it('reports rule violations as issues without failing the request', async () => {
    authedSupabase()
    const input = makeInput()
    input.underskrifter.signers = []
    input.totals.tillgangar = { current: 1, previous: 1 }
    liveDraft(input)

    const res = await GET_VALIDATE(mkReq('/validate'), mkParams())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.ok).toBe(false)
    const issueCodes = body.data.issues.map((issue: { code: string }) => issue.code)
    expect(issueCodes).toContain('1107')
    expect(issueCodes).toContain('3005')
  })

  it('surfaces generation failures as ACC-GEN issues', async () => {
    authedSupabase()
    const broken = makeInput()
    broken.rr = {} as never
    broken.totals = { ...broken.totals }
    // Force a generation error by pointing at a non-existent entry point.
    broken.entryPointId = 'okant-entry-point'
    liveDraft(broken)

    const res = await GET_VALIDATE(mkReq('/validate'), mkParams())
    expect(res.status).toBe(200)
    const body = await res.json()
    const issueCodes = body.data.issues.map((issue: { code: string }) => issue.code)
    expect(issueCodes).toContain('ACC-GEN')
    expect(body.data.ok).toBe(false)
  })

  it('returns 404 when the period is missing', async () => {
    authedSupabase()
    vi.mocked(buildCanonicalAnnualReport).mockRejectedValue(new Error('Fiscal period not found'))

    const res = await GET_VALIDATE(mkReq('/validate'), mkParams())
    expect(res.status).toBe(404)
  })

  it.each([
    ['a version that is no uuid', '/validate?version=abc'],
    ['a negative dividend', '/validate?utdelning=-1'],
    ['a dividend that is no number', '/validate?utdelning=abc'],
  ])('answers 400 for %s, as v1 does', async (_, query) => {
    authedSupabase()
    liveDraft(makeInput())

    const res = await GET_VALIDATE(mkReq(query), mkParams())
    expect(res.status).toBe(400)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('validates the document with the dividend asked for', async () => {
    authedSupabase()
    liveDraft(makeInput())

    const res = await GET_VALIDATE(mkReq('/validate?utdelning=1200'), mkParams())
    expect(res.status).toBe(200)
    expect(vi.mocked(buildCanonicalAnnualReport)).toHaveBeenCalledWith(expect.anything(), 'company-1', PERIOD_1, { stage: 'draft', proposedDividend: 1200 })
  })
})
