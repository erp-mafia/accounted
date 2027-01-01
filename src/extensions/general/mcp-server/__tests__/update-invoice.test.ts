import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingOperation } from '@/types'
import { createQueuedMockSupabase, makeCustomer } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { OPERATION_RISK_TIERS } from '@/lib/pending-operations/risk-tiers'
import { tools, isDefaultCatalogTool } from '../server'

const INVOICE_ID = '22222222-2222-4222-8222-222222222222'
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111'
const ARTICLE_ID = '44444444-4444-4444-8444-444444444444'
const tool = () => tools.find((candidate) => candidate.name === 'gnubok_update_invoice')!

function draftInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: INVOICE_ID,
    invoice_number: null,
    status: 'draft',
    document_type: 'invoice',
    journal_entry_id: null,
    is_self_billed: false,
    credited_invoice_id: null,
    total: 12500,
    currency: 'SEK',
    customer_id: CUSTOMER_ID,
    customer: { name: 'Acme AB' },
    ...overrides,
  }
}

/** Only the VAT-rule columns the items branch selects. */
const CUSTOMER = { customer_type: 'swedish_business', vat_number_validated: false }
/** VIES-validated EU business: reverse charge, single locked 0%. */
const EU_CUSTOMER = { customer_type: 'eu_business', vat_number_validated: true }
/** Non-EU business: export, single locked 0%. */
const EXPORT_CUSTOMER = { customer_type: 'non_eu_business', vat_number_validated: false }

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

/** What the draft holds today: an article line booked to 3041 at 25%. */
const CURRENT_ROWS = [
  {
    line_type: 'product',
    description: 'Konsulttimme',
    quantity: 1,
    unit: 'tim',
    unit_price: 1200,
    line_total: 1200,
    vat_rate: 25,
    revenue_account: '3041',
    article_id: ARTICLE_ID,
  },
]

type StagedResult = {
  staged: boolean
  preview: Record<string, unknown> & {
    items?: Array<Record<string, unknown>>
    current_items?: Array<Record<string, unknown>>
    changes?: { items?: Array<Record<string, unknown>> }
  }
}

/** Queue order for an items edit: invoices, customers, [articles], invoice_items snapshot, pending_operations. */
function enqueueItemsEdit(
  enqueue: (r: { data: unknown; error?: unknown }) => void,
  customer: Record<string, unknown>,
  articleRows: Array<Record<string, unknown>> | null,
  currentRows: Array<Record<string, unknown>> = CURRENT_ROWS,
) {
  enqueue({ data: draftInvoice() })
  enqueue({ data: customer })
  if (articleRows) enqueue({ data: articleRows })
  enqueue({ data: currentRows })
  enqueue({ data: { id: 'op-invoice-2' } })
}

describe('gnubok_update_invoice: registration', () => {
  it('is a strict, staged invoices:draft tool at medium risk', () => {
    expect(tool()).toBeDefined()
    expect(tool().inputSchema.additionalProperties).toBe(false)
    expect(tool().annotations.readOnlyHint).toBe(false)
    expect(tool().annotations.destructiveHint).toBe(false)
    expect(tool().annotations.idempotentHint).toBe(true)
    // Default catalog (issue #2748): a search-only WRITE is unreachable from
    // the claude.ai connector. The pre-read stays search-only, so the tool
    // must tell the agent to reach it through the bridge.
    expect(isDefaultCatalogTool(tool())).toBe(true)
    expect(tool().description).toContain('gnubok_call_tool')
    expect(tool().description.length).toBeLessThanOrEqual(280)
    expect(TOOL_SCOPE_MAP.gnubok_update_invoice).toBe('invoices:draft')
    expect(OPERATION_RISK_TIERS.update_invoice).toBe('medium')
  })

  it('returns the staged-operation envelope (staged completion signal)', () => {
    const schema = tool().outputSchema as { properties?: Record<string, unknown>; required?: string[] }
    expect(schema?.properties?.staged).toBeDefined()
    expect(schema?.required).toContain('staged')
  })

  it('keeps its description within the 280-char budget and declares staging', () => {
    expect(tool().description.length).toBeLessThanOrEqual(280)
    expect(tool().description).toMatch(/stag(e|ing)/i)
  })

  it('points the agent at the round-trip read tool and states the replace semantics', () => {
    expect(tool().description).toMatch(/FULL REPLACE/)
    expect(tool().description).toContain('gnubok_get_invoice')
    const items = (tool().inputSchema.properties as Record<string, { description?: string }>).items
    expect(items.description).toMatch(/FULL REPLACE/)
    expect(items.description).toContain('gnubok_get_invoice')
  })

  it('accepts article_id on a line with the same optional shape as gnubok_create_invoice', () => {
    const items = (tool().inputSchema.properties as Record<string, unknown>).items as {
      items: { properties: Record<string, unknown>; required: string[] }
    }
    expect(items.items.properties.article_id).toBeDefined()
    expect(items.items.required).toEqual(['quantity'])
    const create = tools.find((candidate) => candidate.name === 'gnubok_create_invoice')!
    const createItems = (create.inputSchema.properties as Record<string, unknown>).items as {
      items: { required: string[] }
    }
    expect(items.items.required).toEqual(createItems.items.required)
  })

  it('declares the full round-trip line shape (text, ROT/RUT, accrual, account override)', () => {
    // A schema-conformant agent constructs arguments from the declared
    // properties: anything undeclared is silently dropped on pass-back, which
    // is exactly the silent-rebooking class issue #1642 reports.
    const items = (tool().inputSchema.properties as Record<string, unknown>).items as {
      items: { properties: Record<string, unknown> }
    }
    for (const key of [
      'line_type',
      'revenue_account',
      'deduction_type',
      'labor_hours',
      'work_type',
      'housing_designation',
      'apartment_number',
      'brf_org_number',
      'accrual_period_start',
      'accrual_period_end',
      'accrual_balance_account',
    ]) {
      expect(items.items.properties[key], key).toBeDefined()
    }
  })

  it('does not accept structural or server-controlled fields', () => {
    const properties = tool().inputSchema.properties as Record<string, unknown>
    for (const forbidden of ['customer_id', 'currency', 'document_type', 'invoice_number', 'status']) {
      expect(properties, `must not expose ${forbidden}`).not.toHaveProperty(forbidden)
    }
  })
})

