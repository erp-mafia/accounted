import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  firstVoucherSeries,
  isReceiptUnderlag,
  isReceiptVoucherUnderlag,
  readReceiptVoucherSeries,
  receiptSeriesSetting,
  resolveReceiptVoucherSeries,
  underlagKind,
} from '../receipt-voucher-series'
import { resolveDefaultSeriesForSource } from '../voucher-series-resolver'

const { supabase, enqueue, reset, findCalls, calls } = createQueuedMockSupabase()

const receiptItem = { id: 'item-r', document_id: 'doc-r', kind_hint: null, extracted_data: { documentKind: 'receipt' } }
const invoiceItem = { id: 'item-i', document_id: 'doc-i', kind_hint: null, extracted_data: { documentKind: 'supplier_invoice' } }

describe('firstVoucherSeries: steps 1 to 3', () => {
  it('an explicit pick wins and reads nothing else', async () => {
    const bankAccount = vi.fn(async () => 'M')
    const receipt = vi.fn(async () => 'K')
    expect(await firstVoucherSeries({ explicit: 'B', bankAccount, receipt })).toEqual({ series: 'B', basis: 'explicit' })
    expect(bankAccount).not.toHaveBeenCalled()
    expect(receipt).not.toHaveBeenCalled()
  })

  it("the bank account's own series comes before the receipts series, which is then not read", async () => {
    const receipt = vi.fn(async () => 'K')
    expect(await firstVoucherSeries({ bankAccount: async () => 'M', receipt })).toEqual({ series: 'M', basis: 'bank_account' })
    expect(receipt).not.toHaveBeenCalled()
  })

  it('the receipts series applies when there is no pick and no bank account series', async () => {
    expect(await firstVoucherSeries({ explicit: '', bankAccount: async () => undefined, receipt: async () => 'K' })).toEqual({
      series: 'K',
      basis: 'receipt',
    })
  })

  it('undefined when nothing applies: the engine takes the per-type map, then A', async () => {
    expect(await firstVoucherSeries({ bankAccount: async () => null, receipt: async () => undefined })).toBeUndefined()
    expect(await firstVoucherSeries({})).toBeUndefined()
  })

  it('a source that answers no letter is skipped', async () => {
    expect(await firstVoucherSeries({ bankAccount: async () => 'm', receipt: async () => 'KK' })).toBeUndefined()
  })

  it('all five steps in order, and a blank receipts series leaves the type deciding', async () => {
    const settings = { default_voucher_series_per_source_type: { bank_transaction: 'E', manual: 'A' } }
    const resolve = async (sources: Parameters<typeof firstVoucherSeries>[0], sourceType: 'bank_transaction' | 'manual' | 'expense_claim') =>
      (await firstVoucherSeries(sources))?.series ?? resolveDefaultSeriesForSource(settings, sourceType)

    expect(await resolve({ explicit: 'B', bankAccount: async () => 'M', receipt: async () => 'K' }, 'bank_transaction')).toBe('B')
    expect(await resolve({ bankAccount: async () => 'M', receipt: async () => 'K' }, 'bank_transaction')).toBe('M')
    expect(await resolve({ bankAccount: async () => undefined, receipt: async () => 'K' }, 'bank_transaction')).toBe('K')
    expect(await resolve({ bankAccount: async () => undefined, receipt: async () => undefined }, 'bank_transaction')).toBe('E')
    expect(await resolve({ receipt: async () => undefined }, 'expense_claim')).toBe('A')
  })
})

describe('the pure underlag rules', () => {
  it('receiptSeriesSetting reads one letter, anything else is blank', () => {
    expect(receiptSeriesSetting({ receipt_voucher_series: 'K' })).toBe('K')
    expect(receiptSeriesSetting({ receipt_voucher_series: null })).toBeUndefined()
    expect(receiptSeriesSetting({ receipt_voucher_series: 'k' })).toBeUndefined()
    expect(receiptSeriesSetting({})).toBeUndefined()
    expect(receiptSeriesSetting(null)).toBeUndefined()
  })

  it("underlagKind: the inbox item's kind first, then the document's own type", () => {
    expect(underlagKind({ kind_hint: 'receipt', extracted_data: null }, 'supplier_invoice')).toBe('receipt')
    expect(underlagKind({ kind_hint: null, extracted_data: { documentKind: 'supplier_invoice' } }, 'receipt')).toBe('supplier_invoice')
    expect(underlagKind({ kind_hint: null, extracted_data: null }, 'receipt')).toBe('receipt')
    expect(underlagKind(null, 'receipt')).toBe('receipt')
    expect(underlagKind(null, null)).toBeNull()
    expect(underlagKind(null, '')).toBeNull()
  })

  it('isReceiptUnderlag: underlag, and every piece of it a receipt', () => {
    expect(isReceiptUnderlag([])).toBe(false)
    expect(isReceiptUnderlag(['receipt'])).toBe(true)
    expect(isReceiptUnderlag(['receipt', 'receipt'])).toBe(true)
    expect(isReceiptUnderlag(['receipt', 'supplier_invoice'])).toBe(false)
    // An unread document is no receipt.
    expect(isReceiptUnderlag(['receipt', null])).toBe(false)
    expect(isReceiptUnderlag(['customer_invoice'])).toBe(false)
  })
})

