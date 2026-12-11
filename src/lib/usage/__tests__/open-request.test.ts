import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { openUsageRequestedAt } from '../open-request'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const OTHER = 'c0000000-0000-4000-8000-000000000002'

const rows = [
  { company_id: COMPANY, kind: 'kivra_send', created_at: '2026-11-28T08:00:00Z', handled_at: null },
  { company_id: COMPANY, kind: 'kivra_send', created_at: '2026-11-26T15:40:50Z', handled_at: null },
  { company_id: COMPANY, kind: 'kivra_send', created_at: '2026-11-02T08:00:00Z', handled_at: '2026-11-03T08:00:00Z' },
  { company_id: COMPANY, kind: 'signing', created_at: '2026-11-10T08:00:00Z', handled_at: '2026-11-11T08:00:00Z' },
  { company_id: OTHER, kind: 'peppol_send', created_at: '2026-11-05T08:00:00Z', handled_at: null },
]

function ask(kind: 'kivra_send' | 'signing' | 'peppol_send', since?: string) {
  const { supabase } = createRowsMockSupabase({ usage_requests: rows })
  return openUsageRequestedAt(supabase as unknown as SupabaseClient, COMPANY, kind, since)
}

describe('openUsageRequestedAt', () => {
  it('is the oldest request nobody has answered', async () => {
    expect(await ask('kivra_send')).toBe('2026-11-26T15:40:50Z')
  })

  it('leaves out requests from before the given time', async () => {
    expect(await ask('kivra_send', '2026-11-27T00:00:00Z')).toBe('2026-11-28T08:00:00Z')
    expect(await ask('kivra_send', '2026-12-01T00:00:00Z')).toBeNull()
  })

  it('is null when every request is answered, and for another company\'s request', async () => {
    expect(await ask('signing')).toBeNull()
    expect(await ask('peppol_send')).toBeNull()
  })

  it('throws on a failed read', async () => {
    const { supabase } = createTableMockSupabase({ usage_requests: { data: null, error: { message: 'down', code: '57P03' } } })
    await expect(openUsageRequestedAt(supabase as unknown as SupabaseClient, COMPANY, 'signing')).rejects.toMatchObject({ code: '57P03' })
  })
})