describe('gnubok_update_invoice: validation and staging', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('requires invoice_id', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute({ notes: 'x' }, 'company-1', 'user-1', supabase as never),
    ).rejects.toThrow(/invoice_id/i)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('requires at least one changed field', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, dry_run: true },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/at least one/i)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it("refuses a design the company does not have before staging, and stages its own", async () => {
    const DESIGN_ID = '55555555-5555-4555-8555-555555555555'
    const update = (supabase: unknown, invoice_design_id: string | null) =>
      tool().execute({ invoice_id: INVOICE_ID, invoice_design_id }, 'company-1', 'user-1', supabase as never)

    for (const id of [DESIGN_ID, 'Webbutiken']) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: draftInvoice() })
      enqueue({ data: null })
      await expect(update(supabase, id)).rejects.toThrow(/no such invoice design/i)
      expect(supabase.from).not.toHaveBeenCalledWith('pending_operations')
    }

    const own = createQueuedMockSupabase()
    own.enqueue({ data: draftInvoice() })
    own.enqueue({ data: { id: DESIGN_ID, name: 'Webbutiken' } })
    own.enqueue({ data: { id: 'op-invoice-2' } })
    expect(await update(own.supabase, DESIGN_ID)).toMatchObject({ staged: true, preview: { invoice_design_name: 'Webbutiken' } })
    const standard = createQueuedMockSupabase()
    standard.enqueue({ data: draftInvoice() })
    standard.enqueue({ data: { id: 'op-invoice-2' } })
    expect(await update(standard.supabase, null)).toMatchObject({ staged: true, preview: { invoice_design_name: null } })
  })

  it('rejects an empty items array (full-replace needs at least one line)', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/non-empty/i)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('rejects an item without a quantity before querying', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute(
        {
          invoice_id: INVOICE_ID,
          items: [{ description: 'Konsultation', unit: 'tim', unit_price: 1000 }],
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/quantity/i)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('fails when the invoice is outside the selected company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, notes: 'Ny anteckning' },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/not found/i)
  })

  it.each([
    ['sent invoice', { status: 'sent' }],
    ['paid invoice', { status: 'paid' }],
    ['draft with a posted verifikat', { journal_entry_id: 'je-1' }],
    ['self-billed draft', { is_self_billed: true }],
    ['credit-note draft', { credited_invoice_id: '33333333-3333-4333-8333-333333333333' }],
  ])('refuses a %s at staging time', async (_label, overrides) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice(overrides) })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, notes: 'Ny anteckning' },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/not an editable draft/i)
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('refuses an items edit on a non-draft before touching customer or articles', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice({ status: 'sent' }) })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/not an editable draft/i)
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('returns a dry-run preview without staging', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, due_date: '2026-08-31', dry_run: true },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; dry_run?: boolean; preview: Record<string, unknown> }

    expect(result.staged).toBe(false)
    expect(result.dry_run).toBe(true)
    expect(result.preview).toMatchObject({
      invoice_id: INVOICE_ID,
      customer_name: 'Acme AB',
      changes: { due_date: '2026-08-31' },
    })
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('stages a header edit for approval with exactly one read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: { id: 'op-invoice-1' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, notes: 'Uppdaterad anteckning' },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; operation_id?: string; risk_level: string; preview: Record<string, unknown> }

    expect(result).toMatchObject({
      staged: true,
      operation_id: 'op-invoice-1',
      risk_level: 'medium',
    })
    expect(supabase.from).toHaveBeenCalledTimes(2)
    expect(supabase.from).toHaveBeenNthCalledWith(2, 'pending_operations')
    // No line snapshot on a header-only edit: nothing is replaced.
    expect(result.preview.items).toBeUndefined()
    expect(result.preview.current_items).toBeUndefined()
  })

  // crm#1202: an agent read status 'draft' in the preview as "the edit
  // turned my open quote into a draft". The preview now names the quote's
  // decision, and the next step fits a quote.
  it('stages a quote edit that names the quote, keeps its decision and points at sending it', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice({ invoice_number: 'OF-001', document_type: 'quote', quote_status: 'open' }) })
    enqueue({ data: { id: 'op-quote-1' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, notes: 'Ny text' },
      'company-1',
      'user-1',
      supabase as never,
    )) as { staged: boolean; preview: Record<string, unknown>; next: { tool: string; description: string } }

    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject({ status: 'draft', document_type: 'quote', quote_status: 'open' })
    expect(result.next.tool).toBe('gnubok_send_invoice')
    expect(result.next.description).toContain('quote_status is unchanged')
    expect(result.next.description).toContain('never books')
    const row = findCall('pending_operations', 'insert')![0] as { title: string; params: { changes: Record<string, unknown> } }
    expect(row.title).toBe('Uppdatera offert: Acme AB')
    // The edit carries no lifecycle field: the executor cannot move the quote.
    expect(row.params.changes).not.toHaveProperty('status')
    expect(row.params.changes).not.toHaveProperty('quote_status')
  })

  it('keeps the invoice wording and preview shape for a plain draft', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: { id: 'op-invoice-9' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, notes: 'x' },
      'company-1',
      'user-1',
      supabase as never,
    )) as { preview: Record<string, unknown>; next: { tool: string; description: string } }

    expect(result.preview.document_type).toBeUndefined()
    expect(result.preview.quote_status).toBeUndefined()
    expect(result.next.description).toContain('Send it with gnubok_send_invoice')
    expect((findCall('pending_operations', 'insert')![0] as { title: string }).title).toBe('Uppdatera fakturautkast: Acme AB')
  })

  it('stages a QR mode change, and null as the way back to the company default', async () => {
    for (const qrMode of ['bank_app', null]) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: draftInvoice() })
      enqueue({ data: { id: 'op-invoice-1' } })

      const result = (await tool().execute(
        { invoice_id: INVOICE_ID, qr_mode: qrMode },
        'company-1',
        'user-1',
        supabase as never,
      )) as { staged: boolean; preview: { changes?: Record<string, unknown> } }

      expect(result.staged, String(qrMode)).toBe(true)
      expect(result.preview.changes).toEqual({ qr_mode: qrMode })
    }
  })

  it('refuses a QR mode that is not a mode before querying', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      tool().execute({ invoice_id: INVOICE_ID, qr_mode: 'all_three' }, 'company-1', 'user-1', supabase as never),
    ).rejects.toThrow(/qr_mode/)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('stages a full item replace with the effective booking and the lines being replaced', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, null)

    const result = (await tool().execute(
      {
        invoice_id: INVOICE_ID,
        items: [
          { description: 'Konsultation', quantity: 2, unit: 'tim', unit_price: 1000, vat_rate: 25 },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject({
      invoice_id: INVOICE_ID,
      items_replace: true,
      item_count: 1,
      currency: 'SEK',
      subtotal: 2000,
      vat_amount: 500,
      total: 2500,
    })
    // The approver sees the per-line booking, not only a row count: a line
    // without an article books by VAT treatment (revenue_account null).
    expect(result.preview.items?.[0]).toEqual({
      line_type: 'product',
      description: 'Konsultation',
      quantity: 2,
      unit: 'tim',
      unit_price: 1000,
      line_total: 2000,
      vat_rate: 25,
      revenue_account: null,
      article_id: null,
      deduction_type: null,
      accrual_period_start: null,
      accrual_period_end: null,
    })
    // ... next to what the replace deletes (the 3041 article line), with the
    // ROT/RUT and periodisering markers the approver needs to see a removal.
    expect(result.preview.current_items).toEqual(
      CURRENT_ROWS.map((row) => ({
        ...row,
        discount_percent: 0,
        deduction_type: null,
        accrual_period_start: null,
        accrual_period_end: null,
      })),
    )
    expect(supabase.from).toHaveBeenNthCalledWith(1, 'invoices')
    expect(supabase.from).toHaveBeenNthCalledWith(2, 'customers')
    expect(supabase.from).toHaveBeenNthCalledWith(3, 'invoice_items')
    expect(supabase.from).toHaveBeenNthCalledWith(4, 'pending_operations')
    expect(supabase.from).toHaveBeenCalledTimes(4)
  })

  it('applies the customer default VAT rate to a line that omits vat_rate', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, null)

    const result = (await tool().execute(
      {
        invoice_id: INVOICE_ID,
        items: [{ description: 'Konsultation', quantity: 1, unit: 'tim', unit_price: 1000 }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.preview.items?.[0]).toMatchObject({ vat_rate: 25, line_total: 1000 })
    expect(result.preview.total).toBe(1250)
  })

  it('fails when the draft customer is gone (VAT rules cannot be resolved)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: null, error: { code: 'PGRST116', message: 'no rows' } })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ description: 'Rad', quantity: 1, unit: 'st', unit_price: 100 }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/customer not found/i)
    expect(supabase.from).toHaveBeenCalledTimes(2)
  })
})