describe('readReceiptVoucherSeries', () => {
  beforeEach(() => reset())

  it("reads the company's setting", async () => {
    enqueue({ data: { receipt_voucher_series: 'K' } })
    expect(await readReceiptVoucherSeries(supabase as never, 'company-1')).toBe('K')
    expect(findCalls('company_settings', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('fails open on a read error (the column not migrated yet included)', async () => {
    enqueue({ error: { code: '42703', message: 'column company_settings.receipt_voucher_series does not exist' } })
    expect(await readReceiptVoucherSeries(supabase as never, 'company-1')).toBeUndefined()
  })
})

describe('isReceiptVoucherUnderlag', () => {
  beforeEach(() => reset())

  it('an inbox item read as a receipt, with its document typed the same', async () => {
    enqueue({ data: [receiptItem] }) // the named items
    enqueue({ data: [{ id: 'doc-r', doc_type: 'receipt' }] }) // their documents
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { inboxItemIds: ['item-r'] })).toBe(true)
    expect(findCalls('invoice_inbox_items', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(findCalls('document_attachments', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it('a supplier invoice is never a receipt', async () => {
    enqueue({ data: [invoiceItem] })
    enqueue({ data: [{ id: 'doc-i', doc_type: 'receipt' }] })
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { inboxItemIds: ['item-i'] })).toBe(false)
  })

  it("a bank row: its pinned document and its open matched items, all receipts", async () => {
    enqueue({ data: { document_id: 'doc-pin' } }) // transactions
    enqueue({ data: [receiptItem] }) // matched open items
    enqueue({ data: [{ id: 'doc-pin', doc_type: 'receipt' }, { id: 'doc-r', doc_type: 'receipt' }] })
    enqueue({ data: [] }) // no inbox item carries the pinned document
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { transactionId: 'tx-1' })).toBe(true)
    expect(findCalls('invoice_inbox_items', 'eq')).toContainEqual(['matched_transaction_id', 'tx-1'])
    expect(findCalls('invoice_inbox_items', 'is')).toEqual(
      expect.arrayContaining([['created_journal_entry_id', null], ['created_supplier_invoice_id', null]]),
    )
  })

  it('a bank row with nothing attached is no receipt', async () => {
    enqueue({ data: { document_id: null } })
    enqueue({ data: [] })
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { transactionId: 'tx-1' })).toBe(false)
  })

  it('a form upload not read yet is no receipt', async () => {
    enqueue({ data: [{ id: 'doc-new', doc_type: null }] })
    enqueue({ data: [] })
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { documentIds: ['doc-new'] })).toBe(false)
  })

  it("a named document that came through the inbox takes its item's kind", async () => {
    enqueue({ data: [{ id: 'doc-r', doc_type: null }] })
    enqueue({ data: [receiptItem] })
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { documentIds: ['doc-r'] })).toBe(true)
  })

  it('a receipt beside a supplier invoice follows its type', async () => {
    enqueue({ data: [{ id: 'doc-a', doc_type: 'receipt' }, { id: 'doc-b', doc_type: 'supplier_invoice' }] })
    enqueue({ data: [] })
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { documentIds: ['doc-a', 'doc-b'] })).toBe(false)
  })

  it('reads nothing for a voucher with no underlag', async () => {
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { documentIds: [null, undefined], inboxItemIds: [] })).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('fails open on a read error', async () => {
    enqueue({ error: { message: 'boom' } })
    expect(await isReceiptVoucherUnderlag(supabase as never, 'company-1', { inboxItemIds: ['item-r'] })).toBe(false)
  })
})

describe('resolveReceiptVoucherSeries', () => {
  beforeEach(() => reset())

  it('no underlag: undefined, and nothing is read', async () => {
    expect(await resolveReceiptVoucherSeries(supabase as never, 'company-1', { documentIds: [undefined], inboxItemIds: [null] })).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  it('blank: undefined, and no underlag is read', async () => {
    enqueue({ data: { receipt_voucher_series: null } })
    expect(await resolveReceiptVoucherSeries(supabase as never, 'company-1', { inboxItemIds: ['item-r'] })).toBeUndefined()
    expect(findCalls('invoice_inbox_items', 'select')).toHaveLength(0)
  })

  it('set, and the underlag is a receipt: the receipts series', async () => {
    enqueue({ data: { receipt_voucher_series: 'K' } })
    enqueue({ data: [receiptItem] })
    enqueue({ data: [{ id: 'doc-r', doc_type: 'receipt' }] })
    expect(await resolveReceiptVoucherSeries(supabase as never, 'company-1', { inboxItemIds: ['item-r'] })).toBe('K')
  })

  it('set, and the underlag is no receipt: undefined', async () => {
    enqueue({ data: { receipt_voucher_series: 'K' } })
    enqueue({ data: [invoiceItem] })
    enqueue({ data: [{ id: 'doc-i', doc_type: 'supplier_invoice' }] })
    expect(await resolveReceiptVoucherSeries(supabase as never, 'company-1', { inboxItemIds: ['item-i'] })).toBeUndefined()
  })
})
