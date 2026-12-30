/**
 * The one call every staging door stores its proposal with
 * (../staged-advisories.ts): the advisories in compliance_warning, what the
 * notes name as data beside it. The filed-momsperiod note is
 * ../filed-vat-note.ts's own test; the invoice's is read here from the staged
 * row, with the question itself (lib/operations/booked-invoice-warning.ts)
 * answered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'

const note = vi.hoisted(() => ({ stagedFiledVatNote: vi.fn() }))
vi.mock('../filed-vat-note', () => note)
const asked = vi.hoisted(() => ({ bookedInvoiceWarnings: vi.fn() }))
vi.mock('@/lib/operations/booked-invoice-warning', () => asked)

import { stagedAdvisories } from '../staged-advisories'

const Q3 = { tax_period: '2026-Q3', period_start: '2026-07-01', period_end: '2026-09-30', filed_on: '2026-11-11', rutor_change: { ruta48: 100 } }
const NOTE = 'Momsdeklarationen för 2026-Q3 är redan inlämnad (2026-11-11), och bokningen ändrar underlaget för den.'
const ctx = { supabase: {} as SupabaseClient, companyId: 'c-1', userId: 'u-1', log: { warn: vi.fn() } as unknown as Logger }
const op = (preview_data: Record<string, unknown>) => ({ operation_type: 'categorize_transaction', params: { transaction_id: 't-1' }, preview_data })

beforeEach(() => {
  vi.clearAllMocks()
  note.stagedFiledVatNote.mockResolvedValue(null)
  asked.bookedInvoiceWarnings.mockResolvedValue([])
})

describe('stagedAdvisories', () => {
  it('asks the note of the staged row and puts the tool\'s advisory first, the note after it, with the periods as data', async () => {
    note.stagedFiledVatNote.mockResolvedValue({ text: NOTE, periods: [Q3] })
    const staged = op({ total: 500 })

    const folded = await stagedAdvisories(ctx, staged, 'Fakturan anger ett annat konto.')

    expect(note.stagedFiledVatNote).toHaveBeenCalledWith(ctx, staged)
    expect(folded.complianceNote).toBe(`Fakturan anger ett annat konto. ${NOTE}`)
    expect(folded.preview).toEqual({ total: 500, compliance_warning: `Fakturan anger ett annat konto. ${NOTE}`, filed_vat_periods: [Q3] })
  })

  it('stores the note alone when the tool advised nothing', async () => {
    note.stagedFiledVatNote.mockResolvedValue({ text: NOTE, periods: [Q3] })

    expect((await stagedAdvisories(ctx, op({}), undefined)).preview).toEqual({ compliance_warning: NOTE, filed_vat_periods: [Q3] })
  })

  it('leaves a preview without advisories as it was: no empty warning, no periods', async () => {
    const folded = await stagedAdvisories(ctx, op({ total: 500 }), undefined)

    expect(folded.complianceNote).toBe('')
    expect(folded.preview).toEqual({ total: 500 })
  })

  it('names the verifikat a bank row\'s invoice is on already, before the periods, with the bookings as data', async () => {
    const A123 = { journal_entry_id: 'je-1', voucher: 'A123', matched_on: 'number' }
    asked.bookedInvoiceWarnings.mockResolvedValue([{ code: 'INVOICE_ALREADY_BOOKED', message_sv: 'Fakturanummer 1042 är redan bokfört på verifikat A123.', message_en: 'en', details: A123 }])
    note.stagedFiledVatNote.mockResolvedValue({ text: NOTE, periods: [Q3] })
    const lines = [{ account_number: '5410', debit_amount: 500, credit_amount: 0 }]

    const one = await stagedAdvisories(ctx, { ...op({ lines }), params: { transaction_id: 't-1', document_id: 'd-1' } }, undefined)
    expect(one.preview).toEqual({ lines, compliance_warning: `Fakturanummer 1042 är redan bokfört på verifikat A123. ${NOTE}`, already_booked_invoices: [A123], filed_vat_periods: [Q3] })
    expect(asked.bookedInvoiceWarnings).toHaveBeenLastCalledWith(ctx.supabase, 'c-1', { transactionIds: ['t-1'], documentId: 'd-1', lines }, ctx.log)

    const many = { operation_type: 'bulk_book_transactions', params: { tx_ids: ['t-1', 't-2'] } }
    expect((await stagedAdvisories(ctx, { ...many, preview_data: { mode: 'create_new', lines } }, undefined)).preview.already_booked_invoices).toEqual([A123])
    expect(asked.bookedInvoiceWarnings).toHaveBeenLastCalledWith(ctx.supabase, 'c-1', { transactionIds: ['t-1', 't-2'], lines }, ctx.log)
  })

  it('asks nothing of rows linked to a verifikat already posted, or of a type asked elsewhere', async () => {
    const lines = [{ account_number: '5410', debit_amount: 500, credit_amount: 0 }]
    await stagedAdvisories(ctx, { operation_type: 'bulk_book_transactions', params: { tx_ids: ['t-1'] }, preview_data: { mode: 'link_existing', lines } }, undefined)
    await stagedAdvisories(ctx, { operation_type: 'create_voucher', params: { inbox_item_id: 'i-1' }, preview_data: { lines } }, undefined)
    expect(asked.bookedInvoiceWarnings).not.toHaveBeenCalled()
  })

  it('stores the tool\'s advisory without periods when no filed declaration is touched', async () => {
    expect((await stagedAdvisories(ctx, op({}), 'Förenklad faktura.')).preview).toEqual({ compliance_warning: 'Förenklad faktura.' })
  })
})
