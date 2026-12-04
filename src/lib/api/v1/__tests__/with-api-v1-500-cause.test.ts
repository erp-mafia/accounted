import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { z } from 'zod'

/**
 * A v1 handler that catches a failure and answers 500 itself, with a sentence
 * and no log line, left only the wrapper's info line "op completed": the cause
 * was gone. The judge here is what reaches the error tracker (a fake
 * observability sink).
 */

vi.mock('@/lib/import/sie-period-read', () => ({
  withSIEExternalReport: (_s: unknown, _c: unknown, _op: unknown, read: () => unknown) => read(),
}))

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn(() => ({})) }
})

// The public path builds an anon client; no real Supabase here.
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

import { validateApiKey } from '@/lib/auth/api-keys'
import { withApiV1 } from '../with-api-v1'
import { registerEndpoint } from '../registry'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import {
  registerObservabilitySink,
  resetObservabilitySink,
  type ObservabilityContext,
  type ObservabilityLevel,
} from '@/lib/observability/sink'

interface Captured {
  kind: 'exception' | 'message'
  error?: { name?: string; message?: string; code?: unknown; stack?: string }
  message?: string
  level?: ObservabilityLevel
  context: ObservabilityContext
}

for (const [operation, path, scope] of [
  ['companies.list', '/api/v1/companies', 'companies:read'],
  ['health.check', '/api/v1/health', null],
] as const) {
  registerEndpoint({
    operation,
    method: 'GET',
    path,
    summary: `${operation} (test fixture).`,
    description: 'Fixture registration for the wrapper tests.',
    useWhen: 'never: test fixture',
    doNotUseFor: 'anything outside this test file',
    pitfalls: [],
    example: { response: {} },
    scope,
    risk: 'low',
    idempotent: true,
    reversible: false,
    dryRunSupported: false,
    response: { success: z.object({}) },
  })
}

// The shape supabase-js hands back for a failed query: a plain object whose
// `details` echoes the row's values.
const dbError = () => ({
  message: 'null value in column "name" of relation "customers" violates not-null constraint',
  code: '23502',
  details: 'Failing row contains (Anna Andersson, anna.andersson@example.se, 19121212-1212).',
  hint: null,
})

const EMPTY_PARAMS = { params: Promise.resolve({}) }

function callList(handler: Parameters<typeof withApiV1>[1]) {
  return withApiV1('companies.list', handler)(
    new Request('https://x.test/api/v1/companies', { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
    EMPTY_PARAMS,
  )
}

describe('withApiV1: a 500 leaves its cause', () => {
  let events: Captured[]

  beforeAll(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(validateApiKey).mockResolvedValue({
      userId: 'user-1',
      apiKeyId: 'key-1',
      scopes: ['companies:read'],
      mode: 'live',
    } as never)
    events = []
    registerObservabilitySink({
      name: 'fake',
      captureException(error, context) {
        events.push({ kind: 'exception', error: error as Captured['error'], context })
      },
      captureMessage(message, level, context) {
        events.push({ kind: 'message', message, level, context })
      },
      flush: async () => true,
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    resetObservabilitySink()
    vi.restoreAllMocks()
  })

  it('logs a database error a handler answered as a 500 by its message and code, never its row values', async () => {
    const res = await callList(async () => NextResponse.json({ error: getErrorMessage(dbError()) }, { status: 500 }))

    // The answer is the handler's own, unchanged.
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: getErrorMessage(dbError()) })

    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('exception')
    expect(events[0].error?.message).toBe(dbError().message)
    expect(events[0].error?.code).toBe('23502')
    expect(events[0].context).toMatchObject({
      logLevel: 'error',
      logMessage: 'op answered 500',
      operation: 'companies.list',
      userId: 'user-1',
      status: 500,
    })
    expect(events[0].context.requestId).toBe(res.headers.get('X-Request-Id'))
    const reported = JSON.stringify(events)
    expect(reported).not.toContain('Failing row')
    expect(reported).not.toContain('Anna')
    expect(reported).not.toContain('example.se')
    expect(reported).not.toContain('19121212-1212')
  })

  it('logs a 500 on a public endpoint too', async () => {
    const res = await withApiV1('health.check', async () => {
      try {
        throw Object.assign(new Error('relation "health_probe" does not exist'), { code: '42P01' })
      } catch (err) {
        return NextResponse.json({ error: getErrorMessage(err) }, { status: 500 })
      }
    })(new Request('https://x.test/api/v1/health'), EMPTY_PARAMS)

    expect(res.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'exception', error: { message: 'relation "health_probe" does not exist', code: '42P01' } })
    expect(events[0].context).toMatchObject({ logMessage: 'op answered 500', operation: 'health.check', status: 500 })
  })

  it('still logs a 500 whose handler made its message from no error', async () => {
    const res = await callList(async () => NextResponse.json({ error: 'Kunde inte läsa.' }, { status: 500 }))

    expect(res.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'message', level: 'error' })
    expect(events[0].context).toMatchObject({ logMessage: 'op answered 500', operation: 'companies.list', status: 500 })
  })

  it('adds no second line when the handler logged its own failure', async () => {
    await callList(async (_req, ctx) => {
      const err = new Error('statement timeout')
      ctx.log.error('company read failed', err)
      return NextResponse.json({ error: getErrorMessage(err) }, { status: 500 })
    })

    expect(events).toHaveLength(1)
    expect(events[0].context.logMessage).toBe('company read failed')
  })

  it('logs nothing more for an answer that is not a 500', async () => {
    const refused = await callList(async () => NextResponse.json({ error: getErrorMessage(new Error('Ogiltigt datum')) }, { status: 400 }))
    const unavailable = await callList(async () => NextResponse.json({ error: 'Inte konfigurerad.' }, { status: 503 }))

    expect(refused.status).toBe(400)
    expect(unavailable.status).toBe(503)
    expect(events).toHaveLength(0)
  })

  it('logs a thrown database error object once, by its message and code, never its row values', async () => {
    // `if (error) throw error` hands the wrapper supabase-js's plain object.
    const thrown = {
      message: 'conflicting key value violates exclusion constraint "absence_no_overlap"',
      code: '23P01',
      details: 'Key (employee)=(Anna Andersson) conflicts with existing key (employee)=(Anna Andersson).',
      hint: null,
    }
    const res = await callList(async () => {
      throw thrown
    })

    expect(res.status).toBe(500)
    // One exception (the error envelope logs the cause as an Error); the "op
    // failed" line after it names the outcome only.
    const exceptions = events.filter((e) => e.kind === 'exception')
    expect(exceptions).toHaveLength(1)
    expect(exceptions[0].error?.message).toBe(thrown.message)
    expect(exceptions[0].error?.code).toBe('23P01')
    const failed = events.find((e) => e.context.logMessage === 'op failed')
    expect(failed).toMatchObject({ kind: 'message', level: 'error' })
    expect(failed?.context).toMatchObject({ operation: 'companies.list', status: 500 })
    const reported = JSON.stringify(events)
    expect(reported).not.toContain('conflicts with existing key')
    expect(reported).not.toContain('Anna')
  })
})
