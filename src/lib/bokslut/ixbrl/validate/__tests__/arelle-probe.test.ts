import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ArelleValidatorDownError, probeArelleValidator, VALIDATOR_SERVICE_VERSION } from '../arelle-probe'

const URL_ = 'https://validator.example/api/validate'
const NOT_A_VERDICT = [{ code: 'NOT-A-VERDICT', severity: 'error', message: "This is the validator's check of itself." }]
const VERSION = `arelle 2.48.0; service ${VALIDATOR_SERVICE_VERSION}`

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function answering(response: Response | Error) {
  const fetchMock = vi.fn(async () => {
    if (response instanceof Error) throw response
    return response
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('probeArelleValidator', () => {
  it('passes on the instance check: status ok, its samples, the rule it runs and the NOT-A-VERDICT marker', async () => {
    const samples = { good: 'passed', 'bad-concept': 'failed', 'wrong-sum': 'failed', 'duplicate-mismatch': 'failed' }
    answering(json({ status: 'ok', samples, seconds: 15.9, validator_version: VERSION, issues: NOT_A_VERDICT }))

    expect(await probeArelleValidator({ url: URL_, token: 't' })).toEqual({ ok: true, httpStatus: 200, samples, seconds: 15.9 })
  })

  it('raises the alarm for a validator on an older rule, and says that filing goes on', async () => {
    const samples = { good: 'passed', 'bad-concept': 'failed' }
    for (const version of ['arelle 2.48.0; service 1', 'arelle 2.48.0', undefined]) {
      answering(json({ status: 'ok', samples, seconds: 15.9, validator_version: version, issues: NOT_A_VERDICT }))

      const result = await probeArelleValidator({ url: URL_, token: 't' })

      expect(result).toMatchObject({ ok: false, problem: 'outdated', httpStatus: 200 })
      if (result.ok) throw new Error('expected a failure')
      expect(result.message).toContain(`this application expects service ${VALIDATOR_SERVICE_VERSION}`)
      expect(result.message).toContain('services/arelle-validator/README.md, Deploy')
      expect(result.message).toContain('Filing goes on meanwhile, under the older rule.')
      expect(result.message).not.toContain('Every Bolagsverket filing stops')
      expect(new ArelleValidatorDownError(result)).toMatchObject({
        name: 'ArelleValidatorOutdated',
        code: 'BOLAGSVERKET_ARELLE_OUTDATED',
        problem: 'outdated',
      })
    }
  })

  it('passes a validator on a newer rule, with the package named after it', async () => {
    const samples = { good: 'passed' }
    const version = `arelle 2.48.0; service ${VALIDATOR_SERVICE_VERSION + 1}; taxonomi-paket-2024-09-12_rev20250312.zip`
    answering(json({ status: 'ok', samples, validator_version: version, issues: NOT_A_VERDICT }))

    expect(await probeArelleValidator({ url: URL_, token: 't' })).toMatchObject({ ok: true })
  })

  it('expects the rule the validator in this repository runs', () => {
    const init = fs.readFileSync(path.resolve(__dirname, '../../../../../../services/arelle-validator/arelle_validator/__init__.py'), 'utf8')

    expect(init).toContain(`SERVICE_VERSION = "${VALIDATOR_SERVICE_VERSION}"`)
  })

  it('keeps a query the address already has and adds deep=1', async () => {
    const fetchMock = answering(json({ status: 'ok', samples: {}, issues: NOT_A_VERDICT }))

    await probeArelleValidator({ url: `${URL_}?region=arn1`, token: 't' })

    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(`${URL_}?region=arn1&deep=1`)
  })

  it('does not take the health check (no samples) for the instance check', async () => {
    answering(json({ status: 'ok', validator_version: 'arelle 2.48.0; service 1', issues: NOT_A_VERDICT }))

    const result = await probeArelleValidator({ url: URL_, token: 't' })

    expect(result).toMatchObject({ ok: false, problem: 'unexpected_answer', httpStatus: 200 })
  })

  it('does not take a 200 without the marker for a pass: something else answered', async () => {
    answering(json({ ok: true, issues: [] }))

    const result = await probeArelleValidator({ url: URL_, token: 't' })

    expect(result).toMatchObject({ ok: false, problem: 'unexpected_answer' })
    expect(result.ok === false && result.message).toContain('a 200 that is not the instance check')
  })

  it('reports a redirect as one, not as the 401 a followed redirect would turn into', async () => {
    answering(new Response(null, { status: 308, headers: { Location: 'https://elsewhere.example/api/validate' } }))

    const result = await probeArelleValidator({ url: URL_, token: 't' })

    expect(result).toMatchObject({ ok: false, problem: 'unexpected_answer', httpStatus: 308 })
    expect(result.ok === false && result.message).toContain('a redirect')
  })

  it('reports a wrong address (404) with what came back', async () => {
    answering(json({ error: 'NOT_FOUND' }, 404))

    const result = await probeArelleValidator({ url: URL_, token: 't' })

    expect(result).toMatchObject({ ok: false, problem: 'unexpected_answer', httpStatus: 404 })
    expect(result.ok === false && result.message).toContain('HTTP 404 (NOT_FOUND)')
  })

  it('names a validator that has no token of its own', async () => {
    answering(json({ error: 'TOKEN-NOT-SET' }, 503))

    const result = await probeArelleValidator({ url: URL_, token: 't' })

    expect(result).toMatchObject({ ok: false, problem: 'unavailable', httpStatus: 503 })
    expect(result.ok === false && result.message).toContain('(TOKEN-NOT-SET)')
  })

  it('names the missing parts of an incomplete instance', async () => {
    answering(json({ status: 'unavailable', missing: ['arelle', 'taxonomy'] }, 503))

    const result = await probeArelleValidator({ url: URL_, token: 't' })

    expect(result.ok === false && result.message).toContain('(missing arelle, taxonomy)')
  })

  it('says how long it waited when the check runs out of time', async () => {
    answering(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))

    const result = await probeArelleValidator({ url: URL_, token: 't', timeoutMs: 240_000 })

    expect(result).toMatchObject({ ok: false, problem: 'unreachable', httpStatus: null })
    expect(result.ok === false && result.message).toContain('no answer in 240 s')
  })

  it('reports a body that runs out of time after the headers as the timeout, not as a strange answer', async () => {
    const stalled = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
    answering(stalled)

    const result = await probeArelleValidator({ url: URL_, token: 't', timeoutMs: 240_000 })

    expect(result).toMatchObject({ ok: false, problem: 'unreachable', httpStatus: 200 })
    expect(result.ok === false && result.message).toContain('no answer in 240 s while reading its answer')
  })

  it('still reads a gateway HTML page by its status', async () => {
    answering(new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))

    const result = await probeArelleValidator({ url: URL_, token: 't' })

    expect(result).toMatchObject({ ok: false, problem: 'unavailable', httpStatus: 502 })
  })

  it('refuses an address that is no URL without a request', async () => {
    const fetchMock = answering(json({}))

    const result = await probeArelleValidator({ url: 'not a url', token: 't' })

    expect(result).toMatchObject({ ok: false, problem: 'unexpected_answer' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('every failure says what it blocks, and its error carries the filing code', async () => {
    answering(json({ error: 'UNAUTHORIZED' }, 401))

    const result = await probeArelleValidator({ url: URL_, token: 't' })
    if (result.ok) throw new Error('expected a failure')
    const error = new ArelleValidatorDownError(result)

    expect(result.message).toContain('Every Bolagsverket filing stops with BOLAGSVERKET_ARELLE_UNAVAILABLE')
    expect(error).toMatchObject({ name: 'ArelleValidatorDown', code: 'BOLAGSVERKET_ARELLE_UNAVAILABLE', problem: 'token_mismatch', httpStatus: 401 })
  })
})
