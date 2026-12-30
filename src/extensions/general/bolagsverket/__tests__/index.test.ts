import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import { createQueuedMockSupabase, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('../lib/submission-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/submission-service')>()
  return {
    ...actual,
    submitArsredovisning: vi.fn(),
    submitRevisionsberattelse: vi.fn(),
    ensureSubscription: vi.fn(),
    applyHandelse: vi.fn(),
    settleStaleSending: vi.fn(async () => 0),
  }
})

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: vi.fn(),
}))

import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { bolagsverketExtension } from '../index'
import {
  applyHandelse,
  BolagsverketSubmissionError,
  ensureSubscription,
  settleStaleSending,
  submitArsredovisning,
  submitRevisionsberattelse,
} from '../lib/submission-service'
import { BolagsverketApiError, BolagsverketClient } from '../lib/client'
import type { ArendestatusSvar, HandelseMeddelande } from '../types'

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

/** POST /poll-events: what the status refresh answers. */
interface PollAnswer {
  data: { applied: number; handelser_read: boolean; arendestatus: ArendestatusSvar | null }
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
    enqueue({ data: { is_sandbox: false }, error: null }) // company_settings
    enqueue({ data: { value: { environment: 'banana' } }, error: null }) // settings blob

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)
    expect(status).toBe(400)
    expect(body.error.code).toBe('BOLAGSVERKET_INVALID_ENVIRONMENT')
  })

  it('rejects an environment above the BOLAGSVERKET_ENV ceiling (unset → test)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { role: 'member' }, error: null })
    enqueue({ data: { is_sandbox: false }, error: null })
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
    enqueue({ data: { is_sandbox: false }, error: null })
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

// A sandbox's årsredovisning can still be signed on paper, so a refused BankID
// signing alone does not keep it from being filed.
describe('a sandbox company files nothing with Bolagsverket and asks it nothing', () => {
  it.each([
    ['a sandbox company', { data: { is_sandbox: true } }, 403],
    ['a company whose flag cannot be read', { error: { message: 'connection lost' } }, 500],
  ])('refuses %s on every route that reaches Bolagsverket', async (_who, flag, refusal) => {
    const { supabase } = createTableMockSupabase({
      company_members: { data: { role: 'owner' } },
      company_settings: flag,
      companies: { data: { org_number: '5560000167' } },
    })
    vi.mocked(submitArsredovisning).mockResolvedValue({ outcome: 'uploaded' } as never)
    const upstream = vi.spyOn(BolagsverketClient.prototype, 'getGrunduppgifter').mockResolvedValue({} as never)
    const status = vi.spyOn(BolagsverketClient.prototype, 'getArendestatus').mockResolvedValue({} as never)
    try {
      const get = (path: string) => new Request(`http://localhost/api/extensions/ext/bolagsverket${path}`)
      const answers = [
        await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase)),
        await route('GET', '/grunduppgifter').handler(get('/grunduppgifter'), makeCtx(supabase)),
        await route('GET', '/arendestatus').handler(get('/arendestatus'), makeCtx(supabase)),
        // The filing page offers digital filing from this answer.
        await route('GET', '/status').handler(get('/status'), makeCtx(supabase)),
      ]
      for (const answer of answers) {
        const { status: code, body } = await parseJsonResponse<ErrorEnvelope>(answer as Response)
        expect(code).toBe(refusal)
        // A real company is not told that it is a sandbox.
        expect(body.error.code === 'SANDBOX_BLOCKED').toBe(refusal === 403)
      }
      expect(submitArsredovisning).not.toHaveBeenCalled()
      expect(upstream).not.toHaveBeenCalled()
      expect(status).not.toHaveBeenCalled()
    } finally {
      upstream.mockRestore()
      status.mockRestore()
    }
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
    enqueue({ data: { is_sandbox: false }, error: null })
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
    enqueue({ data: { is_sandbox: false }, error: null })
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
    enqueue({ data: { is_sandbox: false }, error: null })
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
    enqueue({ data: { is_sandbox: false }, error: null })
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
    enqueue({ data: { is_sandbox: false }, error: null })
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

describe("a call Bolagsverket's firewall stopped", () => {
  const blocked = new BolagsverketApiError(
    'Bolagsverkets brandvägg stoppade anropet. Vänta en stund och försök igen.',
    200,
    '<html><head><title>Request Rejected</title></head><body>Your support ID is: 1234567890</body></html>',
  )

  afterEach(() => vi.restoreAllMocks())

  it('answers a read 502 BOLAGSVERKET_CALL_BLOCKED, with the support ID in the log and not in the answer', async () => {
    vi.spyOn(BolagsverketClient.prototype, 'getGrunduppgifter').mockRejectedValue(blocked)
    const { supabase } = createTableMockSupabase({
      extension_data: { data: null, error: null },
      company_settings: { data: { org_number: '5560001111' }, error: null },
      companies: { data: { org_number: '5560001111' }, error: null },
    })
    const ctx = makeCtx(supabase)

    const res = await route('GET', '/grunduppgifter').handler(new Request('http://localhost/api/extensions/ext/bolagsverket/grunduppgifter'), ctx)
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)

    expect(status).toBe(502)
    expect(body.error.code).toBe('BOLAGSVERKET_CALL_BLOCKED')
    expect(body.error.message).toBe(getErrorEntry('BOLAGSVERKET_CALL_BLOCKED')!.message_sv)
    expect(JSON.stringify(body)).not.toContain('1234567890')
    expect(ctx.log.warn).toHaveBeenCalledWith(
      'a call to Bolagsverket failed',
      expect.objectContaining({ companyId: 'company-1', upstreamStatus: 200, upstreamBody: expect.stringContaining('1234567890') }),
    )
  })

  it('answers a filing it stopped before the upload the same way', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { role: 'owner' } }, // write role
      { data: null }, // extension_data environment setting
    ])
    vi.mocked(submitArsredovisning).mockRejectedValue(blocked)

    const res = await route('POST', '/submissions').handler(makePost('/submissions'), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)

    expect(status).toBe(502)
    expect(body.error.code).toBe('BOLAGSVERKET_CALL_BLOCKED')
  })
})

