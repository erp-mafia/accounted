import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeCustomer } from '@/tests/helpers'
import { buildInvoiceWriteData, type InvoiceWriteInput } from '@/lib/invoices/build-invoice-write'
import { encryptPersonnummer, decryptPersonnummer } from '@/lib/salary/personnummer'
import { getAmountToPay } from '@/lib/bookkeeping/invoice-rounding'
import { SMALL_BUSINESS_EXEMPTION_NOTICE_SV } from '@/lib/invoices/vat-rules'
import type { Customer, InvoiceDocumentType, StoredDeductionBuyer } from '@/types'

// Uses the REAL getVatRules / rot-rut-rules / personnummer helpers (only the
// supabase lookups are mocked) so the test exercises the same computation the
// POST and PATCH routes rely on.
function call(
  enqueue: ReturnType<typeof createQueuedMockSupabase>['enqueue'],
  supabase: SupabaseClient,
  customer: Customer,
  input: InvoiceWriteInput,
  documentType: InvoiceDocumentType = 'invoice',
) {
  return buildInvoiceWriteData({ supabase, companyId: 'company-1', customer, documentType, input })
}

const baseHeader = {
  customer_id: 'customer-1',
  invoice_date: '2026-06-15',
  due_date: '2026-07-15',
  currency: 'SEK' as const,
}

