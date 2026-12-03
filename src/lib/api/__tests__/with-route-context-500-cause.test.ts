import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockSupabase } from '@/tests/helpers'

/**
 * A handler that catches a failure and answers 500 itself, with a sentence
 * for the person and no log line, used to leave only the wrapper's info line
 * "op completed" (status 500): the cause was gone. The judge here is what
 * reaches the error tracker (a fake observability sink) and what the logger
 * writes to stdout.
 */

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: vi.fn(async () => ({ user: { id: 'user-1' }, supabase: createMockSupabase().supabase, error: null })),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn(async () => 'company-1'),
}))

import { withRouteContext } from '../with-route-context'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponse } from '@/lib/errors/get-structured-error'
import { JournalEntryNotBalancedError } from '@/lib/bookkeeping/errors'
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

const EMPTY_PARAMS = { params: Promise.resolve({}) }

// The shape supabase-js hands back for a failed query: a plain object, whose
// `details` echoes the row's values.
const dbError = () => ({
  message: 'null value in column "name" of relation "customers" violates not-null constraint',
  code: '23502',
  details: 'Failing row contains (Anna Andersson, anna.andersson@example.se, 19121212-1212).',
  hint: null,
})

function call(handler: Parameters<typeof withRouteContext>[1]) {
  const route = withRouteContext('test.op', handler)
  return route(new Request('http://localhost/api/test', { method: 'POST' }), EMPTY_PARAMS)
}

