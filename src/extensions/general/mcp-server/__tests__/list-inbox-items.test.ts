import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { tools } from '../server'

const tool = tools.find((candidate) => candidate.name === 'gnubok_list_inbox_items')!

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

function makeInboxItem(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'received',
    source: 'upload',
    created_at: '2026-07-01T12:00:00Z',
    extracted_data: null,
    matched_supplier_id: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    email_from: null,
    email_subject: null,
    error_message: null,
    // PostgREST embeds the one document an inbox item points at as an object
    // (many-to-one), or null when there is none.
    document_attachments: null,
    ...overrides,
  }
}

function makeRecordingChain(result: { data: unknown; error: unknown }) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const handler: ProxyHandler<object> = {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve: (value: unknown) => void) => resolve(result)
      }
      return (...args: unknown[]) => {
        calls.push({ method: String(prop), args })
        return proxy
      }
    },
  }
  const proxy = new Proxy({}, handler)
  return { proxy, calls }
}

describe('gnubok_list_inbox_items', () => {
  it('advertises file_name in its item output contract', () => {
    const schema = tool.outputSchema as {
      properties: {
        items: {
          items: {
            properties: Record<string, unknown>
            required: string[]
          }
        }
      }
    }

    expect(schema.properties.items.items.properties.file_name).toEqual({
      type: ['string', 'null'],
      description: 'Original document file name, or null when the inbox item has no document',
    })
    expect(schema.properties.items.items.required).toContain('file_name')
  })

  it('says it lists the inbox only and names the archive list (feedback seq 876431)', () => {
    expect(tool.description).toMatch(/^Inbox items only/)
    expect(tool.description).toContain('generated customer invoices')
    expect(tool.description).toContain('gnubok_list_records')
    expect(tools.some((t) => t.name === 'gnubok_list_records')).toBe(true)
  })

  it('advertises optional cursor pagination without changing required output fields', () => {
    const inputSchema = tool.inputSchema as { properties: Record<string, unknown> }
    const outputSchema = tool.outputSchema as {
      properties: Record<string, unknown>
      required: string[]
    }

    expect(inputSchema.properties.cursor).toBeDefined()
    expect(outputSchema.properties.next_cursor).toBeDefined()
    expect(outputSchema.required).toEqual(['items', 'count'])
  })

  it('returns each row\'s document_id, the id the document tools take', async () => {
    // A mail or WhatsApp arrival's document has an id of its own. The list
    // returned only the item id, so agents sent it as document_id and
    // gnubok_get_document_content answered NOT_FOUND (72 calls,
    // 2026-10-29..11-11).
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: [
        makeInboxItem({ id: 'inbox-mail', source: 'email', document_id: 'doc-of-its-own', created_at: '2026-07-31T12:00:00Z' }),
        makeInboxItem({ id: 'inbox-empty', source: 'email', document_id: null, created_at: '2026-07-30T12:00:00Z' }),
      ],
      error: null,
    })

    const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never)) as {
      items: Array<{ id: string; document_id: string | null }>
    }

    expect(findCall('invoice_inbox_items', 'select')?.[0]).toMatch(/\bid, document_id,/)
    expect(result.items.map((item) => [item.id, item.document_id])).toEqual([
      ['inbox-mail', 'doc-of-its-own'],
      ['inbox-empty', null],
    ])
  })

  it('joins the document and returns its file_name on each list row', async () => {
    // The embed is an OBJECT: invoice_inbox_items.document_id is many-to-one.
    // Reading it as an array gave every row file_name null in production
    // (agent feedback seq 876431) while a mock of the wrong shape passed.
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: [
        makeInboxItem({
          id: 'inbox-1',
          created_at: '2026-07-31T12:00:00Z',
          document_attachments: { file_name: 'leverantor-export-2026-07.pdf' },
        }),
        makeInboxItem({
          id: 'inbox-2',
          source: 'email',
          created_at: '2026-07-30T12:00:00Z',
        }),
      ],
      error: null,
    })

    const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never)) as {
      items: Array<{ file_name: string | null }>
      count: number
    }

    const select = findCall('invoice_inbox_items', 'select')?.[0]
    expect(select).toContain('document_attachments(file_name, upload_source)')
    expect(select).toContain('document_hold:document_attachments(journal_entry_id')
    expect(result.items.map((item) => item.file_name)).toEqual([
      'leverantor-export-2026-07.pdf',
      null,
    ])
    expect(result.count).toBe(2)
  })

  it('reads an item whose document a verifikat holds as processed, stamp or not (agent feedback seq 1003926)', async () => {
    // The document was linked before the inbox row existed, so nothing
    // stamped the row: the document's own link is what says it is handled.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        makeInboxItem({
          id: 'inbox-linked',
          created_at: '2026-07-31T12:00:00Z',
          document_attachments: { file_name: 'kvitto.pdf' },
          document_hold: { journal_entry_id: 'je-a30', entry: { status: 'posted' } },
        }),
        makeInboxItem({
          id: 'inbox-open',
          created_at: '2026-07-30T12:00:00Z',
          document_attachments: { file_name: 'oppen.pdf' },
          document_hold: { journal_entry_id: null, entry: null },
        }),
      ],
      error: null,
    })

    const all = (await tool.execute({}, 'company-1', 'user-1', supabase as never)) as {
      items: Array<{ id: string; processed: boolean }>
    }
    expect(all.items.map((i) => [i.id, i.processed])).toEqual([
      ['inbox-linked', true],
      ['inbox-open', false],
    ])
  })

  // A paper invoice photographed a page at a time (agent feedback
  // 2026-11-06): each page names the other, so the agent registers it once.
  it('names the other pages of the same supplier invoice, only on the rows that have one', async () => {
    const read = (total: number | null) => ({
      documentKind: 'supplier_invoice',
      supplier: { name: 'Bygg AB' },
      invoice: { invoiceNumber: 'F1001', invoiceDate: '2026-09-15', currency: 'SEK' },
      totals: { total },
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        makeInboxItem({ id: 'page-2', created_at: '2026-11-01T09:00:02Z', extracted_data: read(1250) }),
        makeInboxItem({ id: 'page-1', created_at: '2026-11-01T09:00:00Z', extracted_data: read(null) }),
        makeInboxItem({ id: 'other', created_at: '2026-10-31T10:00:00Z' }),
      ],
      error: null,
    })
    const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never)) as {
      items: Array<{ id: string; same_invoice_as?: string[] }>
    }
    const byId = Object.fromEntries(result.items.map((i) => [i.id, i]))
    expect(byId['page-1'].same_invoice_as).toEqual(['page-2'])
    expect(byId['page-2'].same_invoice_as).toEqual(['page-1'])
    expect('same_invoice_as' in byId.other).toBe(false)
  })

  it('names the verifikat the purchase a copy is of is booked on', async () => {
    const read = {
      documentKind: 'supplier_invoice',
      supplier: { name: 'Bygg AB' },
      invoice: { invoiceNumber: 'F1001', invoiceDate: '2026-09-15', currency: 'SEK' },
      totals: { total: 1250 },
    }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        makeInboxItem({ id: 'copy', created_at: '2026-11-01T09:00:00Z', extracted_data: read }),
        makeInboxItem({ id: 'booked', created_at: '2026-10-01T09:00:00Z', extracted_data: read, created_journal_entry_id: 'je-1' }),
      ],
      error: null,
    })
    enqueue({
      data: [{
        id: 'je-1', status: 'posted', source_type: 'manual', entry_date: '2026-10-02', description: 'Bygg AB', voucher_series: 'A', voucher_number: 123,
        lines: [{ account_number: '5410', debit_amount: 1250, credit_amount: 0 }, { account_number: '1930', debit_amount: 0, credit_amount: 1250 }],
      }],
      error: null,
    })
    const result = (await tool.execute({}, 'company-1', 'user-1', supabase as never)) as { items: Array<{ id: string; copy_of?: unknown }> }
    const byId = Object.fromEntries(result.items.map((i) => [i.id, i]))
    expect(byId.copy.copy_of).toEqual({ item_id: 'booked', booked: true, basis: 'number', voucher: 'A123' })
    expect('copy_of' in byId.booked).toBe(false)
  })

  it('leaves an item whose document a verifikat holds out of unprocessed_only', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        makeInboxItem({ id: 'inbox-linked', document_hold: { journal_entry_id: 'je-a30', entry: { status: 'posted' } } }),
        makeInboxItem({ id: 'inbox-open', document_hold: { journal_entry_id: null, entry: null } }),
      ],
      error: null,
    })

    const open = (await tool.execute({ unprocessed_only: true }, 'company-1', 'user-1', supabase as never)) as {
      items: Array<{ id: string }>
    }
    expect(open.items.map((i) => i.id)).toEqual(['inbox-open'])
  })

  it('reads the one open reading: Arkiv took it is processed, a document on a reversed verifikat is not', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        makeInboxItem({ id: 'inbox-routed', routed_to_arkiv_at: '2026-07-31T12:00:00Z' }),
        makeInboxItem({ id: 'inbox-reversed', document_hold: { journal_entry_id: 'je-a30', entry: { status: 'reversed' } } }),
      ],
      error: null,
    })

    const all = (await tool.execute({}, 'company-1', 'user-1', supabase as never)) as {
      items: Array<{ id: string; processed: boolean }>
    }
    expect(all.items.map((i) => [i.id, i.processed])).toEqual([
      ['inbox-routed', true],
      ['inbox-reversed', false],
    ])
  })

  it('carries the inbox address the listed mail arrived at (crm#1174)', async () => {
    process.env.RESEND_INBOUND_DOMAIN = 'in.example.test'
    try {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [makeInboxItem({ source: 'email' })], error: null })
      enqueue({ data: { local_part: 'acme-7f3k' }, error: null })

      const result = await tool.execute({}, 'company-1', 'user-1', supabase as never)
      expect(result).toMatchObject({ count: 1, inbox_address: 'acme-7f3k@in.example.test' })
    } finally {
      delete process.env.RESEND_INBOUND_DOMAIN
    }
  })

  it('reports a null inbox address when none is provisioned', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [makeInboxItem()], error: null })

    const result = await tool.execute({}, 'company-1', 'user-1', supabase as never)
    expect(result).toMatchObject({ inbox_address: null })
  })

  it('preserves the first-page response when there are no more items', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [makeInboxItem()], error: null })

    const result = await tool.execute({}, 'company-1', 'user-1', supabase as never)

    expect(result).toMatchObject({
      count: 1,
      items: [{ id: '11111111-1111-4111-8111-111111111111', created_at: '2026-07-01T12:00:00Z' }],
    })
    expect(result).not.toHaveProperty('next_cursor')
  })

  it('returns a composite cursor for a full page', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        makeInboxItem({ id: '22222222-2222-4222-8222-222222222222', created_at: '2026-07-02T12:00:00Z' }),
        makeInboxItem({ id: '11111111-1111-4111-8111-111111111111', created_at: '2026-07-01T12:00:00Z' }),
      ],
      error: null,
    })

    const result = await tool.execute({ limit: 2 }, 'company-1', 'user-1', supabase as never)

    expect(result).toMatchObject({
      count: 2,
      next_cursor: '2026-07-01T12:00:00Z__11111111-1111-4111-8111-111111111111',
    })
  })

  it('uses stable keyset ordering and applies a composite cursor exclusively', async () => {
    const query = makeRecordingChain({ data: [], error: null })
    const supabase = { from: vi.fn().mockReturnValue(query.proxy) }

    await tool.execute(
      { cursor: '2026-07-01T12:00:00Z__11111111-1111-4111-8111-111111111111' },
      'company-1',
      'user-1',
      supabase as never,
    )

    expect(query.calls.filter((call) => call.method === 'order')).toEqual([
      { method: 'order', args: ['created_at', { ascending: false }] },
      { method: 'order', args: ['id', { ascending: false }] },
    ])
    expect(query.calls).toContainEqual({
      method: 'or',
      args: [
        'created_at.lt.2026-07-01T12:00:00Z,and(created_at.eq.2026-07-01T12:00:00Z,id.lt.11111111-1111-4111-8111-111111111111)',
      ],
    })
  })

  it.each([
    'not-a-timestamp',
    '2026-07-01T12:00:00Z__11111111-1111-4111-8111-111111111111,created_at.gt.1900-01-01',
  ])('rejects a malformed cursor before querying the database: %s', async (cursor) => {
    const supabase = { from: vi.fn() }

    await expect(
      tool.execute({ cursor }, 'company-1', 'user-1', supabase as never),
    ).rejects.toThrow(/Invalid cursor/)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('advances a full unprocessed scan window even when every row is processed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const rows = Array.from({ length: 200 }, (_, index) =>
      makeInboxItem({
        id: `00000000-0000-4000-8000-${String(200 - index).padStart(12, '0')}`,
        created_at: `2026-07-01T11:${String(59 - (index % 60)).padStart(2, '0')}:00Z`,
        matched_transaction_id: `transaction-${index}`,
      }),
    )
    enqueue({ data: rows, error: null })

    const result = await tool.execute(
      { unprocessed_only: true },
      'company-1',
      'user-1',
      supabase as never,
    )

    expect(result).toEqual({
      items: [],
      count: 0,
      next_cursor: `${rows[199].created_at}__${rows[199].id}`,
      inbox_address: null,
    })
  })

  it('supports the legacy timestamp-only cursor form', async () => {
    const query = makeRecordingChain({ data: [], error: null })
    const supabase = { from: vi.fn().mockReturnValue(query.proxy) }

    await tool.execute(
      { cursor: '2026-07-01T12:00:00Z' },
      'company-1',
      'user-1',
      supabase as never,
    )

    expect(query.calls).toContainEqual({
      method: 'lt',
      args: ['created_at', '2026-07-01T12:00:00Z'],
    })
  })
})
