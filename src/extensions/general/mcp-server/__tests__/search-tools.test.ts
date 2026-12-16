import { describe, it, expect } from 'vitest'
import { DIRECT_BRIDGE_NOTES, tools, isStagingTool } from '../server'
import { isDefaultCatalogTool } from '../tool-reach'
import { ALL_SCOPES } from '@/lib/auth/api-keys'

const searchTool = tools.find((t) => t.name === 'gnubok_search_tools')!

async function call(args: Record<string, unknown>, keyScopes: string[] = ALL_SCOPES as unknown as string[]) {
  // Mirror the dispatcher: inject __keyScopes the way handleMcpRequest does.
  const argsWithScopes = { ...args, __keyScopes: keyScopes }
  return (await searchTool.execute(
    argsWithScopes,
    'company-id',
    'user-id',
    {} as never,
    { type: 'api_key' }
  )) as {
    tools: Array<{
      name: string
      description?: string
      scope: string | null
      callable_via?: 'tools_list' | 'call_tool' | 'none'
      note?: string
      inputSchema?: unknown
      outputSchema?: unknown
      annotations?: Record<string, unknown>
    }>
    count: number
    total_matched: number
    detail: 'name' | 'summary' | 'full'
  }
}

describe('gnubok_search_tools', () => {
  it('is registered as a tool', () => {
    expect(searchTool).toBeDefined()
    expect(searchTool.annotations.readOnlyHint).toBe(true)
  })

  it('returns all tools when query is empty (default summary detail)', async () => {
    const result = await call({})
    expect(result.detail).toBe('summary')
    expect(result.tools.length).toBeGreaterThan(0)
    expect(result.tools.length).toBeLessThanOrEqual(20) // default limit
    // summary entries should have name + description but not full schema
    expect(result.tools[0]).toHaveProperty('name')
    expect(result.tools[0]).toHaveProperty('description')
    expect(result.tools[0]).not.toHaveProperty('inputSchema')
  })

  it('detail=name returns only names + scope', async () => {
    const result = await call({ detail: 'name', limit: 5 })
    expect(result.detail).toBe('name')
    for (const t of result.tools) {
      expect(t).not.toHaveProperty('description')
      expect(t).not.toHaveProperty('inputSchema')
      expect(t).toHaveProperty('name')
      expect(t).toHaveProperty('scope')
    }
  })

  it('detail=full returns inputSchema and outputSchema', async () => {
    const result = await call({ detail: 'full', query: 'list_uncategorized', limit: 5 })
    expect(result.tools.length).toBeGreaterThan(0)
    const tool = result.tools[0]
    expect(tool).toHaveProperty('inputSchema')
    expect(tool).toHaveProperty('outputSchema')
    expect(
      (tool.inputSchema as { properties: Record<string, unknown> }).properties
    ).toHaveProperty('company_id')
    // The MCP hints go out; the server's own effect class does not.
    expect(tool.annotations).toHaveProperty('readOnlyHint', true)
    expect(tool.annotations).not.toHaveProperty('effect')
  })

  it('does not add company_id to company-independent discovery tools', async () => {
    const result = await call({ detail: 'full', query: 'search tools', limit: 5 })
    const tool = result.tools.find((candidate) => candidate.name === 'gnubok_search_tools')

    expect(tool).toBeDefined()
    expect(
      (tool!.inputSchema as { properties: Record<string, unknown> }).properties
    ).not.toHaveProperty('company_id')
  })

  it('filters by query keyword', async () => {
    const result = await call({ query: 'vat' })
    expect(result.tools.length).toBeGreaterThan(0)
    for (const t of result.tools) {
      const haystack = `${t.name} ${t.description ?? ''}`.toLowerCase()
      expect(haystack).toContain('vat')
    }
  })

  it('ranks by relevance: the most on-point tool comes first', async () => {
    // "vat" should surface the canonical report tool ahead of other vat-* tools,
    // not whichever is defined earliest by accident.
    const vat = await call({ query: 'vat' })
    expect(vat.tools[0].name).toBe('gnubok_get_vat_report')

    // Multi-word query: every term must match (name or description), and the
    // tool whose NAME carries both terms ranks first.
    const paid = await call({ query: 'invoice paid' })
    expect(paid.tools.length).toBeGreaterThan(0)
    expect(paid.tools[0].name).toBe('gnubok_mark_invoice_as_paid')
  })

  it('a bag of words that no single tool holds falls back to any-term, best match first', async () => {
    // Every-term finds nothing here (seen 2026-09-21: "arkiv graph source links fact history" answered 0 tools).
    const bag = await call({ query: 'neighbourhood zzzunmatchedzzz', limit: 50 })
    expect(bag.total_matched).toBeGreaterThan(0)
    expect(bag.tools[0].name).toBe('gnubok_get_neighbourhood')
    // A query whose every term matches keeps the strict answer: the fallback never widens it.
    const strict = await call({ query: 'neighbourhood', limit: 50 })
    expect(strict.tools.map((t) => t.name)).toEqual(['gnubok_get_neighbourhood'])
    // Nothing matches at all: still empty.
    expect((await call({ query: 'zzzunmatchedzzz qqqalsonothingqqq' })).total_matched).toBe(0)
  })

  it('respects limit (1-50, default 20, clamps over-50)', async () => {
    const overLimit = await call({ limit: 100 })
    expect(overLimit.tools.length).toBeLessThanOrEqual(50)
  })

  it('filters out tools the caller cannot invoke based on scopes', async () => {
    // Caller has only reports:read: should not see invoices:write tools.
    const result = await call({ query: '', limit: 50 }, ['reports:read'])
    const names = result.tools.map((t) => t.name)
    expect(names).not.toContain('gnubok_create_invoice')
    expect(names).not.toContain('gnubok_send_invoice')
    // But should see reports:read tools.
    expect(names).toContain('gnubok_get_trial_balance')
    // And unscoped tools (like search itself) are always available.
    expect(names).toContain('gnubok_search_tools')
  })

  it('scope filter narrows results to a single scope', async () => {
    const result = await call({ scope: 'invoices:write', limit: 50 })
    for (const t of result.tools) {
      expect(t.scope).toBe('invoices:write')
    }
  })

  // crm#1548: invoices:write includes invoices:draft, so a write key still
  // finds the draft tools; a draft-only key finds them and no exit from draft.
  it('a narrow scope\'s tools stay visible to the broader grant that includes it', async () => {
    const write = (await call({ query: 'invoice', limit: 100 }, ['invoices:read', 'invoices:write'])).tools.map(
      (t: { name: string }) => t.name,
    )
    expect(write).toContain('gnubok_create_invoice')
    expect(write).toContain('gnubok_send_invoice')

    const draft = (await call({ query: 'invoice', limit: 100 }, ['invoices:read', 'invoices:draft'])).tools.map(
      (t: { name: string }) => t.name,
    )
    expect(draft).toContain('gnubok_create_invoice')
    expect(draft).not.toContain('gnubok_send_invoice')
    expect(draft).not.toContain('gnubok_credit_invoice')
  })

  // crm#1931: an agent with a WooCommerce feed never found the tools that
  // read synced shop orders, tried the kundorder list and the archive instead
  // and reported the orders missing. Its own words now lead to them.
  it.each([
    'woocommerce order',
    'webbshop',
    'nätbutik',
    'e-commerce',
    'butiksorder',
    'ordernummer',
    'order number',
    'orderdetaljer',
    'order details',
    'orderunderlag',
  ])('"%s" finds a tool that reads synced webshop orders among the first five', async (query) => {
    const result = await call({ query, detail: 'name', limit: 5 })
    const names = result.tools.map((t) => t.name)
    expect(
      names.includes('gnubok_list_webshop_orders') || names.includes('gnubok_get_webshop_order'),
      `${query}: ${names.join(', ')}`,
    ).toBe(true)
  })

  it('the kundorder list says where synced webshop orders are instead, and both tools it names exist', () => {
    const salesOrders = tools.find((t) => t.name === 'gnubok_list_sales_orders')!
    expect(salesOrders.description).toContain('Shopify, WooCommerce, Nyehandel and Zettle orders: gnubok_list_webshop_orders')
    for (const name of ['gnubok_list_webshop_orders', 'gnubok_get_sales_order']) {
      expect(tools.some((t) => t.name === name), name).toBe(true)
    }
  })

  it('total_matched reflects pre-limit candidates', async () => {
    const limited = await call({ query: '', limit: 3 })
    expect(limited.tools.length).toBe(3)
    expect(limited.total_matched).toBeGreaterThan(3)
  })

  // Security: when the dispatcher fails to inject __keyScopes (rename, refactor
  // regression, direct invocation outside the dispatcher), the search MUST fall
  // back to a fail-closed default: only unscoped tools visible. The earlier
  // permissive default leaked the full inventory.
  it('fail-closed: hides scoped tools when __keyScopes is not injected', async () => {
    // Bypass the helper which always injects __keyScopes: call execute() directly.
    const result = (await searchTool.execute(
      { limit: 50 }, // no __keyScopes
      'company-id',
      'user-id',
      {} as never,
      { type: 'api_key' }
    )) as { tools: Array<{ name: string; scope: string | null }> }

    const names = result.tools.map((t) => t.name)

    // Only unscoped (discovery / skill) tools should appear.
    expect(names).toContain('gnubok_search_tools')
    expect(names).toContain('gnubok_list_skills')
    expect(names).toContain('gnubok_load_skill')

    // No scoped tool should leak: pick representatives from each scope domain.
    expect(names).not.toContain('gnubok_create_invoice')         // invoices:write
    expect(names).not.toContain('gnubok_get_trial_balance')      // reports:read
    expect(names).not.toContain('gnubok_list_uncategorized_transactions') // transactions:read
    expect(names).not.toContain('gnubok_create_salary_run')      // payroll:write
    expect(names).not.toContain('gnubok_close_period')           // bookkeeping:write

    // Sanity: every returned tool truly is unscoped.
    for (const t of result.tools) {
      expect(t.scope).toBeNull()
    }
  })

  // Swedish keyword synonyms: matcher-side `keywords` on tool definitions let
  // Swedish queries hit the right tools without inflating any payload.
  describe('Swedish keyword synonyms', () => {
    it('"bankkonto" ranks list_cash_accounts first; "kassakonto" finds it too', async () => {
      const bank = await call({ query: 'bankkonto', limit: 10 })
      expect(bank.tools.length).toBeGreaterThan(0)
      expect(bank.tools[0].name).toBe('gnubok_list_cash_accounts')

      const kassa = await call({ query: 'kassakonto', limit: 10 })
      expect(kassa.tools.map((t) => t.name)).toContain('gnubok_list_cash_accounts')
    })

    it('"kundfaktura" ranks list_invoices first and includes create_invoice', async () => {
      const result = await call({ query: 'kundfaktura', limit: 50 })
      expect(result.tools[0].name).toBe('gnubok_list_invoices')
      expect(result.tools.map((t) => t.name)).toContain('gnubok_create_invoice')
    })

    it('"leverantörsfaktura" ranks list_supplier_invoices first', async () => {
      const result = await call({ query: 'leverantörsfaktura', limit: 50 })
      expect(result.tools[0].name).toBe('gnubok_list_supplier_invoices')
      const names = result.tools.map((t) => t.name)
      expect(names).toContain('gnubok_approve_supplier_invoice')
      expect(names).toContain('gnubok_get_supplier_ledger')
    })

    it('"lönekörning" finds the salary run tools', async () => {
      const result = await call({ query: 'lönekörning', limit: 50 })
      const names = result.tools.map((t) => t.name)
      expect(names).toContain('gnubok_create_salary_run')
      expect(names).toContain('gnubok_calculate_salary_run')
      expect(names).toContain('gnubok_book_salary_run')
    })

    // A one-off kostförmån is a payslip line, not a standing förmån on the
    // employee (crm#1349): the search returned only the standing tool.
    it('"lägg till kostförmån" finds the payslip line door next to the standing benefit', async () => {
      const result = await call({ query: 'lägg till kostförmån', limit: 10 })
      const names = result.tools.map((t) => t.name)
      expect(names).toContain('gnubok_add_payslip_line')
      expect(names).toContain('gnubok_add_employee_benefit')
    })

    it('"verifikat" finds voucher and journal tools', async () => {
      const result = await call({ query: 'verifikat', limit: 50 })
      const names = result.tools.map((t) => t.name)
      expect(names).toContain('gnubok_create_voucher')
      expect(names).toContain('gnubok_query_journal')
    })

    it('"momsdeklaration" finds the VAT tools', async () => {
      const result = await call({ query: 'momsdeklaration', limit: 50 })
      const names = result.tools.map((t) => t.name)
      expect(names).toContain('gnubok_get_vat_report')
      expect(names).toContain('gnubok_vat_declaration_submit')
    })

    it('"kontoplan" ranks list_accounts first', async () => {
      const result = await call({ query: 'kontoplan', limit: 10 })
      expect(result.tools[0].name).toBe('gnubok_list_accounts')
    })

    it('"avstämning" and "skattekonto" rank reconciliation status first', async () => {
      const avstamning = await call({ query: 'avstämning', limit: 50 })
      expect(avstamning.tools[0].name).toBe('gnubok_get_reconciliation_status')
      expect(avstamning.tools.map((t) => t.name)).toContain('gnubok_reconcile_match')

      const skattekonto = await call({ query: 'skattekonto', limit: 50 })
      expect(skattekonto.tools[0].name).toBe('gnubok_get_reconciliation_status')
    })

    it('"anställd" ranks list_employees first', async () => {
      const result = await call({ query: 'anställd', limit: 50 })
      expect(result.tools[0].name).toBe('gnubok_list_employees')
      expect(result.tools.map((t) => t.name)).toContain('gnubok_create_employee')
    })

    it('"kvitto" and "underlag" find document and inbox tools', async () => {
      const kvitto = await call({ query: 'kvitto', limit: 50 })
      const kvittoNames = kvitto.tools.map((t) => t.name)
      expect(kvittoNames).toContain('gnubok_list_inbox_items')
      expect(kvittoNames).toContain('gnubok_upload_document')

      const underlag = await call({ query: 'underlag', limit: 50 })
      expect(underlag.tools.map((t) => t.name)).toContain('gnubok_list_unmatched_documents')
    })

    it('"påminnelse" finds list_invoices (chasing overdue invoices)', async () => {
      const result = await call({ query: 'påminnelse', limit: 10 })
      expect(result.tools.map((t) => t.name)).toContain('gnubok_list_invoices')
    })

    // English guesses (get_customer, waive_..., list_skattekonto_rows) found no
    // Swedish keyword; these are matcher-side too, so tools/list is unchanged.
    it.each([
      ['customer', 'gnubok_get_party'],
      ['counterparty', 'gnubok_get_party'],
      ['waiver', 'gnubok_mark_no_document_required'],
      ['no document needed', 'gnubok_mark_no_document_required'],
      ['skattekonto rows', 'gnubok_list_reconciliation_items'],
      ['tax account transactions', 'gnubok_list_reconciliation_items'],
      ['rejected operations', 'gnubok_list_pending_operations'],
      ['get pending operation', 'gnubok_list_pending_operations'],
    ])('English keyword %j finds %s', async (query, expected) => {
      const result = await call({ query, detail: 'name', limit: 10 })
      expect(result.tools.map((t) => t.name)).toContain(expected)
    })

    // PH 243: "arkivera en post i inkorgen" is the Inkorg's Ta bort ur Inkorgen
    // (the document stays in the archive), which the agent did not find.
    it.each(['arkivera inkorgspost', 'archive inbox item'])('%j finds gnubok_delete_inbox_item first', async (query) => {
      const result = await call({ query, detail: 'name', limit: 5 })
      expect(result.tools[0]?.name).toBe('gnubok_delete_inbox_item')
    })

    // An invoice in the register that was never booked, and a verifikat booked
    // for it by hand: register_booked_invoice links the two, but an agent
    // asking to link them found only link_invoice_to_voucher (payments) and
    // said no tool could.
    it.each([
      'koppla faktura verifikat',
      'koppla faktura till verifikat',
      'koppla befintlig faktura till bokfört verifikat',
      'link invoice voucher',
      'link invoice to journal entry',
    ])('%j finds gnubok_register_booked_invoice', async (query) => {
      const result = await call({ query, detail: 'name', limit: 10 })
      expect(result.tools.map((t) => t.name)).toContain('gnubok_register_booked_invoice')
    })

    it('register_booked_invoice says it links an invoice the register already holds', () => {
      const tool = tools.find((t) => t.name === 'gnubok_register_booked_invoice')!
      expect(tool.description).toMatch(/^Stage linking a customer invoice to the verifikat that booked it/)
      expect(tool.description).toMatch(/in the register with no verifikat/)
    })

    it('keywords are matcher-side only: never serialized into search results', async () => {
      // A keyword-only match proves the keywords were consulted; the payload
      // must still not carry them at any detail level.
      for (const detail of ['name', 'summary', 'full'] as const) {
        const result = await call({ query: 'bankkonto', detail, limit: 5 })
        expect(result.tools.length).toBeGreaterThan(0)
        const raw = JSON.stringify(result)
        expect(raw).not.toContain('"keywords"')
        expect(raw).not.toContain('kassakonto')
      }
    })
  })

  it('fail-closed: explicitly empty __keyScopes also hides scoped tools', async () => {
    // The "scopes were checked, granted set is empty" case must behave the same
    // as "scopes were not injected at all". Both indicate no scoped access.
    const result = (await searchTool.execute(
      { __keyScopes: [], limit: 50 },
      'company-id',
      'user-id',
      {} as never,
      { type: 'api_key' }
    )) as { tools: Array<{ name: string; scope: string | null }> }

    const names = result.tools.map((t) => t.name)
    expect(names).not.toContain('gnubok_create_invoice')
    expect(names).not.toContain('gnubok_get_trial_balance')
    for (const t of result.tools) {
      expect(t.scope).toBeNull()
    }
  })
})