describe('buildInvoiceWriteData', () => {
  it('computes totals + item rows for a domestic 25% invoice and omits number/status', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings.vat_registered

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 10, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.subtotal).toBe(10000)
    expect(result.invoiceFields.vat_amount).toBe(2500)
    expect(result.invoiceFields.total).toBe(12500)
    expect(result.invoiceFields.remaining_amount).toBe(12500)
    expect(result.invoiceFields.vat_rate).toBe(25)
    // The route owns these: the builder must never set them.
    expect(result.invoiceFields).not.toHaveProperty('invoice_number')
    expect(result.invoiceFields).not.toHaveProperty('status')
    expect(result.invoiceFields).not.toHaveProperty('user_id')
    // Item row carries no invoice_id: the route adds it.
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).not.toHaveProperty('invoice_id')
    expect(result.items[0]).toMatchObject({
      sort_order: 0,
      line_type: 'product',
      line_total: 10000,
      vat_rate: 25,
      vat_amount: 2500,
    })
  })

  // Read as "registered", a seller outside the VAT register charged VAT.
  it('refuses the write when the VAT registration could not be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
    enqueue({ data: null, error: timeout }) // company_settings.vat_registered

    const result = await call(enqueue, supabase as unknown as SupabaseClient, makeCustomer({ customer_type: 'swedish_business' }), {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 10, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
    })

    expect(result).toEqual({ ok: false, dbError: timeout })
  })

  it('stores amount_only on a product row, false when omitted and on a text row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings.vat_registered

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Fast pris', quantity: 1, unit: 'st', unit_price: 30000, vat_rate: 25, amount_only: true },
        { description: 'Konsult', quantity: 2, unit: 'tim', unit_price: 1000, vat_rate: 25 },
        { line_type: 'text', description: 'Enligt bilaga', quantity: 0, unit: '', unit_price: 0, amount_only: true },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items.map((item) => item.amount_only)).toEqual([true, false, false])
    // Stored as one unit at its price: totals and VAT as for any row.
    expect(result.items[0]).toMatchObject({ quantity: 1, unit_price: 30000, line_total: 30000, vat_amount: 7500 })
    expect(result.invoiceFields.subtotal).toBe(32000)
  })

  it('maps payment_link_url to a concrete trimmed value, null when absent', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const withLink = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      payment_link_url: '  https://buy.stripe.com/test_abc123  ',
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
    })
    expect(withLink.ok).toBe(true)
    if (!withLink.ok) return
    expect(withLink.invoiceFields.payment_link_url).toBe('https://buy.stripe.com/test_abc123')

    // Absent input must still produce an explicit null (not undefined):
    // supabase-js drops undefined keys, and a draft edit that cleared the
    // field relies on the NULL actually being written.
    const { supabase: supabase2, enqueue: enqueue2 } = createQueuedMockSupabase()
    enqueue2({ data: { vat_registered: true }, error: null })
    const withoutLink = await call(enqueue2, supabase2 as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
    })
    expect(withoutLink.ok).toBe(true)
    if (!withoutLink.ok) return
    expect(withoutLink.invoiceFields.payment_link_url).toBeNull()
  })

  it('writes qr_mode only when the input carries it (omitted keeps a draft\'s choice, null clears it)', async () => {
    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const build = async (extra: Partial<InvoiceWriteInput>) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { vat_registered: true }, error: null })
      const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
        ...baseHeader,
        ...extra,
        items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
      })
      if (!result.ok) throw new Error('build failed')
      return result.invoiceFields
    }

    expect(await build({ qr_mode: 'swish' })).toMatchObject({ qr_mode: 'swish' })
    expect(await build({ qr_mode: null })).toMatchObject({ qr_mode: null })
    // supabase-js would drop an undefined key anyway; the builder leaves it
    // out so a rebuild that does not mention the QR choice never clears it.
    expect(await build({})).not.toHaveProperty('qr_mode')
  })

  it('handles a mixed-rate invoice (vat_rate becomes null on the header)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Tjänst', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 },
        { description: 'Bok', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 6 },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.vat_rate).toBeNull()
    expect(result.invoiceFields.vat_amount).toBe(250 + 60)
  })

  it('zeroes VAT when the company is not VAT-registered', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: false }, error: null })

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.vat_amount).toBe(0)
    expect(result.invoiceFields.total).toBe(1000)
    expect(result.invoiceFields.vat_treatment).toBe('exempt')
    expect(result.items[0].vat_rate).toBe(0)
  })

  describe('a company under the small-business exemption (ML 18 kap.)', () => {
    function exempt() {
      const mock = createQueuedMockSupabase()
      mock.enqueue({ data: { vat_registered: false }, error: null }) // company_settings.vat_registered
      mock.enqueue({ data: { vat_small_business_exemption: true }, error: null }) // momsbefriad
      return mock
    }

    it('stamps the 18 kap. 4 § notice on a sale in Sweden and books it momsfri', async () => {
      const { supabase, enqueue } = exempt()
      const result = await call(enqueue, supabase as unknown as SupabaseClient, makeCustomer({ customer_type: 'swedish_business' }), {
        ...baseHeader,
        items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.invoiceFields).toMatchObject({
        vat_amount: 0,
        vat_treatment: 'exempt',
        moms_ruta: null,
        reverse_charge_text: SMALL_BUSINESS_EXEMPTION_NOTICE_SV,
      })
    })

    it('stamps nothing on a sale to a buyer abroad: the generic line stays', async () => {
      const { supabase, enqueue } = exempt()
      const customer = makeCustomer({ customer_type: 'eu_business', country: 'DE', vat_number: 'DE811234567', vat_number_validated: true })
      const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
        ...baseHeader,
        items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }],
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.invoiceFields).toMatchObject({
        vat_amount: 0,
        vat_treatment: 'exempt',
        moms_ruta: null,
        reverse_charge_text: null,
      })
    })

    it('stamps nothing without the exemption: the generic line stays', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { vat_registered: false }, error: null })
      enqueue({ data: { vat_small_business_exemption: false }, error: null })
      const result = await call(enqueue, supabase as unknown as SupabaseClient, makeCustomer({ customer_type: 'swedish_business' }), {
        ...baseHeader,
        items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }],
      })

      expect(result.ok && result.invoiceFields.reverse_charge_text).toBeNull()
    })

    it('refuses the write when the exemption cannot be read, rather than store an invoice without its notice', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { vat_registered: false }, error: null })
      enqueue({ data: null, error: { code: '08006', message: 'connection failure' } })
      const result = await call(enqueue, supabase as unknown as SupabaseClient, makeCustomer({ customer_type: 'swedish_business' }), {
        ...baseHeader,
        items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }],
      })

      expect(result).toMatchObject({ ok: false, dbError: { code: '08006' } })
    })

    it('never reads the exemption for a delivery note, so a failed read cannot refuse it', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { vat_registered: false }, error: null })
      const result = await call(
        enqueue,
        supabase as unknown as SupabaseClient,
        makeCustomer({ customer_type: 'swedish_business' }),
        { ...baseHeader, items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }] },
        'delivery_note',
      )

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.invoiceFields.reverse_charge_text).toBeNull()
      expect(findCalls('company_settings', 'select').map((args) => args[0])).not.toContain('vat_small_business_exemption')
    })

    it('reads the exemption as off while its column is not in the database yet', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { vat_registered: false }, error: null })
      enqueue({ data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } })
      const result = await call(enqueue, supabase as unknown as SupabaseClient, makeCustomer({ customer_type: 'swedish_business' }), {
        ...baseHeader,
        items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }],
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.invoiceFields).toMatchObject({ vat_treatment: 'exempt', reverse_charge_text: null })
    })
  })

  it('rejects a VAT rate that is not a Swedish rate at all', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    // 10% is not a Swedish momssats (ML 9 kap: 25 / 12 / 6) for any customer.
    const customer = makeCustomer({ customer_type: 'eu_business', country: 'DE', vat_number: 'DE811234567', vat_number_validated: true })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 10 }],
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect('code' in result && result.code).toBe('INVOICE_CREATE_VAT_RULE_VIOLATION')
  })

  // ============================================================
  // Place of supply: huvudregeln vs taxed-where-performed (ML 6 kap.)
  // ============================================================

  it('keeps a genuine EU B2B consulting line at 0% with the reverse-charge notation', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    // Huvudregeln (ML 6 kap. 34 §): taxed where the buyer is established.
    const customer = makeCustomer({ customer_type: 'eu_business', country: 'DE', vat_number: 'DE811234567', vat_number_validated: true })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 10, unit: 'tim', unit_price: 1000, vat_rate: 0 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.vat_amount).toBe(0)
    expect(result.invoiceFields.vat_treatment).toBe('reverse_charge')
    expect(result.invoiceFields.moms_ruta).toBe('39')
    expect(result.invoiceFields.reverse_charge_text).toContain('Article 196')
    expect(result.items[0].vat_rate).toBe(0)
  })

  it('defaults an EU B2B line with no explicit rate to 0%, never to 25%', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    // Widening the permitted set must not change the default: an omitted
    // vat_rate still falls back to getVatRules().rate === 0.
    const customer = makeCustomer({ customer_type: 'eu_business', country: 'DE', vat_number: 'DE811234567', vat_number_validated: true })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.vat_amount).toBe(0)
    expect(result.invoiceFields.vat_treatment).toBe('reverse_charge')
    expect(result.invoiceFields.reverse_charge_text).toContain('Article 196')
  })

  it('accepts a taxed-where-performed line to an EU business and drops the RC notation', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    // Stockholm hotel night invoiced to a German company. Restaurang/hotell is
    // taxed where performed (ML 6 kap. exception), so Swedish 12% applies even
    // though the buyer is an EU business. This was refused outright before.
    const customer = makeCustomer({ customer_type: 'eu_business', country: 'DE', vat_number: 'DE811234567', vat_number_validated: true })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Hotellnatt Stockholm', quantity: 2, unit: 'natt', unit_price: 1000, vat_rate: 12 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.vat_amount).toBe(240)
    expect(result.invoiceFields.total).toBe(2240)
    // Nothing on this invoice is reverse-charged: the notation would be a false
    // statement and would tell the buyer to self-assess VAT already collected.
    expect(result.invoiceFields.reverse_charge_text).toBeNull()
    expect(result.invoiceFields.vat_treatment).not.toBe('reverse_charge')
    expect(result.invoiceFields.moms_ruta).toBe('05')
    expect(result.items[0].vat_rate).toBe(12)
    expect(result.items[0].vat_amount).toBe(240)
  })

  it('accepts a taxed-where-performed line to a non-EU business and drops the export notation', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    // Conference admission sold to a US company; admission to cultural/sports
    // events is taxed at the event location, so Swedish 6% applies.
    const customer = makeCustomer({ customer_type: 'non_eu_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Konferensbiljett', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 6 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.vat_amount).toBe(60)
    expect(result.invoiceFields.reverse_charge_text).toBeNull()
    expect(result.invoiceFields.vat_treatment).not.toBe('export')
    expect(result.invoiceFields.moms_ruta).toBe('05')
  })

  it('keeps a non-EU business consulting line at 0% with the export notation', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'non_eu_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 5, unit: 'tim', unit_price: 1000, vat_rate: 0 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.vat_amount).toBe(0)
    expect(result.invoiceFields.vat_treatment).toBe('export')
    expect(result.invoiceFields.moms_ruta).toBe('40')
    // A service to a business outside the EU is supplied abroad (ML 6 kap. 33 §), not exempt.
    expect(result.invoiceFields.reverse_charge_text).toContain('ML 6 kap. 33 §')
  })

  it('keeps the RC notation on a mixed invoice that still has zero-rated lines', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    // 0% consulting (huvudregeln, reverse charge) + 12% hotel (taxed where
    // performed) on one invoice. The buyer IS liable for the consulting line,
    // so the notation is required; the 12% line still carries Swedish VAT.
    const customer = makeCustomer({ customer_type: 'eu_business', country: 'DE', vat_number: 'DE811234567', vat_number_validated: true })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 0 },
        { description: 'Hotellnatt Stockholm', quantity: 1, unit: 'natt', unit_price: 1000, vat_rate: 12 },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.vat_amount).toBe(120)
    expect(result.invoiceFields.vat_treatment).toBe('reverse_charge')
    expect(result.invoiceFields.moms_ruta).toBe('39')
    expect(result.invoiceFields.reverse_charge_text).toContain('Article 196')
    expect(result.invoiceFields.vat_rate).toBeNull() // mixed
  })

  it('excludes free-text rows from totals', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Rubrik', quantity: 0, unit: '', unit_price: 0, vat_rate: 0, line_type: 'text' },
        { description: 'Konsult', quantity: 2, unit: 'tim', unit_price: 500, vat_rate: 25 },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.subtotal).toBe(1000)
    expect(result.invoiceFields.vat_amount).toBe(250)
    expect(result.items[0]).toMatchObject({ line_type: 'text', line_total: 0, vat_amount: 0 })
  })

  it('stores öre-exact line and header amounts for a three-decimal unit price', async () => {
    // A three-decimal net price: the line used to store 99.999 and the header
    // total 124.999, which no payment of 125.00 could match (agent feedback
    // seq 965009).
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'individual' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Deposition', quantity: 3, unit: 'st', unit_price: 33.333, vat_rate: 25 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items[0]).toMatchObject({ line_total: 100, vat_amount: 25 })
    expect(result.invoiceFields.subtotal).toBe(100)
    expect(result.invoiceFields.vat_amount).toBe(25)
    expect(result.invoiceFields.total).toBe(125)
    expect(result.invoiceFields.total_sek).toBe(125)
    expect(result.invoiceFields.remaining_amount).toBe(125)
  })
  it('rounds an exact half öre of line VAT up, on the row and in the header (crm#1343)', async () => {
    // 5713 st x 0,10 kr = 571,30 kr at 25 % is exactly 142,825 kr VAT. The
    // row used to store 142,82 (571.3 * 25 is 14282.499999999998 in binary
    // floating point) while the Peppol readiness check expected 142,83.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Etikett', quantity: 5713, unit: 'st', unit_price: 0.1, vat_rate: 25 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items[0]).toMatchObject({ line_total: 571.3, vat_amount: 142.83 })
    expect(result.invoiceFields.subtotal).toBe(571.3)
    expect(result.invoiceFields.vat_amount).toBe(142.83)
    expect(result.invoiceFields.total).toBe(714.13)
    expect(result.invoiceFields.vat_amount_sek).toBe(142.83)
    expect(result.invoiceFields.remaining_amount).toBe(714.13)
  })
})

