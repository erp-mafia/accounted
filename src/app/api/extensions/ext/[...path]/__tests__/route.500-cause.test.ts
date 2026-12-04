import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase } from '@/tests/helpers'

/**
 * An extension handler that catches a failure and answers 500 itself, with a
 * sentence and no log line, left only the dispatcher's info line "extension
 * call completed": the cause was gone. The judge here is what reaches the
 * error tracker (a fake observability sink).
 */

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/extensions/context-factory', () => ({
  createExtensionContext: vi.fn().mockReturnValue({ userId: 'user-1', extensionId: 'probe-ext' }),
}))
vi.mock('@/lib/auth/mfa', () => ({ shouldEnforceMfa: vi.fn(() => false), mfaStepUpApplies: vi.fn(() => false) }))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  requireCapability: vi.fn(async () => null),
}))
vi.mock('@/lib/extensions/sectors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/extensions/sectors')>()),
  requiredCapabilityForExtensionId: vi.fn(() => undefined),
}))

import { createClient } from '@/lib/supabase/server'
import { extensionRegistry } from '@/lib/extensions/registry'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { createLogger } from '@/lib/logger'
import {
  registerObservabilitySink,
  resetObservabilitySink,
  type ObservabilityContext,
  type ObservabilityLevel,
} from '@/lib/observability/sink'
import { GET } from '../route'

interface Captured {
  kind: 'exception' | 'message'
  error?: { name?: string; message?: string; code?: unknown; stack?: string }
  message?: string
  level?: ObservabilityLevel
  context: ObservabilityContext
}

// The shape supabase-js hands back for a failed query: a plain object whose
// `details` echoes the row's values.
const dbError = () => ({
  message: 'permission denied for table invoice_inbox_items',
  code: '42501',
  details: 'Failing row contains (Anna Andersson, anna.andersson@example.se, 19121212-1212).',
  hint: null,
})

function register(handler: (request: Request) => Promise<Response>, route: Record<string, unknown> = {}) {
  extensionRegistry.register({
    id: 'probe-ext',
    name: 'Probe',
    version: '1.0.0',
    apiRoutes: [{ method: 'GET', path: '/items', handler, ...route } as never],
  })
}

function call() {
  return GET(createMockRequest('/api/extensions/ext/probe-ext/items'), {
    params: Promise.resolve({ path: ['probe-ext', 'items'] }),
  })
}

describe('extension dispatcher: a 500 leaves its cause', () => {
  let events: Captured[]

  beforeEach(() => {
    vi.clearAllMocks()
    extensionRegistry.clear()
    const { supabase } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
    vi.mocked(createClient).mockResolvedValue(supabase as never)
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

  it('logs the error a company route handler answered as a 500: message and code, never row values', async () => {
    register(async () => NextResponse.json({ error: getErrorMessage(dbError()) }, { status: 500 }))

    const res = await call()

    // The answer is the handler's own, unchanged.
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: getErrorMessage(dbError()) })

    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('exception')
    expect(events[0].error?.message).toBe(dbError().message)
    expect(events[0].error?.code).toBe('42501')
    expect(events[0].context).toMatchObject({
      logLevel: 'error',
      logMessage: 'extension call answered 500',
      extensionId: 'probe-ext',
      routePath: '/items',
      userId: 'user-1',
      companyId: 'company-1',
      status: 500,
    })
    expect(events[0].context.requestId).toBe(res.headers.get('X-Request-Id'))
    const reported = JSON.stringify(events)
    expect(reported).not.toContain('Failing row')
    expect(reported).not.toContain('Anna')
    expect(reported).not.toContain('example.se')
    expect(reported).not.toContain('19121212-1212')
  })

  it('logs a 500 from a route that skips auth (a webhook, a callback)', async () => {
    register(
      async () => {
        try {
          throw Object.assign(new Error('upstream refused the token'), { code: 'invalid_grant' })
        } catch (err) {
          return NextResponse.json({ error: getErrorMessage(err) }, { status: 500 })
        }
      },
      { skipAuth: true },
    )

    const res = await call()

    expect(res.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'exception', error: { message: 'upstream refused the token', code: 'invalid_grant' } })
    expect(events[0].context).toMatchObject({ logMessage: 'extension call answered 500', extensionId: 'probe-ext', status: 500 })
  })

  it('logs a 500 from a route that runs before a company exists', async () => {
    register(async () => NextResponse.json({ error: 'Kunde inte slå upp.' }, { status: 500 }), { skipCompanyContext: true })

    const res = await call()

    expect(res.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'message', level: 'error' })
    expect(events[0].context).toMatchObject({ logMessage: 'extension call answered 500', userId: 'user-1', status: 500 })
  })

  it('adds no second line when the handler logged its own failure', async () => {
    const extensionLog = createLogger('probe-ext')
    register(async () => {
      const err = new Error('statement timeout')
      extensionLog.error('inbox read failed', err)
      return NextResponse.json({ error: getErrorMessage(err) }, { status: 500 })
    })

    await call()

    expect(events).toHaveLength(1)
    expect(events[0].context.logMessage).toBe('inbox read failed')
  })

  it('logs nothing more for an answer that is not a 500', async () => {
    register(async () => NextResponse.json({ error: 'Tjänsten är inte konfigurerad.' }, { status: 503 }))

    const res = await call()

    expect(res.status).toBe(503)
    expect(events).toHaveLength(0)
  })
})
