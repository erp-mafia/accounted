/**
 * gnubok_create_invoice article references (artikelregister).
 *
 * A line may set article_id (from gnubok_list_articles): staging prefills
 * description, unit, unit_price and revenue_account from the article, with the
 * same explicit-wins semantics as the web line picker (InvoiceEditor's
 * applyArticle). The article's stored vat_rate is its DOMESTIC rate and is
 * adopted only when it is in the customer's DEFAULT rate set: a foreign
 * business locked to 0% reverse charge / export must NOT inherit 25% from the
 * article, because the permitted-set gate (widened for taxed-where-performed
 * supplies) would let it through and book Swedish VAT onto a reverse-charge
 * invoice. Unknown, foreign-company and deactivated articles are refused at
 * staging; a price prefill from an article in another currency is refused
 * rather than silently misread as the invoice currency.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { tools } from '../server'
import { toToolError } from '../tool-result'

const createInvoice = tools.find((t) => t.name === 'gnubok_create_invoice')!

const CUSTOMER = {
  id: 'cust-1',
  name: 'Synthetic Kund AB',
  customer_type: 'swedish_business',
  vat_number_validated: false,
  default_payment_terms: 30,
}

/** Synthetic VAT-validated EU business: reverse charge, single locked 0%. */
const EU_CUSTOMER = {
  id: 'cust-eu',
  name: 'Muster GmbH',
  customer_type: 'eu_business',
  vat_number_validated: true,
  default_payment_terms: 30,
}

/** Synthetic non-EU business: export, single locked 0%. */
const EXPORT_CUSTOMER = {
  id: 'cust-export',
  name: 'Overseas Inc',
  customer_type: 'non_eu_business',
  vat_number_validated: false,
  default_payment_terms: 30,
}

// A real UUID: staging validates the lines with the web API's line schema.
const ARTICLE_ID = '0b9c1a2e-5d4f-4e6a-9b8c-7d6e5f4a3b21'

const ARTICLE = {
  id: ARTICLE_ID,
  name: 'Konsulttimme',
  unit: 'tim',
  price_excl_vat: 1200,
  vat_rate: 25,
  revenue_account: '3041',
  currency: 'SEK',
  active: true,
}

beforeEach(() => {
  vi.clearAllMocks()
})

/**
 * Queue order: customers → articles (prefill) → the builder's dry run
 * (company_settings → chart_of_accounts for the article's revenue account →
 * articles tenancy check) → period layers ×2 → pending_operations insert.
 */
function enqueueHappyPath(
  enqueue: (r: { data: unknown; error: unknown }) => void,
  customer: Record<string, unknown>,
  articleRows: Array<Record<string, unknown>>,
) {
  enqueue({ data: customer, error: null })
  enqueue({ data: articleRows, error: null })
  enqueue({ data: { vat_registered: true }, error: null })
  enqueue({ data: [{ account_number: '3041' }], error: null })
  enqueue({ data: articleRows.map((row) => ({ id: row.id, article_number: row.article_number ?? null })), error: null })
  enqueue({ data: null, error: null })
  enqueue({ data: null, error: null })
  enqueue({ data: { id: 'op-1' }, error: null })
}