describe('POST /poll-events: the status refresh follows the filing even when the subscription failed', () => {
  const HOOK = 'http://localhost:3000/api/extensions/ext/bolagsverket/webhook'
  const handelse = {
    typ: 'AR-v2',
    id: '5560001111',
    nr: 4,
    tid: '2027-05-21T10:00:00.000+02:00',
    data: { version: '2.0', handlingsinfo: [{ handling: 'arsredovisning', idnummer: '49679' }], status: 'arsred_inkommen' },
  } as HandelseMeddelande

  /**
   * `open`: a filing of the company's is still open with Bolagsverket (sending,
   * unknown, uploaded, inkommen, ...). `unread`: the table that gives no answer.
   */
  function company(
    subscription: { url: string; expires_at: string | null } | null,
    open = true,
    unread?: 'bolagsverket_subscriptions' | 'arsredovisning_submissions',
  ) {
    return createTableMockSupabase({
      company_members: { data: { role: 'owner' }, error: null },
      extension_data: { data: { value: { environment: 'test' } }, error: null },
      company_settings: { data: { org_number: '556000-1111' }, error: null },
      companies: { data: { org_number: '556000-1111' }, error: null },
      bolagsverket_subscriptions: { data: subscription, error: null },
      arsredovisning_submissions: { data: open ? [{ id: 'sub-1' }] : [], error: null },
      ...(unread ? { [unread]: { data: null, error: { message: 'TypeError: fetch failed', code: '' } } } : {}),
    })
  }

  function pollReturns(meddelanden: HandelseMeddelande[]) {
    return vi.spyOn(BolagsverketClient.prototype, 'hamtaHandelser').mockResolvedValue({ meddelanden } as never)
  }

  /** Bolagsverket's latest ärende for the company: the read that needs no subscription. */
  const arende: ArendestatusSvar = {
    orgnr: '5560001111',
    namn: 'Testbolaget AB',
    hamtat: '2027-05-21T10:01:39.598+02:00',
    tidpunkt: '2027-05-21',
    typ: 'arsred_inkommen',
    arendenummer: '12345/2027',
    rakenskapsperiod: { from: '2026-01-01', tom: '2026-12-31' },
  }
  const refusal = new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 400).', 400, '{"kod":9004,"text":"Tekniskt felaktig request."}')
  let arendestatus: MockInstance<BolagsverketClient['getArendestatus']>

  beforeEach(() => {
    arendestatus = vi.spyOn(BolagsverketClient.prototype, 'getArendestatus').mockResolvedValue(arende)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('creates the subscription first through the upload\'s path, then polls with it and applies what it finds', async () => {
    vi.mocked(ensureSubscription).mockResolvedValue({ url: HOOK })
    const poll = pollReturns([handelse])
    const { supabase } = company(null)
    const ctx = makeCtx(supabase)

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), ctx)
    const { status, body } = await parseJsonResponse<{ data: { applied: number } }>(res as Response)

    expect(status).toBe(200)
    expect(body.data.applied).toBe(1)
    expect(settleStaleSending).toHaveBeenCalledWith(supabase, 'company-1', ctx.log)
    expect(ensureSubscription).toHaveBeenCalledWith(
      { supabase, client: expect.any(BolagsverketClient), appUrl: 'http://localhost:3000', log: ctx.log },
      'company-1',
      'user-1',
      '5560001111',
    )
    expect(poll).toHaveBeenCalledWith({ url: HOOK, orgnr: ['5560001111'] })
    expect(applyHandelse).toHaveBeenCalledWith(supabase, handelse, ['company-1'], ctx.log, ['test'])
  })

  it('renews a subscription that has run out, like a missing one', async () => {
    vi.mocked(ensureSubscription).mockResolvedValue({ url: HOOK })
    pollReturns([])
    const { supabase } = company({ url: 'https://old.example/hook', expires_at: '2020-01-01T00:00:00.000Z' })

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))

    expect((res as Response).status).toBe(200)
    expect(ensureSubscription).toHaveBeenCalledTimes(1)
  })

  it('polls with a live subscription as it stands, creating nothing', async () => {
    const poll = pollReturns([])
    const { supabase } = company({ url: 'https://live.example/hook', expires_at: '2999-01-01T00:00:00.000Z' })

    const res = await route('POST', '/poll-events').handler(
      makePost('/poll-events', { fromtidpunkt: '2027-05-01T00:00:00' }),
      makeCtx(supabase),
    )

    expect((res as Response).status).toBe(200)
    expect(ensureSubscription).not.toHaveBeenCalled()
    expect(poll).toHaveBeenCalledWith({ url: 'https://live.example/hook', orgnr: ['5560001111'], fromtidpunkt: '2027-05-01T00:00:00' })
  })

  it('answers BOLAGSVERKET_CONFIG_MISSING, not a missing subscription, when the install has no URL to register', async () => {
    delete process.env.NEXT_PUBLIC_APP_URL
    const poll = pollReturns([])
    const { supabase } = company(null)

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)

    expect(status).toBe(503)
    expect(body.error.code).toBe('BOLAGSVERKET_CONFIG_MISSING')
    expect(ensureSubscription).not.toHaveBeenCalled()
    expect(poll).not.toHaveBeenCalled()
  })

  it('asks Bolagsverket for no subscription when no filing of the company is open, and fetches nothing without one', async () => {
    const poll = pollReturns([handelse])
    const { supabase } = company(null, false)

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<{ data: { applied: number } }>(res as Response)

    expect(status).toBe(200)
    expect(body.data.applied).toBe(0)
    expect(ensureSubscription).not.toHaveBeenCalled()
    expect(poll).not.toHaveBeenCalled()
  })

  it('polls with a run-out subscription as it stands, renewing nothing, when no filing is open', async () => {
    const poll = pollReturns([])
    const { supabase } = company({ url: 'https://old.example/hook', expires_at: '2020-01-01T00:00:00.000Z' }, false)

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))

    expect((res as Response).status).toBe(200)
    expect(ensureSubscription).not.toHaveBeenCalled()
    expect(poll).toHaveBeenCalledWith({ url: 'https://old.example/hook', orgnr: ['5560001111'] })
  })

  // It answered "Status uppdaterad från Bolagsverket" without having asked.
  it.each([
    ['the subscription could not be read', false, 'bolagsverket_subscriptions'],
    ['the subscription could not be read, with a filing open', true, 'bolagsverket_subscriptions'],
    ['there is none, and it could not be read whether a filing is open', true, 'arsredovisning_submissions'],
  ] as const)('says that it failed, and registers nothing, when %s', async (_why, open, unread) => {
    const poll = pollReturns([])
    const { supabase } = company(null, open, unread)

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))

    expect((res as Response).status).toBe(500)
    expect(ensureSubscription).not.toHaveBeenCalled()
    expect(poll).not.toHaveBeenCalled()
  })

  it('polls with a run-out subscription as it stands when it could not be read whether a filing is open', async () => {
    const poll = pollReturns([])
    const { supabase } = company({ url: 'https://old.example/hook', expires_at: '2020-01-01T00:00:00.000Z' }, true, 'arsredovisning_submissions')

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))

    expect((res as Response).status).toBe(200)
    expect(ensureSubscription).not.toHaveBeenCalled()
    expect(poll).toHaveBeenCalledWith({ url: 'https://old.example/hook', orgnr: ['5560001111'] })
  })

  it('polls with a run-out subscription as it stands when Bolagsverket refuses to renew it', async () => {
    vi.mocked(ensureSubscription).mockRejectedValue(new Error('subscription refused'))
    const poll = pollReturns([])
    const { supabase } = company({ url: 'https://old.example/hook', expires_at: '2020-01-01T00:00:00.000Z' })
    const ctx = makeCtx(supabase)

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), ctx)

    expect((res as Response).status).toBe(200)
    expect(poll).toHaveBeenCalledWith({ url: 'https://old.example/hook', orgnr: ['5560001111'] })
    expect(ctx.log.warn).toHaveBeenCalledWith(expect.stringMatching(/could not renew/), expect.objectContaining({ error: 'subscription refused' }))
  })

  it('applies the händelser in the order Bolagsverket numbered them', async () => {
    const registrerad = { ...handelse, nr: 5, data: { ...handelse.data, status: 'arsred_registrerad' } } as HandelseMeddelande
    pollReturns([registrerad, handelse])
    const { supabase } = company({ url: 'https://live.example/hook', expires_at: '2999-01-01T00:00:00.000Z' })

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))

    expect((res as Response).status).toBe(200)
    expect(vi.mocked(applyHandelse).mock.calls.map((call) => (call[1] as HandelseMeddelande).nr)).toEqual([4, 5])
  })

  it('reads where the case stands when Bolagsverket refuses the subscription, and says the händelser were not read', async () => {
    vi.mocked(ensureSubscription).mockRejectedValue(refusal)
    const poll = pollReturns([])
    const { supabase } = company(null)
    const ctx = makeCtx(supabase)

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), ctx)
    const { status, body } = await parseJsonResponse<PollAnswer>(res as Response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ applied: 0, handelser_read: false, arendestatus: arende })
    expect(arendestatus).toHaveBeenCalledWith('5560001111')
    expect(poll).not.toHaveBeenCalled()
    // The refusal itself stays in the log, as before.
    expect(ctx.log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/could not read the händelser/),
      expect.objectContaining({ companyId: 'company-1', upstreamStatus: 400, felkod: '9004' }),
    )
  })

  it('reads where the case stands when the subscription is in place but the händelser cannot be fetched', async () => {
    vi.spyOn(BolagsverketClient.prototype, 'hamtaHandelser').mockRejectedValue(new BolagsverketApiError('tillfälligt otillgänglig', 503, ''))
    const { supabase } = company({ url: 'https://live.example/hook', expires_at: '2999-01-01T00:00:00.000Z' })

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<PollAnswer>(res as Response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ applied: 0, handelser_read: false, arendestatus: arende })
  })

  it('answers where the case stands next to the händelser it applied', async () => {
    pollReturns([handelse])
    const { supabase } = company({ url: 'https://live.example/hook', expires_at: '2999-01-01T00:00:00.000Z' })

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<PollAnswer>(res as Response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ applied: 1, handelser_read: true, arendestatus: arende })
  })

  it('applies the händelser also when where the case stands cannot be read', async () => {
    pollReturns([handelse])
    arendestatus.mockRejectedValue(new BolagsverketApiError('Ingen träff hos Bolagsverket (404).', 404, ''))
    const { supabase } = company({ url: 'https://live.example/hook', expires_at: '2999-01-01T00:00:00.000Z' })

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<PollAnswer>(res as Response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ applied: 1, handelser_read: true, arendestatus: null })
  })

  it('reads an answer that names no händelser as none (meddelanden is optional in the specification)', async () => {
    vi.spyOn(BolagsverketClient.prototype, 'hamtaHandelser').mockResolvedValue({} as never)
    const { supabase } = company({ url: 'https://live.example/hook', expires_at: '2999-01-01T00:00:00.000Z' })

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<PollAnswer>(res as Response)

    expect(status).toBe(200)
    expect(body.data).toEqual({ applied: 0, handelser_read: true, arendestatus: arende })
  })

  it("answers the refusal of the subscription as the route's error only when the case cannot be read either", async () => {
    vi.mocked(ensureSubscription).mockRejectedValue(refusal)
    arendestatus.mockRejectedValue(new BolagsverketApiError('tillfälligt otillgänglig', 503, ''))
    const poll = pollReturns([])
    const { supabase } = company(null)

    const res = await route('POST', '/poll-events').handler(makePost('/poll-events', {}), makeCtx(supabase))
    const { status, body } = await parseJsonResponse<ErrorEnvelope>(res as Response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('BOLAGSVERKET_API_ERROR')
    expect(poll).not.toHaveBeenCalled()
  })
})