describe('buildInvoiceWriteData stored ROT/RUT personnummer (edit path)', () => {
  const rutItem = {
    description: 'Städning',
    quantity: 10,
    unit: 'tim',
    unit_price: 500,
    vat_rate: 25,
    deduction_type: 'rut' as const,
    work_type: 'STAD',
    labor_hours: 10,
  }

  it('keeps the stored ciphertext when the edit leaves personnummer empty', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'individual' })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, items: [rutItem] },
      existingPersonnummer: { encrypted: 'stored-ciphertext', last4: '1234' },
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.deduction_personnummer_encrypted).toBe('stored-ciphertext')
    expect(result.invoiceFields.deduction_personnummer_last4).toBe('1234')
  })

  it('still rejects a deduction invoice with no personnummer anywhere (create path)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'individual' })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, items: [rutItem] },
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect('code' in result && result.code).toBe('INVOICE_CREATE_ROT_RUT_VALIDATION')
  })

  it('does not resurrect the stored personnummer when all deduction lines are removed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'individual' })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, items: [{ description: 'Vanlig tjänst', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25 }] },
      existingPersonnummer: { encrypted: 'stored-ciphertext', last4: '1234' },
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.deduction_personnummer_encrypted).toBeNull()
    expect(result.invoiceFields.deduction_personnummer_last4).toBeNull()
  })
})

