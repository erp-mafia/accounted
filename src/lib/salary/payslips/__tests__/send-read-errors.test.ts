import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: vi.fn().mockResolvedValue(false) }))
vi.mock('@/lib/company/context', () => ({ getCompanyDisplayName: vi.fn().mockResolvedValue('Test AB') }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: vi.fn() }))
vi.mock('@/lib/usage/free-email', () => ({
  freeEmailLimitRefusal: vi.fn().mockResolvedValue(null),
  claimFreeEmails: vi.fn(),
  releaseFreeEmails: vi.fn(),
}))

import { sendPayslips } from '../send'
import { getEmailService } from '@/lib/email/service'

const TIMEOUT = { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }
const RUN = { id: 'run-1', status: 'approved', period_year: 2026, period_month: 11, payment_date: '2026-11-25' }
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() }

function ctx(supabase: unknown) {
  return { supabase, companyId: 'company-1', userId: 'user-1', log } as never
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('sendPayslips: a failed read stops the send with the database error', () => {
  it('a failed run read is not "run not found"', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([TIMEOUT])
    const outcome = await sendPayslips(ctx(supabase), 'run-1')
    expect(outcome).toMatchObject({ ok: false, code: 'INTERNAL_ERROR', error: { code: '57014' } })
    expect(getEmailService).not.toHaveBeenCalled()
  })

  it('a failed company read is not "company not found"', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: RUN }, TIMEOUT])
    const outcome = await sendPayslips(ctx(supabase), 'run-1')
    expect(outcome).toMatchObject({ ok: false, code: 'INTERNAL_ERROR', error: { code: '57014' } })
    expect(getEmailService).not.toHaveBeenCalled()
  })

  it('a failed roster read is not a run without employees', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: RUN }, { data: { name: 'Test AB', org_number: '556123-4567' } }, TIMEOUT])
    const outcome = await sendPayslips(ctx(supabase), 'run-1')
    expect(outcome).toMatchObject({ ok: false, code: 'INTERNAL_ERROR', error: { code: '57014' } })
    expect(getEmailService).not.toHaveBeenCalled()
  })
})
