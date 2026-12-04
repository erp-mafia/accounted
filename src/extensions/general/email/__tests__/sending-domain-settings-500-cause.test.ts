import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * PATCH /sending-domain answers 500 when the database refuses the settings
 * update. The helper (updateSendingDomainSettings) made the answer from the
 * error and logged nothing, so the extension dispatcher's "extension call
 * answered 500" was all the error tracker got, without a cause. The judge is
 * what reaches the error tracker (a fake observability sink) from the real
 * route and the real helper, run under the dispatcher's own 500 rule.
 */

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn(async () => true),
  requireCapability: vi.fn(async () => null),
}))
vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: vi.fn(async () => false) }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn() }))

import { emailExtension } from '@/extensions/general/email'
import type { ExtensionContext } from '@/lib/extensions/types'
import { createLogger } from '@/lib/logger'
import { runLoggingAnswered500 } from '@/lib/observability/request-errors-node'
import {
  registerObservabilitySink,
  resetObservabilitySink,
  type ObservabilityContext,
  type ObservabilityLevel,
} from '@/lib/observability/sink'
import { createMockRequest, createQueuedMockSupabase, testRoutes } from '@/tests/helpers'

interface Captured {
  kind: 'exception' | 'message'
  error?: { name?: string; message?: string; code?: unknown }
  message?: string
  level?: ObservabilityLevel
  context: ObservabilityContext
}

const ROW = {
  id: 'row-1',
  company_id: 'company-1',
  domain: 'hansbolag.example',
  status: 'verified',
  sender_local_part: 'faktura',
  sender_name: null,
  enabled: true,
  resend_domain_id: 'rd_1',
  dns_records: [],
  verified_at: '2026-11-01T00:00:00Z',
  last_checked_at: null,
}

// The shape supabase-js hands back for a failed query: a plain object whose
// `details` echoes the row's values.
const dbError = {
  message: 'permission denied for table company_sending_domains',
  code: '42501',
  details: 'Failing row contains (Anna Andersson, anna.andersson@example.se).',
  hint: null,
}

const patchRoute = testRoutes(emailExtension).find((r) => r.method === 'PATCH' && r.path === '/sending-domain')!

/** The route as the dispatcher runs it: its 500 rule, with its message (route.ts, dispatch). */
function dispatchPatch(ctx: ExtensionContext) {
  const request = createMockRequest('/sending-domain', { method: 'PATCH', body: { sender_name: 'Hans Bolag' } })
  return runLoggingAnswered500(createLogger('extension-dispatcher'), () => patchRoute.handler(request, ctx), 'extension call answered 500')
}

function ctxAnswering(...results: Array<{ data?: unknown; error?: unknown }>): ExtensionContext {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { role: 'owner' } }) // company_members: the owner/admin gate
  for (const result of results) enqueue(result)
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'email',
    supabase: supabase as unknown as ExtensionContext['supabase'],
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log: createLogger('ext:email'),
    services: {},
  } as unknown as ExtensionContext
}

describe('PATCH /sending-domain: a 500 leaves its cause', () => {
  let events: Captured[]

  beforeEach(() => {
    vi.clearAllMocks()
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

  it('logs the refused update once, with its message and code and never its row values; the answer is unchanged', async () => {
    const res = await dispatchPatch(ctxAnswering({ data: ROW }, { data: null, error: dbError }))

    // The answer is the route's own, as before.
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: dbError.message })

    // One line, with the cause: the dispatcher's rule adds no second, causeless one.
    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('exception')
    expect(events[0].error?.message).toBe(dbError.message)
    expect(events[0].error?.code).toBe('42501')
    expect(events[0].context).toMatchObject({
      logLevel: 'error',
      logMessage: 'sending-domain settings could not be saved',
      module: 'email-sending-domains',
      operation: 'sending-domain.settings',
      companyId: 'company-1',
    })
    const reported = JSON.stringify(events)
    expect(reported).not.toContain('extension call answered 500')
    expect(reported).not.toContain('Failing row')
    expect(reported).not.toContain('Anna')
  })

  it('logs nothing when the settings are saved', async () => {
    const res = await dispatchPatch(ctxAnswering({ data: ROW }, { data: { ...ROW, sender_name: 'Hans Bolag' } }))

    expect(res.status).toBe(200)
    expect(events).toHaveLength(0)
  })
})