describe('buildInvoiceWriteData whole-krona ROT/RUT deduction', () => {
  const rut = (unitPrice: number) => ({
    description: 'Städning',
    quantity: 1,
    unit: 'st',
    unit_price: unitPrice,
    vat_rate: 25,
    deduction_type: 'rut' as const,
    work_type: 'STAD',
    labor_hours: 1,
  })
  const customer = makeCustomer({
    customer_type: 'individual',
    personal_number: encryptPersonnummer('199001019802'),
  })

  async function write(items: ReturnType<typeof rut>[]) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })
    return buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, items },
    })
  }

  it('stores the 418 kr Skatteverket pays, not 418,75, so Att betala is 420', async () => {
    const result = await write([rut(670)])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.total).toBe(837.5)
    expect(result.invoiceFields.deduction_total).toBe(418)
    expect(result.items[0].deduction_amount).toBe(418)
    // 837,50 rounds to 838 (öresavrundning); 838 - 418 = 420, a whole-krona
    // amount within the öre band of the 419,50 the books expect.
    expect(getAmountToPay({ ...result.invoiceFields, ore_rounding: true }, null).toPay).toBe(420)
  })

  it('stores per-line amounts that add up to the whole-krona header', async () => {
    const result = await write([rut(670), rut(100)])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items.map((item) => item.deduction_amount)).toEqual([418.5, 62.5])
    expect(result.invoiceFields.deduction_total).toBe(481)
  })
})

describe('buildInvoiceWriteData kundkort personnummer fallback', () => {
  const rutItem = {
    description: 'Städning',
    quantity: 10,
    unit: 'tim',
    unit_price: 500,
    vat_rate: 25,
    deduction_type: 'rut' as const,
    work_type: 'STAD',
    labor_hours: 10,
  }

  it('falls back to the customer card personal_number when the field is empty', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({
      customer_type: 'individual',
      personal_number: encryptPersonnummer('199001019802'),
    })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, items: [rutItem] },
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.deduction_personnummer_last4).toBe('9802')
    expect(decryptPersonnummer(result.invoiceFields.deduction_personnummer_encrypted as string)).toBe('199001019802')
  })

  it('expands a 10-digit legacy plaintext kundkort value to 12 digits', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({
      customer_type: 'individual',
      personal_number: '900101-9802',
    })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, items: [rutItem] },
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.deduction_personnummer_last4).toBe('9802')
    expect(decryptPersonnummer(result.invoiceFields.deduction_personnummer_encrypted as string)).toBe('199001019802')
  })

  it('lets a typed personnummer win over the customer card', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({
      customer_type: 'individual',
      personal_number: '250101-0025',
    })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, deduction_personnummer: '199001019802', items: [rutItem] },
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.deduction_personnummer_last4).toBe('9802')
    expect(decryptPersonnummer(result.invoiceFields.deduction_personnummer_encrypted as string)).toBe('199001019802')
  })

  it('lets the stored draft personnummer outrank the customer card (edit path)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({
      customer_type: 'individual',
      personal_number: '900101-9802',
    })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, items: [rutItem] },
      existingPersonnummer: { encrypted: 'stored-ciphertext', last4: '1234' },
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.deduction_personnummer_encrypted).toBe('stored-ciphertext')
    expect(result.invoiceFields.deduction_personnummer_last4).toBe('1234')
  })

  it('treats an invalid kundkort value as absent and still requires a typed one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({
      customer_type: 'individual',
      // Bad Luhn: must fall through to the "Personnummer krävs" error, never
      // to a confusing "invalid personnummer" for a value the user never typed.
      personal_number: '900101-9803',
    })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: { ...baseHeader, items: [rutItem] },
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect('code' in result && result.code).toBe('INVOICE_CREATE_ROT_RUT_VALIDATION')
  })
})

describe('buildInvoiceWriteData kundkort fallback customer-type gate', () => {
  it('never claims on a stray personal_number of a non-individual customer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    // personal_number is individual-only in the Zod schemas but not in the
    // DB: a legacy/business row carrying one must not be claimed on
    // implicitly, so the fallback stays off and validation asks for a typed
    // personnummer.
    const customer = makeCustomer({
      customer_type: 'swedish_business',
      personal_number: '900101-9802',
    })
    const result = await buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer,
      documentType: 'invoice',
      input: {
        ...baseHeader,
        items: [{
          description: 'Städning',
          quantity: 10,
          unit: 'tim',
          unit_price: 500,
          vat_rate: 25,
          deduction_type: 'rut' as const,
          work_type: 'STAD',
          labor_hours: 10,
        }],
      },
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect('code' in result && result.code).toBe('INVOICE_CREATE_ROT_RUT_VALIDATION')
  })

  it('writes valid_until + quote_status open for a quote, mirrors it into due_date and keeps nothing owed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(
      enqueue,
      supabase as unknown as SupabaseClient,
      customer,
      {
        ...baseHeader,
        valid_until: '2026-08-01',
        items: [{ description: 'Offererat arbete', quantity: 2, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
      },
      'quote',
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.document_type).toBe('quote')
    expect(result.invoiceFields.valid_until).toBe('2026-08-01')
    expect(result.invoiceFields.due_date).toBe('2026-08-01')
    // The decision column is never a builder output (a draft edit must not
    // overwrite an accept/decline); the DB trigger opens a new quote.
    expect(result.invoiceFields).not.toHaveProperty('quote_status')
    expect(result.invoiceFields.total).toBe(2500)
    expect(result.invoiceFields.remaining_amount).toBe(0)
    expect(result.invoiceFields.deduction_total).toBe(0)
  })

  it('leaves the quote columns NULL on every other document type', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      valid_until: '2026-08-01',
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.invoiceFields.valid_until).toBeNull()
    expect(result.invoiceFields).not.toHaveProperty('quote_status')
    expect(result.invoiceFields.due_date).toBe(baseHeader.due_date)
  })

  it('drops sales_order_item_id on quote lines so an offer never consumes kundorder quantity', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'swedish_business' })
    const result = await call(
      enqueue,
      supabase as unknown as SupabaseClient,
      customer,
      {
        ...baseHeader,
        valid_until: '2026-08-01',
        items: [{ description: 'Orderrad', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25, sales_order_item_id: '33333333-3333-4333-8333-333333333333' }],
      },
      'quote',
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items[0]).toMatchObject({ sales_order_item_id: null })
  })
})

