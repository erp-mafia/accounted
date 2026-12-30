/**
 * A storno of an expense claim's verifikat: refused before the storno while
 * the claim stands. The refusal names what works for the claim, as Ta bort
 * (deleteExpenseClaim) answers it: Ta bort for a registered claim on no
 * payslip or on a draft run's, Rätta for a claim paid out or on the payslip
 * of a run past draft (Ta bort refuses both). Ta bort's own storno passes the
 * expenseClaimRemoval option, tested with the hook list. A verifikat no claim
 * points at passes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { PaidExpenseClaimStornoError, RegisteredExpenseClaimStornoError } from '@/lib/bookkeeping/errors'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { assertExpenseClaimVerifikatReversible, assertRemovedClaimIsUnpaid, reopenSupplierInvoicesPaidByClaimVerifikat } from '../claim-verifikat-reversal'

const COMPANY = 'company-1'

function claim(overrides: Record<string, unknown> = {}) {
  return { id: 'claim-1', company_id: COMPANY, journal_entry_id: 'je-claim', status: 'registered', ...overrides }
}

function payslipLine(runStatus: string) {
  return {
    id: 'line-1',
    company_id: COMPANY,
    source_expense_claim_id: 'claim-1',
    salary_run_employee: {
      salary_run: { id: 'run-1', status: runStatus, period_year: 2026, period_month: 11, payment_date: '2026-11-25' },
    },
  }
}

beforeEach(() => vi.clearAllMocks())

describe("assertRemovedClaimIsUnpaid, for Ta bort's own storno", () => {
  it('stops the storno of a claim paid out since Ta bort read it, and lets an unpaid one through', async () => {
    const paid = createRowsMockSupabase({ expense_claims: [claim({ status: 'paid' })] })
    await expect(assertRemovedClaimIsUnpaid(paid.supabase as never, COMPANY, 'je-claim')).rejects.toBeInstanceOf(PaidExpenseClaimStornoError)
    const unpaid = createRowsMockSupabase({ expense_claims: [claim()] })
    await expect(assertRemovedClaimIsUnpaid(unpaid.supabase as never, COMPANY, 'je-claim')).resolves.toBeUndefined()
  })
})

describe('assertExpenseClaimVerifikatReversible', () => {
  it('refuses the verifikat of a registered claim on no payslip, naming Ta bort', async () => {
    const { supabase } = createRowsMockSupabase({ expense_claims: [claim()], salary_line_items: [] })
    const refusal = assertExpenseClaimVerifikatReversible(supabase as never, COMPANY, 'je-claim')
    await expect(refusal).rejects.toBeInstanceOf(RegisteredExpenseClaimStornoError)
    await expect(refusal).rejects.toMatchObject({ code: 'EXPENSE_CLAIM_STORNO_REGISTERED', expenseClaimId: 'claim-1' })
  })

  it('refuses the verifikat of a registered claim on a draft run\'s payslip, naming Ta bort (it takes the line off)', async () => {
    const { supabase } = createRowsMockSupabase({ expense_claims: [claim()], salary_line_items: [payslipLine('draft')] })
    await expect(assertExpenseClaimVerifikatReversible(supabase as never, COMPANY, 'je-claim')).rejects.toBeInstanceOf(
      RegisteredExpenseClaimStornoError,
    )
  })

  it.each(['review', 'approved', 'paid', 'booked'])(
    'refuses the verifikat of a claim on the payslip of a %s run, naming Rätta (Ta bort refuses it)',
    async (runStatus) => {
      const { supabase } = createRowsMockSupabase({ expense_claims: [claim()], salary_line_items: [payslipLine(runStatus)] })
      const refusal = assertExpenseClaimVerifikatReversible(supabase as never, COMPANY, 'je-claim')
      await expect(refusal).rejects.toBeInstanceOf(PaidExpenseClaimStornoError)
      await expect(refusal).rejects.toMatchObject({ code: 'EXPENSE_CLAIM_STORNO_PAID', expenseClaimId: 'claim-1' })
    },
  )

  it('refuses the verifikat of a paid claim, naming Rätta, without reading payslips', async () => {
    const { supabase, tables } = createRowsMockSupabase({ expense_claims: [claim({ status: 'paid' })], salary_line_items: [] })
    await expect(assertExpenseClaimVerifikatReversible(supabase as never, COMPANY, 'je-claim')).rejects.toBeInstanceOf(
      PaidExpenseClaimStornoError,
    )
    expect(tables()).toEqual(['expense_claims'])
  })

  it('lets a verifikat no claim points at through (a removed claim, a claim pointing at its correction)', async () => {
    const { supabase, tables } = createRowsMockSupabase({
      expense_claims: [claim({ journal_entry_id: 'je-correction' })],
      salary_line_items: [],
    })
    await expect(assertExpenseClaimVerifikatReversible(supabase as never, COMPANY, 'je-claim')).resolves.toBeUndefined()
    expect(tables()).toEqual(['expense_claims'])
  })

  it('reads company-scoped, by the claim pointer, and the payslip line through the one reader', async () => {
    const { supabase, findCalls } = createRowsMockSupabase({ expense_claims: [claim()], salary_line_items: [] })
    await assertExpenseClaimVerifikatReversible(supabase as never, COMPANY, 'je-claim').catch(() => undefined)
    expect(findCalls('expense_claims', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['journal_entry_id', 'je-claim'],
    ])
    expect(findCalls('salary_line_items', 'eq')).toEqual([['company_id', COMPANY]])
    expect(findCalls('salary_line_items', 'in')).toEqual([['source_expense_claim_id', ['claim-1']]])
  })

  it('throws on a failed read: unknown is never reversible', async () => {
    const failedClaims = createTableMockSupabase({ expense_claims: { data: null, error: { message: 'boom' } } })
    await expect(
      assertExpenseClaimVerifikatReversible(failedClaims.supabase as never, COMPANY, 'je-claim'),
    ).rejects.toThrow(/lookup by voucher failed/)

    const failedLines = createTableMockSupabase({
      expense_claims: { data: [claim()] },
      salary_line_items: { data: null, error: { message: 'boom' } },
    })
    await expect(
      assertExpenseClaimVerifikatReversible(failedLines.supabase as never, COMPANY, 'je-claim'),
    ).rejects.toThrow(/payslip lines/)
  })

  it('names Ta bort for a registered claim and Rätta for a paid one, in Swedish and in English', () => {
    const registered = new RegisteredExpenseClaimStornoError('claim-1')
    expect(getErrorMessage(registered)).toMatch(/Ta bort utlägget i stället/)
    expect(getErrorMessage(registered, { locale: 'en' })).toMatch(/Delete the claim instead/)

    const paid = new PaidExpenseClaimStornoError('claim-1')
    expect(getErrorMessage(paid)).toMatch(/rätta verifikationen \(Rätta\)/)
    expect(getErrorMessage(paid)).not.toMatch(/Ta bort/)
    expect(getErrorMessage(paid, { locale: 'en' })).toMatch(/correct the voucher/)
  })
})

/**
 * A supplier invoice registered as paid with private funds is paid by its
 * utlägg's verifikat (supplier-invoices/create.ts). Ta bort on the claim
 * reverses that verifikat; the invoice must not stay paid by it. Built from a
 * production case: the invoice read "Betald" against a makulerad verifikat,
 * with its payment row still naming it. Runs the real payment revert
 * (lib/bookkeeping/payment-sync.ts) against the rows.
 */
