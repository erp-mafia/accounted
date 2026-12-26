import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeInvoice } from '@/tests/helpers'
import { createReskontraClient, type ReskontraTables } from '@/tests/reskontra-rpc-port'
import { openVatByAccount, receivableBasis, vatSharesOfPart } from '@/lib/customer-loss/amounts'
import { calculateVatDeclaration } from '@/lib/reports/vat-declaration'
import { closingBalanceOf } from '@/lib/reports/trial-balance'
import { generateARReconciliation } from '@/lib/reports/ar-reconciliation'
import { creditInvoice, creditNoteRefusal, issueCreditNoteDraft } from '../credit-invoice'
import { creditIssueFailureCode, issueCreditNote } from '../issue-credit-note'
import { creditCannotReverseVat, headerCannotReverseVat } from '../vat-split-on-header'
import { buildInvoicePreviewDraft } from '../preview-draft'
import { validateVoucherForInvoiceLink } from '../voucher-matching'

vi.mock('@/lib/reports/trial-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/trial-balance')>()),
  closingBalanceOf: vi.fn(),
}))

/**
 * An invoice registered from its verifikat with momsfri rent next to
 * electricity at 25 %: it has header totals and no lines, so everything that
 * needs the split must read the verifikat or refuse.
 */
const line = (account_number: string, debit_amount: number, credit_amount: number) => ({
  account_number, debit_amount, credit_amount, currency: 'SEK',
})
const SALE = [line('1510', 11250, 0), line('3011', 0, 10000), line('3013', 0, 1000), line('2611', 0, 250)]
const CREDIT = SALE.map((l) => line(l.account_number, l.credit_amount, l.debit_amount))

const invoice = {
  ...makeInvoice({
    id: 'inv-1', status: 'sent', currency: 'SEK', subtotal: 11000, vat_amount: 250, vat_rate: 25,
    total: 11250, paid_amount: 0, remaining_amount: 11250, journal_entry_id: 'je-sale',
  }),
  items: [],
}

/** The kontoplan rows of the two revenue accounts, with the momskod a company gives them. */
const CHART = [
  { account_number: '3011', account_name: 'Hyra', account_class: 3, default_vat_rate: 0, default_vat_treatment: 'exempt' },
  { account_number: '3013', account_name: 'El', account_class: 3, default_vat_rate: 0.25, default_vat_treatment: null },
]

function vatClient(ledger: typeof SALE) {
  const table = (name: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'neq', 'in', 'gte', 'lte', 'lt', 'or', 'not', 'order', 'range', 'limit']) b[m] = () => b
    b.maybeSingle = b.single = async () => ({ data: null, error: null })
    b.then = (resolve: (v: unknown) => void) => resolve({ data: name === 'chart_of_accounts' ? CHART : [], error: null })
    return b
  }
  const totals = [...new Set(ledger.map((l) => l.account_number))].map((account_number) => {
    const rows = ledger.filter((l) => l.account_number === account_number)
    return {
      account_number,
      debit: rows.reduce((s, l) => s + l.debit_amount, 0),
      credit: rows.reduce((s, l) => s + l.credit_amount, 0),
    }
  })
  return {
    from: table,
    rpc: async () => ({ data: { totals, settlement_shaped_entries: [], source_type_counts: {} }, error: null }),
  } as never
}
const declare = (ledger: typeof SALE) => calculateVatDeclaration(vatClient(ledger), 'company-1', 'monthly', 2026, 6)

let books: ReskontraTables = {}
const reskontra = createReskontraClient(() => books)

beforeEach(() => vi.clearAllMocks())

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

