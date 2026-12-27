import { beforeEach, describe, expect, it, vi } from 'vitest'

const logged = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('@/lib/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/logger')>()),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: logged.error }),
}))

import { reopenExpenseClaimsAfterPayoutReversal } from '../payout-reversal'

const client = (answer: { data: unknown; error: unknown }) => ({ rpc: vi.fn(async () => answer) })

beforeEach(() => vi.clearAllMocks())

describe('reopenExpenseClaimsAfterPayoutReversal', () => {
  it('registers the claims of the payout the verifikat names again', async () => {
    const supabase = client({ data: 2, error: null })
    await reopenExpenseClaimsAfterPayoutReversal(supabase as never, 'company-1', { id: 'je-1', source_id: 'batch-1' })

    expect(supabase.rpc).toHaveBeenCalledExactlyOnceWith('reopen_expense_payout_claims', {
      p_company_id: 'company-1',
      p_batch_id: 'batch-1',
    })
    expect(logged.error).not.toHaveBeenCalled()
  })

  it('asks nothing for a verifikat that names no payout', async () => {
    const supabase = client({ data: 0, error: null })
    await reopenExpenseClaimsAfterPayoutReversal(supabase as never, 'company-1', { id: 'je-1', source_id: null })
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('logs a failure and lets the storno stand', async () => {
    const error = { message: 'connection reset' }
    await expect(
      reopenExpenseClaimsAfterPayoutReversal(client({ data: null, error }) as never, 'company-1', { id: 'je-1', source_id: 'batch-1' }),
    ).resolves.toBeUndefined()
    expect(logged.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), error, {
      companyId: 'company-1',
      journalEntryId: 'je-1',
      payoutBatchId: 'batch-1',
    })
  })
})
