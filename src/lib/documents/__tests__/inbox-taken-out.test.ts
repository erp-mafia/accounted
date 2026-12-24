import { describe, it, expect, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { wasTakenOutOfInbox } from '../inbox-taken-out'

const mock = createQueuedMockSupabase()
const { enqueue, reset, findCalls, findCall } = mock
const supabase = mock.supabase as unknown as SupabaseClient

beforeEach(() => reset())

describe('wasTakenOutOfInbox', () => {
  it("is true when the document's inbox item was taken out, read by company and document", async () => {
    enqueue({ data: [{ id: 'log-1' }] })
    expect(await wasTakenOutOfInbox(supabase, 'co-1', 'doc-1')).toBe(true)
    expect(findCalls('suggestion_log', 'eq')).toEqual([
      ['company_id', 'co-1'],
      ['document_id', 'doc-1'],
    ])
    expect(findCall('suggestion_log', 'not')).toEqual(['removed_item', 'is', null])
  })

  it('is false when no removal is kept for it', async () => {
    enqueue({ data: [] })
    expect(await wasTakenOutOfInbox(supabase, 'co-1', 'doc-1')).toBe(false)
  })

  it('throws when the read fails, so nothing is filed over a removal', async () => {
    enqueue({ error: { code: '57014', message: 'statement timeout' } })
    await expect(wasTakenOutOfInbox(supabase, 'co-1', 'doc-1')).rejects.toThrow('removed inbox item read failed')
  })
})