describe('POST /webhook', () => {
  // Bolagsverket's specification of the receiver (arsredovisning_handelse_api_template
  // 2.0) names the header of a delivery Auth: it carries the authKey the
  // subscription was created with. This is its test message, which applies nothing.
  async function deliver(
    headers: Record<string, string>,
    subscriptions: { data: unknown; error: unknown } = { data: [{ company_id: 'company-1', auth_secret: 's3cret', environment: 'prod' }], error: null },
    delivery: { nr: number; status: string; filings: { data: unknown; error: unknown } } = { nr: -1, status: 'test', filings: { data: [], error: null } },
  ): Promise<Response> {
    const { supabase } = createTableMockSupabase({
      bolagsverket_subscriptions: subscriptions,
      arsredovisning_submissions: delivery.filings,
    })
    vi.mocked(createServiceClientNoCookies).mockReturnValue(supabase as never)
    const res = await route('POST', '/webhook').handler(
      new Request('http://localhost/api/extensions/ext/bolagsverket/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          typ: 'AR-v2',
          id: '5560001111',
          nr: delivery.nr,
          tid: '2027-05-21T10:00:00.000+02:00',
          data: { version: '2.0', handlingsinfo: [], status: delivery.status },
        }),
      }),
      makeCtx(supabase),
    )
    return res as Response
  }

  it("takes the subscription's key from the Auth header, and no other", async () => {
    expect((await deliver({ Auth: 's3cret' })).status).toBe(200)
    expect((await deliver({ Auth: 'another' })).status).toBe(401)
    expect((await deliver({ authKey: 's3cret' })).status).toBe(401)
  })

  it('answers 503 with Retry-After, whatever key came, when the subscriptions could not be read', async () => {
    for (const key of ['s3cret', 'another']) {
      const res = await deliver({ Auth: key }, { data: null, error: { message: 'TypeError: fetch failed', code: '' } })
      expect(res.status).toBe(503)
      expect(res.headers.get('Retry-After')).toBe('5')
      expect((await res.json()).error.code).toBe('TRANSIENT_ERROR')
    }
  })

  // The receiver's specification: 200, 201, 202 and 204 are taken as received,
  // and after any other status Bolagsverket sends the same message again.
  it('answers 503 to a händelse when the filing it is about could not be read, and 200 once it can', async () => {
    const handelse = { nr: 5, status: 'arsred_registrerad' }
    for (const error of [
      { message: 'TypeError: fetch failed', code: '' },
      { message: 'canceling statement due to statement timeout', code: '57014' },
    ]) {
      expect((await deliver({ Auth: 's3cret' }, undefined, { ...handelse, filings: { data: null, error } })).status).toBe(503)
    }
    expect((await deliver({ Auth: 's3cret' }, undefined, { ...handelse, filings: { data: [], error: null } })).status).toBe(200)
  })
})

describe('GET /submissions', () => {
  it('settles a sending whose request was cut off before it lists the attempts', async () => {
    const { supabase } = createTableMockSupabase({
      arsredovisning_submissions: { data: [{ id: 'sub-1', status: 'unknown' }], error: null },
    })
    const ctx = makeCtx(supabase)

    const res = await route('GET', '/submissions').handler(
      new Request('http://localhost/api/extensions/ext/bolagsverket/submissions?fiscal_period_id=period-1'),
      ctx,
    )
    const { status, body } = await parseJsonResponse<{ data: Array<{ id: string }> }>(res as Response)

    expect(status).toBe(200)
    expect(body.data).toEqual([{ id: 'sub-1', status: 'unknown' }])
    expect(settleStaleSending).toHaveBeenCalledWith(supabase, 'company-1', ctx.log)
  })
})