describe('gnubok_update_invoice: a draft that states its own VAT treatment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // gnubok_create_invoice can state a goods export (delivery_country); the
  // commit keeps that statement and judges the new lines by it, so the
  // staged preview has to as well.
  const goodsToNorway = { vat_treatment_override: 'export', delivery_country: 'NO' }

  it('previews 0 %, the rate the stored goods export gives, not the Swedish buyer\'s 25 %', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice(goodsToNorway) })
    enqueue({ data: CUSTOMER })
    enqueue({ data: CURRENT_ROWS })
    enqueue({ data: { id: 'op-invoice-2' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [{ description: 'Tapetrulle', quantity: 2, unit: 'st', unit_price: 500 }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.preview.items?.[0]).toMatchObject({ vat_rate: 0, line_total: 1000 })
    expect(result.preview.total).toBe(1000)
    expect(result.preview).not.toHaveProperty('vat_warnings')
  })

  it('does not adopt a 25 % article rate on the goods export: the line is 0 %', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice(goodsToNorway) })
    enqueue({ data: CUSTOMER })
    enqueue({ data: [ARTICLE] })
    enqueue({ data: CURRENT_ROWS })
    enqueue({ data: { id: 'op-invoice-2' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.preview.items?.[0]).toMatchObject({ vat_rate: 0, line_total: 1200 })
    expect(result.preview.total).toBe(1200)
  })

  it('refuses Swedish VAT on a line of the goods export at staging, not at approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice(goodsToNorway) })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ description: 'Tapetrulle', quantity: 2, unit: 'st', unit_price: 500, vat_rate: 25 }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/VAT rate 25% is not allowed/)
    expect(supabase.from).toHaveBeenCalledTimes(2)
  })
})

