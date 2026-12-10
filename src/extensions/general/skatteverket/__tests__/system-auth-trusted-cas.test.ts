/**
 * The roots the Skatteverket system token call trusts. Utvecklarportalen,
 * "Ny CA-kedja för Skatteverkets API:er" (2026-12-09): "senast den 1
 * februari säkerställa att hela G5-hierarkin är betrodd i din truststore",
 * "Rotcertifikat: DigiCert TLS RSA4096 Root G5". Node's `ca` option replaces
 * its default roots, so a configured CA alone would lose the G5 chain: it
 * gains that one root, and no other.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import tls from 'node:tls'
import { X509Certificate } from 'node:crypto'

const mockRequest = vi.fn()
vi.mock('node:https', () => ({
  default: { request: (...a: unknown[]) => mockRequest(...a) },
}))

import { getSystemTrustedCas } from '../lib/system-auth/config'
import { mtlsTransport } from '../lib/system-auth/transport'

const pem = (label: string) => `-----BEGIN ${label}-----\nx\n-----END ${label}-----`
const b64 = (text: string) => Buffer.from(text).toString('base64')
const CONFIGURED = pem('CERTIFICATE')

const ENV_KEYS = [
  'SKATTEVERKET_SYSTEM_OAUTH_TOKEN_URL',
  'SKATTEVERKET_SYSTEM_CERT_PEM_B64',
  'SKATTEVERKET_SYSTEM_KEY_PEM_B64',
  'SKATTEVERKET_SYSTEM_CA_PEM_B64',
]
let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  vi.clearAllMocks()
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  delete process.env.SKATTEVERKET_SYSTEM_CA_PEM_B64
  process.env.SKATTEVERKET_SYSTEM_OAUTH_TOKEN_URL = 'https://oauth2.test.skatteverket.se/token'
  process.env.SKATTEVERKET_SYSTEM_CERT_PEM_B64 = b64(pem('CERTIFICATE'))
  // Any PEM-shaped text: the request itself is mocked.
  process.env.SKATTEVERKET_SYSTEM_KEY_PEM_B64 = b64(pem('TEST KEY MATERIAL'))
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

const G5 = 'CN=DigiCert TLS RSA4096 Root G5'

describe('getSystemTrustedCas', () => {
  it("is undefined, Node's own roots, when no CA is configured", () => {
    expect(getSystemTrustedCas()).toBeUndefined()
  })

  it("adds Skatteverket's G5 root to a configured CA, and no other public root", () => {
    process.env.SKATTEVERKET_SYSTEM_CA_PEM_B64 = b64(CONFIGURED)
    const ca = getSystemTrustedCas()
    expect(ca).toHaveLength(2)
    expect(ca?.[0]).toBe(CONFIGURED)
    expect(new X509Certificate(ca![1]!).subject).toContain(G5)
  })

  it("finds the G5 root in Node's own store", () => {
    const subjects = tls.rootCertificates.map((root) => new X509Certificate(root).subject)
    expect(subjects.some((subject) => subject.includes(G5))).toBe(true)
  })
})

describe('mtlsTransport.fetchToken: the roots it trusts', () => {
  function tokenOk() {
    mockRequest.mockImplementation((_options: unknown, onResponse: (res: EventEmitter & { statusCode: number }) => void) => {
      const req = Object.assign(new EventEmitter(), {
        write: vi.fn(),
        end: () =>
          queueMicrotask(() => {
            const res = Object.assign(new EventEmitter(), { statusCode: 200 })
            onResponse(res)
            res.emit('data', Buffer.from('{"access_token":"tok-1","expires_in":3600}'))
            res.emit('end')
          }),
        destroy: vi.fn(),
      })
      return req
    })
  }
  const sentCa = () => (mockRequest.mock.calls[0][0] as { ca?: string[] }).ca

  it('passes the trusted roots as the request ca', async () => {
    tokenOk()
    await mtlsTransport.fetchToken([])
    expect(sentCa()).toBeUndefined()

    vi.clearAllMocks()
    process.env.SKATTEVERKET_SYSTEM_CA_PEM_B64 = b64(CONFIGURED)
    tokenOk()
    await mtlsTransport.fetchToken([])
    expect(sentCa()).toEqual(getSystemTrustedCas())
    expect(sentCa()).toHaveLength(2)
  })
})
