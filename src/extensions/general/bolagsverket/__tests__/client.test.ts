import { describe, it, expect, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const mockRequest = vi.fn()
vi.mock('node:https', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:https')>()),
  request: (...args: unknown[]) => mockRequest(...args),
}))
const mockWarn = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: mockWarn, error: vi.fn() }) }))

import {
  BolagsverketClient,
  BolagsverketApiError,
  BOLAGSVERKET_ERROR_MESSAGES,
  bolagsverketErrorDetail,
  configFromEnv,
  extractFelkod,
  isBolagsverketEnvironment,
  isFirewallRejection,
} from '../lib/client'

describe('configFromEnv', () => {
  const originalEnv = process.env.BOLAGSVERKET_ENV
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.BOLAGSVERKET_ENV
    else process.env.BOLAGSVERKET_ENV = originalEnv
  })

  it('defaults to the test environment', () => {
    delete process.env.BOLAGSVERKET_ENV
    const config = configFromEnv()
    expect(config.environment).toBe('test')
  })

  it('rejects an invalid environment override with a clear error', () => {
    expect(() => configFromEnv({ environment: 'banana' as never })).toThrow(
      /Ogiltig Bolagsverket-miljö/,
    )
  })

  it('rejects a garbage BOLAGSVERKET_ENV env var with a clear error', () => {
    process.env.BOLAGSVERKET_ENV = 'production' // common typo for 'prod'
    expect(() => configFromEnv()).toThrow(/Ogiltig Bolagsverket-miljö/)
  })

  it('isBolagsverketEnvironment validates the three known environments', () => {
    expect(isBolagsverketEnvironment('test')).toBe(true)
    expect(isBolagsverketEnvironment('accept')).toBe(true)
    expect(isBolagsverketEnvironment('prod')).toBe(true)
    expect(isBolagsverketEnvironment('production')).toBe(false)
    expect(isBolagsverketEnvironment(undefined)).toBe(false)
    expect(isBolagsverketEnvironment(null)).toBe(false)
  })

  it('decodes base64-wrapped PEM material', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----'
    const config = configFromEnv({
      environment: 'accept',
      clientCertPem: pem,
      clientKeyPem: pem,
    })
    expect(config.clientCertPem).toContain('-----BEGIN CERTIFICATE-----')
  })
})

describe('BolagsverketClient', () => {
  it('refuses accept/prod calls without an organisationscertifikat', async () => {
    const client = new BolagsverketClient({ environment: 'accept' })
    await expect(client.getGrunduppgifter('5560001111')).rejects.toThrow(
      /Organisationscertifikat saknas/,
    )
  })

  it('exposes the configured environment', () => {
    expect(new BolagsverketClient({ environment: 'test' }).environment).toBe('test')
    expect(new BolagsverketClient({ environment: 'prod' }).environment).toBe('prod')
  })
})

