import { describe, it, expect, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const mockRequest = vi.fn()
vi.mock('node:https', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:https')>()),
  request: (...args: unknown[]) => mockRequest(...args),
}))

import {
  BolagsverketClient,
  BolagsverketApiError,
  BOLAGSVERKET_ERROR_MESSAGES,
  bolagsverketErrorDetail,
  configFromEnv,
  extractFelkod,
  isBolagsverketEnvironment,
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
  it('names the delivery secret authKey, the field Bolagsverket accepts', async () => {
    const written: string[] = []
    mockRequest.mockImplementation((_options: unknown, onResponse: (res: EventEmitter) => void) =>
      Object.assign(new EventEmitter(), {
        write: (chunk: string) => written.push(chunk),
        end: () =>
          queueMicrotask(() => {
            const res = Object.assign(new EventEmitter(), { statusCode: 200 })
            onResponse(res)
            res.emit('end')
          }),
      }),
    )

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

  it("masks the webhook's auth secret should an answer echo the subscription request", () => {
    const echoed = new BolagsverketApiError(
      'Bolagsverket svarade med fel (HTTP 400).',
      400,
      '{"felkod":"4006","prenumerationer":[{"url":"https://app.test/hook","orgnr":"5560001111","authKey":"s3cret-value"}]}',
    )
    const { upstreamBody } = bolagsverketErrorDetail(echoed)
    expect(upstreamBody).not.toContain('s3cret-value')
    expect(upstreamBody).toContain('"authKey":"[redacted]"')
  })
})
