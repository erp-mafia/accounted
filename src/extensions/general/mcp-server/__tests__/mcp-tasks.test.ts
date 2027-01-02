/**
 * Tests for the MCP Tasks extension (io.modelcontextprotocol/tasks):
 * capability gating, CreateTaskResult, post-response completion writes,
 * and the tasks/get / tasks/update / tasks/cancel methods. Does NOT re-test
 * audit-package generation itself (covered by audit-package.test.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { isTaskCapableClient, TASKS_EXTENSION_ID } from '../tasks'

const mocks = vi.hoisted(() => ({
  scopes: [] as string[],
  taskInserts: [] as Record<string, unknown>[],
  taskUpdates: [] as Record<string, unknown>[],
  taskRow: null as Record<string, unknown> | null,
  // A task read that fails (no row comes back with it).
  taskReadError: null as { message: string; code: string } | null,
  // What a table answers in place of no rows.
  tables: {} as Record<string, unknown>,
  // What a guarded mcp_tasks update answers: the rows it moved, or an error.
  updateResult: { data: null, error: null } as { data: unknown; error: unknown },
  logError: vi.fn(),
}))

// Only the error level is swapped: the one line per abandoned task is asserted.
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base?: Parameters<typeof actual.createLogger>[1]) => ({
      ...actual.createLogger(module, base),
      error: mocks.logError,
    }),
  }
})

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  mocks.scopes = [...actual.ALL_SCOPES]

  const membershipChain: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve({
              data: { company_id: '11111111-1111-4111-8111-111111111111', role: 'owner' },
              error: null,
            })
        }
        return () => membershipChain
      },
    }
  )

  const makeChain = (result: unknown): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => resolve(result)
          }
          if (prop === 'single') {
            return () => Promise.resolve(result)
          }
          return () => makeChain(result)
        },
      }
    )

  const tasksBuilder = {
    delete: () => makeChain({ data: null, error: null }),
    insert: (row: Record<string, unknown>) => {
      mocks.taskInserts.push(row)
      return {
        select: () => ({
          single: async () => ({
            data: {
              id: 'task-1',
              company_id: row.company_id,
              user_id: row.user_id,
              tool_name: row.tool_name,
              status: 'working',
              status_message: null,
              result: null,
              error: null,
              poll_interval_ms: 2000,
              ttl_ms: 3600000,
              created_at: '2026-07-29T09:00:00.000Z',
            },
            error: null,
          }),
        }),
      }
    },
    update: (patch: Record<string, unknown>) => {
      mocks.taskUpdates.push(patch)
      return makeChain(mocks.updateResult)
    },
    select: () =>
      makeChain(
        mocks.taskRow
          ? { data: mocks.taskRow, error: null }
          : mocks.taskReadError
            ? { data: null, error: mocks.taskReadError }
            : { data: null, error: null }
      ),
  }

  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn().mockResolvedValue({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: mocks.scopes,
      apiKeyId: 'key-1',
      apiKeyName: 'Test key',
      mode: 'live',
    }),
    createServiceClientNoCookies: vi.fn(() => ({
      from: (table: string) => {
        if (table === 'mcp_tasks') return tasksBuilder
        if (table === 'company_members') return membershipChain
        if (table in mocks.tables) return makeChain(mocks.tables[table])
        // fiscal_periods (and everything else) resolves to no rows, so the
        // audit-package execution fails fast with "Fiscal period not found".
        return makeChain({ data: null, error: { message: 'not found' }, count: 0 })
      },
    })),
  }
})

// The archive is stopped as it is built: whose scopes it was asked with is the subject.
vi.mock('@/lib/reports/full-archive-export', () => ({
  generateFullArchive: vi.fn(async () => { throw new Error('stopped') }),
  estimateArchiveSize: vi.fn(async () => ({ total_bytes: 1024 })),
}))

import { validateApiKey } from '@/lib/auth/api-keys'
import { generateFullArchive } from '@/lib/reports/full-archive-export'
import { handleMcpRequest } from '../server'

const TASK_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {
    extensions: { [TASKS_EXTENSION_ID]: {} },
  },
}

function mcpRequest(method: string, params?: Record<string, unknown>): Request {
  return new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  })
}

async function readBody(request: Request): Promise<{
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}> {
  const response = await handleMcpRequest(request)
  const body = await response.json()
  return { result: body.result, error: body.error }
}

/** The after() fallback runs the job as a floating promise: let it settle. */
async function settleBackgroundWork(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('MCP Tasks extension', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    mocks.taskInserts.length = 0
    mocks.taskUpdates.length = 0
    mocks.taskRow = null
    mocks.taskReadError = null
    mocks.tables = {}
    mocks.updateResult = { data: null, error: null }
  })

  describe('capability detection', () => {
    it('detects the tasks extension in per-request capabilities', () => {
      expect(isTaskCapableClient(TASK_META as Record<string, unknown>)).toBe(true)
      expect(isTaskCapableClient({})).toBe(false)
      expect(
        isTaskCapableClient({
          'io.modelcontextprotocol/clientCapabilities': { extensions: {} },
        })
      ).toBe(false)
    })

    it('advertises the tasks extension in server/discover', async () => {
      const { result } = await readBody(mcpRequest('server/discover'))
      const capabilities = result?.capabilities as { extensions: Record<string, unknown> }
      expect(capabilities.extensions[TASKS_EXTENSION_ID]).toEqual({})
    })
  })

  describe('CreateTaskResult', () => {
    it('returns a task handle to a task-capable client and completes after the response', async () => {
      const { result } = await readBody(
        mcpRequest('tools/call', {
          name: 'gnubok_audit_package',
          arguments: { fiscal_period_id: '22222222-2222-4222-8222-222222222222' },
          _meta: TASK_META,
        })
      )
      // CreateTaskResult is the Task flat on the result (Result & Task):
      // a client reads taskId and status from the top level, and the
      // extension requires createdAt, lastUpdatedAt and ttlMs beside them.
      expect(result).toMatchObject({
        resultType: 'task',
        taskId: 'task-1',
        status: 'working',
        createdAt: '2026-07-29T09:00:00.000Z',
        lastUpdatedAt: '2026-07-29T09:00:00.000Z',
        ttlMs: 3600000,
        pollIntervalMs: 2000,
      })
      // The nested copy accounted CLI 0.1.0 reads is the same object.
      const { resultType: _resultType, task, _meta: _metaField, ...flat } = result as Record<string, unknown>
      expect(task).toEqual(flat)
      expect(mocks.taskInserts).toHaveLength(1)

      await settleBackgroundWork()
      // The mocked DB has no fiscal period, so the execution fails and the
      // task completes with the standard isError envelope.
      expect(mocks.taskUpdates).toHaveLength(1)
      expect(mocks.taskUpdates[0].status).toBe('completed')
      const stored = mocks.taskUpdates[0].result as Record<string, unknown>
      expect(stored.isError).toBe(true)
      expect(stored.resultType).toBe('complete')
    })

    // The dispatcher hands a tool the key's scopes, and a tool that gets none
    // answers as to a person in the app: a task must be handed them too.
    it('a task runs with the scopes of the key', async () => {
      mocks.tables = { fiscal_periods: { data: { id: 'p1', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }, error: null } }
      const scopes = mocks.scopes.filter((scope) => scope !== 'payroll:read')
      vi.mocked(validateApiKey).mockResolvedValueOnce({
        userId: 'user-1',
        companyId: '11111111-1111-4111-8111-111111111111',
        scopes,
        apiKeyId: 'key-1',
        apiKeyName: 'Test key',
        mode: 'live',
      } as never)
      const { result } = await readBody(
        mcpRequest('tools/call', {
          name: 'gnubok_audit_package',
          arguments: { fiscal_period_id: '22222222-2222-4222-8222-222222222222' },
          _meta: TASK_META,
        })
      )
      expect(result?.resultType).toBe('task')
      await settleBackgroundWork()
      expect(vi.mocked(generateFullArchive).mock.calls).toEqual([
        [expect.anything(), '11111111-1111-4111-8111-111111111111', expect.objectContaining({ key_scopes: scopes })],
      ])
    })

    it('never returns a task to a client that did not declare the extension', async () => {
      const { result } = await readBody(
        mcpRequest('tools/call', {
          name: 'gnubok_audit_package',
          arguments: { fiscal_period_id: '22222222-2222-4222-8222-222222222222' },
          _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        })
      )
      expect(result?.resultType).not.toBe('task')
      expect(result?.isError).toBe(true)
      expect(mocks.taskInserts).toHaveLength(0)
    })

    it('keeps estimate_only synchronous even for task-capable clients', async () => {
      const { result } = await readBody(
        mcpRequest('tools/call', {
          name: 'gnubok_audit_package',
          arguments: {
            fiscal_period_id: '22222222-2222-4222-8222-222222222222',
            estimate_only: true,
          },
          _meta: TASK_META,
        })
      )
      expect(result?.resultType).not.toBe('task')
      expect(mocks.taskInserts).toHaveLength(0)
    })
  })

  describe('tasks/get', () => {
    it('returns the working state while the task runs', async () => {
      mocks.taskRow = {
        id: 'task-1',
        company_id: '11111111-1111-4111-8111-111111111111',
        user_id: 'user-1',
        tool_name: 'gnubok_audit_package',
        status: 'working',
        status_message: null,
        result: null,
        error: null,
        poll_interval_ms: 2000,
        ttl_ms: 3600000,
        // Ten minutes in: inside the route's 800 s limit plus slack.
        created_at: new Date(Date.now() - 600_000).toISOString(),
      }
      const { result } = await readBody(mcpRequest('tasks/get', { taskId: 'task-1' }))
      expect(result?.status).toBe('working')
      expect(result?.result).toBeUndefined()
      expect(result?.resultType).toBe('complete')
      expect(mocks.taskUpdates).toHaveLength(0)
    })

    const staleWorking = () => ({
      id: 'task-1',
      company_id: '11111111-1111-4111-8111-111111111111',
      user_id: 'user-1',
      tool_name: 'gnubok_audit_package',
      status: 'working',
      status_message: null,
      result: null,
      error: null,
      poll_interval_ms: 2000,
      ttl_ms: 3600000,
      // Sixteen minutes in: the invocation that ran it was cut at 800 s.
      created_at: new Date(Date.now() - 960_000).toISOString(),
    })

    it('answers failed for a task still working after the route time limit, and logs it once', async () => {
      mocks.taskRow = staleWorking()
      mocks.updateResult = { data: [{ id: 'task-1' }], error: null }

      const { result } = await readBody(mcpRequest('tasks/get', { taskId: 'task-1' }))

      expect(result?.status).toBe('failed')
      expect(result?.error).toMatchObject({ code: -32603, message: expect.any(String) })
      expect(Date.parse(result?.lastUpdatedAt as string)).toBeGreaterThan(Date.parse(result?.createdAt as string))
      expect(result?.statusMessage).toEqual(expect.stringContaining('interrupted'))
      expect(mocks.taskUpdates).toEqual([expect.objectContaining({ status: 'failed', result: null, error: expect.objectContaining({ code: -32603 }) })])
      expect(mocks.logError).toHaveBeenCalledTimes(1)
      expect(mocks.logError).toHaveBeenCalledWith(
        'MCP task abandoned: still working after the route time limit, answered as failed',
        expect.objectContaining({ taskId: 'task-1', toolName: 'gnubok_audit_package' }),
      )
    })

    it('answers an abandoned task with the time the database wrote it', async () => {
      // The mocked read after the write answers this row: its updated_at
      // stands for the trigger's timestamp of the failed write.
      mocks.taskRow = { ...staleWorking(), updated_at: '2026-11-25T10:15:00.000Z' }
      mocks.updateResult = { data: [{ id: 'task-1' }], error: null }

      const { result } = await readBody(mcpRequest('tasks/get', { taskId: 'task-1' }))

      expect(result?.status).toBe('failed')
      expect(result?.lastUpdatedAt).toBe('2026-11-25T10:15:00.000Z')
    })

    it('logs nothing when another poll already moved the stale task, and answers the row as it is', async () => {
      mocks.taskRow = staleWorking()
      // The guarded update matched no row: something else resolved it first.
      mocks.updateResult = { data: [], error: null }

      const { result } = await readBody(mcpRequest('tasks/get', { taskId: 'task-1' }))

      expect(mocks.logError).not.toHaveBeenCalled()
      // The mock still holds the working row, which is what the re-read answers.
      expect(result?.status).toBe('working')
    })

    it('logs a terminal write the database refused as an error', async () => {
      mocks.taskRow = staleWorking()
      mocks.updateResult = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }

      await readBody(mcpRequest('tasks/get', { taskId: 'task-1' }))

      expect(mocks.logError).toHaveBeenCalledWith(
        'MCP task terminal state not stored',
        expect.objectContaining({ taskId: 'task-1', status: 'failed', code: '57014' }),
      )
    })

    it('returns the stored tool result on completion', async () => {
      const storedResult = {
        resultType: 'complete',
        content: [{ type: 'text', text: '{"file_name":"arkiv.zip"}' }],
        structuredContent: { file_name: 'arkiv.zip' },
      }
      mocks.taskRow = {
        id: 'task-1',
        company_id: '11111111-1111-4111-8111-111111111111',
        user_id: 'user-1',
        tool_name: 'gnubok_audit_package',
        status: 'completed',
        status_message: null,
        result: storedResult,
        error: null,
        poll_interval_ms: 2000,
        ttl_ms: 3600000,
        created_at: '2026-07-29T09:00:00.000Z',
        updated_at: '2026-07-29T09:04:12.000Z',
      }
      const { result } = await readBody(mcpRequest('tasks/get', { taskId: 'task-1' }))
      expect(result?.status).toBe('completed')
      expect(result?.result).toEqual(storedResult)
      expect(result).toMatchObject({
        resultType: 'complete',
        taskId: 'task-1',
        createdAt: '2026-07-29T09:00:00.000Z',
        lastUpdatedAt: '2026-07-29T09:04:12.000Z',
        ttlMs: 3600000,
      })
    })

    it('rejects unknown task ids with invalid params', async () => {
      const { error } = await readBody(mcpRequest('tasks/get', { taskId: 'nope' }))
      expect(error?.code).toBe(-32602)
    })

    it('requires taskId', async () => {
      const { error } = await readBody(mcpRequest('tasks/get', {}))
      expect(error?.code).toBe(-32602)
    })

    it('answers a failed task read as an internal error, never as an unknown task', async () => {
      mocks.taskReadError = { message: 'canceling statement due to statement timeout', code: '57014' }
      const { error } = await readBody(mcpRequest('tasks/get', { taskId: 'task-1' }))
      expect(error?.code).toBe(-32603)
      expect(error?.message).not.toMatch(/not found/i)
      expect(error?.message).toMatch(/could not be read/)
    })
  })

  describe('tasks/cancel and tasks/update', () => {
    it('acknowledges cancellation and flips a working row', async () => {
      // Cancel reads the task first: only one its owner still reaches is flipped.
      mocks.taskRow = {
        id: 'task-1',
        company_id: '11111111-1111-4111-8111-111111111111',
        user_id: 'user-1',
        tool_name: 'gnubok_audit_package',
        status: 'working',
        status_message: null,
        result: null,
        error: null,
        poll_interval_ms: 2000,
        ttl_ms: 3600000,
        created_at: new Date(Date.now() - 60_000).toISOString(),
      }
      const { result } = await readBody(mcpRequest('tasks/cancel', { taskId: 'task-1' }))
      expect(result?.resultType).toBe('complete')
      expect(mocks.taskUpdates).toHaveLength(1)
      expect(mocks.taskUpdates[0].status).toBe('cancelled')
    })

    it('does not acknowledge a cancellation whose task could not be read', async () => {
      mocks.taskReadError = { message: 'canceling statement due to statement timeout', code: '57014' }
      const { result, error } = await readBody(mcpRequest('tasks/cancel', { taskId: 'task-1' }))
      expect(result).toBeUndefined()
      expect(error?.code).toBe(-32603)
      expect(mocks.taskUpdates).toHaveLength(0)
    })

    it('acknowledges tasks/update as a no-op (no input_required flows yet)', async () => {
      const { result } = await readBody(
        mcpRequest('tasks/update', { taskId: 'task-1', inputResponses: {} })
      )
      expect(result?.resultType).toBe('complete')
    })
  })
})