describe('buildInvoiceWriteData article company scope (issue #2059)', () => {
  const ARTICLE_A = 'a1000000-0000-4000-8000-000000000001'
  const ARTICLE_B = 'a1000000-0000-4000-8000-000000000002'
  const FOREIGN_ARTICLE = 'a1000000-0000-4000-8000-0000000000ff'
  const customer = makeCustomer({ customer_type: 'swedish_business' })

  it('refuses an article id the company-scoped select cannot see', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings
    enqueue({ data: [], error: null }) // articles: no company-scoped hit

    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25, article_id: FOREIGN_ARTICLE },
      ],
    })

    expect(result.ok).toBe(false)
    if (result.ok || !('code' in result)) return
    expect(result.code).toBe('INVOICE_CREATE_ARTICLE_INVALID')
    expect(result.details).toEqual({ invalidArticleIds: [FOREIGN_ARTICLE] })
    // The select is scoped on company_id: the FK alone only proves existence.
    expect(findCall('articles', 'eq')).toEqual(['company_id', 'company-1'])
    expect(findCall('articles', 'in')).toEqual(['id', [FOREIGN_ARTICLE]])
  })

  it('accepts company-owned articles, deduping repeated ids into one select', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings
    enqueue({ data: [{ id: ARTICLE_A }, { id: ARTICLE_B }], error: null }) // articles

    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Rad 1', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25, article_id: ARTICLE_A },
        { description: 'Rad 2', quantity: 2, unit: 'st', unit_price: 100, vat_rate: 25, article_id: ARTICLE_A },
        { description: 'Rad 3', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25, article_id: ARTICLE_B },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items.map((i) => i.article_id)).toEqual([ARTICLE_A, ARTICLE_A, ARTICLE_B])
    expect(findCall('articles', 'in')).toEqual(['id', [ARTICLE_A, ARTICLE_B]])
  })

  it('never queries articles when no product line carries an article id', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings

    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 },
        // A text row never persists an article, so an id on it must not be checked.
        { line_type: 'text', description: 'Fri text', quantity: 0, unit: '', unit_price: 0, article_id: FOREIGN_ARTICLE },
      ],
    })

    expect(result.ok).toBe(true)
    expect(supabase.from).not.toHaveBeenCalledWith('articles')
  })

  it('surfaces a DB error on the article lookup as dbError, not as a refusal', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings
    enqueue({ data: null, error: { message: 'connection reset' } }) // articles

    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25, article_id: ARTICLE_A },
      ],
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect('dbError' in result).toBe(true)
  })

  it("copies each article's number onto its lines and leaves free-text and text rows without one (crm#1084)", async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings
    enqueue({
      data: [
        { id: ARTICLE_A, article_number: ' A-100 ' },
        { id: ARTICLE_B, article_number: null },
      ],
      error: null,
    }) // articles

    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Rad 1', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25, article_id: ARTICLE_A },
        { description: 'Rad 2', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25, article_id: ARTICLE_B },
        { description: 'Fri rad', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25 },
        { line_type: 'text', description: 'Avser oktober', quantity: 0, unit: '', unit_price: 0 },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items.map((i) => i.article_number)).toEqual(['A-100', null, null, null])
    // Read from the same company-scoped select as the tenancy check.
    expect(findCall('articles', 'select')).toEqual(['id, article_number, type, revenue_account'])
  })
})

describe('buildInvoiceWriteData: VAT-treatment warnings (#2749, #2558)', () => {
  const euUnvalidated = () =>
    makeCustomer({
      id: 'cust-de',
      customer_type: 'eu_business',
      vat_number: 'DE123456789',
      vat_number_validated: false,
      country: 'DE',
    })

  it('explains why an eu_business customer without a validated number gets 25 %', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const result = await call(enqueue, supabase as unknown as SupabaseClient, euUnvalidated(), {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    // The write itself is unchanged: Swedish VAT, ruta 05, as the rule says.
    expect(result.invoiceFields.vat_treatment).toBe('standard_25')
    expect(result.invoiceFields.vat_amount).toBe(250)
    // ... but the caller is told which of the three conditions failed.
    expect(result.warnings.map((w) => w.code)).toEqual(['EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED'])
    expect(result.warnings[0].remediation?.args).toMatchObject({ customer_id: 'cust-de' })
  })

  it('reads the rates off the stored rows: text rows are ignored, absent rates resolve to the default', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const customer = makeCustomer({ customer_type: 'eu_business', vat_number: 'DE1', vat_number_validated: true, country: 'DE' })
    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { line_type: 'text', description: 'Rubrik', quantity: 0, unit: '', unit_price: 0, vat_rate: 25 },
        { description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 },
        { description: 'Hotellnatt', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 12 },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.warnings.map((w) => w.code)).toEqual(['SWEDISH_VAT_TO_REVERSE_CHARGE_CUSTOMER'])
    // Only the 12 % hotel line is named: the text row's stray 25 never counts.
    expect(result.warnings[0].message_sv).toContain('Svensk moms (12 %)')
  })

  it('is empty for a domestic customer, a non-momsregistrerad seller, and a delivery note', async () => {
    const domestic = createQueuedMockSupabase()
    domestic.enqueue({ data: { vat_registered: true }, error: null })
    const domesticResult = await call(domestic.enqueue, domestic.supabase as unknown as SupabaseClient, makeCustomer(), {
      ...baseHeader,
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
    })
    expect(domesticResult.ok && domesticResult.warnings).toEqual([])

    // Not VAT registered: every rate is zeroed and nothing is charged, so a
    // "you are charging Swedish VAT" sentence would be false.
    const unregistered = createQueuedMockSupabase()
    unregistered.enqueue({ data: { vat_registered: false }, error: null })
    const unregisteredResult = await call(
      unregistered.enqueue,
      unregistered.supabase as unknown as SupabaseClient,
      euUnvalidated(),
      { ...baseHeader, items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }] },
    )
    expect(unregisteredResult.ok && unregisteredResult.warnings).toEqual([])

    const deliveryNote = createQueuedMockSupabase()
    deliveryNote.enqueue({ data: { vat_registered: true }, error: null })
    const deliveryNoteResult = await call(
      deliveryNote.enqueue,
      deliveryNote.supabase as unknown as SupabaseClient,
      euUnvalidated(),
      { ...baseHeader, items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000 }] },
      'delivery_note',
    )
    expect(deliveryNoteResult.ok && deliveryNoteResult.warnings).toEqual([])
  })
})