describe('withRouteContext: a 500 leaves its cause', () => {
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
    // The logger also writes every error line to stderr; keep the run quiet.
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    resetObservabilitySink()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('logs the error a handler turned into its 500 answer: message, code and stack', async () => {
    const thrown = Object.assign(new Error('relation "agreements" does not exist'), { code: '42P01' })
    const res = await call(async () => {
      try {
        throw thrown
      } catch (err) {
        return NextResponse.json({ error: getErrorMessage(err) }, { status: 500 })
      }
    })

    // The answer is the handler's own, unchanged.
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: getErrorMessage(thrown) })

    expect(events).toHaveLength(1)
    const [event] = events
    expect(event.kind).toBe('exception')
    expect(event.error?.message).toBe('relation "agreements" does not exist')
    expect(event.error?.code).toBe('42P01')
    expect(event.error?.stack).toContain('relation "agreements" does not exist')
    expect(event.context).toMatchObject({
      logLevel: 'error',
      operation: 'test.op',
      userId: 'user-1',
      companyId: 'company-1',
      status: 500,
    })
    expect(event.context.requestId).toBe(res.headers.get('X-Request-Id'))
  })

  it('logs a database error answered as a 500 by its message and code, never its row values', async () => {
    const res = await call(async () => {
      const error = dbError()
      return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 })
    })

    expect(res.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('exception')
    expect(events[0].error?.message).toBe(dbError().message)
    expect(events[0].error?.code).toBe('23502')
    const reported = JSON.stringify(events)
    expect(reported).not.toContain('Failing row')
    expect(reported).not.toContain('Anna')
    expect(reported).not.toContain('example.se')
    expect(reported).not.toContain('19121212-1212')
  })

  it('places a database error object\'s cause at the handler line that made the message', async () => {
    // The error tracker groups on frames: the wrapper's own frames would put
    // every route's database 500 in one issue.
    const answer500 = () => NextResponse.json({ error: getErrorMessage(dbError()) }, { status: 500 })
    await call(async () => answer500())

    const stack = events[0].error?.stack ?? ''
    expect(stack.split('\n')[0]).toBe(`PostgrestError: ${dbError().message}`)
    expect(stack.split('\n')[1]).toContain('answer500')
    expect(stack).not.toContain('getErrorMessage')
  })

  it('logs a typed error as it was thrown, not the envelope its message is read through', async () => {
    const thrown = new JournalEntryNotBalancedError(100, 90)
    await call(async () => {
      try {
        throw thrown
      } catch (err) {
        return NextResponse.json({ error: getErrorMessage(err) }, { status: 500 })
      }
    })

    expect(events).toHaveLength(1)
    expect(events[0].error?.name).toBe('JournalEntryNotBalancedError')
    expect(events[0].error?.message).toBe(thrown.message)
    expect(events[0].error?.stack).toBe(thrown.stack)
  })

  it('never hands a 500 made from no error an error made into a message before it', async () => {
    await call(async () => {
      getErrorMessage(new Error('handled earlier'))
      return NextResponse.json({ error: getErrorMessage(undefined) }, { status: 500 })
    })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'message', level: 'error' })
    expect(JSON.stringify(events)).not.toContain('handled earlier')
  })

  it('still logs a 500 whose handler turned no error into a message', async () => {
    const res = await call(async () => NextResponse.json({ error: 'Kunde inte spara.' }, { status: 500 }))

    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Kunde inte spara.' })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'message', level: 'error' })
    expect(events[0].context).toMatchObject({ operation: 'test.op', status: 500 })
  })

  it('adds no second line when the handler logged its own failure', async () => {
    await call(async (_request, ctx) => {
      const err = new Error('model call timed out')
      ctx.log.error('categorize read failed', err)
      return NextResponse.json({ error: getErrorMessage(err) }, { status: 500 })
    })

    expect(events).toHaveLength(1)
    expect(events[0].context.logMessage).toBe('categorize read failed')
  })

  it('adds no second line to a 500 answered through errorResponse', async () => {
    const res = await call(async (_request, ctx) => errorResponse(new Error('boom'), ctx.log, { requestId: ctx.requestId }))

    expect(res.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0].context.logMessage).toBe('unhandled error')
  })

  it('logs nothing more for an answer that is not a 500', async () => {
    const refused = await call(async () =>
      NextResponse.json({ error: getErrorMessage(new Error('Ogiltigt datum')) }, { status: 400 }))
    const unavailable = await call(async () =>
      NextResponse.json({ error: 'Assistenten är inte konfigurerad.' }, { status: 503 }))

    expect(refused.status).toBe(400)
    expect(unavailable.status).toBe(503)
    expect(events).toHaveLength(0)
  })

  it('does not carry one request\'s error into another request\'s 500, also while both run', async () => {
    const gate = () => {
      let open: () => void = () => {}
      const opened = new Promise<void>((resolve) => {
        open = resolve
      })
      return { opened, open }
    }
    const firstStarted = gate()
    const firstMayNote = gate()
    const firstNoted = gate()
    const firstMayAnswer = gate()
    const secondStarted = gate()
    const secondMayAnswer = gate()
    // The first request notes an error only once the second has started, and
    // the second answers its 500, with no error of its own, while the first
    // still runs: notes kept anywhere but in each request's own scope would
    // hand the second the first's error.
    const first = call(async () => {
      firstStarted.open()
      await firstMayNote.opened
      getErrorMessage(new Error('first request only'))
      firstNoted.open()
      await firstMayAnswer.opened
      return NextResponse.json({ ok: true })
    })
    await firstStarted.opened
    const second = call(async () => {
      secondStarted.open()
      await secondMayAnswer.opened
      return NextResponse.json({ error: 'Kunde inte spara.' }, { status: 500 })
    })
    await secondStarted.opened
    firstMayNote.open()
    await firstNoted.opened
    secondMayAnswer.open()
    const secondAnswer = await second
    firstMayAnswer.open()
    await first

    expect(secondAnswer.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('message')
    expect(JSON.stringify(events)).not.toContain('first request only')
  })

  it('logs a thrown database error object by its message and code, never its row values', async () => {
    // `if (error) throw error` hands the wrapper supabase-js's plain object.
    const thrown = {
      message: 'conflicting key value violates exclusion constraint "absence_no_overlap"',
      code: '23P01',
      details: 'Key (employee)=(Anna Andersson) conflicts with existing key (employee)=(Anna Andersson).',
      hint: null,
    }
    const res = await call(async () => {
      throw thrown
    })

    expect(res.status).toBe(500)
    // One exception, the cause as an Error; the "op failed" line after it
    // names the outcome only.
    const exceptions = events.filter((e) => e.kind === 'exception')
    expect(exceptions).toHaveLength(1)
    expect(exceptions[0].context.logMessage).toBe('unhandled error')
    expect(exceptions[0].error?.message).toBe(thrown.message)
    expect(exceptions[0].error?.code).toBe('23P01')
    const failed = events.find((e) => e.context.logMessage === 'op failed')
    expect(failed).toMatchObject({ kind: 'message', level: 'error' })
    expect(failed?.context).toMatchObject({ operation: 'test.op', status: 500 })
    const reported = JSON.stringify(events)
    expect(reported).not.toContain('conflicts with existing key')
    expect(reported).not.toContain('Anna')
  })

  it('keeps the op completed line, and production stdout carries the cause without the stack', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const infoLines = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorLines = vi.mocked(console.error)

    await call(async () => {
      try {
        throw new Error('permission denied for table document_links')
      } catch (err) {
        return NextResponse.json({ error: getErrorMessage(err) }, { status: 500 })
      }
    })

    const completed = infoLines.mock.calls.map((c) => String(c[0])).find((l) => l.includes('"op completed"'))
    expect(completed).toMatch(/"status":500/)
    const errorLine = errorLines.mock.calls.map((c) => String(c[0])).find((l) => l.includes('permission denied'))
    expect(errorLine).toBeDefined()
    expect(JSON.parse(errorLine as string)).toMatchObject({ level: 'error', operation: 'test.op', status: 500 })
    expect(errorLine).not.toContain('"stack"')
  })
})