describe('gnubok_update_invoice: article_id on items (issue #1642)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('prefills description, unit, price, VAT and revenue account from the article', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, [ARTICLE])

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 2 }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    const expected = {
      article_id: ARTICLE_ID,
      description: 'Konsulttimme',
      unit: 'tim',
      unit_price: 1200,
      vat_rate: 25,
      revenue_account: '3041',
    }
    // Both what the executor will write (params.changes.items) and what the
    // approver sees (preview.items) carry the article linkage: the quantity
    // fix no longer rebooks 3041 to the VAT-derived default.
    expect(result.preview.changes?.items?.[0]).toMatchObject(expected)
    expect(result.preview.items?.[0]).toMatchObject({ ...expected, quantity: 2, line_total: 2400 })
    expect(result.preview.total).toBe(3000)
    expect(supabase.from).toHaveBeenNthCalledWith(1, 'invoices')
    expect(supabase.from).toHaveBeenNthCalledWith(2, 'customers')
    expect(supabase.from).toHaveBeenNthCalledWith(3, 'articles')
    expect(supabase.from).toHaveBeenNthCalledWith(4, 'invoice_items')
    expect(supabase.from).toHaveBeenNthCalledWith(5, 'pending_operations')
  })

  it("takes the article's English name for an English-language customer, the Swedish one otherwise (crm#1084)", async () => {
    const bilingual = { ...ARTICLE, name_en: 'Consulting hour' }
    for (const [customer, expected] of [
      [{ ...EU_CUSTOMER, language: 'en' }, 'Consulting hour'],
      [{ ...CUSTOMER, language: 'sv' }, 'Konsulttimme'],
    ] as const) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueueItemsEdit(enqueue, customer, [bilingual])
      const result = (await tool().execute(
        { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
        'company-1',
        'user-1',
        supabase as never,
      )) as StagedResult
      expect(result.preview.changes?.items?.[0]).toMatchObject({ description: expected })
    }

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, { ...EU_CUSTOMER, language: 'en' }, [{ ...ARTICLE, name_en: null }])
    const fallback = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult
    expect(fallback.preview.changes?.items?.[0]).toMatchObject({ description: 'Konsulttimme' })
  })

  it('lets explicit line values win over the article', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, [ARTICLE])

    const result = (await tool().execute(
      {
        invoice_id: INVOICE_ID,
        items: [
          { article_id: ARTICLE_ID, quantity: 1, description: 'Rabatterad timme', unit_price: 800, revenue_account: '3051' },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.preview.items?.[0]).toMatchObject({
      description: 'Rabatterad timme',
      unit_price: 800,
      unit: 'tim',
      vat_rate: 25,
      revenue_account: '3051',
      article_id: ARTICLE_ID,
    })
    expect(result.preview.total).toBe(1000)
  })

  it('does NOT adopt the article domestic rate for a reverse-charge EU customer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, EU_CUSTOMER, [ARTICLE])

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 10 }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    expect(result.preview.items?.[0]).toMatchObject({ vat_rate: 0, unit_price: 1200, revenue_account: '3041' })
    expect(result.preview.vat_amount).toBe(0)
    expect(result.preview.total).toBe(12000)
  })

  it('does NOT adopt the article domestic rate for an export customer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, EXPORT_CUSTOMER, [ARTICLE])

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 2 }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.preview.items?.[0]).toMatchObject({ vat_rate: 0 })
    expect(result.preview.vat_amount).toBe(0)
    expect(result.preview.total).toBe(2400)
  })

  it('gates the effective rate against the permitted set at staging, not at approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        {
          invoice_id: INVOICE_ID,
          // 19% is not a Swedish VAT rate for any customer type: the agent
          // gets the error here instead of a failed approval later.
          items: [{ description: 'Konsultation', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 19 }],
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/not allowed/)
    expect(supabase.from).not.toHaveBeenCalledWith('pending_operations')
  })

  it('refuses an article_id that does not exist in this company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: CUSTOMER })
    enqueue({ data: [] }) // articles: no company-scoped hit

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/gnubok_list_articles/)
  })

  it('refuses a deactivated article', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: CUSTOMER })
    enqueue({ data: [{ ...ARTICLE, active: false }] })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/deactivated/)
  })

  it('refuses a price prefill from an article in another currency than the draft', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() }) // SEK draft
    enqueue({ data: CUSTOMER })
    enqueue({ data: [{ ...ARTICLE, currency: 'EUR', price_excl_vat: 100 }] })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ article_id: ARTICLE_ID, quantity: 1 }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/priced in EUR but the invoice is in SEK/)
  })

  it('still requires description, unit and unit_price on a line without an article', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ quantity: 1, unit: 'st', unit_price: 100 }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/description is required/)
  })

  it('says on its items when description, unit and unit_price are required, as the refusal applies them', async () => {
    // The line schema requires only quantity, so its items say when the
    // other three are required: a line without a unit is refused at staging.
    const items = (tool().inputSchema.properties as Record<string, unknown>).items as { description?: string }
    expect(items.description).toMatch(/Product lines need description, unit, unit_price unless article_id fills them/)

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ description: 'Konsulttimme', quantity: 1, unit_price: 100 }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/unit is required/)
  })
})

