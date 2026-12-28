import { expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'

const fetchExchangeRate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate,
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn(async () => ({ locked: false })) }))

import { normalizeInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { bulkBookInvoices, bulkBookPriceAtDispatch } from '../book-service'
import type { OperationContext } from '@/lib/operations/types'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'

const tables = () =>
  createTableMockSupabase({
    invoices: {
      data: [
        {
          ...makeInvoice({ id: 'inv-1', status: 'draft', currency: 'EUR', invoice_date: '2026-12-21', subtotal: 1000, vat_amount: 250, total: 1250 }),
          customer: makeCustomer(),
          items: [{ id: 'item-1', line_type: 'product', description: 'Konsult', quantity: 1, unit: 'st', unit_price: 1000, line_total: 1000, vat_rate: 25, vat_amount: 250, sort_order: 0 }],
        },
      ],
    },
    company_settings: { data: makeCompanySettings({ accounting_method: 'accrual', invoice_payment_accounts: { EUR: normalizeInvoicePaymentAccount({ iban: 'SE4550000000058398257466', bic: 'ESSESESS' }) } }) },
    fiscal_periods: { data: [{ id: 'fp-1' }] },
  })

function contextOf(db: ReturnType<typeof tables>): OperationContext {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return { supabase: db.supabase as never, companyId: 'company-1', userId: 'user-1', log: log as never }
}

const itsRate = { currency: 'EUR', rate: 11.2465, date: '2026-12-21' }

it('a dry run shows a foreign draft without a rate at the one its booking reads', async () => {
  fetchExchangeRate.mockResolvedValue(itsRate)
  const db = tables()

  expect(await bulkBookInvoices(contextOf(db), ['inv-1'], { dryRun: true })).toMatchObject({
    ok: true,
    preview: {
      results: [{ id: 'inv-1', status: 'would_book', action: 'issue_and_book', journal_entry: { balanced: true, total_debit: 14058.13 } }],
    },
  })
  expect(db.payloads('invoices', 'update')).toEqual([])
})

it("a staged batch is held to a key's limit at the rate its draft has at approval, one that had none at staging too", async () => {
  fetchExchangeRate.mockResolvedValue(itsRate)
  const db = tables()
  const staged = { id: 'op-1', company_id: 'company-1', operation_type: 'bulk_book_invoices', status: 'pending', params: { invoice_ids: ['inv-1'] }, preview_data: { total_debit: 0 } }

  const result = await commitPendingOperation(db.supabase as never, 'user-1', 'company-1', staged as unknown as PendingOperation, {
    commitMethod: 'api_key',
    actor: { type: 'api_key', label: 'Agent', unattendedCommitLimit: 10000 },
  })

  expect(result).toMatchObject({
    code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED',
    operation_status: 'pending',
    unattended_limit: { attempted: 14058.13, limit: 10000 },
  })
  expect(db.tables()).not.toContain('pending_operations')
  expect(db.payloads('invoices', 'update')).toEqual([])
})

it('a staged batch is never priced below its staged price, and has none when it cannot be read again', async () => {
  fetchExchangeRate.mockResolvedValue(itsRate)
  const db = tables()
  const priceNow = (stagedTotal: number) => bulkBookPriceAtDispatch(contextOf(db), { invoice_ids: ['inv-1'] }, { total_debit: stagedTotal })

  expect(await priceNow(20000)).toBe(20000)
  db.setTable('invoices', { error: { message: 'timeout' } })
  expect(await priceNow(20000)).toBeNull()
})
