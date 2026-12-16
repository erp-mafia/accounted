import { describe, it, expect, vi } from 'vitest'
import { checkInboxUploadRateLimit, inboxQuotaLeft } from '../inbox'
import type { SupabaseClient } from '@supabase/supabase-js'

function makeSupabase(rpcResult: { data?: unknown; error?: unknown }) {
  return {
    rpc: vi.fn().mockResolvedValue(rpcResult),
  } as unknown as SupabaseClient
}

describe('checkInboxUploadRateLimit', () => {
  it('returns ok=true when the RPC says ok', async () => {
    const supabase = makeSupabase({ data: { ok: true }, error: null })
    const result = await checkInboxUploadRateLimit(supabase, 'company-1')
    expect(result.ok).toBe(true)
    expect(result.scope).toBeUndefined()
  })

  it('returns ok=false with minute scope and retry_after when minute window hit', async () => {
    const supabase = makeSupabase({
      data: { ok: false, scope: 'minute', retry_after_sec: 42 },
      error: null,
    })
    const result = await checkInboxUploadRateLimit(supabase, 'company-1')
    expect(result.ok).toBe(false)
    expect(result.scope).toBe('minute')
    expect(result.retryAfterSec).toBe(42)
  })

  it('returns ok=false with day scope when day window hit', async () => {
    const supabase = makeSupabase({
      data: { ok: false, scope: 'day', retry_after_sec: 3600 },
      error: null,
    })
    const result = await checkInboxUploadRateLimit(supabase, 'company-1')
    expect(result.ok).toBe(false)
    expect(result.scope).toBe('day')
    expect(result.retryAfterSec).toBe(3600)
  })

  it('fails open (ok=true) when the RPC errors: better to accept than 500 a real user', async () => {
    const supabase = makeSupabase({ data: null, error: { message: 'boom' } })
    // Silence the console.error the helper emits on infra error.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await checkInboxUploadRateLimit(supabase, 'company-1')
    expect(result.ok).toBe(true)
    spy.mockRestore()
  })

  it('passes the configured minute and day caps to the RPC', async () => {
    const supabase = makeSupabase({ data: { ok: true }, error: null })
    await checkInboxUploadRateLimit(supabase, 'company-xyz')
    expect(supabase.rpc).toHaveBeenCalledWith('check_and_increment_inbox_quota', {
      p_company_id: 'company-xyz',
      p_minute_max: 30,
      p_day_max: 500,
    })
  })
})

describe('inboxQuotaLeft', () => {
  function countersOf(rows: unknown[] | null, error: unknown = null) {
    const filters: Array<[string, unknown]> = []
    const chain = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        filters.push([column, value])
        return chain
      },
      in: (column: string, value: unknown) => {
        filters.push([column, value])
        return Promise.resolve({ data: rows, error })
      },
    }
    return { supabase: { from: vi.fn().mockReturnValue(chain) } as unknown as SupabaseClient, filters }
  }

  it('reads the UTC minute and the Stockholm day the quota counts in, spending nothing', async () => {
    // 23:30 UTC on 31 December is already 1 January in Stockholm.
    const now = new Date('2026-12-31T23:30:15Z')
    const { supabase, filters } = countersOf([
      { window_kind: 'minute', window_key: '2026-12-31T23:30', count: 25 },
      { window_kind: 'day', window_key: '2027-01-01', count: 400 },
    ])
    await expect(inboxQuotaLeft(supabase, 'company-1', now)).resolves.toEqual({ minute: 5, day: 100 })
    expect(filters).toEqual([
      ['company_id', 'company-1'],
      ['window_key', ['2026-12-31T23:30', '2027-01-01']],
    ])
  })

  it('counts a window without a row as untouched, and says null when the counters cannot be read', async () => {
    await expect(inboxQuotaLeft(countersOf([]).supabase, 'company-1')).resolves.toEqual({ minute: 30, day: 500 })
    await expect(inboxQuotaLeft(countersOf(null, { message: 'down' }).supabase, 'company-1')).resolves.toBeNull()
  })
})
