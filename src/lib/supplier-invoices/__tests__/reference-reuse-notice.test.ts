/**
 * What a registration made without the editor is told about its payment
 * reference (../reference-reuse-notice.ts): the two cases the editor asks a
 * person about, in the editor's own sentence (the real messages, sv and en),
 * and nothing for a routine reuse. The lookup's rules are its own test
 * (duplicate-lookup.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { RegisteredSupplierInvoice, SupplierInvoiceDuplicateLookup } from '../duplicate-lookup'

const lookup = vi.hoisted(() => ({ lookupSupplierInvoiceDuplicates: vi.fn() }))
vi.mock('../duplicate-lookup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../duplicate-lookup')>()),
  lookupSupplierInvoiceDuplicates: lookup.lookupSupplierInvoiceDuplicates,
}))

import { formatCurrency } from '@/lib/utils'
import { referenceReuseNotice } from '../reference-reuse-notice'

const supabase = {} as SupabaseClient
const log = { warn: vi.fn() }

const EARLIER: RegisteredSupplierInvoice = {
  id: 'si-1',
  supplier_invoice_number: '1001',
  arrival_number: 40,
  invoice_date: '2026-10-01',
  total: 1250,
  currency: 'SEK',
  ore_rounding: null,
  status: 'paid',
  voucher: { journal_entry_id: 'je-1', label: 'A71' },
  payment: { state: 'paid', paid_at: '2026-10-28' },
}

const answer = (reference: SupplierInvoiceDuplicateLookup['reference']): SupplierInvoiceDuplicateLookup => ({ number: null, reference })

const INPUT = {
  supplierId: 'sup-1',
  number: '1002',
  reference: '7350 0123 4567',
  invoiceDate: '2026-11-01',
  total: 1250,
  currency: 'SEK',
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('referenceReuseNotice', () => {
  it('names the one other invoice with the reference, in the editor\'s words, and says it is paid', async () => {
    lookup.lookupSupplierInvoiceDuplicates.mockResolvedValue(answer({ invoice: EARLIER, count: 1, twin: null, needs_acknowledgement: true }))

    const notice = await referenceReuseNotice(supabase, 'c-1', INPUT, log)

    expect(lookup.lookupSupplierInvoiceDuplicates).toHaveBeenCalledWith(supabase, 'c-1', INPUT)
    expect(notice?.reused).toEqual({ invoice: EARLIER, count: 1, twin: false })
    expect(notice?.message_sv).toBe(
      `Referensen används redan på faktura 1001 (2026-10-01, ${formatCurrency(1250, 'SEK')}), verifikat A71. Den är betald 2026-10-28.`,
    )
    expect(notice?.message_en).toBe(
      `The reference is already on invoice 1001 (2026-10-01, ${formatCurrency(1250, 'SEK')}), verifikat A71. It was paid on 2026-10-28.`,
    )
  })

  it('names a twin, the same document again, by its ankomstnummer when it has no number, whatever the count', async () => {
    const twin: RegisteredSupplierInvoice = { ...EARLIER, id: 'si-2', supplier_invoice_number: null, arrival_number: 7, voucher: null, payment: { state: 'unpaid' } }
    lookup.lookupSupplierInvoiceDuplicates.mockResolvedValue(answer({ invoice: EARLIER, count: 4, twin, needs_acknowledgement: true }))

    const notice = await referenceReuseNotice(supabase, 'c-1', INPUT, log)

    expect(notice?.reused).toEqual({ invoice: twin, count: 4, twin: true })
    expect(notice?.message_sv).toBe('Samma referens, datum och belopp finns redan på fakturan med ankomstnummer 7. Den är inte betald.')
    expect(notice?.message_en).toBe('The same reference, date and amount are already on the invoice with arrival number 7. It is not paid.')
  })

  it('says nothing when the reference is how the supplier invoices, when no other invoice carries it, or when there is none', async () => {
    lookup.lookupSupplierInvoiceDuplicates.mockResolvedValue(answer({ invoice: EARLIER, count: 3, twin: null, needs_acknowledgement: false }))
    expect(await referenceReuseNotice(supabase, 'c-1', INPUT, log)).toBeNull()

    lookup.lookupSupplierInvoiceDuplicates.mockResolvedValue(answer(null))
    expect(await referenceReuseNotice(supabase, 'c-1', INPUT, log)).toBeNull()

    lookup.lookupSupplierInvoiceDuplicates.mockClear()
    expect(await referenceReuseNotice(supabase, 'c-1', { ...INPUT, reference: null }, log)).toBeNull()
    expect(lookup.lookupSupplierInvoiceDuplicates).not.toHaveBeenCalled()
  })

  it('asks with the amount to pay, öresavrundning applied, and nothing about a person\'s utlägg', async () => {
    lookup.lookupSupplierInvoiceDuplicates.mockResolvedValue(answer(null))

    await referenceReuseNotice(supabase, 'c-1', { ...INPUT, total: 1234.56, ore_rounding: true }, log)
    expect(lookup.lookupSupplierInvoiceDuplicates).toHaveBeenLastCalledWith(supabase, 'c-1', { ...INPUT, total: 1235 })
    await referenceReuseNotice(supabase, 'c-1', { ...INPUT, total: 1234.56 }, log)
    expect(lookup.lookupSupplierInvoiceDuplicates).toHaveBeenLastCalledWith(supabase, 'c-1', { ...INPUT, total: 1234.56 })

    lookup.lookupSupplierInvoiceDuplicates.mockClear()
    expect(await referenceReuseNotice(supabase, 'c-1', { ...INPUT, paidPrivately: true }, log)).toBeNull()
    expect(lookup.lookupSupplierInvoiceDuplicates).not.toHaveBeenCalled()
  })

  it('says nothing when the lookup fails, and logs it', async () => {
    lookup.lookupSupplierInvoiceDuplicates.mockRejectedValue(new Error('read failed'))

    expect(await referenceReuseNotice(supabase, 'c-1', INPUT, log)).toBeNull()
    expect(log.warn).toHaveBeenCalledTimes(1)
  })
})