describe('gnubok_search_tools: skattekonto booking tools are findable', () => {
  // Both tools are catalogVisibility 'search' and had no keywords, so an agent
  // searching for skattekonto interest found nothing and reported a missing
  // tool (feedback seq 382367). Every query term must match, so the Swedish
  // and English event words have to be on the tool, not guessed.
  it.each([
    'skattekonto ränta',
    'book skattekonto interest',
    'skattekonto intäktsränta',
    'skattekonto kostnadsränta',
    'skattekonto avgift',
    'skattekonto 8314',
  ])('finds gnubok_book_skattekonto_row for %j', async (query) => {
    const result = await call({ query, detail: 'name', limit: 10 })
    const names = result.tools.map((t) => t.name)
    expect(names).toContain('gnubok_book_skattekonto_row')
    expect(names).toContain('gnubok_book_skattekonto_rows')
  })

  it('names the event types and their counter accounts in the description', async () => {
    const result = await call({ query: 'book_skattekonto_row', detail: 'summary', limit: 5 })
    const tool = result.tools.find((t) => t.name === 'gnubok_book_skattekonto_row')
    expect(tool?.description).toMatch(/intäktsränta 8314/)
    expect(tool?.description).toMatch(/kostnadsränta 8423/)
    expect(tool?.description).toMatch(/6992/)
  })
})