describe('headerCannotReverseVat', () => {
  it.each([
    ['the mixed invoice', {}, true],
    ['its credit note, below zero', { subtotal: -11000, vat_amount: -250 }, true],
    ['it without its verifikat link', { journal_entry_id: null }, true],
    ['one rate of the whole sale', { subtotal: 1000 }, false],
    ['one rate, known only by its treatment', { subtotal: 1000, vat_rate: null, vat_treatment: 'standard_25' }, false],
    ['no VAT', { vat_amount: 0, vat_rate: 0 }, false],
    ['lines to reverse from', { items: [{}] }, false],
    ['lines that were not read', { items: undefined }, false],
  ])('%s', (_label, overrides, expected) => {
    expect(headerCannotReverseVat({ ...invoice, ...overrides })).toBe(expected)
  })
})

describe('creditCannotReverseVat', () => {
  const issued = { status: 'sent', creation_complete: true, total: -11250 }
  it.each([
    ['a credit that posts a verifikat', [], true, true],
    ['a credit that posts none', [], false, false],
    ['a draft credit note, not issued yet', [{ ...issued, status: 'draft' }], true, true],
    ['a cancelled credit note', [{ ...issued, status: 'cancelled' }], true, true],
    ['an issued credit note to finish', [issued], true, false],
  ])('%s', (_label, credit_notes, journalEntryRequired, expected) => {
    expect(creditCannotReverseVat({ ...invoice, credit_notes }, { journalEntryRequired })).toBe(expected)
  })
})

