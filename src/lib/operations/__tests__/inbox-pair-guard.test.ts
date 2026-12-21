import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { pairAlreadyBookedMessages, pairSiblingAlreadyBooked, refuseWhenPairBooked } from '../inbox-pair-guard'

const COMPANY = 'company-1'
// The reported case (2026-10-15): one vendor mail, its invoice and its receipt, each booked as an utlägg.
const INVOICE_READ = {
  documentKind: 'supplier_invoice',
  supplier: { name: 'Anthropic, PBC' },
  invoice: { invoiceNumber: 'ANTH-2026-1015', invoiceDate: '2026-10-15', dueDate: '2026-10-15', currency: 'SEK' },
  totals: { total: 1879.2 },
}
const RECEIPT_READ = { ...INVOICE_READ, documentKind: 'receipt', payment: { method: 'card', cardLast4: '4242' } }

function row(id: string, extracted: unknown, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: 'received',
    source: 'email',
    document_id: `doc-${id}`,
    resend_email_id: 'mail-anthropic',
    channel_context: null,
    kind_hint: null,
    extracted_data: extracted,
    routed_to_arkiv_at: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    ...overrides,
  }
}

function db(rows: Array<Record<string, unknown>>, extra: Record<string, TableMockResolver | { data: unknown; error?: unknown }> = {}) {
  return createTableMockSupabase({
    invoice_inbox_items: (calls) => {
      if (calls.some((c) => c.method === 'maybeSingle')) {
        const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
        return { data: rows.find((r) => r.id === id) ?? null }
      }
      if (calls.some((c) => c.method === 'in' && c.args[0] === 'resend_email_id')) return { data: rows }
      return { data: [] }
    },
    arrival_outputs: { data: [] },
    journal_entries: { data: [{ id: 'je-66', voucher_series: 'A', voucher_number: 66, fiscal_period: { is_closed: false, locked_at: null } }] },
    ...extra,
  })
}

describe('pairSiblingAlreadyBooked', () => {
  it('the receipt booked as an utlägg: the invoice of the same mail is refused, naming A66', async () => {
    const { supabase } = db([row('invoice', INVOICE_READ), row('receipt', RECEIPT_READ, { created_journal_entry_id: 'je-66' })])
    expect(await pairSiblingAlreadyBooked(supabase as unknown as SupabaseClient, COMPANY, 'invoice')).toEqual({
      sibling_item_id: 'receipt',
      sibling_kind: 'receipt',
      journal_entry_id: 'je-66',
      voucher: 'A66',
      supplier_invoice_id: null,
    })
  })

  it('the invoice booked first: the receipt of the same mail is refused the same way', async () => {
    const { supabase } = db([row('invoice', INVOICE_READ, { created_journal_entry_id: 'je-66' }), row('receipt', RECEIPT_READ)])
    expect(await pairSiblingAlreadyBooked(supabase as unknown as SupabaseClient, COMPANY, 'receipt')).toMatchObject({ sibling_item_id: 'invoice', sibling_kind: 'invoice', voucher: 'A66' })
  })

  it('the invoice held by a verifikat with no stamp: the receipt is refused the same way, naming it', async () => {
    const { supabase } = db([row('invoice', INVOICE_READ, { document_hold: { journal_entry_id: 'je-66', entry: { status: 'posted' } } }), row('receipt', RECEIPT_READ)])
    expect(await pairSiblingAlreadyBooked(supabase as unknown as SupabaseClient, COMPANY, 'receipt')).toMatchObject({ sibling_item_id: 'invoice', sibling_kind: 'invoice', journal_entry_id: 'je-66', voucher: 'A66' })
  })

  it('a receipt whose invoice is registered as a supplier invoice, still unpaid, is refused: the payment books it', async () => {
    const { supabase } = db([row('invoice', INVOICE_READ, { created_supplier_invoice_id: 'si-1' }), row('receipt', RECEIPT_READ)], {
      supplier_invoices: { data: [{ id: 'si-1', status: 'registered', payment_journal_entry_id: null }] },
    })
    const found = await pairSiblingAlreadyBooked(supabase as unknown as SupabaseClient, COMPANY, 'receipt')
    expect(found).toMatchObject({ sibling_item_id: 'invoice', supplier_invoice_id: 'si-1', voucher: null })
    expect(pairAlreadyBookedMessages(found!).messageSv).toContain('registrerad som leverantörsfaktura')
  })

  it('refuses nothing for the first half of a pair still open, another amount, or an item alone', async () => {
    const bothOpen = db([row('invoice', INVOICE_READ), row('receipt', RECEIPT_READ)])
    expect(await pairSiblingAlreadyBooked(bothOpen.supabase as unknown as SupabaseClient, COMPANY, 'invoice')).toBeNull()
    const differ = db([row('invoice', INVOICE_READ), row('receipt', { ...RECEIPT_READ, totals: { total: 551.56 } }, { created_journal_entry_id: 'je-66' })])
    expect(await pairSiblingAlreadyBooked(differ.supabase as unknown as SupabaseClient, COMPANY, 'invoice')).toBeNull()
    const alone = db([row('invoice', INVOICE_READ)])
    expect(await pairSiblingAlreadyBooked(alone.supabase as unknown as SupabaseClient, COMPANY, 'invoice')).toBeNull()
  })

  it('a pairing that cannot be read refuses nothing', async () => {
    const { supabase } = createTableMockSupabase({ invoice_inbox_items: { data: null, error: { message: 'boom' } } })
    expect(await pairSiblingAlreadyBooked(supabase as unknown as SupabaseClient, COMPANY, 'invoice')).toBeNull()
  })
})

