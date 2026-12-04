/**
 * The chat's approval card says the proposal's title in the viewer's
 * language: a staged tool call's event carries the row's stored title and
 * its message (pending_operations.title_i18n), read after the agent metadata
 * is stamped, as the approval queue reads them. The staging answer's own
 * message is written for MCP clients and names neither. A row that cannot
 * be read leaves both out and never fails the tool call.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentIntent } from '@/lib/agent/intents/types'
import type { AgentTool } from '@/lib/agent/tools/types'
import { DOOR_SPECS, type DoorRule } from '@/lib/permissions/doors'
import type { StreamEvent } from '../run-turn'

const messagesCreate = vi.fn()
vi.mock('@/lib/agent/composer/client', () => ({
  getAnthropic: () => ({
    messages: {
      create: messagesCreate,
      stream: (args: unknown) => {
        const stream = { on: () => stream, finalMessage: () => messagesCreate(args) }
        return stream
      },
    },
  }),
  SONNET_MODEL: 'claude-sonnet-5',
  MAX_TOKENS_STANDARD: 16000,
  MAX_TOKENS_DEEP: 24000,
}))

vi.mock('../system-prompt', () => ({
  buildSystemPrompt: vi.fn().mockResolvedValue({ blocks: [], promptHash: 'sha256:test', atomsLoaded: [] }),
}))

const registry = vi.hoisted(() => ({ tool: null as unknown, door: null as unknown }))
vi.mock('@/lib/agent/tools/registry', () => ({
  agentToolRegistry: {
    get: async () => registry.tool,
    getMany: async () => [registry.tool],
    doorOf: () => registry.door,
  },
}))

import { runChatTurn } from '../run-turn'
import { createTableMockSupabase } from '@/tests/helpers'

const STAGED = {
  staged: true,
  operation_id: 'op-1',
  risk_level: 'low',
  actor: { type: 'agent_chat' },
  message: 'Staged as proposal 128, pending_operation op-1 (risk: low).',
  preview: {},
}
const MESSAGE = { key: 'create_customer', values: ['Acme AB'] }

const intent: AgentIntent = {
  id: 'general.help',
  buttonLabel: 'x',
  sheetTitle: 'x',
  atoms: { mode: 'progressive', horizontal: [], includeCompanyVertical: false, includeCompanyModifiers: false },
  tools: ['gnubok_create_customer'],
  model: 'claude-sonnet-5',
  capture: async () => ({}),
  promptTemplate: () => '',
}

function stagingTool(): AgentTool {
  return {
    name: 'gnubok_create_customer',
    description: '',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    execute: vi.fn().mockResolvedValue(STAGED),
  }
}

/** A database whose agent_metadata stamp succeeds and whose title read answers `read`. */
function database(read: () => { data?: unknown; error?: unknown } | Promise<never>) {
  return createTableMockSupabase({
    pending_operations: (chain) => (chain.some((c) => c.method === 'select') ? read() : { data: null }),
  })
}

async function turn(mock: ReturnType<typeof createTableMockSupabase>): Promise<StreamEvent[]> {
  messagesCreate
    .mockResolvedValueOnce({
      content: [{ type: 'tool_use', id: 'tu_1', name: 'gnubok_create_customer', input: { name: 'Acme AB' } }],
      stop_reason: 'tool_use',
    })
    .mockResolvedValueOnce({ content: [{ type: 'text', text: 'Klart.' }], stop_reason: 'end_turn' })
  const events: StreamEvent[] = []
  await runChatTurn({
    supabase: mock.supabase as never,
    userId: 'user-1',
    companyId: 'company-1',
    companyName: 'Acme AB',
    firstName: 'Anna',
    intent,
    conversationId: 'conv-1',
    userMessage: 'Lägg upp Acme AB som kund',
    persist: false,
    role: 'owner',
    emit: (e) => {
      events.push(e)
      return true
    },
  })
  return events
}

const stagedEvent = (events: StreamEvent[]) => events.find((e) => e.kind === 'staged_operation')
const toolResult = (events: StreamEvent[]) => events.find((e) => e.kind === 'tool_result')

describe('runChatTurn: the approval card\'s title', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registry.tool = stagingTool()
    registry.door = { ...DOOR_SPECS.BOOK, stageable: true } satisfies DoorRule
  })

  it('carries the row\'s stored title and its message, read in the company', async () => {
    const mock = database(() => ({ data: { title: 'Ny kund: Acme AB', title_i18n: MESSAGE } }))
    const events = await turn(mock)
    expect(stagedEvent(events)).toMatchObject({
      kind: 'staged_operation',
      staged: STAGED,
      title: 'Ny kund: Acme AB',
      title_i18n: MESSAGE,
    })
    expect(mock.findCalls('pending_operations', 'select')).toContainEqual(['title, title_i18n'])
    expect(mock.findCalls('pending_operations', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('carries a null message for a row staged without one: the card shows the stored title', async () => {
    const events = await turn(database(() => ({ data: { title: 'Ny kund: Acme AB', title_i18n: null } })))
    expect(stagedEvent(events)).toMatchObject({ title: 'Ny kund: Acme AB', title_i18n: null })
  })

  it.each([
    ['answers an error', () => ({ error: { code: '42703', message: 'column does not exist' } })],
    ['throws', () => Promise.reject(new Error('network down'))],
  ])('leaves both out when the read %s, and the staged call still succeeds', async (_case, read) => {
    const events = await turn(database(read))
    const staged = stagedEvent(events)
    expect(staged).toMatchObject({ kind: 'staged_operation', staged: STAGED })
    expect(staged).not.toHaveProperty('title')
    expect(staged).not.toHaveProperty('title_i18n')
    expect(toolResult(events)).toMatchObject({ result: STAGED })
  })
})
