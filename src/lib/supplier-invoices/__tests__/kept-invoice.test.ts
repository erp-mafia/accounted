/**
 * An invoice left in the register by a failed registration: what a person
 * reads about it names only what the app then lets them do with it. The
 * sentence is read as the screen reads it, through the response and its own
 * message reader; what is open is asked of the two doors, Bokför and the
 * delete, on an invoice of that kind.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeSupplierInvoice } from '@/tests/helpers'

const service = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: () => service.client }))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn(async () => ({ locked: false, fiscal_period_id: 'fp-1' })) }))
vi.mock('@/lib/bookkeeping/booking-period', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/booking-period')>()),
  fiscalPeriodForPreview: vi.fn(async () => 'fp-1'),
  withOpenedFiscalYear: vi.fn(async (_supabase: unknown, _companyId: unknown, entry: unknown) => entry),
}))

import { getErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { createLogger } from '@/lib/logger'
import { bookSupplierInvoice } from '../book-service'
import { keptInvoiceAnswer, type KeptInvoice } from '../kept-invoice'
import { deleteSupplierInvoice } from '../manage'

const log = createLogger('kept-invoice-test')
const ROW = { id: 'line-1', description: 'Konsulttjänst', quantity: 1, unit: 'st', unit_price: 8000, line_total: 8000, account_number: '6550', vat_rate: 0.25, vat_amount: 2000 }

/** Whether Bokför and the delete take the invoice, asked of them (dry runs). */
async function openWays(columns: Record<string, unknown>) {
  const db = createTableMockSupabase({
    supplier_invoices: { data: { ...makeSupplierInvoice({ id: 'si-kept', status: 'registered', registration_journal_entry_id: null }), supplier: { id: 'supplier-1', name: 'Leverantören AB', supplier_type: 'swedish_business' }, items: [ROW], ...columns } },
    company_settings: { data: { accounting_method: 'accrual', vat_registered: true } },
  })
  service.client = db.supabase
  const ctx = { supabase: db.supabase as never, companyId: 'company-1', userId: 'user-1', log }
  const [booked, deleted] = [await bookSupplierInvoice(ctx, 'si-kept', { dryRun: true }), await deleteSupplierInvoice(ctx, 'si-kept', { dryRun: true })]
  return { book: booked.ok, delete: deleted.ok, refusals: [booked, deleted].flatMap((outcome) => (outcome.ok ? [] : [outcome.code])) }
}

async function read(kept: Omit<KeptInvoice, 'id'>) {
  const { ok, code, details, ...sentence } = keptInvoiceAnswer({ id: 'si-kept', ...kept })
  expect({ ok, code, details }).toEqual({ ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: 'si-kept' } })
  const response = errorResponseFromCode(code, log, { details, ...sentence })
  const [body, statusCode] = [await response.json(), response.status]
  return { sv: getErrorMessage(body, { locale: 'sv', statusCode }), en: getErrorMessage(body, { locale: 'en', statusCode }) }
}

const NAMES = {
  book: { sv: /väljer du Bokför/, en: /one: book it|and book it if/ },
  delete: { sv: /[Tt]a bort den/, en: /[Dd]elete it/ },
  support: { sv: /kontakta supporten/, en: /contact support/ },
}

beforeEach(() => {
  service.client = null
})

describe('keptInvoiceAnswer', () => {
  it.each([
    ['with its rows', {}, {}, []],
    ['without rows', { withoutRows: true }, { items: [] }, ['SI_BOOK_NO_ROWS']],
    ['self-billed, with its rows', { selfBilled: true }, { is_self_billed: true }, ['SI_DELETE_SELF_BILLED']],
    ['self-billed, without rows', { selfBilled: true, withoutRows: true }, { is_self_billed: true, items: [] }, ['SI_BOOK_NO_ROWS', 'SI_DELETE_SELF_BILLED']],
    ['paid by a person', { paidPrivately: true }, { status: 'paid' }, ['SI_BOOK_INVALID_STATUS', 'SI_DELETE_INVALID_STATUS']],
    ['paid by a person, without rows', { paidPrivately: true, withoutRows: true }, { status: 'paid', items: [] }, ['SI_BOOK_INVALID_STATUS', 'SI_DELETE_INVALID_STATUS']],
  ])('names an invoice %s and only the ways that are open to it', async (_which, kept, columns, refusals) => {
    const open = await openWays(columns)
    expect(open.refusals).toEqual(refusals)
    const says = await read(kept)
    for (const locale of ['sv', 'en'] as const) {
      expect(NAMES.book[locale].test(says[locale])).toBe(open.book)
      expect(NAMES.delete[locale].test(says[locale])).toBe(open.delete)
      expect(NAMES.support[locale].test(says[locale])).toBe(!open.delete)
    }
  })

  it('says to delete, never to book, an invoice whose item may be another invoice\'s, though Bokför would take it', async () => {
    expect(await openWays({})).toMatchObject({ book: true, delete: true })
    const says = await read({ withoutItem: true })
    expect(says.sv).toMatch(/Bokför inte fakturan som sparades, utan ta bort den/)
    expect(says.en).toMatch(/Do not book the invoice that was saved: delete it/)
    expect(says.sv).not.toMatch(NAMES.book.sv)
    expect(says.en).not.toMatch(NAMES.book.en)
  })

  it('says the number, so the right one of two invoices is deleted and support knows which it is', async () => {
    expect((await read({ withoutItem: true, number: 'F-1' })).sv).toMatch(/^Fakturan F-1 sparades/)
    expect((await read({ selfBilled: true, withoutRows: true, number: 'SF-007' })).en).toMatch(/^The self-billing invoice SF-007 was saved/)
  })
})