// A hit is not a promise the client can invoke it: search-only WRITES are
// absent from tools/list and refused by gnubok_call_tool, so on claude.ai,
// Cursor and Claude Code they were dead ends reported as missing tools four
// times (feedback seq 335021 / 381082 / 414922 / 371965). callable_via says
// how each hit is reached; note explains the dead end.
describe('gnubok_search_tools: callable_via per hit', () => {
  const find = (result: Awaited<ReturnType<typeof call>>, name: string) =>
    result.tools.find((t) => t.name === name)!

  it('summary: default-catalog tool = tools_list, search-only READ = call_tool, search-only staging WRITE = stage_tool + note', async () => {
    const result = await call({ query: 'invoice', limit: 50 })

    const listed = find(result, 'gnubok_list_invoices')
    expect(isDefaultCatalogTool(tools.find((t) => t.name === listed.name)!)).toBe(true)
    expect(listed.callable_via).toBe('tools_list')
    expect(listed).not.toHaveProperty('note')

    const bridged = find(result, 'gnubok_get_invoice')
    expect(isDefaultCatalogTool(tools.find((t) => t.name === bridged.name)!)).toBe(false)
    expect(bridged.callable_via).toBe('call_tool')
    expect(bridged).not.toHaveProperty('note')

    // The kundorder invoicing write is still search-only (2026-09-02 entry).
    // It was the dead-end example (callable_via "none") until issue #2800: it
    // only stages, so gnubok_stage_tool carries it, and the note must tell the
    // agent both halves: which bridge, and that approval is a separate step.
    const staged = find(
      await call({ query: 'create_invoice_from_sales_order', limit: 5 }),
      'gnubok_create_invoice_from_sales_order',
    )
    expect(isDefaultCatalogTool(tools.find((t) => t.name === staged.name)!)).toBe(false)
    expect(staged.callable_via).toBe('stage_tool')
    expect(staged.note).toContain('not in tools/list')
    expect(staged.note).toContain('gnubok_stage_tool')
    expect(staged.note).toContain('gnubok_approve_pending_operation')
  })

  it('full: carries the same callable_via + note next to the schema', async () => {
    const result = await call({ query: 'create_invoice_from_sales_order', detail: 'full', limit: 5 })
    const staged = find(result, 'gnubok_create_invoice_from_sales_order')
    expect(staged).toHaveProperty('inputSchema')
    expect(staged.callable_via).toBe('stage_tool')
    expect(staged.note).toContain('gnubok_stage_tool')

    const status = await call({ query: 'reconciliation status', detail: 'full', limit: 5 })
    expect(find(status, 'gnubok_get_reconciliation_status').callable_via).toBe('tools_list')
  })

  it('name: stays names + scope only', async () => {
    const result = await call({ query: 'invoice', detail: 'name', limit: 50 })
    for (const t of result.tools) {
      expect(t).not.toHaveProperty('callable_via')
      expect(t).not.toHaveProperty('note')
    }
  })

  it('classification mirrors the registry for every hit, and a note appears exactly when the hit is not in tools/list as a write', async () => {
    const result = await call({ query: '', limit: 50 })
    expect(result.tools.length).toBe(50)
    for (const hit of result.tools) {
      const registryTool = tools.find((t) => t.name === hit.name)!
      // Re-derived from the registry, not from toolCallableVia, so this is a
      // check of the implementation and not a restatement of it.
      const expected = isDefaultCatalogTool(registryTool)
        ? 'tools_list'
        : registryTool.annotations.readOnlyHint === true
          ? 'call_tool'
          : isStagingTool(registryTool) || DIRECT_BRIDGE_NOTES.has(registryTool.name)
            ? 'stage_tool'
            : 'none'
      expect(hit.callable_via, hit.name).toBe(expected)
      expect('note' in hit, hit.name).toBe(expected === 'none' || expected === 'stage_tool')
    }
  })

  it('the description advertises callable_via', () => {
    expect(searchTool.description).toContain('callable_via')
  })
})