describe('buildInvoiceWriteData: loan invoice rows on amortization and interest accounts (PH 246)', () => {
  const customer = makeCustomer({ customer_type: 'swedish_business' })

  it('accepts a 0 % amortization row on 1385 and a 0 % interest row on 8251', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings
    enqueue({ data: [{ account_number: '1385' }, { account_number: '8251' }], error: null }) // active chart rows

    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Amortering', quantity: 1, unit: 'st', unit_price: 10000, vat_rate: 0, revenue_account: '1385' },
        { description: 'Ränta', quantity: 1, unit: 'st', unit_price: 500, vat_rate: 0, revenue_account: '8251' },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items.map((i) => i.revenue_account)).toEqual(['1385', '8251'])
    expect(result.invoiceFields.vat_amount).toBe(0)
    expect(findCall('chart_of_accounts', 'in')).toEqual(['account_number', ['1385', '8251']])
  })

  it('refuses an interest row that carries VAT', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings

    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [{ description: 'Ränta', quantity: 1, unit: 'st', unit_price: 500, vat_rate: 25, revenue_account: '8251' }],
    })

    expect(result.ok).toBe(false)
    if (result.ok || !('code' in result)) return
    expect(result.code).toBe('INVOICE_CREATE_POSTING_ACCOUNT_VAT_CONFLICT')
  })

  it('refuses an active cost or other class 8 account even when the shape check was skipped', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings
    enqueue({ data: [{ account_number: '8410' }, { account_number: '4010' }], error: null }) // active chart rows

    const result = await call(enqueue, supabase as unknown as SupabaseClient, customer, {
      ...baseHeader,
      items: [
        { description: 'Fel', quantity: 1, unit: 'st', unit_price: 500, vat_rate: 0, revenue_account: '8410' },
        { description: 'Fel', quantity: 1, unit: 'st', unit_price: 500, vat_rate: 0, revenue_account: '4010' },
      ],
    })

    expect(result.ok).toBe(false)
    if (result.ok || !('code' in result)) return
    expect(result.code).toBe('INVOICE_CREATE_REVENUE_ACCOUNT_INVALID')
    expect(result.details).toEqual({ invalidAccounts: ['8410', '4010'] })
  })
})

describe('buildInvoiceWriteData konsumentkreditlagen (2026:1011)', () => {
  const line = { description: 'Trädgårdsarbete', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 }
  const header = { ...baseHeader, invoice_date: '2026-12-01' }

  it('refuses an invoice to a private person that falls due later than 50 days', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const result = await call(enqueue, supabase as unknown as SupabaseClient, makeCustomer({ customer_type: 'individual' }), {
      ...header,
      due_date: '2027-01-30',
      items: [line],
    })

    expect(result.ok).toBe(false)
    if (result.ok || !('code' in result)) return
    expect(result.code).toBe('INVOICE_CONSUMER_CREDIT_TERMS_TOO_LONG')
    expect(result.details).toMatchObject({ latestDueDate: '2027-01-20', countedFrom: '2026-12-01' })
  })

  it('refuses an invoice fee line on an invoice to a private person', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })

    const result = await call(enqueue, supabase as unknown as SupabaseClient, makeCustomer({ customer_type: 'individual' }), {
      ...header,
      due_date: '2026-12-31',
      items: [line, { description: 'Fakturaavgift', quantity: 1, unit: 'st', unit_price: 49, vat_rate: 25 }],
    })

    expect(result.ok).toBe(false)
    if (result.ok || !('code' in result)) return
    expect(result.code).toBe('INVOICE_CONSUMER_CREDIT_FEE')
    expect(result.details).toEqual({ lines: ['Fakturaavgift'] })
  })

  it('lets the same terms and fee through to a business, and a private invoice within 50 days', async () => {
    const business = createQueuedMockSupabase()
    business.enqueue({ data: { vat_registered: true }, error: null })
    const toBusiness = await call(
      business.enqueue,
      business.supabase as unknown as SupabaseClient,
      makeCustomer({ customer_type: 'swedish_business' }),
      {
        ...header,
        due_date: '2027-03-01',
        items: [line, { description: 'Fakturaavgift', quantity: 1, unit: 'st', unit_price: 49, vat_rate: 25 }],
      },
    )
    expect(toBusiness.ok).toBe(true)

    const consumer = createQueuedMockSupabase()
    consumer.enqueue({ data: { vat_registered: true }, error: null })
    const toConsumer = await call(
      consumer.enqueue,
      consumer.supabase as unknown as SupabaseClient,
      makeCustomer({ customer_type: 'individual' }),
      { ...header, due_date: '2027-01-20', items: [line] },
    )
    expect(toConsumer.ok).toBe(true)
  })
})