describe('refuseWhenPairBooked', () => {
  it('answers the structured code with the Swedish sentence naming the verifikat', async () => {
    const { supabase } = db([row('invoice', INVOICE_READ), row('receipt', RECEIPT_READ, { created_journal_entry_id: 'je-66' })])
    const refusal = await refuseWhenPairBooked(supabase as unknown as SupabaseClient, COMPANY, 'invoice')
    expect(refusal).toMatchObject({ ok: false, code: 'INBOX_ITEM_PAIR_ALREADY_BOOKED', details: { inbox_item_id: 'invoice', journal_entry_id: 'je-66' } })
    expect(refusal?.messageSv).toBe('Kvittot från samma köp är redan bokfört på verifikat A66. Lägg till det här underlaget där i stället, så bokförs köpet inte två gånger.')
    expect(refusal?.messageEn).toContain('voucher A66')
  })
})

describe('refuseWhenPairBooked: an earlier utlägg of the item itself', () => {
  // A registration that stopped after its verifikat was posted and before it settled the item
  // (lib/operations/standing-claim-entry.ts; over a real PostgREST in tests/tool-pg/expense-claim-lost-answer.tool.test.ts).
  it('refuses with VOUCHER_POSTED_NOT_LINKED, naming the verifikat', async () => {
    const { supabase } = db([row('receipt', RECEIPT_READ)], {
      expense_claims: { data: [{ id: 'claim-1', journal_entry_id: null }] },
      journal_entries: { data: [{ id: 'je-7', voucher_series: 'A', voucher_number: 7, entry_date: '2026-10-15' }] },
    })
    expect(await refuseWhenPairBooked(supabase as unknown as SupabaseClient, COMPANY, 'receipt')).toMatchObject({
      ok: false,
      code: 'VOUCHER_POSTED_NOT_LINKED',
      details: { journal_entry_id: 'je-7', voucher: 'A7', inbox_item_id: 'receipt' },
      messageSv: expect.stringContaining('A7'),
      messageEn: expect.stringContaining('A7'),
    })
  })

  it('refuses nothing for the payment verifikat of a privately paid supplier invoice that was reversed: it released its underlag', async () => {
    const { supabase } = db([row('receipt', RECEIPT_READ)], {
      expense_claims: { data: [{ id: 'claim-1', journal_entry_id: 'je-7' }] },
      journal_entries: { data: [{ id: 'je-7', voucher_series: 'A', voucher_number: 7, entry_date: '2026-10-15' }] },
      supplier_invoices: (calls) =>
        calls.some((c) => c.method === 'in' && c.args[0] === 'payment_journal_entry_id')
          ? { data: [{ id: 'si-1', status: 'reversed', is_credit_note: false, registration_journal_entry_id: null, credited_invoice_id: null, payment_journal_entry_id: 'je-7' }] }
          : { data: [] },
    })
    expect(await refuseWhenPairBooked(supabase as unknown as SupabaseClient, COMPANY, 'receipt')).toBeNull()
  })

  it('fails closed when the earlier claims cannot be read', async () => {
    const { supabase } = db([row('receipt', RECEIPT_READ)], { expense_claims: { data: null, error: { message: 'timeout' } } })
    await expect(refuseWhenPairBooked(supabase as unknown as SupabaseClient, COMPANY, 'receipt')).rejects.toThrow()
  })
})