describe('gnubok_update_invoice: free-text rows (round-trip, issue #1642)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('accepts a text spacer row passed back from gnubok_get_invoice (quantity 0)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, null)

    const result = (await tool().execute(
      {
        invoice_id: INVOICE_ID,
        items: [
          // Exactly the shape gnubok_get_invoice returns for a web-created
          // spacer row (build-invoice-write stores quantity 0, unit '', price 0).
          { line_type: 'text', description: 'Avser sprint 12', quantity: 0, unit: '', unit_price: 0, vat_rate: 0 },
          { description: 'Konsultation', quantity: 2, unit: 'tim', unit_price: 1000, vat_rate: 25 },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    // Totals exclude the text row (commitCreateInvoice billableItems parity).
    expect(result.preview).toMatchObject({ subtotal: 2000, vat_amount: 500, total: 2500, item_count: 2 })
    expect(result.preview.items?.[0]).toMatchObject({
      line_type: 'text',
      description: 'Avser sprint 12',
      quantity: 0,
      line_total: 0,
      vat_rate: 0,
    })
    // The staged params keep the row so the FULL REPLACE does not delete it.
    expect(result.preview.changes?.items?.[0]).toMatchObject({ line_type: 'text', description: 'Avser sprint 12' })
  })

  it('does not require description, unit or unit_price on a text row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, null)

    const result = (await tool().execute(
      {
        invoice_id: INVOICE_ID,
        items: [
          { line_type: 'text', quantity: 0 },
          { description: 'Konsultation', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    expect(result.preview.items?.[0]).toMatchObject({ line_type: 'text', description: '', line_total: 0 })
  })

  it('skips the permitted-VAT gate for text rows (0% is not a real supply)', async () => {
    // A domestic draft's text row comes back with vat_rate 0: the gate must
    // not treat it as a zero-rated product line.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, null)

    const result = (await tool().execute(
      {
        invoice_id: INVOICE_ID,
        items: [
          { line_type: 'text', description: 'Mellanrubrik', quantity: 0, unit: '', unit_price: 0, vat_rate: 0 },
          { description: 'Konsultation', quantity: 1, unit: 'tim', unit_price: 100, vat_rate: 25 },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    expect(result.preview.vat_amount).toBe(25)
  })

  it('rejects a text row carrying article_id', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        {
          invoice_id: INVOICE_ID,
          items: [{ line_type: 'text', article_id: ARTICLE_ID, quantity: 0 }],
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toThrow(/text row cannot carry article_id/)
  })
})

describe('gnubok_update_invoice: ROT/RUT round trip (issue #1642)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  /** A ROT line exactly as gnubok_get_invoice returns it from a web-created draft. */
  const ROT_LINE = {
    description: 'Elarbete',
    quantity: 10,
    unit: 'tim',
    unit_price: 800,
    vat_rate: 25,
    deduction_type: 'rot',
    labor_hours: 10,
    work_type: 'EL',
    housing_designation: 'Almgren 1:23',
    apartment_number: null,
    brf_org_number: null,
  }

  it('stages a ROT line pass-back with the deduction visible to the approver', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // The draft carries the personnummer as ciphertext: staging only checks
    // presence and must never stage or return it.
    enqueue({ data: draftInvoice({ deduction_personnummer_encrypted: 'ROT-CIPHERTEXT' }) })
    enqueue({ data: CUSTOMER })
    enqueue({ data: [{ ...CURRENT_ROWS[0], deduction_type: 'rot' }] })
    enqueue({ data: { vat_registered: true } }) // what the deduction is worked out on
    enqueue({ data: { id: 'op-invoice-3' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [ROT_LINE] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    expect(result.preview.items?.[0]).toMatchObject({ deduction_type: 'rot' })
    expect(result.preview.current_items?.[0]).toMatchObject({ deduction_type: 'rot' })
    // The staged params carry the claim fields the executor derives the
    // invoice-level property info from (commitUpdateInvoice firstDeduction).
    expect(result.preview.changes?.items?.[0]).toMatchObject({
      deduction_type: 'rot',
      labor_hours: 10,
      work_type: 'EL',
      housing_designation: 'Almgren 1:23',
    })
    expect(JSON.stringify(result)).not.toContain('ROT-CIPHERTEXT')
  })

  // #3030: a quote stores no deduction, so a claim on it was validated,
  // shown to the approver and then saved without it. Refused at staging.
  it('refuses a deduction line on a quote at staging, not after approval', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice({ invoice_number: 'OF-001', document_type: 'quote', quote_status: 'open', deduction_personnummer_encrypted: 'ROT-CIPHERTEXT' }) })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ ...ROT_LINE, deduction_type: 'rut', work_type: 'TRADGARD' }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({
      code: 'INVOICE_CREATE_ROT_RUT_VALIDATION',
      message: expect.stringMatching(/offert.*gnubok_convert_invoice/),
    })
    expect(supabase.from).not.toHaveBeenCalledWith('pending_operations')
  })

  it('stages a quote line passed back with deduction_type null', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice({ invoice_number: 'OF-001', document_type: 'quote', quote_status: 'open' }) })
    enqueue({ data: CUSTOMER })
    enqueue({ data: CURRENT_ROWS })
    enqueue({ data: { id: 'op-quote-2' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [{ ...ROT_LINE, deduction_type: null, labor_hours: null, work_type: null, housing_designation: null }] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    expect(result.preview.items?.[0]).toMatchObject({ deduction_type: null })
  })

  it('fails at staging, not approval, when a ROT set lacks the property info', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice({ deduction_personnummer_encrypted: 'ROT-CIPHERTEXT' }) })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ ...ROT_LINE, housing_designation: null }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({
      code: 'INVOICE_CREATE_ROT_RUT_VALIDATION',
      message: expect.stringMatching(/housing_designation|fastighetsbeteckning/i),
    })
    expect(supabase.from).not.toHaveBeenCalledWith('pending_operations')
  })

  it('fails at staging when a deduction line lacks its arbetstyp', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice({ deduction_personnummer_encrypted: 'ROT-CIPHERTEXT' }) })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [{ ...ROT_LINE, work_type: null }] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'INVOICE_CREATE_ROT_RUT_VALIDATION', message: expect.stringMatching(/Arbetstyp/) })
    expect(supabase.from).not.toHaveBeenCalledWith('pending_operations')
  })

  it('fails at staging when no personnummer exists on the invoice or the kundkort', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() }) // no stored ciphertext
    enqueue({ data: CUSTOMER }) // business customer: no kundkort fallback

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, items: [ROT_LINE] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'INVOICE_CREATE_ROT_RUT_VALIDATION', message: expect.stringMatching(/personnummer/i) })
    expect(supabase.from).not.toHaveBeenCalledWith('pending_operations')
  })

  it('accepts a deduction set when the individual customer card holds a personnummer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() }) // no stored ciphertext on the draft
    enqueue({ data: { customer_type: 'individual', vat_number_validated: false, personal_number: 'enc:v1:abc' } })
    enqueue({ data: CURRENT_ROWS })
    enqueue({ data: { vat_registered: true } })
    enqueue({ data: { id: 'op-invoice-4' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [ROT_LINE] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    expect(JSON.stringify(result)).not.toContain('enc:v1:abc')
  })
})

