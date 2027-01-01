import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import { createLogger } from '@/lib/logger'

vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn(async () => ({ locked: false })),
}))
const refuseWhenPairBookedMock = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
vi.mock('@/lib/operations/inbox-pair-guard', () => ({
  refuseWhenPairBooked: (...args: unknown[]) => refuseWhenPairBookedMock(...(args as [])),
}))
vi.mock('@/lib/bookkeeping/account-validation', () => ({
  findUnresolvableAccounts: vi.fn(async () => []),
}))
vi.mock('@/lib/bookkeeping/engine', () => ({
  findFiscalPeriod: vi.fn(async () => 'period-1'),
}))

const registerMock = vi.fn()
vi.mock('@/lib/expenses/expense-claims-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/expenses/expense-claims-service')>()),
  registerExpenseClaim: (...args: unknown[]) => registerMock(...args),
}))

import { createExpenseClaim, matchExpensePayout, recordExpensePayout } from '../expense-claim-actions'
import { expenseClaimsCreate } from '@/lib/operations/expense-claims'

const COMPANY = 'company-1'
const USER = 'user-1'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
const ctx = {
  supabase: supabase as unknown as SupabaseClient,
  companyId: COMPANY,
  userId: USER,
  log,
} as unknown as OperationContext

const INPUT = {
  description: 'Toner',
  expense_date: '2026-11-16',
  amount: 329,
  vat_amount: 65.8,
  currency: 'SEK' as const,
  expense_account: '5460',
  claimant_name: 'Joakim',
  inbox_item_id: 'inbox-1',
}

function previewOf(outcome: Awaited<ReturnType<typeof createExpenseClaim>>): Record<string, unknown> {
  if (!outcome.ok || !outcome.dryRun) throw new Error(`expected a dry run preview, got ${JSON.stringify(outcome)}`)
  return outcome.preview as Record<string, unknown>
}

describe('createExpenseClaim dry run (the staged preview)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  // crm#2018: the approver saw document_id null for a claim staged with
  // inbox_item_id only, and the verifikat was posted without underlag.
  it('previews the inbox item\'s own document as the receipt when only inbox_item_id is sent', async () => {
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: null, document_id: 'doc-item' } }) // inbox item read
    enqueue({ data: { entity_type: 'aktiebolag' } }) // companies entity_type

    const preview = previewOf(await createExpenseClaim(ctx, INPUT, { dryRun: true }))

    expect(preview).toMatchObject({ document_id: 'doc-item', inbox_item_id: 'inbox-1' })
  })

  it('previews document_id for a claim without an inbox item', async () => {
    const { inbox_item_id: _omitted, ...withoutItem } = INPUT
    enqueue({ data: { id: 'doc-upload' } }) // document belongs to the company
    enqueue({ data: { entity_type: 'aktiebolag' } }) // companies entity_type

    const preview = previewOf(await createExpenseClaim(ctx, { ...withoutItem, document_id: 'doc-upload' }, { dryRun: true }))

    expect(preview).toMatchObject({ document_id: 'doc-upload', inbox_item_id: null })
  })

  it('still refuses an inbox item that is booked already', async () => {
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: 'si-1', document_id: 'doc-item' } }) // inbox item read

    const outcome = await createExpenseClaim(ctx, INPUT, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_BOOKED', details: { inbox_item_id: 'inbox-1', supplier_invoice_id: 'si-1' } })
  })

  it('refuses an inbox item an earlier claim posted a verifikat for, as the registration does', async () => {
    enqueue({ data: { created_journal_entry_id: null, created_supplier_invoice_id: null, document_id: 'doc-item' } }) // inbox item read
    const standing = { journal_entry_id: 'je-1', voucher: 'A7', inbox_item_id: 'inbox-1' }
    refuseWhenPairBookedMock.mockResolvedValueOnce({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: standing, messageSv: 'Underlaget är redan bokfört som utlägg på verifikat A7', messageEn: 'A7' })

    const outcome = await createExpenseClaim(ctx, INPUT, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: standing })
    expect(refuseWhenPairBookedMock).toHaveBeenCalledWith(supabase, COMPANY, 'inbox-1')
  })
})

