/**
 * updateAccount and a filed momsperiod: an edit of what the declaration reads
 * an account by is compared with the account as it is, and a warning about
 * the filed periods it moves comes back on the dry run and on the save. The
 * check is handed in by the doors (the ledger imports no vat block) and has
 * its own tests (lib/vat/__tests__/account-vat-change-filed).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'

const accountVatChangeFiledWarning = vi.fn()
vi.mock('@/lib/vat/account-vat-change-filed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/vat/account-vat-change-filed')>()
  return {
    ...actual,
    FILED_VAT_DECLARATION_CHECK: {
      touches: actual.editTouchesDeclarationReading,
      warning: (...args: unknown[]) => accountVatChangeFiledWarning(...args),
    },
  }
})

const { FILED_VAT_DECLARATION_CHECK } = await import('@/lib/vat/account-vat-change-filed')
const { updateAccount } = await import('../chart-of-accounts-service')
const { accountsUpdate } = await import('@/lib/operations/accounts')
const checked = { declarationCheck: FILED_VAT_DECLARATION_CHECK }

const log = createLogger('test')
const ctxFor = (supabase: unknown) => ({ supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log })

const WARNING = {
  code: 'ACCOUNT_VAT_CHANGE_FILED_PERIODS',
  message_sv: 'Konto 3005 har bokförda rader i momsperioder som redan är deklarerade: 2026-Q1.',
  message_en: 'Account 3005 has posted lines in VAT periods already filed: 2026-Q1.',
}

const CURRENT = {
  account_number: '3005',
  account_name: 'Försäljning tjänster',
  default_vat_rate: null,
  default_vat_treatment: null,
  vat_box: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  accountVatChangeFiledWarning.mockResolvedValue(WARNING)
})

describe('updateAccount and a filed momsperiod', () => {
  it('compares the account as it is with the account as the edit leaves it, and saves with the warning', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: CURRENT })
    enqueue({ data: { ...CURRENT, default_vat_treatment: 'standard_25', default_vat_rate: 0.25 } })
    const outcome = await updateAccount(ctxFor(supabase), '3005', { default_vat_treatment: 'standard_25' }, checked)

    expect(outcome).toMatchObject({ ok: true, warnings: [WARNING] })
    expect(findCall('chart_of_accounts', 'update')?.[0]).toEqual({ default_vat_treatment: 'standard_25', default_vat_rate: 0.25 })
    const [, companyId, , before, after] = accountVatChangeFiledWarning.mock.calls[0]!
    expect(companyId).toBe('company-1')
    expect(before).toMatchObject({ account_number: '3005', account_class: 3, default_vat_treatment: null, default_vat_rate: null })
    expect(after).toMatchObject({ account_number: '3005', account_class: 3, default_vat_treatment: 'standard_25', default_vat_rate: 0.25 })
  })

  it('the operation hands in the check: its dry run carries the warning, and the approval card reads it', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: CURRENT })
    const outcome = await accountsUpdate.run(
      ctxFor(supabase),
      { account_number: '3005', default_vat_treatment: 'standard_25' },
      { dryRun: true },
    )

    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { warnings: [WARNING] } })
    expect(calls.filter((c) => c.method === 'update')).toEqual([])
    const preview = (outcome as { preview: Record<string, unknown> }).preview
    expect(accountsUpdate.mcp?.stage?.extras?.({}, preview)).toEqual({ complianceNote: WARNING.message_sv })
  })

  it('an edit of nothing the declaration reads asks nothing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { account_number: '5410', account_name: 'Inventarier' } })
    const outcome = await updateAccount(ctxFor(supabase), '5410', { account_name: 'Inventarier' }, checked)

    expect(outcome.ok).toBe(true)
    expect((outcome as { warnings?: unknown }).warnings).toBeUndefined()
    expect(accountVatChangeFiledWarning).not.toHaveBeenCalled()
  })

  it('without a check handed in, no read and no warning', async () => {
    // One answer queued, the saved row: a read of the account first would take it.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { ...CURRENT, default_vat_rate: 0.12 } })
    const outcome = await updateAccount(ctxFor(supabase), '3005', { default_vat_rate: 0.12 })

    expect(outcome).toMatchObject({ ok: true, data: { account_number: '3005', default_vat_rate: 0.12 } })
    expect((outcome as { warnings?: unknown }).warnings).toBeUndefined()
    expect(accountVatChangeFiledWarning).not.toHaveBeenCalled()
  })

  it('no warning, no warnings key', async () => {
    accountVatChangeFiledWarning.mockResolvedValue(null)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: CURRENT })
    enqueue({ data: { ...CURRENT, default_vat_treatment: 'exempt' } })
    const outcome = await updateAccount(ctxFor(supabase), '3005', { default_vat_treatment: 'exempt' }, checked)

    expect(outcome.ok).toBe(true)
    expect((outcome as { warnings?: unknown }).warnings).toBeUndefined()
  })
})
