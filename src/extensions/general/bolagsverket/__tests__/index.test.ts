import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createQueuedMockSupabase, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('../lib/submission-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/submission-service')>()
  return {
    ...actual,
    submitArsredovisning: vi.fn(),
    submitRevisionsberattelse: vi.fn(),
  }
})

import { bolagsverketExtension } from '../index'
import { BolagsverketSubmissionError, submitArsredovisning, submitRevisionsberattelse } from '../lib/submission-service'

function route(method: string, path: string) {
  const found = bolagsverketExtension.apiRoutes?.find(
    (r) => r.method === method && r.path === path,
  )
  if (!found) throw new Error(`route ${method} ${path} not found`)
  return found
}

function makeCtx(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'bolagsverket',
    requestId: 'req-1',
    supabase,
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn(), clear: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    services: {},
  } as unknown as ExtensionContext
}

const validBody = {
  fiscal_period_id: '123e4567-e89b-12d3-a456-426614174000',
  annual_report_version_id: '123e4567-e89b-12d3-a456-426614174001',
  avsandare_pnr: '198001019879',
  undertecknare: {
    pnr: '198001019879',
    fornamn: 'Anna',
    efternamn: 'Svensson',
    roll: 'VD',
    epost: 'anna@example.com',
  },
}

function makePost(path: string, body: unknown = validBody): Request {
  return new Request(`http://localhost/api/extensions/ext/bolagsverket${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

interface ErrorEnvelope {
  error: { code: string; message: string; message_en?: string }
}

const ORIGINAL_APP_URL = process.env.NEXT_PUBLIC_APP_URL
const ORIGINAL_BV_ENV = process.env.BOLAGSVERKET_ENV
const ORIGINAL_FILING_ENABLED = process.env.BOLAGSVERKET_FILING_ENABLED

beforeEach(() => {
  vi.clearAllMocks()
  process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000'
  process.env.BOLAGSVERKET_FILING_ENABLED = 'true'
  delete process.env.BOLAGSVERKET_ENV
})

afterEach(() => {
  if (ORIGINAL_APP_URL === undefined) delete process.env.NEXT_PUBLIC_APP_URL
  else process.env.NEXT_PUBLIC_APP_URL = ORIGINAL_APP_URL
  if (ORIGINAL_BV_ENV === undefined) delete process.env.BOLAGSVERKET_ENV
  else process.env.BOLAGSVERKET_ENV = ORIGINAL_BV_ENV
  if (ORIGINAL_FILING_ENABLED === undefined) delete process.env.BOLAGSVERKET_FILING_ENABLED
  else process.env.BOLAGSVERKET_FILING_ENABLED = ORIGINAL_FILING_ENABLED
})

describe('POST /submissions: write-role enforcement', () => {
  it('rejects viewer members with 403 BOLAGSVERKET_FORBIDDEN', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'viewer' }, error: null }) // company_members

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(403)
    expect(body.error.code).toBe('BOLAGSVERKET_FORBIDDEN')
  })

  it('rejects non-members (no role row) with 403', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: null }) // no membership

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(403)
    expect(body.error.code).toBe('BOLAGSVERKET_FORBIDDEN')
  })

  it('rejects viewer members on POST /poll-events too', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'viewer' }, error: null })

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(403)
    expect(body.error.code).toBe('BOLAGSVERKET_FORBIDDEN')
  })
})

describe('POST /submissions: environment validation + ceiling', () => {
  it('rejects an invalid environment setting with 400 BOLAGSVERKET_INVALID_ENVIRONMENT', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null }) // company_members
    enqueue({ data: { value: { environment: 'banana' } }, error: null }) // settings blob

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('BOLAGSVERKET_INVALID_ENVIRONMENT')
  })

  it('rejects an environment above the BOLAGSVERKET_ENV ceiling (unset → test)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })
    enqueue({ data: { value: { environment: 'prod' } }, error: null })

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(403)
    expect(body.error.code).toBe('BOLAGSVERKET_ENV_NOT_ALLOWED')
  })

  it('allows an environment at or below the ceiling', async () => {
    process.env.BOLAGSVERKET_ENV = 'accept'
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })
    enqueue({ data: { value: { environment: 'test' } }, error: null })
    vi.mocked(submitArsredovisning).mockResolvedValue({
      outcome: 'uploaded',
      submissionId: 'sub-1',
      handlingTyp: 'arsredovisning_komplett',
      idnummer: '49679',
      sha256: 'sha',
      url: 'https://ext.bolagsverket.se/eu/49679',
      utfall: [],
    })

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<{
      data: { outcome: string; idnummer?: string }
    }>(res as Response)
    expect(status).toBe(200)
    expect(body.data.outcome).toBe('uploaded')
    expect(body.data.idnummer).toBeUndefined()
    // The service got a client pinned to the validated environment.
    const deps = vi.mocked(submitArsredovisning).mock.calls[0][0]
    expect(deps.client.environment).toBe('test')
    expect(deps.appUrl).toBe('http://localhost:3000')
  })
})

describe('POST /submissions: config + error mapping', () => {
  it('fails fast with 503 BOLAGSVERKET_CONFIG_MISSING when NEXT_PUBLIC_APP_URL is unset', async () => {
    delete process.env.NEXT_PUBLIC_APP_URL
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'owner' }, error: null })

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(503)
    expect(body.error.code).toBe('BOLAGSVERKET_CONFIG_MISSING')
  })

  it('maps BolagsverketSubmissionError to its structured code (409 double submission)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })
    enqueue({ data: { value: { environment: 'test' } }, error: null })
    vi.mocked(submitArsredovisning).mockRejectedValue(
      new BolagsverketSubmissionError('BOLAGSVERKET_SUBMISSION_EXISTS', 'already active', {
        submission_id: 'sub-0',
      }),
    )

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(409)
    expect(body.error.code).toBe('BOLAGSVERKET_SUBMISSION_EXISTS')
  })

  it('returns 400 VALIDATION_ERROR for a malformed body', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })

    const res = await route('POST', '/submissions').handler(
      makePost('/submissions', { fiscal_period_id: 'not-a-uuid' }),
      makeCtx(supabase),
    )
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects an invalid personnummer before calling the filing service', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })

    const res = await route('POST', '/submissions').handler(
      makePost('/submissions', {
        ...validBody,
        avsandare_pnr: '198002309879',
      }),
      makeCtx(supabase),
    )
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(submitArsredovisning).not.toHaveBeenCalled()
  })

  // Each is a 12-digit real-looking number, so only the named rule rejects it.
  it.each([
    ['a wrong check digit', '198001019870'],
    ['a birth year after this year', '209901019878'],
    ['a samordningsnummer (day + 60)', '198001619876'],
  ])('rejects a personnummer with %s', async (_label, pnr) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })

    const res = await route('POST', '/submissions').handler(
      makePost('/submissions', { ...validBody, avsandare_pnr: pnr }),
      makeCtx(supabase),
    )
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(submitArsredovisning).not.toHaveBeenCalled()
  })
})

describe('GET /status', () => {
  it('reports resolved environment, ceiling, and env-derived certificate presence', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { value: { environment: 'test' } }, error: null })

    const res = await route('GET', '/status').handler(
      new Request('http://localhost/api/extensions/ext/bolagsverket/status'),
      makeCtx(supabase),
    )
    const { status, body } = await parseJsonResponse<{
      data: { environment: string; environment_ceiling: string; has_certificate: boolean }
    }>(res as Response)
    expect(status).toBe(200)
    expect(body.data.environment).toBe('test')
    expect(body.data.environment_ceiling).toBe('test')
    // No BOLAGSVERKET_CLIENT_CERT/_KEY in the test env.
    expect(body.data.has_certificate).toBe(false)
  })
})

describe('POST /revisionsberattelse', () => {
  const RB = '<html><ix:header>revisionsberättelse</ix:header></html>'
  const rbBody = {
    fiscal_period_id: '123e4567-e89b-12d3-a456-426614174000',
    avsandare_pnr: '198001019879',
    undertecknare: { pnr: '198001019879', fornamn: 'Rita', efternamn: 'Revisor', epost: 'rita@revisor.se' },
    fil: Buffer.from(RB, 'utf8').toString('base64'),
    notifiering_epost: ['anna@example.com'],
  }

  it('is closed while the filing release gate is closed (503)', async () => {
    process.env.BOLAGSVERKET_FILING_ENABLED = 'false'
    const { supabase } = createQueuedMockSupabase()
    const res = await route('POST', '/revisionsberattelse').handler(makePost('/revisionsberattelse', rbBody), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(503)
    expect(body.error.code).toBe('BOLAGSVERKET_NOT_RELEASED')
    expect(submitRevisionsberattelse).not.toHaveBeenCalled()
  })

  it('rejects viewer members with 403', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'viewer' }, error: null })
    const res = await route('POST', '/revisionsberattelse').handler(makePost('/revisionsberattelse', rbBody), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(403)
    expect(body.error.code).toBe('BOLAGSVERKET_FORBIDDEN')
  })

  it('rejects a file that is not base64 with 400', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })
    const res = await route('POST', '/revisionsberattelse').handler(
      makePost('/revisionsberattelse', { ...rbBody, fil: '<html>not base64</html>' }),
      makeCtx(supabase),
    )
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(submitRevisionsberattelse).not.toHaveBeenCalled()
  })

  it('maps a missing kompletteras årsredovisning to 409', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })
    enqueue({ data: { value: { environment: 'test' } }, error: null })
    vi.mocked(submitRevisionsberattelse).mockRejectedValue(
      new BolagsverketSubmissionError('BOLAGSVERKET_RB_NO_ARSREDOVISNING', 'none'),
    )
    const res = await route('POST', '/revisionsberattelse').handler(makePost('/revisionsberattelse', rbBody), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(409)
    expect(body.error.code).toBe('BOLAGSVERKET_RB_NO_ARSREDOVISNING')
  })

  it('decodes the file, passes the revisor as undertecknare and hides the idnummer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'owner' }, error: null })
    enqueue({ data: { value: { environment: 'test' } }, error: null })
    vi.mocked(submitRevisionsberattelse).mockResolvedValue({
      outcome: 'uploaded',
      submissionId: 'sub-rb',
      handlingTyp: 'revisionsberattelse',
      idnummer: '49680',
      sha256: 'sha',
      url: 'https://ext.bolagsverket.se/eu/49680',
      utfall: [],
    })
    const res = await route('POST', '/revisionsberattelse').handler(makePost('/revisionsberattelse', rbBody), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<{ data: { outcome: string; idnummer?: string } }>(res as Response)
    expect(status).toBe(200)
    expect(body.data.outcome).toBe('uploaded')
    expect(body.data.idnummer).toBeUndefined()
    const [, params] = vi.mocked(submitRevisionsberattelse).mock.calls[0]
    expect(params).toMatchObject({
      companyId: 'company-1',
      fiscalPeriodId: rbBody.fiscal_period_id,
      xhtml: RB,
      undertecknare: { pnr: '198001019879', fornamn: 'Rita', efternamn: 'Revisor', epost: 'rita@revisor.se' },
      notifieringEpost: ['anna@example.com'],
    })
  })
})

describe('POST /submissions: notifieringEpostadresser', () => {
  it('passes the revisor address on to the filing service', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })
    enqueue({ data: { value: { environment: 'test' } }, error: null })
    vi.mocked(submitArsredovisning).mockResolvedValue({ outcome: 'avtal_required', avtalstext: 'x', avtalstextAndrad: '2017-12-06' })
    const res = await route('POST', '/submissions').handler(
      makePost('/submissions', { ...validBody, notifiering_epost: ['rita@revisor.se'] }),
      makeCtx(supabase),
    )
    expect((res as Response).status).toBe(200)
    expect(vi.mocked(submitArsredovisning).mock.calls[0][1].notifieringEpost).toEqual(['rita@revisor.se'])
  })
})

describe('the reads that name the company to Bolagsverket, for a company without an organisationsnummer', () => {
  // getOrgnr threw a bare Error, which these routes answered 500 INTERNAL_ERROR.
  it.each(['/grunduppgifter', '/arendestatus'])('GET %s answers 400 SKV_ORG_NUMBER_MISSING, saying where the number is filled in', async (path) => {
    const { supabase } = createTableMockSupabase({
      extension_data: { data: null, error: null },
      company_settings: { data: { org_number: null }, error: null },
      companies: { data: { org_number: null }, error: null },
    })

    const res = await route('GET', path).handler(new Request(`http://localhost/api/extensions/ext/bolagsverket${path}`), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SKV_ORG_NUMBER_MISSING')
    expect(body.error.message).toBe(getErrorEntry('SKV_ORG_NUMBER_MISSING')!.message_sv)
  })
})