// ML 13 kap. 22 §: at most half the moms on hiring a personbil is deducted.
describe('leasing or hire of a personbil with all its moms deducted', () => {
  const HIRE = { ...INPUT, description: 'Hyrbil', amount: 1250, vat_amount: 250, expense_account: '5820', inbox_item_id: undefined }
  const codes = (warnings: unknown) => (warnings as Array<{ code: string }> | undefined)?.map((w) => w.code)

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('warns in the preview, on the card and on the posted claim', async () => {
    enqueue({ data: { entity_type: 'aktiebolag' } })
    const preview = previewOf(await createExpenseClaim(ctx, HIRE, { dryRun: true }))
    expect(codes(preview.warnings)).toEqual(['PERSONBIL_VAT_ABOVE_HALF'])
    expect(expenseClaimsCreate.mcp?.stage?.extras?.(HIRE as never, preview).complianceNote).toContain('högst hälften avdragsgill')

    const { lines } = preview.verifikat as { lines: unknown[] }
    registerMock.mockResolvedValue({ ok: true, claim: { id: 'claim-1', employee_id: null }, lines })
    const outcome = await createExpenseClaim(ctx, HIRE)
    expect(outcome).toMatchObject({ ok: true, created: true })
    expect(codes((outcome as { warnings?: unknown }).warnings)).toEqual(['PERSONBIL_VAT_ABOVE_HALF'])
  })

  it('says nothing when half the moms is deducted', async () => {
    enqueue({ data: { entity_type: 'aktiebolag' } })
    const preview = previewOf(await createExpenseClaim(ctx, { ...HIRE, vat_amount: 125 }, { dryRun: true }))
    expect(preview).not.toHaveProperty('warnings')
  })
})

describe("an employee's friskvård (7699)", () => {
  const GYM = {
    description: 'Gymkort',
    expense_date: '2026-06-15',
    amount: 1060,
    vat_amount: 60,
    currency: 'SEK' as const,
    expense_account: '7699',
    employee_id: 'emp-1',
  }
  const CONFIG = { data: { config_year: 2026, friskvard_cap: 5000 } }
  const queueEmployeeClaim = () => {
    enqueue({ data: { entity_type: 'aktiebolag' } }) // companies entity_type
    enqueue({ data: { id: 'emp-1', first_name: 'Anna', last_name: 'Svensson' } }) // employees
    enqueue({ data: [] }) // the person's earlier claims
  }
  const noteOf = (preview: Record<string, unknown>) =>
    expenseClaimsCreate.mcp?.stage?.extras?.(GYM, preview).complianceNote?.replace(/\s/g, ' ')

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('previews what the person has used of the year, without a warning within the limit', async () => {
    queueEmployeeClaim()
    enqueue(CONFIG)
    enqueue({ data: [{ id: 'claim-1', amount_sek: 3200 }] }) // the year's claims on 7699

    const preview = previewOf(await createExpenseClaim(ctx, GYM, { dryRun: true }))

    expect(preview.friskvard_allowance).toEqual({
      year: 2026,
      limit_sek: 5000,
      used_before_sek: 3200,
      used_after_sek: 4260,
      over_limit: false,
    })
    expect(preview).not.toHaveProperty('warnings')
    expect(noteOf(preview)).toBeUndefined()
  })

  it('warns in the preview when the claim takes the person over the limit, and still previews the verifikat', async () => {
    queueEmployeeClaim()
    enqueue(CONFIG)
    enqueue({ data: [{ id: 'claim-1', amount_sek: 4000 }] })

    const preview = previewOf(await createExpenseClaim(ctx, GYM, { dryRun: true }))

    expect(preview.friskvard_allowance).toMatchObject({ used_after_sek: 5060, over_limit: true })
    expect(preview.warnings).toEqual([
      {
        code: 'FRISKVARD_LIMIT_EXCEEDED',
        message_sv: expect.stringContaining('hela beloppet skattepliktigt'),
        message_en: expect.stringContaining('the whole amount is taxable'),
      },
    ])
    expect(noteOf(preview)).toBe(
      'Friskvård 2026: med det här utlägget har Anna Svensson utlägg på 7699 för 5 060 kr. Skattefritt upp till 5 000 kr per år. ' +
        'Betalas mer än så ut som friskvårdsbidrag för året är hela beloppet skattepliktigt för den anställda, inte bara det som är över.',
    )
    expect(preview.verifikat).toMatchObject({ total_debit: 1060, total_credit: 1060 })
  })

  it('still previews the verifikat when the allowance cannot be read, and logs it', async () => {
    queueEmployeeClaim()
    enqueue({ error: { message: 'connection lost' } })

    const preview = previewOf(await createExpenseClaim(ctx, GYM, { dryRun: true }))

    expect(preview.verifikat).toMatchObject({ total_debit: 1060, total_credit: 1060 })
    expect(preview).not.toHaveProperty('friskvard_allowance')
    expect(log.error).toHaveBeenCalled()
  })

  it("says nothing for another account or for the owner's own receipt", async () => {
    queueEmployeeClaim()
    const otherAccount = previewOf(await createExpenseClaim(ctx, { ...GYM, expense_account: '7690' }, { dryRun: true }))
    expect(otherAccount).not.toHaveProperty('friskvard_allowance')
    expect(noteOf(otherAccount)).toBeUndefined()

    reset()
    enqueue({ data: { entity_type: 'aktiebolag' } })
    const { employee_id: _employee, ...ownersClaim } = GYM
    const owner = previewOf(await createExpenseClaim(ctx, { ...ownersClaim, claimant_name: 'Anna' }, { dryRun: true }))
    expect(owner).not.toHaveProperty('friskvard_allowance')
  })

  const POSTED = {
    id: 'claim-2',
    employee_id: 'emp-1',
    claimant_name: 'Anna Svensson',
    expense_account: '7699',
    expense_date: '2026-06-15',
    amount_sek: 1060,
  }

  it('carries the warning on the posted claim, which the register already holds', async () => {
    registerMock.mockResolvedValue({ ok: true, claim: POSTED, lines: [] })
    enqueue(CONFIG)
    enqueue({ data: [{ id: 'claim-1', amount_sek: 4000 }, { id: 'claim-2', amount_sek: 1060 }] })

    const outcome = await createExpenseClaim(ctx, GYM)

    expect(outcome).toMatchObject({ ok: true, created: true, warnings: [{ code: 'FRISKVARD_LIMIT_EXCEEDED' }] })
    const [warning] = (outcome as { warnings: Array<{ message_sv: string }> }).warnings
    expect(warning.message_sv.replace(/\s/g, ' ')).toContain('för 5 060 kr')
  })

  it('answers the posted claim when the allowance cannot be read, and logs it', async () => {
    registerMock.mockResolvedValue({ ok: true, claim: POSTED, lines: [] })
    enqueue({ error: { message: 'connection lost' } })

    const outcome = await createExpenseClaim(ctx, GYM)

    expect(outcome).toEqual({ ok: true, data: POSTED, created: true })
    expect(log.error).toHaveBeenCalled()
  })
})

