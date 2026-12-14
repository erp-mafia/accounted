import { describe, it, expect, vi } from 'vitest'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

// lib/init loads this extension for every route that emits an event or reads
// a registry (an MCP call among them). The submission flow, with the iXBRL
// generator and its taxonomies, loads on the first call that needs it.
const loads = vi.hoisted(() => ({ submissionService: 0 }))

vi.mock('../lib/submission-service', async (importOriginal) => {
  loads.submissionService += 1
  const actual = await importOriginal<typeof import('../lib/submission-service')>()
  return { ...actual, settleStaleSending: vi.fn(async () => 0) }
})

function makeCtx(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'bolagsverket',
    requestId: 'req-1',
    supabase,
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn(), clear: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    services: {},
  } as unknown as ExtensionContext
}

describe('the submission flow loads on first use', () => {
  it('is not loaded with the extension, and loads once for the calls that need it', async () => {
    const { bolagsverketExtension } = await import('../index')
    expect(bolagsverketExtension.apiRoutes?.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /status',
      'GET /grunduppgifter',
      'GET /arendestatus',
      'GET /submissions',
      'POST /submissions',
      'POST /revisionsberattelse',
      'POST /webhook',
      'POST /poll-events',
    ])
    expect(loads.submissionService).toBe(0)

    const list = bolagsverketExtension.apiRoutes!.find((r) => r.method === 'GET' && r.path === '/submissions')!
    for (let call = 0; call < 2; call++) {
      const { supabase } = createTableMockSupabase({
        arsredovisning_submissions: { data: [{ id: 'sub-1', status: 'uploaded' }], error: null },
      })
      const res = await list.handler(
        new Request('http://localhost/api/extensions/ext/bolagsverket/submissions'),
        makeCtx(supabase),
      )
      const { status, body } = await parseJsonResponse<{ data: Array<{ id: string }> }>(res as Response)
      expect(status).toBe(200)
      expect(body.data).toEqual([{ id: 'sub-1', status: 'uploaded' }])
    }
    expect(loads.submissionService).toBe(1)
    const { settleStaleSending } = await import('../lib/submission-service')
    expect(settleStaleSending).toHaveBeenCalledTimes(2)
  })

  it('keeps one error class for the service and the entry', async () => {
    const service = await import('../lib/submission-service')
    const light = await import('../lib/submission-error')
    expect(service.BolagsverketSubmissionError).toBe(light.BolagsverketSubmissionError)
    expect(service.MAX_HANDLING_BYTES).toBe(light.MAX_HANDLING_BYTES)
  })
})