describe('gnubok_update_invoice: accrual and override pass-back (issue #1642)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps periodisering fields on a passed-back line and shows the deferral in the preview', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, null)

    const result = (await tool().execute(
      {
        invoice_id: INVOICE_ID,
        items: [
          {
            description: 'Licens 12 manader',
            quantity: 1,
            unit: 'st',
            unit_price: 12000,
            vat_rate: 25,
            revenue_account: '3051',
            accrual_period_start: '2026-09-01',
            accrual_period_end: '2027-08-31',
            accrual_balance_account: '2990',
          },
        ],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    // Visible to the approver: an update that drops the deferral would show
    // bare lines here instead.
    expect(result.preview.items?.[0]).toMatchObject({
      revenue_account: '3051',
      accrual_period_start: '2026-09-01',
      accrual_period_end: '2027-08-31',
    })
    // And staged for the executor, so revenue keeps deferring over the period.
    expect(result.preview.changes?.items?.[0]).toMatchObject({
      revenue_account: '3051',
      accrual_period_start: '2026-09-01',
      accrual_period_end: '2027-08-31',
      accrual_balance_account: '2990',
    })
  })

  const novemberLine = {
    description: 'Support november',
    quantity: 1,
    unit: 'st',
    unit_price: 5000,
    vat_rate: 25,
    accrual_period_start: '2026-11-01',
    accrual_period_end: '2026-11-30',
    accrual_balance_account: '2970',
  }

  it('stages a one-month period after the invoice month', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice({ invoice_date: '2026-10-15' }) })
    enqueue({ data: CUSTOMER })
    enqueue({ data: CURRENT_ROWS })
    enqueue({ data: { id: 'op-invoice-3' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, items: [novemberLine] },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult

    expect(result.staged).toBe(true)
    expect(result.preview.changes?.items?.[0]).toMatchObject({
      accrual_period_start: '2026-11-01',
      accrual_period_end: '2026-11-30',
    })
  })

  it('refuses at staging a period lying only in the invoice month, judged on the new invoice_date', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice({ invoice_date: '2026-10-15' }) })
    enqueue({ data: CUSTOMER })

    await expect(
      tool().execute(
        { invoice_id: INVOICE_ID, invoice_date: '2026-11-03', items: [novemberLine] },
        'company-1',
        'user-1',
        supabase as never,
      ),
    ).rejects.toMatchObject({ code: 'INVOICE_CREATE_ACCRUAL_INVOICE_MONTH' })
  })
})

