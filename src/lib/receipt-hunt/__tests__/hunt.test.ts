/**
 * huntCompany's read/write shell. The ranking is covered in select.test.ts;
 * what matters here is that a dry run cannot write, and that a real run stages
 * exactly one operation per proposal with the shape the approval card reads.
 */
import { describe, it, expect, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { runWithTrace } from '@/lib/observability/trace-context-node'
import { huntCompany } from '../hunt'

type Row = Record<string, unknown>

/**
 * Minimal PostgREST stand-in: every builder method returns the chain, and
 * awaiting it yields whatever the table was seeded with. `range` is honoured so
 * fetchAllRows terminates.
 */
function mockSupabase(tables: Record<string, Row[]>, onInsert?: (t: string, rows: Row[]) => void) {
  const inserts: Array<{ table: string; rows: Row[] }> = []
  const client = {
    from(table: string) {
      let from = 0
      let to = Number.MAX_SAFE_INTEGER
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'not', 'in', 'lt', 'lte', 'gte', 'or', 'order', 'limit']) {
        chain[m] = vi.fn(() => chain)
      }
      chain.range = vi.fn((f: number, t: number) => {
        from = f
        to = t
        return chain
      })
      chain.insert = vi.fn((rows: Row[]) => {
        inserts.push({ table, rows })
        onInsert?.(table, rows)
        const written = rows.map((row, i) => ({ id: `op-${i + 1}`, ...row }))
        return { select: () => Promise.resolve({ data: written, error: null }) }
      })
      chain.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: (tables[table] ?? []).slice(from, to + 1), error: null }).then(resolve)
      return chain
    },
  }
  return { client: client as never, inserts }
}

const TX = {
  id: 'tx-1',
  company_id: 'co-1',
  date: '2026-05-02',
  description: 'CIRCLE K 421',
  merchant_name: 'Circle K',
  amount: -438.75,
  currency: 'SEK',
  amount_sek: -438.75,
  exchange_rate: null,
}

const ITEM = {
  id: 'item-1',
  document_id: 'doc-1',
  extracted_data: {
    supplier: { name: 'Circle K' },
    invoice: { invoiceDate: '2026-05-02', currency: 'SEK' },
    totals: { total: 438.75, vatAmount: 87.75 },
  },
  channel_context: null,
}

function fixture() {
  return {
    open_bank_rows: [TX],
    invoice_inbox_items: [ITEM],
    document_attachments: [{ id: 'doc-1', file_name: 'circlek.pdf' }],
    pending_operations: [],
    company_members: [{ user_id: 'user-1', role: 'owner' }],
  }
}

describe('huntCompany', () => {
  it('writes nothing on a dry run but returns what it would have staged', async () => {
    const { client, inserts } = mockSupabase(fixture(), () => {
      throw new Error('dry run must not write')
    })

    const result = await huntCompany(client, 'co-1', 'run-1', { dryRun: true })

    expect(inserts).toHaveLength(0)
    expect(result.proposed).toBe(1)
    expect(result.proposals?.[0]).toMatchObject({ transaction_id: 'tx-1', document_id: 'doc-1' })
  })

  it('stages one operation per proposal, shaped for the approval card', async () => {
    const { client, inserts } = mockSupabase(fixture())

    const result = await huntCompany(client, 'co-1', 'run-1')

    expect(result.proposed).toBe(1)
    expect(inserts).toHaveLength(1)
    const [row] = inserts[0].rows as Array<Record<string, Record<string, unknown>>>
    expect(inserts[0].table).toBe('pending_operations')
    expect(row.operation_type).toBe('attach_document_to_transaction')
    // The executor reads exactly these two params and nothing else.
    expect(row.params).toEqual({ transaction_id: 'tx-1', document_id: 'doc-1' })
    // AttachDocumentPreview treats an absent flag as potentially destructive,
    // so it has to be present and false or the card warns about an overwrite
    // that cannot happen (these transactions have no document).
    expect(row.preview_data.existing_document_is_rakenskapsinformation).toBe(false)
    expect(row.preview_data.will_overwrite_existing).toBe(false)
    expect(row.agent_metadata.run_id).toBe('run-1')
    expect(row.actor_type).toBe('cron')
    // Outside a request scope: no trace, and the row does not name the column.
    expect(row).not.toHaveProperty('trace_id')
  })

  it('sends pending_operation.created for each proposal it staged', async () => {
    const created: unknown[] = []
    const off = eventBus.on('pending_operation.created', (payload) => void created.push(payload))
    await huntCompany(mockSupabase(fixture()).client, 'co-1', 'run-1')
    off()
    expect(created).toEqual([
      expect.objectContaining({ operationId: 'op-1', operationType: 'attach_document_to_transaction', actorType: 'cron', companyId: 'co-1' }),
    ])
  })

  it('stamps the trace id of the run that staged the proposals', async () => {
    const { client, inserts } = mockSupabase(fixture())
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'

    await runWithTrace(traceId, () => huntCompany(client, 'co-1', 'run-1'))

    expect(inserts).toHaveLength(1)
    for (const row of inserts[0].rows) expect(row.trace_id).toBe(traceId)
  })

  it('does not stage when the company has no members to ask', async () => {
    const tables = { ...fixture(), company_members: [] }
    const { client, inserts } = mockSupabase(tables)

    const result = await huntCompany(client, 'co-1', 'run-1')

    expect(result.skippedNoOwner).toBe(true)
    expect(result.proposed).toBe(0)
    expect(inserts).toHaveLength(0)
  })

  // A booking staged with document_id pins the receipt on the row when
  // approved: while it waits, the row and the receipt are spoken for.
  it('leaves the row and the receipt alone while a booking that pins the receipt waits', async () => {
    const waiting = {
      id: 'op-9',
      status: 'pending',
      params: { transaction_id: 'tx-1', category: 'expense_travel', document_id: 'doc-1' },
    }
    const { client, inserts } = mockSupabase(fixture())
    const db = client as unknown as { from: (table: string) => unknown }
    const base = db.from
    db.from = (table: string) => {
      if (table !== 'pending_operations') return base(table)
      // Answers only the read that asks for waiting bookings with a document.
      const asked: Record<string, unknown> = {}
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'order', 'range']) chain[m] = vi.fn(() => chain)
      chain.eq = vi.fn((column: string, value: unknown) => {
        asked[column] = value
        return chain
      })
      chain.not = vi.fn((column: string, op: string, value: unknown) => {
        asked[`not ${column} ${op}`] = value
        return chain
      })
      chain.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({
          data:
            asked.operation_type === 'categorize_transaction' && 'not params->>document_id is' in asked ? [waiting] : [],
          error: null,
        }).then(resolve)
      return chain
    }

    const result = await huntCompany(client, 'co-1', 'run-1', { dryRun: true })

    expect(result.proposed).toBe(0)
    expect(inserts).toHaveLength(0)
  })

  it('ignores a receipt whose document is already anchored to a verifikat', async () => {
    // document_attachments is filtered on journal_entry_id IS NULL by the
    // query, so an anchored doc simply is not in the attachable set.
    const tables = { ...fixture(), document_attachments: [] }
    const { client, inserts } = mockSupabase(tables)

    const result = await huntCompany(client, 'co-1', 'run-1')

    expect(result.poolSize).toBe(0)
    expect(result.proposed).toBe(0)
    expect(inserts).toHaveLength(0)
  })
})
