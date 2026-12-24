import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => supabase }))

import { partnerBehindDraft } from '../partner-draft'

describe('partnerBehindDraft', () => {
  beforeEach(() => reset())

  it("names the partner that wrote the draft, read from the audit log's INSERT row of that company", async () => {
    enqueue({ data: { actor_type: 'mcp_oauth', actor_label: 'Kortbolaget' } })
    enqueue({ data: [{ slug: 'kortbolaget' }] })

    expect(await partnerBehindDraft('company-1', 'je-draft')).toBe('Kortbolaget')
    expect(findCalls('audit_log', 'eq')).toEqual([
      ['table_name', 'journal_entries'],
      ['record_id', 'je-draft'],
      ['company_id', 'company-1'],
      ['action', 'INSERT'],
    ])
    expect(findCalls('oauth_partner_clients', 'eq')).toEqual([['name', 'Kortbolaget']])
  })

  it('answers null for an agent connection that is no partner', async () => {
    enqueue({ data: { actor_type: 'mcp_oauth', actor_label: 'Claude' } })
    enqueue({ data: [] })
    expect(await partnerBehindDraft('company-1', 'je-draft')).toBeNull()
  })

  it.each([
    ['a person', { actor_type: 'user', actor_label: null }],
    ["a key of the company's own, whatever its name", { actor_type: 'api_key', actor_label: 'Kortbolaget' }],
    ['no audit row', null],
  ])('answers null for %s, without asking the partner table', async (_name, row) => {
    enqueue({ data: row })
    expect(await partnerBehindDraft('company-1', 'je-draft')).toBeNull()
    expect(findCalls('oauth_partner_clients', 'eq')).toEqual([])
  })

  it('throws when the audit log or the partner table cannot be read', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(partnerBehindDraft('company-1', 'je-draft')).rejects.toThrow('boom')
    enqueue({ data: { actor_type: 'mcp_oauth', actor_label: 'Kortbolaget' } })
    enqueue({ error: { message: 'bang' } })
    await expect(partnerBehindDraft('company-1', 'je-draft')).rejects.toMatchObject({ message: 'bang' })
  })
})
