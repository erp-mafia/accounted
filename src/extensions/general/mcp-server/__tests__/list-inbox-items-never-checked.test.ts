/**
 * gnubok_list_inbox_items heals items the bank was never looked in for, as the
 * Inkorg's own list read does (invoice-inbox never-checked.test.ts): after the
 * answer, the newest few, through the same selection and the same check. The
 * check writes its answer on the item, so the dispatcher allows it only to a
 * connection that may write transactions in that company.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const scheduled: Array<() => Promise<void> | void> = []
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (work: () => Promise<void> | void) => {
    scheduled.push(work)
  },
}))

const checkNeverChecked = vi.hoisted(() => vi.fn())
vi.mock('@/lib/operations/inbox-bank-match', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/operations/inbox-bank-match')>()),
  checkNeverCheckedInboxItems: checkNeverChecked,
}))

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const auth = vi.hoisted(() => ({ key: {} as Record<string, unknown>, client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/company/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/context')>()),
  getUserCompanies: vi.fn(async () => []),
}))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/multi-user')>()),
  getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn(async () => auth.key),
  createServiceClientNoCookies: vi.fn(() => auth.client),
}))

import { NEVER_CHECKED_PER_LIST_READ } from '@/lib/operations/inbox-bank-match'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { handleMcpRequest, tools } from '../server'

const tool = tools.find((candidate) => candidate.name === 'gnubok_list_inbox_items')!

const item = (id: string, created_at: string, overrides: Record<string, unknown> = {}) => ({
  id,
  document_id: `doc-${id}`,
  status: 'received',
  source: 'upload',
  created_at,
  extracted_data: null,
  matched_supplier_id: null,
  matched_transaction_id: null,
  created_supplier_invoice_id: null,
  created_journal_entry_id: null,
  routed_to_arkiv_at: null,
  bank_match_checked_at: null,
  bank_match_source_key: null,
  document_attachments: null,
  document_hold: { journal_entry_id: null, entry: null },
  ...overrides,
})

async function list(rows: unknown[], args: Record<string, unknown> = { __mayWriteTransactions: true }) {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({ data: rows, error: null })
  const result = (await tool.execute(args, 'company-1', 'user-1', supabase as never)) as { items: Array<Record<string, unknown>>; count: number }
  return { result, supabase, findCall }
}

beforeEach(() => {
  vi.clearAllMocks()
  scheduled.length = 0
  checkNeverChecked.mockResolvedValue([])
})

describe('gnubok_list_inbox_items: never-checked items', () => {
  it('answers first, then checks the newest few after the answer', async () => {
    const { result, supabase, findCall } = await list(Array.from({ length: 8 }, (_, i) => item(`i${8 - i}`, `2026-09-0${8 - i}T00:00:00Z`)))
    expect(result.count).toBe(8)
    expect(findCall('invoice_inbox_items', 'select')?.[0]).toContain('bank_match_checked_at, bank_match_source_key')
    expect(result.items[0]).not.toHaveProperty('bank_match_checked_at')
    // Not yet: the check runs after the answer.
    expect(checkNeverChecked).not.toHaveBeenCalled()
    expect(scheduled).toHaveLength(1)
    await scheduled[0]()
    const ids = ['i8', 'i7', 'i6', 'i5', 'i4']
    expect(ids).toHaveLength(NEVER_CHECKED_PER_LIST_READ)
    expect(checkNeverChecked).toHaveBeenCalledWith(supabase, 'company-1', ids, expect.anything())
  })

  it('schedules nothing for items that were checked, are handled, or while a check just landed', async () => {
    await list([item('a', '2026-09-01T00:00:00Z', { bank_match_checked_at: '2026-10-01T00:00:00Z', bank_match_source_key: 'v1:0000abcd-r3' })])
    await list([
      item('b', '2026-09-01T00:00:00Z', { matched_transaction_id: 'tx-1' }),
      item('c', '2026-09-02T00:00:00Z', { document_hold: { journal_entry_id: 'je-1', entry: { status: 'posted' } } }),
    ])
    await list([
      item('d', '2026-09-01T00:00:00Z'),
      item('e', '2026-09-02T00:00:00Z', { bank_match_checked_at: new Date(Date.now() - 1_000).toISOString(), bank_match_source_key: 'v1:0000abcd-r3' }),
    ])
    expect(scheduled).toHaveLength(0)
  })

  it('checks nothing for a call the dispatcher did not mark: the in-app chat, a cross-company read', async () => {
    const { result } = await list([item('a', '2026-09-01T00:00:00Z')], {})
    expect(result.count).toBe(1)
    expect(scheduled).toHaveLength(0)
  })

  describe('through the dispatcher', () => {
    async function listAs(key: Record<string, unknown>, role = 'owner', args: Record<string, unknown> = {}) {
      auth.key = {
        userId: 'user-1', companyId: COMPANY_ID, scopes: ['transactions:read', 'transactions:write'], apiKeyId: 'key-1', apiKeyName: 'Nyckel',
        mode: 'live', unattendedCommitLimit: null, allowedCompanyIds: null, readOnlyCompanyIds: null, ...key,
      }
      auth.client = createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role, companies: { archived_at: null, name: 'Bolaget AB', company_settings: { company_name: 'Bolaget AB' } } } },
        invoice_inbox_items: { data: [item('a', '2026-09-01T00:00:00Z')] },
      }).supabase
      const response = await handleMcpRequest(
        new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_x' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gnubok_list_inbox_items', arguments: args } }),
        }),
      )
      const { result } = (await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
      // Telemetry waits for the answer too: run everything, and see what reached the check.
      for (const work of scheduled.splice(0)) await work()
      return { isError: result.isError === true, body: JSON.parse(result.content[0]!.text) as { count?: number } }
    }

    it('a live key that may write transactions: the item is checked', async () => {
      expect(await listAs({})).toMatchObject({ isError: false, body: { count: 1 } })
      expect(checkNeverChecked).toHaveBeenCalledWith(auth.client, COMPANY_ID, ['a'], expect.anything())
    })

    it.each<[string, Record<string, unknown>, string]>([
      ['a key with transactions:read only', { scopes: ['transactions:read'] }, 'owner'],
      ['a test key', { mode: 'test' }, 'owner'],
      ['a connection with read-only access to the company', { allowedCompanyIds: [COMPANY_ID], readOnlyCompanyIds: [COMPANY_ID] }, 'owner'],
      ['a viewer', {}, 'viewer'],
    ])('%s gets the list and causes no write', async (_who, key, role) => {
      expect(await listAs(key, role)).toMatchObject({ isError: false, body: { count: 1 } })
      expect(checkNeverChecked).not.toHaveBeenCalled()
    })

    it('the mark is the dispatcher\'s alone: a caller that sends it is refused', async () => {
      expect((await listAs({ scopes: ['transactions:read'] }, 'owner', { __mayWriteTransactions: true })).isError).toBe(true)
      expect(checkNeverChecked).not.toHaveBeenCalled()
    })
  })
})
