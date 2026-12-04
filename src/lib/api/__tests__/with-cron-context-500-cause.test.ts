import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'

/**
 * A cron that answers its failure instead of throwing it is logged at error
 * level ("cron run answered an error status"), but that line named the status
 * only: the error the job made its answer from was gone. The judge here is
 * what reaches the error tracker (a fake observability sink).
 */

vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: vi.fn(() => null) }))
vi.mock('@/lib/extensions/registry', () => ({ extensionRegistry: { get: vi.fn() } }))
vi.mock('@/lib/cron/run-ledger', () => ({
  startCronRun: vi.fn(async () => 'run-1'),
  finishCronRun: vi.fn(async () => {}),
  MAX_SUMMARY_BYTES: 4_000,
  LEDGER_CLOSE_BUDGET_MS: 4_000,
}))

import { withCronContext } from '../with-cron-context'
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

// The shape supabase-js hands back for a failed query: a plain object whose
// `details` echoes the row's values.
const dbError = () => ({
  message: 'could not serialize access due to concurrent update',
  code: '40001',
  details: 'Failing row contains (Anna Andersson, anna.andersson@example.se, 19121212-1212).',
  hint: null,
})

const run = (handler: Parameters<typeof withCronContext>[1]) =>
  withCronContext('cron.test_job', handler)(new Request('https://app.example.test/api/test/cron'))

describe('withCronContext: a failed answer carries its cause', () => {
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

  it('puts the error a job made its 500 answer from on the failure line: message, code, never row values', async () => {
    const res = await run(async () =>
      NextResponse.json({ ok: false, error: getErrorMessage(dbError()) }, { status: 500 }))

    // The answer is the job's own, unchanged.
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ ok: false, error: getErrorMessage(dbError()) })

    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('exception')
    expect(events[0].error?.message).toBe(dbError().message)
    expect(events[0].error?.code).toBe('40001')
    expect(events[0].context).toMatchObject({
      logLevel: 'error',
      logMessage: 'cron run answered an error status',
      operation: 'cron.test_job',
      status: 500,
      alert: true,
    })
    const reported = JSON.stringify(events)
    expect(reported).not.toContain('Failing row')
    expect(reported).not.toContain('Anna')
    expect(reported).not.toContain('19121212-1212')
  })

  it('keeps the failure line without a cause when the job made its message from no error', async () => {
    const res = await run(async () => NextResponse.json({ ok: false, error: 'Kunde inte köra.' }, { status: 500 }))

    expect(res.status).toBe(500)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'message', level: 'error' })
    expect(events[0].context).toMatchObject({ logMessage: 'cron run answered an error status', status: 500 })
  })

  it('reports the cause once when the job logged its own error line', async () => {
    await run(async (_request, ctx) => {
      const err = new Error('lease lost')
      ctx.log.error('top-up failed', err)
      return NextResponse.json({ ok: false, error: getErrorMessage(err) }, { status: 500 })
    })

    const exceptions = events.filter((e) => e.kind === 'exception')
    expect(exceptions).toHaveLength(1)
    expect(exceptions[0].context.logMessage).toBe('top-up failed')
    // The run's own failure line is still there, naming the outcome.
    expect(events.find((e) => e.context.logMessage === 'cron run answered an error status')).toMatchObject({
      kind: 'message',
      level: 'error',
    })
  })

  it('logs a thrown database error object by its message and code, never its row values', async () => {
    const thrown = dbError()
    const res = await run(async () => {
      throw thrown
    })

    expect(res.status).toBeGreaterThanOrEqual(500)
    const failed = events.find((e) => e.context.logMessage === 'cron run failed')
    expect(failed).toMatchObject({ kind: 'exception', error: { message: thrown.message, code: '40001' } })
    expect(JSON.stringify(events)).not.toContain('Failing row')
  })

  it('logs an item a job could not process as an Error, never its row values', async () => {
    const res = await run(async (_request, ctx) => {
      const summary = await ctx.forEach('row', [1], async () => {
        throw dbError()
      })
      return NextResponse.json({ data: summary })
    })

    expect(res.status).toBe(200)
    const item = events.find((e) => e.context.logMessage === 'cron item failed')
    expect(item).toMatchObject({ kind: 'exception', error: { message: dbError().message, code: '40001' } })
    expect(JSON.stringify(events)).not.toContain('Failing row')
  })
})