describe('buildInvoiceWriteData: several buyers share the skattereduktion', () => {
  const PNR_A = '199001012385'
  const PNR_B = '199604102393'
  const rotItem = {
    description: 'Takarbete',
    quantity: 10,
    unit: 'tim',
    unit_price: 1000,
    vat_rate: 25,
    deduction_type: 'rot' as const,
    work_type: 'BYGG',
    labor_hours: 10,
  }
  const plainItem = { description: 'Vanlig tjänst', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25 }
  const two = [
    { name: 'Kim', personnummer: PNR_A, share_percent: 60 },
    { name: 'Alex', personnummer: PNR_B, share_percent: 40 },
  ]
  const storedBuyer = (id: string, name: string, number: string): StoredDeductionBuyer => ({
    id,
    name,
    personnummer_encrypted: encryptPersonnummer(number),
    personnummer_last4: number.slice(-4),
    share_bp: null,
  })

  function build(
    input: Partial<InvoiceWriteInput>,
    stored: {
      existingDeductionBuyers?: StoredDeductionBuyer[] | null
      existingPersonnummer?: { encrypted: string; last4: string | null } | null
      personal_number?: string | null
      customerChanged?: boolean
      name?: string
    } = {},
  ) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })
    const { personal_number = null, name = 'Kim', ...existing } = stored
    return buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer: makeCustomer({ name, customer_type: 'individual', personal_number }),
      documentType: 'invoice',
      input: { ...baseHeader, items: [rotItem], deduction_housing_designation: 'Exempelby 1:1', ...input },
      ...existing,
    })
  }

  it('stores the list in place of the single number, and leaves the invoice amounts as they were', async () => {
    const single = await build({ deduction_personnummer: PNR_A })
    const shared = await build({ deduction_buyers: two })
    expect([single, shared]).toMatchObject([{ ok: true }, { ok: true }])
    if (!single.ok || !shared.ok) return
    expect(shared.invoiceFields).toMatchObject({
      deduction_personnummer_encrypted: null,
      deduction_personnummer_last4: null,
      deduction_buyers: [
        { name: 'Kim', personnummer_last4: '2385', share_bp: 6000 },
        { name: 'Alex', personnummer_last4: '2393', share_bp: 4000 },
      ],
    })
    expect(JSON.stringify(shared.invoiceFields)).not.toContain(PNR_B)
    for (const field of ['total', 'deduction_total', 'remaining_amount', 'vat_amount'] as const) {
      expect(shared.invoiceFields[field]).toBe(single.invoiceFields[field])
    }
    expect(shared.items).toEqual(single.items)
    // The column is new: an invoice without a list never names it.
    expect(single.invoiceFields).not.toHaveProperty('deduction_buyers')
  })

  it("takes the customer's number from the draft, else from the customer card", async () => {
    const buyers = [{ name: 'Kim' }, { name: 'Alex', personnummer: PNR_B }]
    const sealed = encryptPersonnummer(PNR_A)
    const fromDraft = await build({ deduction_buyers: buyers }, { existingPersonnummer: { encrypted: sealed, last4: '2385' } })
    expect(fromDraft.ok && fromDraft.invoiceFields.deduction_buyers?.[0].personnummer_encrypted).toBe(sealed)
    const fromCard = await build({ deduction_buyers: buyers }, { personal_number: encryptPersonnummer(PNR_A) })
    expect(fromCard.ok && fromCard.invoiceFields.deduction_buyers?.[0].personnummer_last4).toBe('2385')
    const neither = await build({ deduction_buyers: buyers })
    expect(neither.ok).toBe(false)
  })

  it('never gives one person the number of another', async () => {
    const buyers = [{ name: 'Anna' }, { name: 'Alex', personnummer: PNR_B }]
    const existingPersonnummer = { encrypted: encryptPersonnummer(PNR_A), last4: '2385' }
    const missing = { ok: false, details: { errors: ['Ange personnummer för Anna.'] } }
    // The card's number is Kim's, and so is the draft's.
    expect(await build({ deduction_buyers: buyers }, { personal_number: encryptPersonnummer(PNR_A) })).toMatchObject(missing)
    expect(await build({ deduction_buyers: buyers }, { existingPersonnummer })).toMatchObject(missing)
    // The draft was Kim's and is now Anna's: the number did not follow.
    expect(await build({ deduction_buyers: buyers }, { existingPersonnummer, customerChanged: true, name: 'Anna' })).toMatchObject(missing)
  })

  it('keeps the stored buyers on an edit that names none, and clears them with the last deduction line', async () => {
    const existingDeductionBuyers = [storedBuyer('b1', 'Kim', PNR_A), storedBuyer('b2', 'Alex', PNR_B)]
    const kept = await build({}, { existingDeductionBuyers })
    expect(kept.ok && kept.invoiceFields.deduction_buyers).toEqual(existingDeductionBuyers)
    const cleared = await build({ items: [plainItem] }, { existingDeductionBuyers })
    expect(cleared.ok && cleared.invoiceFields).toMatchObject({ deduction_buyers: null, deduction_personnummer_encrypted: null })
  })

  it('puts a draft back on one buyer with a list of one, whose stored number it keeps', async () => {
    const existingDeductionBuyers = [storedBuyer('b1', 'Kim', PNR_A), storedBuyer('b2', 'Alex', PNR_B)]
    const result = await build({ deduction_buyers: [{ id: 'b2', name: 'Alex' }] }, { existingDeductionBuyers })
    expect(result.ok && result.invoiceFields).toMatchObject({
      deduction_buyers: null,
      deduction_personnummer_encrypted: existingDeductionBuyers[1].personnummer_encrypted,
      deduction_personnummer_last4: '2393',
    })
  })

  it.each([
    ['both ways to name a buyer', { deduction_buyers: two, deduction_personnummer: PNR_A }],
    ['buyers on an invoice without a deduction', { deduction_buyers: two, items: [plainItem] }],
    ['shares that are not 100', { deduction_buyers: [two[0], { ...two[1], share_percent: 41 }] }],
    ['a deduction of 0 kr', { deduction_buyers: two, items: [{ ...rotItem, unit_price: 0 }] }],
    ['a buyer who gets nothing', { deduction_buyers: [{ ...two[0], share_percent: 99.99 }, { ...two[1], share_percent: 0.01 }] }],
  ])('refuses %s', async (_what, input) => {
    const result = await build(input)
    expect(result.ok).toBe(false)
    expect('code' in result && result.code).toBe('INVOICE_CREATE_ROT_RUT_VALIDATION')
  })
})