describe('reopenSupplierInvoicesPaidByClaimVerifikat', () => {
  function privatelyPaidInvoice(overrides: Record<string, unknown> = {}) {
    return {
      id: 'si-1',
      company_id: COMPANY,
      status: 'paid',
      total: 1250.5,
      paid_amount: 1250.5,
      remaining_amount: 0,
      due_date: '2020-01-31',
      approved_at: null,
      paid_at: '2026-11-24T12:00:00.000Z',
      payment_journal_entry_id: 'je-claim',
      paid_with_private_funds: true,
      ...overrides,
    }
  }
  const paymentRow = {
    id: 'pay-1',
    company_id: COMPANY,
    supplier_invoice_id: 'si-1',
    journal_entry_id: 'je-claim',
    amount: 1250.5,
    transaction_id: null,
  }

  it('puts the invoice back to unpaid: no payment row, nothing paid, resting by its due date, not paid privately', async () => {
    const writes: { table: string; method: string; row: unknown }[] = []
    const { supabase, findCalls } = createRowsMockSupabase(
      { supplier_invoice_payments: [paymentRow], supplier_invoices: [privatelyPaidInvoice()], transactions: [] },
      writes,
    )

    await reopenSupplierInvoicesPaidByClaimVerifikat(supabase as never, COMPANY, 'je-claim')

    expect(writes).toEqual([
      {
        table: 'supplier_invoices',
        method: 'update',
        row: {
          status: 'overdue',
          paid_amount: 0,
          remaining_amount: 1250.5,
          paid_at: null,
          payment_journal_entry_id: null,
        },
      },
      { table: 'supplier_invoice_payments', method: 'delete', row: undefined },
      { table: 'supplier_invoices', method: 'update', row: { paid_with_private_funds: false } },
    ])
    expect(findCalls('supplier_invoice_payments', 'in')).toEqual([['id', ['pay-1']]])
    // The flag is dropped only on the invoice that now has nothing paid.
    expect(findCalls('supplier_invoices', 'eq')).toEqual(
      expect.arrayContaining([
        ['id', 'si-1'],
        ['paid_with_private_funds', true],
        ['paid_amount', 0],
      ]),
    )
  })

  it('rests an invoice that is not yet due as registered, or approved when it was attested', async () => {
    for (const [approvedAt, status] of [
      [null, 'registered'],
      ['2026-11-20T09:00:00.000Z', 'approved'],
    ] as const) {
      const writes: { table: string; method: string; row: unknown }[] = []
      const { supabase } = createRowsMockSupabase(
        {
          supplier_invoice_payments: [paymentRow],
          supplier_invoices: [privatelyPaidInvoice({ due_date: '2099-12-31', approved_at: approvedAt })],
          transactions: [],
        },
        writes,
      )
      await reopenSupplierInvoicesPaidByClaimVerifikat(supabase as never, COMPANY, 'je-claim')
      expect(writes[0]).toMatchObject({ table: 'supplier_invoices', method: 'update', row: { status } })
    }
  })

  it('finds the invoice by its payment pointer when no payment row names the verifikat', async () => {
    const writes: { table: string; method: string; row: unknown }[] = []
    const { supabase } = createRowsMockSupabase(
      { supplier_invoice_payments: [], supplier_invoices: [privatelyPaidInvoice()], transactions: [] },
      writes,
    )
    await reopenSupplierInvoicesPaidByClaimVerifikat(supabase as never, COMPANY, 'je-claim')
    expect(writes[0]).toMatchObject({
      table: 'supplier_invoices',
      method: 'update',
      row: { status: 'overdue', paid_amount: 0, remaining_amount: 1250.5, payment_journal_entry_id: null },
    })
  })

  it('keeps a credited invoice credited with nothing to pay, and drops only the payment that no longer stands', async () => {
    // Paid privately, then credited: 'credited' with nothing remaining while
    // its credit note stands. Reopened, it would read as owed in full beside
    // it; left paid by the reversed verifikat, Ångra kreditering would count
    // that payment row and put the invoice back to paid by it.
    const writes: { table: string; method: string; row: unknown }[] = []
    const { supabase, findCalls } = createRowsMockSupabase(
      {
        supplier_invoice_payments: [paymentRow],
        supplier_invoices: [privatelyPaidInvoice({ status: 'credited', remaining_amount: 0 })],
        transactions: [],
      },
      writes,
    )
    await reopenSupplierInvoicesPaidByClaimVerifikat(supabase as never, COMPANY, 'je-claim')
    expect(writes).toEqual([
      {
        table: 'supplier_invoices',
        method: 'update',
        row: { paid_amount: 0, paid_at: null, payment_journal_entry_id: null },
      },
      { table: 'supplier_invoice_payments', method: 'delete', row: undefined },
      { table: 'supplier_invoices', method: 'update', row: { paid_with_private_funds: false } },
    ])
    expect(findCalls('supplier_invoice_payments', 'in')).toEqual([['id', ['pay-1']]])
    expect(findCalls('supplier_invoices', 'eq')).toEqual(expect.arrayContaining([['status', 'credited']]))
  })

  it('changes nothing for an utlägg no supplier invoice was paid by', async () => {
    const writes: { table: string; method: string; row: unknown }[] = []
    const { supabase, tables } = createRowsMockSupabase(
      {
        supplier_invoice_payments: [{ ...paymentRow, journal_entry_id: 'je-other' }],
        supplier_invoices: [privatelyPaidInvoice({ payment_journal_entry_id: 'je-other' })],
        transactions: [],
      },
      writes,
    )
    await reopenSupplierInvoicesPaidByClaimVerifikat(supabase as never, COMPANY, 'je-claim')
    expect(writes).toEqual([])
    expect(tables().sort()).toEqual(['supplier_invoice_payments', 'supplier_invoices'])
  })

  it('reads company-scoped, by the verifikat', async () => {
    const { supabase, findCalls } = createRowsMockSupabase({ supplier_invoice_payments: [], supplier_invoices: [] })
    await reopenSupplierInvoicesPaidByClaimVerifikat(supabase as never, COMPANY, 'je-claim')
    expect(findCalls('supplier_invoice_payments', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['journal_entry_id', 'je-claim'],
    ])
    expect(findCalls('supplier_invoices', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['payment_journal_entry_id', 'je-claim'],
    ])
  })

  it('never throws: an unread link writes nothing, since the storno stands either way', async () => {
    const { supabase, calls } = createTableMockSupabase({
      supplier_invoice_payments: { data: null, error: { message: 'boom' } },
      supplier_invoices: { data: [privatelyPaidInvoice()] },
    })
    await expect(reopenSupplierInvoicesPaidByClaimVerifikat(supabase as never, COMPANY, 'je-claim')).resolves.toBeUndefined()
    expect(calls.filter((c) => ['update', 'delete', 'insert'].includes(c.method))).toEqual([])
  })
})