describe('gnubok_update_invoice: says why the VAT treatment is what it is (#2749, #2558)', () => {
  /** eu_business whose number was never VIES-validated: the rule gives Swedish VAT. */
  const EU_UNVALIDATED_CUSTOMER = {
    id: CUSTOMER_ID,
    customer_type: 'eu_business',
    vat_number: 'DE123456789',
    vat_number_validated: false,
    country: 'DE',
  }

  it('stages the replacement lines at 25 % and names the failed reverse-charge condition', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, EU_UNVALIDATED_CUSTOMER, null)

    const result = (await tool().execute(
      {
        invoice_id: INVOICE_ID,
        items: [{ description: 'Konsultation', quantity: 1, unit: 'tim', unit_price: 1000 }],
      },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult & {
      message: string
      preview: { vat_warnings?: Array<{ code: string }> }
    }

    expect(result.staged).toBe(true)
    expect(result.preview.items?.[0]).toMatchObject({ vat_rate: 25 })
    expect(result.preview.vat_warnings?.map((w) => w.code)).toEqual(['EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED'])
    expect(result.message).toContain('WARNING: EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED')
  })

  it('explains nothing on a header-only edit: no line changes, no rates to explain', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: draftInvoice() })
    enqueue({ data: { id: 'op-header' } })

    const result = (await tool().execute(
      { invoice_id: INVOICE_ID, notes: 'Ny anteckning' },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult & { message: string; preview: { vat_warnings?: unknown } }

    expect(result.staged).toBe(true)
    expect(result.preview.vat_warnings).toBeUndefined()
    expect(result.message).not.toContain('WARNING')
  })
})