describe('crediting', () => {
  const draft = { ...invoice, id: 'cn-1', status: 'draft', journal_entry_id: null, credited_invoice_id: 'inv-1', subtotal: -11000, vat_amount: -250, total: -11250 }
  const issue = (supabase: unknown, deferInvoiceBooking = false) => issueCreditNote({
    supabase, companyId: 'company-1', userId: 'user-1', creditNote: draft,
    originalInvoice: { id: 'inv-1', invoice_number: '1', status: 'sent', journal_entry_id: deferInvoiceBooking ? null : 'je-sale', paid_amount: 0, total: 11250 },
    entityType: 'aktiebolag', accountingMethod: 'accrual', deferInvoiceBooking, log,
  } as never)

  it.each([['booked', false], ['deferred and unbooked', true]])('issues no draft made before the refusal existed, original %s', async (_label, defer) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null }) // no credit verifikat yet
    const result = await issue(supabase, defer)
    expect(result).toMatchObject({ complete: false, journalEntryId: null, repairRequired: false })
    expect(creditIssueFailureCode(result, { draftRestored: true }).code).toBe('INVOICE_CREDIT_VAT_SPLIT_UNKNOWN')
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('still finishes a credit whose verifikat already stands', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'je-credit' } })
    enqueue({ data: null, error: { message: 'link failed' } })
    const result = await issue(supabase)
    expect(result).toMatchObject({ journalEntryId: 'je-credit', repairRequired: true })
    expect(result.failures.map((f) => f.code)).not.toContain('INVOICE_CREDIT_VAT_SPLIT_UNKNOWN')
  })

  it('finishes, asked again, a credit whose issue stopped after its verifikat', async () => {
    const credit = { ...draft, status: 'sent', journal_entry_id: 'je-credit', creation_complete: true }
    expect(creditNoteRefusal({ ...invoice, credit_notes: [credit] } as never)).toBeNull()
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { ...invoice, credit_notes: [credit] } })
    enqueue({ data: { accounting_method: 'accrual' } })
    const result = await creditInvoice({ supabase, companyId: 'company-1', userId: 'user-1', log } as never, 'inv-1', {})
    expect(result).not.toMatchObject({ code: 'INVOICE_CREDIT_VAT_SPLIT_UNKNOWN' })
    expect(supabase.from.mock.calls.length).toBeGreaterThan(2)
  })

  it('refuses an older draft before it is flipped to sent, which would queue it for inkasso', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'inv-1', status: 'sent', journal_entry_id: 'je-sale', total: 11250 } })
    const result = await issueCreditNoteDraft({
      supabase, companyId: 'company-1', userId: 'user-1', creditNote: draft,
      settings: { accounting_method: 'accrual', entity_type: 'aktiebolag' }, log, recordDelivery: true,
    } as never)
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_VAT_SPLIT_UNKNOWN' })
    expect(findCall('invoices', 'update')).toBeUndefined()
  })

  it('stays refused after undoing the SIE import cleared the verifikat link', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { ...invoice, journal_entry_id: null } })
    enqueue({ data: { accounting_method: 'accrual' } })
    const result = await creditInvoice({ supabase, companyId: 'company-1', userId: 'user-1', log } as never, 'inv-1', {})
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_VAT_SPLIT_UNKNOWN' })
    expect(supabase.from).toHaveBeenCalledTimes(2)
  })

  it.each([['in full', undefined, false], ['as a dry run', undefined, true], ['in part', [{ invoice_item_id: 'x', quantity: 1 }], false]])(
    'refuses %s after one read, writing nothing', async (_label, lines, dryRun) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: invoice })
      const result = await creditInvoice(
        { supabase, companyId: 'company-1', userId: 'user-1', log } as never, 'inv-1', { lines: lines as never }, { dryRun },
      )
      expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREDIT_VAT_SPLIT_UNKNOWN' })
      expect(supabase.from).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    ['of a linked original', 'accrual', 'je-sale', true],
    ['after undoing the SIE import cleared the link', 'accrual', null, true],
    ['under kontantmetoden once booked', 'cash', 'je-sale', true],
    ['but not of an unbooked, unpaid kontantmetod original', 'cash', null, false],
  ])('refuses the credit note preview %s', async (_label, accounting_method, journal_entry_id, refused) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { company_id: 'company-1', accounting_method } })
    enqueue({ data: { ...invoice, journal_entry_id } })
    const result = await buildInvoicePreviewDraft({
      supabase, companyId: 'company-1', userId: 'user-1', input: { credited_invoice_id: 'inv-1' },
    } as never)
    expect(!result.ok && result.code === 'INVOICE_CREDIT_VAT_SPLIT_UNKNOWN').toBe(refused)
  })

  it('is closed by linking the hand-booked reversal, for the whole amount', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { settlement_side: 'ar_credit', account_prefix: '151', entry_side: 'credit' } })
    enqueue({ data: { id: 'je-credit', voucher_series: 'A', voucher_number: 7, entry_date: '2026-06-20', description: '', status: 'posted', source_type: 'manual', fiscal_period_id: 'fp-1', company_id: 'company-1' } })
    enqueue({ data: CREDIT })
    enqueue({ data: [] })
    enqueue({ data: [] })
    const result = await validateVoucherForInvoiceLink(supabase as never, 'company-1', invoice as never, 'je-credit')
    expect(result).toMatchObject({ ok: true })
  })
})

describe('reports', () => {
  it('declares the electricity in ruta 05 and the rent in ruta 42, and nothing once reversed', async () => {
    const sold = await declare(SALE)
    expect(sold.rutor).toMatchObject({ ruta05: 1000, ruta10: 250, ruta42: 10000 })
    const reversed = await declare([...SALE, ...CREDIT])
    expect(reversed.rutor).toMatchObject({ ruta05: 0, ruta10: 0, ruta42: 0 })
  })

  it('reconciles the kundreskontra with 1510', async () => {
    books = { invoices: [{ ...invoice, due_date: '2026-06-30', invoice_date: '2026-06-01', document_type: 'invoice' }] as never }
    vi.mocked(closingBalanceOf).mockResolvedValue(11250)
    const r = await generateARReconciliation(reskontra.supabase as never, 'company-1', 'fp-1')
    expect(r).toMatchObject({ difference: 0 })
  })

  it('writes off the verifikat\'s own VAT, not 25 % of the invoice', () => {
    const shares = vatSharesOfPart(openVatByAccount(SALE, []), receivableBasis(SALE, []), 11250)
    expect(shares).toEqual([{ account: '2611', rate: 25, vat: 250, base: 1000 }])
  })
})
