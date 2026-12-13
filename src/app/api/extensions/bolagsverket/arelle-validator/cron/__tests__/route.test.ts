import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The Arelle validator alarm. Connected filing stops with
 * BOLAGSVERKET_ARELLE_UNAVAILABLE for every company while the validator is
 * down or refuses the application's token; this job is what tells the team.
 * Its alarm is a failed run: the ledger row's error is what the cron watch
 * mails, so each case below reads the run as the ledger would record it.
 */

const mocks = vi.hoisted(() => ({
  registryGet: vi.fn(),
  finishCronRun: vi.fn(),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/extensions/registry', () => ({
  extensionRegistry: { get: (...args: unknown[]) => mocks.registryGet(...args) },
}))
vi.mock('@/lib/cron/run-ledger', async () => {
  const actual = await vi.importActual<typeof import('@/lib/cron/run-ledger')>('@/lib/cron/run-ledger')
  return {
    ...actual,
    startCronRun: vi.fn(async (start: unknown) => ({ id: 'run-1', start })),
    finishCronRun: (...args: unknown[]) => mocks.finishCronRun(...args),
  }
})

import { GET, maxDuration } from '../route'
import { VALIDATOR_SERVICE_VERSION } from '@/lib/bokslut/ixbrl/validate/arelle-probe'
import { createCronRequest } from '@/tests/helpers'

const PATH = '/api/extensions/bolagsverket/arelle-validator/cron'
const VALIDATOR_URL = 'https://validator.example/api/validate'
const NOT_A_VERDICT = [{ code: 'NOT-A-VERDICT', severity: 'error', message: "This is the validator's check of itself." }]
const GOOD_CHECK = {
  status: 'ok',
  samples: { good: 'passed', 'bad-concept': 'failed', 'wrong-sum': 'failed', 'duplicate-mismatch': 'failed' },
  seconds: 16.2,
  validator_version: `arelle 2.48.0; service ${VALIDATOR_SERVICE_VERSION}`,
  issues: NOT_A_VERDICT,
}

const fetchMock = vi.fn()

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const run = () => GET(createCronRequest(PATH, 'Bearer cron-secret'))