describe('handelseprenumeration request', () => {
  /** Answers the request with this status and body; what it wrote is collected. */
  function answering(statusCode: number, body = ''): string[] {
    const written: string[] = []
    mockRequest.mockReset().mockImplementation((_options: unknown, onResponse: (res: EventEmitter) => void) =>
      Object.assign(new EventEmitter(), {
        write: (chunk: string) => written.push(chunk),
        end: () =>
          queueMicrotask(() => {
            const res = Object.assign(new EventEmitter(), { statusCode })
            onResponse(res)
            if (body) res.emit('data', Buffer.from(body, 'utf8'))
            res.emit('end')
          }),
      }),
    )
    return written
  }

  it('names the delivery secret authKey, the field Bolagsverket accepts', async () => {
    const written = answering(202)

    await new BolagsverketClient({ environment: 'test' }).createSubscription(
      'https://app.test/hook',
      '5560001111',
      's3cret-value',
    )

    expect(mockRequest.mock.calls[0][0]).toMatchObject({
      method: 'POST',
      path: '/testapi/hantera-arsredovisningsprenumerationer/v2.0/handelseprenumeration/',
    })
    // Bolagsverket refuses a field it does not know (felkod 9004), so the
    // body is compared whole: url, orgnr, authKey and skickaTestmeddelande
    // are the four it takes.
    expect(JSON.parse(written.join(''))).toEqual({
      prenumerationer: [{ url: 'https://app.test/hook', orgnr: '5560001111', authKey: 's3cret-value' }],
    })
  })

  // Bolagsverket's parser quotes what it could not read inside the text of
  // its JSON answer, so an echoed request arrives with its quotes escaped.
  it.each([
    ['as it was sent', { kod: 9004, prenumerationer: [{ orgnr: '5560001111', authKey: 's3cret-value' }] }],
    ["quoted in its parser's message", { kod: 9004, detaljinformation: [{ kod: 9999, text: 'Unrecognized field "x" at [Source: {"authKey":"s3cret-value"}]' }] }],
  ])('keeps the secret out of the error when a refusal echoes the request %s', async (_form, answer) => {
    answering(400, JSON.stringify(answer))

    const refused = await new BolagsverketClient({ environment: 'test' })
      .createSubscription('https://app.test/hook', '5560001111', 's3cret-value')
      .catch((err: unknown) => err)

    expect(refused).toBeInstanceOf(BolagsverketApiError)
    expect((refused as BolagsverketApiError).body).not.toContain('s3cret-value')
    // What a log line gets of it: the refusal itself stays readable.
    const { upstreamStatus, felkod, upstreamBody } = bolagsverketErrorDetail(refused)
    expect({ upstreamStatus, felkod }).toEqual({ upstreamStatus: 400, felkod: '9004' })
    expect(upstreamBody).not.toContain('s3cret-value')
    expect(upstreamBody).toContain('[redacted]')
  })
})

describe("the page Bolagsverket's web firewall answers with", () => {
  const PAGE =
    '<html><head><title>Request Rejected</title></head><body>The requested URL was rejected. Please consult with your administrator.<br><br>Your support ID is: 1234567890<br><br></body></html>'

  /** Answers each request with the next body, as HTTP 200. */
  function answeringInTurn(...bodies: string[]) {
    mockWarn.mockClear()
    mockRequest.mockReset().mockImplementation((_options: unknown, onResponse: (res: EventEmitter) => void) =>
      Object.assign(new EventEmitter(), {
        write: () => true,
        end: () =>
          queueMicrotask(() => {
            const res = Object.assign(new EventEmitter(), { statusCode: 200 })
            onResponse(res)
            res.emit('data', Buffer.from(bodies.shift() ?? '', 'utf8'))
            res.emit('end')
          }),
      }),
    )
  }

  /** The call's outcome, with the wait before the second try passed over. */
  async function settled<T>(call: () => Promise<T>): Promise<T | BolagsverketApiError> {
    vi.useFakeTimers()
    try {
      const outcome = call().catch((err: BolagsverketApiError) => err)
      await vi.runAllTimersAsync()
      return await outcome
    } finally {
      vi.useRealTimers()
    }
  }

  const client = new BolagsverketClient({ environment: 'test' })
  const file = Buffer.from('<html/>').toString('base64')
  const upload = () =>
    client.lamnaIn('token', { undertecknare: 'avsandare', epostadresser: ['a@example.com'], fileBase64: file, typ: 'arsredovisning_komplett' })

  it('is told apart from the service\'s own answers', () => {
    expect(isFirewallRejection(PAGE)).toBe(true)
    expect(isFirewallRejection('<html><body>Your support ID is: 42</body></html>')).toBe(true)
    expect(isFirewallRejection('{"text":"Request Rejected"}')).toBe(false)
    expect(isFirewallRejection('<html><body>Service unavailable</body></html>')).toBe(false)
    expect(isFirewallRejection('')).toBe(false)
  })

  it.each<[string, () => Promise<unknown>, string]>([
    ['a read', () => client.getGrunduppgifter('5560001111'), '{"namn":"Bolaget AB"}'],
    ['a token', () => client.createInlamningToken('avsandare', '5560001111'), '{"token":"t","avtalstext":"x","avtalstextAndrad":"2017-12-06"}'],
    ['the control', () => client.kontrollera('token', file, 'arsredovisning_komplett'), '{"orgnr":"5560001111","utfall":[]}'],
    ['the händelser', () => client.hamtaHandelser({ url: 'https://app.test/hook', orgnr: ['5560001111'] }), '{"meddelanden":[]}'],
  ])('sends %s once more and returns the answer', async (_call, call, answer) => {
    answeringInTurn(PAGE, answer)
    expect(await settled(call)).toEqual(JSON.parse(answer))
    expect(mockRequest).toHaveBeenCalledTimes(2)
    expect(mockWarn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('firewall'),
      expect.objectContaining({ upstreamBody: expect.stringContaining('Your support ID is: 1234567890') }),
    )
  })

  it('says the firewall stopped the call when the second try meets it too, and keeps the support ID for the log', async () => {
    answeringInTurn(PAGE, PAGE)
    const err = await settled(() => client.getGrunduppgifter('5560001111'))
    expect(err).toBeInstanceOf(BolagsverketApiError)
    expect((err as BolagsverketApiError).message).toMatch(/brandvägg stoppade anropet/)
    expect(bolagsverketErrorDetail(err).upstreamBody).toContain('Your support ID is: 1234567890')
    expect(mockRequest).toHaveBeenCalledTimes(2)
  })

  it('never sends the upload twice: the document may have arrived', async () => {
    answeringInTurn(PAGE, '{"idnummer":"1","url":"https://example.com"}')
    const err = await settled(upload)
    expect(err).toBeInstanceOf(BolagsverketApiError)
    expect((err as BolagsverketApiError).message).not.toMatch(/försök igen/)
    expect(mockRequest).toHaveBeenCalledTimes(1)
  })

  it('names the client on every request', async () => {
    answeringInTurn('{}')
    await settled(() => client.getGrunduppgifter('5560001111'))
    expect(mockRequest.mock.calls[0][0]).toMatchObject({ headers: { 'User-Agent': 'Accounted' } })
  })
})