describe('buildInvoiceWriteData: a lower ROT or RUT than the lines give', () => {
  const PNR_A = '199001012385'
  const PNR_B = '199604102393'
  const rot = (unit_price: number) => ({
    description: 'Takarbete',
    quantity: 1,
    unit: 'tim',
    unit_price,
    vat_rate: 25,
    deduction_type: 'rot' as const,
    work_type: 'BYGG',
    labor_hours: 1,
  })
  const plainItem = { description: 'Virke', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25 }

  function build(input: Partial<InvoiceWriteInput>, existingOwnDeduction?: number | null, documentType: InvoiceDocumentType = 'invoice', customerChanged = false) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true }, error: null })
    return buildInvoiceWriteData({
      supabase: supabase as unknown as SupabaseClient,
      companyId: 'company-1',
      customer: makeCustomer({ customer_type: 'individual', personal_number: encryptPersonnummer(PNR_A) }),
      documentType,
      input: { ...baseHeader, items: [rot(10000)], deduction_housing_designation: 'Exempelby 1:1', ...input },
      existingOwnDeduction,
      customerChanged,
    })
  }

  it('stores it on the header and spread over the lines, and leaves price and VAT alone', async () => {
    const items = [rot(10000), plainItem, rot(6000)]
    const full = await build({ items })
    const lower = await build({ items, deduction_amount: 1600 })
    expect([full, lower]).toMatchObject([{ ok: true }, { ok: true }])
    if (!full.ok || !lower.ok) return
    // 12 500 and 7 500 with VAT: 3 750 + 2 250 in full, 10 to 6 of 1 600 here.
    expect(full.items.map((item) => item.deduction_amount)).toEqual([3750, 0, 2250])
    expect(lower.items.map((item) => item.deduction_amount)).toEqual([1000, 0, 600])
    expect(lower.invoiceFields).toMatchObject({ deduction_total: 1600, deduction_own_amount: 1600, total: 20125, remaining_amount: 18525 })
    // The column is new: an invoice without a stated amount never names it.
    expect(full.invoiceFields).not.toHaveProperty('deduction_own_amount')
    expect((await build({ deduction_amount: null }) as typeof full).invoiceFields).not.toHaveProperty('deduction_own_amount')
    for (const field of ['subtotal', 'vat_amount', 'total'] as const) {
      expect(lower.invoiceFields[field]).toBe(full.invoiceFields[field])
    }
  })

  it('keeps the amount a draft has when the edit names none, and drops it for null', async () => {
    const kept = await build({ items: [rot(8000)] }, 1200)
    expect(kept.ok && kept.invoiceFields).toMatchObject({ deduction_total: 1200, deduction_own_amount: 1200 })
    const full = await build({ deduction_amount: null }, 1200)
    expect(full.ok && full.invoiceFields).toMatchObject({ deduction_total: 3750, deduction_own_amount: null })
    const changed = await build({ deduction_amount: 900 }, 1200)
    expect(changed.ok && changed.invoiceFields).toMatchObject({ deduction_total: 900, deduction_own_amount: 900 })
  })

  it('keeps an amount that was all the lines gave when they later give more', async () => {
    const stated = await build({ deduction_amount: 3750 })
    expect(stated.ok && stated.invoiceFields.deduction_own_amount).toBe(3750)
    const larger = await build({ items: [rot(12000)] }, 3750)
    expect(larger.ok && larger.invoiceFields.deduction_total).toBe(3750)
  })

  it('drops a kept amount with the last deduction line', async () => {
    const result = await build({ items: [plainItem] }, 1200)
    expect(result.ok && result.invoiceFields).toMatchObject({ deduction_total: 0, deduction_own_amount: null, total: 125 })
  })

  it('does not take the amount along to another customer', async () => {
    const result = await build({}, 1200, 'invoice', true)
    expect(result.ok && result.invoiceFields).toMatchObject({ deduction_total: 3750, deduction_own_amount: null })
  })

  it('refuses a kept amount the new lines cannot carry, instead of lowering it in silence', async () => {
    // 1 250 with VAT gives 375.
    const result = await build({ items: [rot(1000)] }, 1200)
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CREATE_ROT_RUT_VALIDATION' })
    expect(JSON.stringify(result)).toContain('högst 375 kr')
  })

  it('shares the lower amount between the buyers', async () => {
    const result = await build({
      deduction_amount: 1200,
      deduction_buyers: [
        { name: 'Kim', personnummer: PNR_A, share_percent: 75 },
        { name: 'Alex', personnummer: PNR_B, share_percent: 25 },
      ],
    })
    expect(result.ok && result.invoiceFields).toMatchObject({
      deduction_total: 1200,
      deduction_buyers: [{ share_bp: 7500 }, { share_bp: 2500 }],
    })
  })

  it.each([
    ['more than the lines give', { deduction_amount: 3751 }, 'invoice'],
    ['ROT and RUT on one invoice', { deduction_amount: 100, items: [rot(10000), { ...rot(1000), deduction_type: 'rut' as const, work_type: 'STAD' }] }, 'invoice'],
    ['no deduction line', { deduction_amount: 100, items: [plainItem] }, 'invoice'],
    ['a document without deduction', { deduction_amount: 100, items: [plainItem] }, 'proforma'],
  ] as const)('refuses it for %s', async (_what, input, documentType) => {
    const result = await build(input as Partial<InvoiceWriteInput>, null, documentType)
    expect(result.ok).toBe(false)
    expect('code' in result && result.code).toBe('INVOICE_CREATE_ROT_RUT_VALIDATION')
  })
})