/** What the ledger was told about the run: the row the cron watch reads. */
function recordedRun(): { status: string; httpStatus: number | null; error?: string | null } {
  expect(mocks.finishCronRun).toHaveBeenCalledOnce()
  return mocks.finishCronRun.mock.calls[0]![1] as { status: string; httpStatus: number | null; error?: string | null }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('CRON_SECRET', 'cron-secret')
  vi.stubEnv('BOLAGSVERKET_FILING_ENABLED', 'true')
  vi.stubEnv('BOLAGSVERKET_ARELLE_VALIDATOR_URL', VALIDATOR_URL)
  vi.stubEnv('BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN', 'validator-token')
  vi.stubGlobal('fetch', fetchMock)
  mocks.registryGet.mockReturnValue({ id: 'bolagsverket' })
  fetchMock.mockResolvedValue(json(GOOD_CHECK))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('GET /api/extensions/bolagsverket/arelle-validator/cron', () => {
  it('answers 401 without the cron secret and asks the validator nothing', async () => {
    const response = await GET(createCronRequest(PATH))

    expect(response.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers 401 with a wrong cron secret', async () => {
    const response = await GET(createCronRequest(PATH, 'Bearer not-the-secret'))

    expect(response.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  describe('quiet where there is nothing to watch', () => {
    it('skips when the bolagsverket extension is not enabled', async () => {
      mocks.registryGet.mockReturnValue(undefined)

      const response = await run()

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ skipped: true, reason: 'extension_disabled', processed: 0 })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each([undefined, 'false', '1'])('skips when BOLAGSVERKET_FILING_ENABLED is %s', async (value) => {
      if (value === undefined) delete process.env.BOLAGSVERKET_FILING_ENABLED
      else vi.stubEnv('BOLAGSVERKET_FILING_ENABLED', value)

      const response = await run()

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ data: { skipped: true, reason: 'filing_not_released' } })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(recordedRun().status).toBe('ok')
    })

    it('skips when no validator address is configured', async () => {
      vi.stubEnv('BOLAGSVERKET_ARELLE_VALIDATOR_URL', '')

      const response = await run()

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ data: { skipped: true, reason: 'validator_not_configured' } })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(recordedRun().status).toBe('ok')
    })
  })

  it('raises no alarm when the instance check passes', async () => {
    const response = await run()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { ok: true, httpStatus: 200, samples: GOOD_CHECK.samples, seconds: 16.2 },
    })
    const [target, init] = fetchMock.mock.calls[0]! as [URL, RequestInit]
    expect(String(target)).toBe(`${VALIDATOR_URL}?deep=1`)
    expect(init.method).toBe('GET')
    expect(init.headers).toEqual({ Authorization: 'Bearer validator-token' })
    expect(init.redirect).toBe('manual')
    expect(recordedRun()).toMatchObject({ status: 'ok', httpStatus: 200 })
  })

  it('raises a token mismatch alarm on a 401, not an outage', async () => {
    fetchMock.mockResolvedValue(json({ error: 'UNAUTHORIZED' }, 401))

    const response = await run()

    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe('BOLAGSVERKET_ARELLE_UNAVAILABLE')
    const recorded = recordedRun()
    expect(recorded).toMatchObject({ status: 'failed', httpStatus: 503 })
    expect(recorded.error).toMatch(/^ArelleValidatorDown: Arelle validator token mismatch: /)
    expect(recorded.error).toContain('BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN')
    expect(recorded.error).not.toContain('validator-token')
  })

  it('raises an outdated alarm when the validator runs an older rule, and says that filing goes on', async () => {
    fetchMock.mockResolvedValue(json({ ...GOOD_CHECK, validator_version: 'arelle 2.48.0; service 1' }))

    const response = await run()

    expect(response.status).toBe(503)
    expect((await response.json()).error.code).toBe('BOLAGSVERKET_ARELLE_OUTDATED')
    const recorded = recordedRun()
    expect(recorded).toMatchObject({ status: 'failed', httpStatus: 503 })
    expect(recorded.error).toMatch(/^ArelleValidatorOutdated: Arelle validator runs an older rule: /)
    expect(recorded.error).toContain('Filing goes on meanwhile, under the older rule.')
  })

  it('raises an unavailable alarm on a 5xx, with what the validator said', async () => {
    fetchMock.mockResolvedValue(
      json({ status: 'unavailable', samples: { good: 'passed', 'bad-concept': 'passed' }, seconds: 12 }, 503),
    )

    const response = await run()

    expect(response.status).toBe(503)
    const recorded = recordedRun()
    expect(recorded.status).toBe('failed')
    expect(recorded.error).toMatch(/^ArelleValidatorDown: Arelle validator unavailable: the instance check answered HTTP 503 /)
    expect(recorded.error).toContain('bad-concept=passed')
  })

  it('raises an unavailable alarm on a gateway error page that is no JSON', async () => {
    fetchMock.mockResolvedValue(new Response('<html>502 Bad Gateway</html>', { status: 502 }))

    await run()

    expect(recordedRun().error).toMatch(/Arelle validator unavailable: the instance check answered HTTP 502\./)
  })

  it('raises an unreachable alarm when the validator does not answer', async () => {
    fetchMock.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))

    const response = await run()

    expect(response.status).toBe(503)
    const recorded = recordedRun()
    expect(recorded.status).toBe('failed')
    expect(recorded.error).toMatch(/^ArelleValidatorDown: Arelle validator unreachable: fetch failed \(ENOTFOUND\)\./)
  })

  it('raises a token missing alarm without asking when filing is on and the application has no token', async () => {
    vi.stubEnv('BOLAGSVERKET_ARELLE_VALIDATOR_TOKEN', '')

    const response = await run()

    expect(response.status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(recordedRun().error).toMatch(/^ArelleValidatorDown: Arelle validator token missing: /)
  })

  it('declares a limit above the instance check timeout', () => {
    expect(maxDuration).toBe(300)
  })
})