describe('recordExpensePayout dry run', () => {
  const claim = (id: string, entryStatus: string) => ({
    id,
    status: 'registered',
    employee_id: null,
    claimant_name: 'Joakim',
    liability_account: '2893',
    amount_sek: 100,
    entry: { status: entryStatus },
  })
  const ON_PAYSLIP = [{ id: 'line-1', source_expense_claim_id: 'stands', salary_run_employee: null }]
  const preview = async (rows: unknown[], payslipLines: unknown[] = ON_PAYSLIP, paidByOwn: unknown[] = []) => {
    const { supabase: db, enqueue: queue } = createQueuedMockSupabase()
    queue({ data: rows })
    queue({ data: payslipLines })
    queue({ data: [] }) // in no bank payment
    queue({ data: paidByOwn })
    const payoutCtx = { ...ctx, supabase: db as unknown as SupabaseClient, log: createLogger('test') } as OperationContext
    return recordExpensePayout(payoutCtx, { claim_ids: ['stands', 'reversed'], payout_date: '2026-11-30', cash_account: '1930' }, { dryRun: true })
  }

  it('refuses a claim whose own verifikat is reversed, and names it', async () => {
    expect(await preview([claim('stands', 'posted'), claim('reversed', 'reversed')])).toEqual({
      ok: false,
      code: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND',
      details: { claim_id: 'reversed' },
    })
    // With both verifikat standing it goes on to the next check.
    expect(await preview([claim('stands', 'posted'), claim('reversed', 'posted')])).toMatchObject({ code: 'EXPENSE_PAYOUT_ON_PAYSLIP' })
  })

  it('refuses a claim its own verifikat says the company paid, and names both', async () => {
    const both = [claim('stands', 'posted'), claim('reversed', 'posted')]
    const ownPays = [{ expense_claim_id: 'stands', journal_entry_id: 'je-1' }]
    expect(await preview(both, [], ownPays)).toMatchObject({
      ok: false,
      code: 'EXPENSE_PAYOUT_ALREADY_PAID',
      details: { claim_id: 'stands', journal_entry_id: 'je-1' },
      messageSv: expect.stringContaining('Markera utlägget som betalt'),
    })
    // A payslip has it: that is what the person has to undo first.
    expect(await preview(both, ON_PAYSLIP, ownPays)).toMatchObject({ code: 'EXPENSE_PAYOUT_ON_PAYSLIP' })
  })
})

describe('matchExpensePayout: a failed read of the bank row', () => {
  beforeEach(() => reset())

  it('answers BANK_ROW_READ_FAILED, not "not found", and books nothing', async () => {
    const { supabase: db, enqueue: queue, findCalls } = createQueuedMockSupabase()
    queue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const payoutCtx = { ...ctx, supabase: db as unknown as SupabaseClient, log: createLogger('test') } as OperationContext
    const outcome = await matchExpensePayout(payoutCtx, { transaction_id: 'tx-1', claim_ids: ['claim-1'] })
    expect(outcome).toEqual({ ok: false, code: 'BANK_ROW_READ_FAILED' })
    expect(db.rpc).not.toHaveBeenCalled()
    expect(findCalls('transactions', 'update')).toEqual([])
  })

  it('still answers a row that is not there as not found', async () => {
    const { supabase: db, enqueue: queue } = createQueuedMockSupabase()
    queue({ data: null, error: null })
    const payoutCtx = { ...ctx, supabase: db as unknown as SupabaseClient, log: createLogger('test') } as OperationContext
    expect(await matchExpensePayout(payoutCtx, { transaction_id: 'tx-1', claim_ids: ['claim-1'] })).toEqual({
      ok: false,
      code: 'TX_CATEGORIZE_TX_NOT_FOUND',
    })
  })
})