describe('gnubok_create_invoice: article_id on items', () => {
  it('prefills description, unit, price, VAT and revenue account from the article', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueHappyPath(enqueue, CUSTOMER, [ARTICLE])

    const result = (await createInvoice.execute(
      {
        customer_id: 'cust-1',
        invoice_date: '2026-05-12',
        items: [{ article_id: ARTICLE_ID, quantity: 3 }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { items: Array<Record<string, unknown>>; total?: number } }

    expect(result.staged).toBe(true)
    expect(result.preview.items[0]).toMatchObject({
      article_id: ARTICLE_ID,
      description: 'Konsulttimme',
      unit: 'tim',
      unit_price: 1200,
      vat_rate: 25,
      revenue_account: '3041',
      line_total: 3600,
    })
    expect(result.preview.total).toBe(4500)
  })

  it('lets explicit line values win over the article', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueHappyPath(enqueue, CUSTOMER, [ARTICLE])

    const result = (await createInvoice.execute(
      {
        customer_id: 'cust-1',
        invoice_date: '2026-05-12',
        items: [{ article_id: ARTICLE_ID, quantity: 1, description: 'Rabatterad timme', unit_price: 800 }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { items: Array<Record<string, unknown>>; total?: number } }

    expect(result.staged).toBe(true)
    expect(result.preview.items[0]).toMatchObject({
      description: 'Rabatterad timme',
      unit_price: 800,
      unit: 'tim',
      vat_rate: 25,
    })
    expect(result.preview.total).toBe(1000)
  })

  it('does NOT adopt the article domestic rate for a reverse-charge EU customer', async () => {
    // The skeptic counterexample: {article_id, quantity} to a VIES-validated
    // German GmbH. The article's 25% is in the PERMITTED set (taxed-where-
    // performed widening) so a naive prefill would sail through the gate and
    // book Swedish VAT onto a reverse-charge invoice. The default set for this
    // customer is a single locked 0%, so the article rate must not be adopted.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueHappyPath(enqueue, EU_CUSTOMER, [ARTICLE])

    const result = (await createInvoice.execute(
      {
        customer_id: 'cust-eu',
        invoice_date: '2026-05-12',
        items: [{ article_id: ARTICLE_ID, quantity: 10 }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as {
      staged: boolean
      preview: { items: Array<Record<string, unknown>>; total?: number; vat_amount?: number; vat_treatment?: string }
    }

    expect(result.staged).toBe(true)
    expect(result.preview.items[0]).toMatchObject({ vat_rate: 0, unit_price: 1200 })
    expect(result.preview.vat_amount).toBe(0)
    expect(result.preview.total).toBe(12000)
    expect(result.preview.vat_treatment).toBe('reverse_charge')
  })

  it('does NOT adopt the article domestic rate for an export customer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueHappyPath(enqueue, EXPORT_CUSTOMER, [ARTICLE])

    const result = (await createInvoice.execute(
      {
        customer_id: 'cust-export',
        invoice_date: '2026-05-12',
        items: [{ article_id: ARTICLE_ID, quantity: 2 }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { vat_amount?: number; total?: number; vat_treatment?: string } }

    expect(result.staged).toBe(true)
    expect(result.preview.vat_amount).toBe(0)
    expect(result.preview.total).toBe(2400)
    expect(result.preview.vat_treatment).toBe('export')
  })

  // ML 6 kap. 58-59 §§: a private customer outside the EU whose services are
  // supplied abroad. Only service lines take 0 %; a goods article's line keeps
  // its own, domestic rate.
  const ABROAD_CUSTOMER = {
    id: 'cust-abroad',
    name: 'Alex Example',
    customer_type: 'individual',
    country: 'US',
    vat_number_validated: false,
    services_supplied_abroad: true,
    default_payment_terms: 30,
  }

  it('adopts a goods article rate for a customer whose services are supplied abroad', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // 12 %, not the 25 % fallback: the article's own rate is what is adopted.
    enqueueHappyPath(enqueue, ABROAD_CUSTOMER, [{ ...ARTICLE, name: 'Matkasse', type: 'vara', vat_rate: 12 }])

    const result = (await createInvoice.execute(
      { customer_id: 'cust-abroad', invoice_date: '2026-12-04', items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { items: Array<Record<string, unknown>>; vat_amount?: number; vat_treatment?: string } }

    expect(result.staged).toBe(true)
    expect(result.preview.items[0]).toMatchObject({ vat_rate: 12 })
    expect(result.preview.vat_amount).toBe(144)
    expect(result.preview.vat_treatment).toBe('standard_25')
  })

  it('keeps a service article on 0 % (export) for a customer whose services are supplied abroad', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const service = { ...ARTICLE, type: 'tjanst' }
    enqueue({ data: ABROAD_CUSTOMER, error: null })
    enqueue({ data: [service], error: null }) // articles (prefill)
    enqueue({ data: { vat_registered: true }, error: null }) // company_settings
    enqueue({ data: [{ id: ARTICLE_ID, type: 'tjanst' }], error: null }) // article types for a line without a rate
    enqueue({ data: [{ account_number: '3041' }], error: null })
    enqueue({ data: [{ id: ARTICLE_ID, article_number: null }], error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { id: 'op-1' }, error: null })

    const result = (await createInvoice.execute(
      { customer_id: 'cust-abroad', invoice_date: '2026-12-04', items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { items: Array<Record<string, unknown>>; vat_amount?: number; vat_treatment?: string } }

    expect(result.staged).toBe(true)
    expect(result.preview.items[0]).toMatchObject({ vat_rate: 0 })
    expect(result.preview.vat_amount).toBe(0)
    expect(result.preview.vat_treatment).toBe('export')
  })

  it('still honors an explicit line vat_rate for a foreign customer (taxed where performed)', async () => {
    // A Stockholm hotel night sold to a German company legitimately carries
    // 12%: the explicit-line escape hatch must survive the adoption guard.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueHappyPath(enqueue, EU_CUSTOMER, [{ ...ARTICLE, name: 'Hotellnatt', vat_rate: 12, price_excl_vat: 1000 }])

    const result = (await createInvoice.execute(
      {
        customer_id: 'cust-eu',
        invoice_date: '2026-05-12',
        items: [{ article_id: ARTICLE_ID, quantity: 2, vat_rate: 12 }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { total?: number } }

    expect(result.staged).toBe(true)
    expect(result.preview.total).toBe(2240)
  })

  it('refuses an article_id that does not exist in this company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: CUSTOMER, error: null })
    enqueue({ data: [], error: null }) // articles fetch: no company-scoped hit

    await expect(
      createInvoice.execute(
        {
          customer_id: 'cust-1',
          items: [{ article_id: 'art-other-company', quantity: 1 }],
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/not found in this company/)
  })

  it('refuses a deactivated article', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: CUSTOMER, error: null })
    enqueue({ data: [{ ...ARTICLE, active: false }], error: null })

    await expect(
      createInvoice.execute(
        {
          customer_id: 'cust-1',
          items: [{ article_id: ARTICLE_ID, quantity: 1 }],
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/deactivated/)
  })

  it('refuses amount_only on a row whose article is a vara: goods print their quantity', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: CUSTOMER, error: null })
    enqueue({ data: [{ ...ARTICLE, type: 'vara' }], error: null })

    await expect(
      createInvoice.execute(
        { customer_id: CUSTOMER.id, items: [{ article_id: ARTICLE_ID, quantity: 1, amount_only: true }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('vara'),
      issues: [expect.objectContaining({ field: 'items.0.amount_only' })],
    })
  })

  it('refuses a price prefill when the article is priced in another currency', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: CUSTOMER, error: null })
    enqueue({ data: [{ ...ARTICLE, currency: 'EUR' }], error: null })

    await expect(
      createInvoice.execute(
        {
          customer_id: 'cust-1',
          items: [{ article_id: ARTICLE_ID, quantity: 1 }],
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/priced in EUR/)
  })

  it('answers every article refusal with a code the agent can act on, never UNKNOWN_ERROR', async () => {
    // The agent reads the envelope toToolError builds; a plain Error here
    // reached it as UNKNOWN_ERROR, "Försök igen", which no retry fixes.
    const refusalOf = async (items: Record<string, unknown>[], articleRows: unknown[]) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: CUSTOMER, error: null })
      enqueue({ data: articleRows, error: null })
      try {
        await createInvoice.execute({ customer_id: 'cust-1', items }, 'company-1', 'user-1', supabase as never)
      } catch (err) {
        return toToolError(err, { toolName: 'gnubok_create_invoice' }).error
      }
      throw new Error('gnubok_create_invoice should have refused')
    }
    const articleLine = [{ article_id: ARTICLE_ID, quantity: 1 }]

    expect(await refusalOf([{ article_id: 'art-other-company', quantity: 1 }], []))
      .toMatchObject({ code: 'INVOICE_CREATE_ARTICLE_INVALID', retryable: false })
    expect(await refusalOf(articleLine, [{ ...ARTICLE, active: false }])).toMatchObject({
      code: 'VALIDATION_ERROR',
      message_sv: 'items.0.article_id: Artikeln är inaktiverad. Aktivera den eller ta bort den från raden.',
    })
    expect(await refusalOf(articleLine, [{ ...ARTICLE, price_excl_vat: null }])).toMatchObject({
      code: 'VALIDATION_ERROR',
      message_sv: 'items.0.unit_price: Artikeln har inget pris. Ange priset på raden.',
    })
    expect(await refusalOf(articleLine, [{ ...ARTICLE, currency: 'EUR' }])).toMatchObject({
      code: 'VALIDATION_ERROR',
      message_sv: 'items.0.unit_price: Artikelns pris är i EUR, fakturan i SEK. Ange priset på raden eller byt valuta.',
    })
    expect(await refusalOf([{ line_type: 'text', description: 'Not', article_id: ARTICLE_ID, quantity: 0 }], [ARTICLE])).toMatchObject({
      code: 'VALIDATION_ERROR',
      message_sv: 'items.0.article_id: En textrad kan inte ha en artikel.',
    })
  })

  it('accepts a foreign-currency article when the line sets unit_price explicitly', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueHappyPath(enqueue, CUSTOMER, [{ ...ARTICLE, currency: 'EUR' }])

    const result = (await createInvoice.execute(
      {
        customer_id: 'cust-1',
        invoice_date: '2026-05-12',
        items: [{ article_id: ARTICLE_ID, quantity: 1, unit_price: 950 }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { total?: number } }

    expect(result.staged).toBe(true)
    expect(result.preview.total).toBe(1187.5)
  })

  it('still requires description, unit and unit_price on a line without article_id', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: CUSTOMER, error: null })

    await expect(
      createInvoice.execute(
        {
          customer_id: 'cust-1',
          items: [{ quantity: 1 }],
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/description is required/)
  })

  it('says on its items when description, unit and unit_price are required, and refuses a line without each', async () => {
    // The line schema requires only quantity; a product line without any of
    // the three was refused at staging, so the items say when they are
    // required (an article fills them, a text row has none).
    const items = (createInvoice.inputSchema.properties as Record<string, unknown>).items as { description?: string }
    expect(items.description).toMatch(/Product lines need description, unit, unit_price unless article_id fills them/)

    const line = { description: 'Konsulttimme', quantity: 1, unit: 'tim', unit_price: 1200 }
    for (const [field, refusal] of [
      ['description', /description is required/],
      ['unit', /unit is required/],
      ['unit_price', /unit_price is required/],
    ] as const) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: CUSTOMER, error: null })
      const { [field]: _omitted, ...withoutField } = line
      void _omitted
      await expect(
        createInvoice.execute(
          { customer_id: 'cust-1', items: [withoutField] },
          'company-1',
          'user-1',
          supabase as never,
        ),
      ).rejects.toThrow(refusal)
    }
  })
})

describe('gnubok_create_invoice: free-text rows (issue #1642 follow-up)', () => {
  it('declares line_type and revenue_account on items so agents know they exist', () => {
    const items = (createInvoice.inputSchema.properties as Record<string, unknown>).items as {
      items: { properties: Record<string, unknown> }
    }
    expect(items.items.properties.line_type).toBeDefined()
    expect(items.items.properties.revenue_account).toBeDefined()
  })

  it('accepts a text spacer row without amounts and keeps it out of the totals', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // No article on any line: customers, the builder's company_settings,
    // period layers x2, pending_operations.
    enqueue({ data: CUSTOMER, error: null })
    enqueue({ data: { vat_registered: true }, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: null, error: null })
    enqueue({ data: { id: 'op-text-1' }, error: null })

    const result = (await createInvoice.execute(
      {
        customer_id: 'cust-1',
        invoice_date: '2026-05-12',
        items: [
          { line_type: 'text', description: 'Avser sprint 12', quantity: 0 },
          { description: 'Konsultation', quantity: 2, unit: 'tim', unit_price: 1000, vat_rate: 25 },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { items: Array<Record<string, unknown>>; subtotal: number; vat_amount: number; total: number } }

    expect(result.staged).toBe(true)
    // The text row is normalized to the zeroed stored shape and contributes
    // nothing to the totals (the builder's text-row rule, same as the commit).
    expect(result.preview.items[0]).toMatchObject({ line_type: 'text', quantity: 0, unit_price: 0, line_total: 0 })
    expect(result.preview.subtotal).toBe(2000)
    expect(result.preview.vat_amount).toBe(500)
    expect(result.preview.total).toBe(2500)
  })
})

describe('gnubok_create_invoice: article line text follows the customer language (crm#1084)', () => {
  const BILINGUAL = { ...ARTICLE, name_en: 'Consulting hour', article_number: 'A-100' }

  async function stage(customer: Record<string, unknown>, article: Record<string, unknown>, line: Record<string, unknown> = {}) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueHappyPath(enqueue, customer, [article])
    return (await createInvoice.execute(
      {
        customer_id: customer.id,
        invoice_date: '2026-05-12',
        items: [{ article_id: ARTICLE_ID, quantity: 1, ...line }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: { items: Array<Record<string, unknown>> } }
  }

  it('takes the English name for a customer whose language is en', async () => {
    const result = await stage({ ...EU_CUSTOMER, language: 'en' }, BILINGUAL)
    expect(result.staged).toBe(true)
    expect(result.preview.items[0]).toMatchObject({ description: 'Consulting hour', article_id: ARTICLE_ID })
  })

  it('keeps the Swedish name for a Swedish-language customer', async () => {
    const result = await stage({ ...CUSTOMER, language: 'sv' }, BILINGUAL)
    expect(result.preview.items[0]).toMatchObject({ description: 'Konsulttimme' })
  })

  it('falls back to the Swedish name when the article has no English name', async () => {
    const result = await stage({ ...EU_CUSTOMER, language: 'en' }, { ...ARTICLE, name_en: null })
    expect(result.preview.items[0]).toMatchObject({ description: 'Konsulttimme' })
  })

  it("never overrides the agent's own description", async () => {
    const result = await stage({ ...EU_CUSTOMER, language: 'en' }, BILINGUAL, { description: 'Senior consulting, May' })
    expect(result.preview.items[0]).toMatchObject({ description: 'Senior consulting, May' })
  })
})
