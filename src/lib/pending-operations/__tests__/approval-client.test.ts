import { describe, expect, it, vi } from 'vitest'

const createClient = vi.hoisted(() => vi.fn())
const createServiceClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', () => ({ createClient, createServiceClient }))

import { pinnedApprovalClient } from '../approval-client'

describe('pinnedApprovalClient', () => {
  it("is the person's own session acting in the company it is given, never the service role", async () => {
    const session = { session: true }
    createClient.mockResolvedValue(session)

    expect(await pinnedApprovalClient('company-1')).toBe(session)
    expect(createClient.mock.calls).toEqual([[{ actsInCompany: 'company-1' }]])
    expect(createServiceClient).not.toHaveBeenCalled()
  })
})