describe('gnubok_update_invoice: discounted lines (#90)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  // 3 x 333,33 = 999,99 gross; 12,5 % rabatt is 125,00, so the line nets
  // 874,99. The preview used to show the gross 999,99 next to a subtotal
  // that was already net.
  const DISCOUNTED_ITEMS = [
    { description: 'Konsultation', quantity: 3, unit: 'tim', unit_price: 333.33, discount_percent: 12.5, vat_rate: 25 },
    { description: 'Material', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 },
  ]

  async function stageDiscounted() {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueItemsEdit(enqueue, CUSTOMER, null)
    return (await tool().execute(
      { invoice_id: INVOICE_ID, items: DISCOUNTED_ITEMS },
      'company-1',
      'user-1',
      supabase as never,
    )) as StagedResult
  }

  it('shows each line_total net of its discount, summing to the subtotal', async () => {
    const result = await stageDiscounted()

    expect(result.staged).toBe(true)
    expect(result.preview.items?.map((item) => item.line_total)).toEqual([874.99, 1000])
    expect(result.preview).toMatchObject({ subtotal: 1874.99, vat_amount: 468.75, total: 2343.74 })
  })

  it('previews the line_total that approval stores', async () => {
    const result = await stageDiscounted()

    // Approve exactly what was staged and capture the invoice_items insert.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-invoice-2' } }) // claim pending -> committing
    enqueue({
      data: {
        ...draftInvoice(),
        invoice_date: '2026-07-01',
        due_date: '2026-07-31',
        delivery_date: null,
        your_reference: null,
        our_reference: null,
        notes: null,
        payment_link_url: null,
        payment_link_auto: true,
        ore_rounding: null,
        default_dimensions: {},
        deduction_personnummer_encrypted: null,
        deduction_personnummer_last4: null,
      },
    })
    enqueue({ data: makeCustomer({ id: CUSTOMER_ID }) }) // customers
    enqueue({ data: { vat_registered: true } }) // company_settings (builder VAT gate)
    enqueue({ data: [{ id: INVOICE_ID }] }) // invoices update (draft-guarded)
    enqueue({ data: [] }) // invoice_items snapshot
    enqueue({ data: null }) // invoice_items delete
    enqueue({ data: null }) // invoice_items insert
    enqueue({ data: null }) // pending_operations final status update

    const committed = await commitPendingOperation(supabase as never, 'user-1', 'company-1', {
      id: 'op-invoice-2',
      user_id: 'user-1',
      company_id: 'company-1',
      operation_type: 'update_invoice',
      status: 'pending',
      title: 'Uppdatera fakturautkast',
      params: { invoice_id: INVOICE_ID, changes: result.preview.changes },
      preview_data: result.preview,
      result_data: null,
      actor_type: 'api_key',
      actor_id: 'key-1',
      actor_label: 'Test key',
      risk_level: 'medium',
      agent_metadata: null,
      rejection_category: null,
      rejection_reason: null,
      created_at: '2026-07-27T00:00:00Z',
      resolved_at: null,
      updated_at: '2026-07-27T00:00:00Z',
    } as PendingOperation)

    expect(committed.status).toBe('committed')
    const insertedRows = findCalls('invoice_items', 'insert')[0][0] as Array<{ line_total: number }>
    expect(insertedRows.map((row) => row.line_total)).toEqual(result.preview.items?.map((item) => item.line_total))
    expect(committed.data).toMatchObject({
      subtotal: result.preview.subtotal,
      vat_amount: result.preview.vat_amount,
      total: result.preview.total,
    })
  })
})