describe('extractFelkod (error-body anchoring)', () => {
  it('extracts the felkod from JSON bodies', () => {
    expect(extractFelkod('{"felkod":"4001","text":"fel"}')).toBe('4001')
    expect(extractFelkod('{"kod":7003}')).toBe('7003')
  })

  it('extracts the felkod from "NNNN=text" bodies', () => {
    expect(extractFelkod('4008=Filen innehåller tekniska fel')).toBe('4008')
    expect(extractFelkod('  \n 5006 = Dokumentet är för stort')).toBe('5006')
  })

  it('does not false-positive on years or stray four-digit numbers in prose', () => {
    expect(extractFelkod('Räkenskapsåret 2026 kunde inte hanteras just nu')).toBeNull()
    expect(extractFelkod('{"message":"taxonomin för 2024 hittades inte (id 5008)"}')).toBeNull()
    expect(extractFelkod('Internt fel 9003 uppstod')).toBeNull()
  })
})

describe('felkodskarta (GUIDE Appendix A §6.2)', () => {
  it('covers the documented API error codes with Swedish messages', () => {
    for (const code of ['4001', '4003', '4005', '4008', '4010', '5006', '7003', '7006', '9003']) {
      expect(BOLAGSVERKET_ERROR_MESSAGES[code]).toBeTruthy()
    }
  })

  it('BolagsverketApiError carries status + truncated body for logging', () => {
    const err = new BolagsverketApiError('Testfel', 400, 'body')
    expect(err.name).toBe('BolagsverketApiError')
    expect(err.status).toBe(400)
    expect(err.body).toBe('body')
  })
})

describe('bolagsverketErrorDetail', () => {
  it("names Bolagsverket's status, felkod and answer, which the fallback message leaves out", () => {
    const refused = new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 400).', 400, '{"felkod":"4006","text":"Felaktig url"}')
    expect(bolagsverketErrorDetail(refused)).toEqual({
      error: 'Bolagsverket svarade med fel (HTTP 400).',
      upstreamStatus: 400,
      felkod: '4006',
      upstreamBody: '{"felkod":"4006","text":"Felaktig url"}',
    })
  })

  it('keeps the answer short, and gives only the message for any other error', () => {
    const long = new BolagsverketApiError('Bolagsverket svarade med fel (HTTP 400).', 400, 'x'.repeat(2_000))
    expect(bolagsverketErrorDetail(long).upstreamBody).toHaveLength(500)
    expect(bolagsverketErrorDetail(new Error('socket hang up'))).toEqual({ error: 'socket hang up' })
  })
})
