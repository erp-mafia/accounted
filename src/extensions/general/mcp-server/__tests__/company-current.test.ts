import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { companyCurrentResource } from '../resources/company-current'

// The inbox address is read only where an inbound mail domain exists
// (lib/documents/inbox-address.ts); set one so the company_inboxes query is
// issued and its columns stay under the schema check below.
beforeAll(() => {
  process.env.RESEND_INBOUND_DOMAIN = 'in.example.test'
})
afterAll(() => {
  delete process.env.RESEND_INBOUND_DOMAIN
})

/**
 * The shared mock Supabase harness is a permissive proxy: it accepts any
 * `.select()` string and resolves to whatever was enqueued, so a column that
 * does not exist in Postgres passes every mocked test and only fails silently
 * in production (PostgREST errors, the resource swallows it, the derived field
 * is null forever). That is exactly how `invoices.sent_at` shipped: a phantom
 * column that told every MCP agent no invoice had ever been sent.
 *
 * This recorder captures the table and column list of each query so the tests
 * below can assert on what was actually requested.
 */
type RecordedCall = {
  table: string
  select: string | null
  selectOptions: Record<string, unknown> | null
  methods: { name: string; args: unknown[] }[]
}

type QueryResult = { data?: unknown; error?: unknown; count?: number | null }

function createRecordingSupabase(results: QueryResult[]) {
  const calls: RecordedCall[] = []
  let index = 0

  const from = (table: string) => {
    const result = results[index++] ?? {}
    const call: RecordedCall = { table, select: null, selectOptions: null, methods: [] }
    calls.push(call)

    const chain: unknown = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (value: unknown) => void) =>
              resolve({
                data: result.data ?? null,
                error: result.error ?? null,
                count: result.count ?? null,
              })
          }
          return (...args: unknown[]) => {
            if (prop === 'select') {
              call.select = (args[0] as string) ?? null
              call.selectOptions = (args[1] as Record<string, unknown>) ?? null
            }
            call.methods.push({ name: String(prop), args })
            return chain
          }
        },
      },
    )

    return chain
  }

  return { supabase: { from } as never, calls }
}

const ctx = (supabase: never) => ({
  supabase,
  companyId: 'company-1',
  userId: 'user-1',
  scopes: [],
})

/**
 * The queries in the order the resource issues them inside its Promise.all.
 * Every column here was verified to exist against the production schema
 * (information_schema.columns, project pwxtzglxptnnvjrpixpg) on 2026-07-26.
 * If you change a select, re-verify it there before updating this list: the
 * mocked harness will not catch a name you invented.
 */
const EXPECTED_QUERIES: { table: string; columns: string[] }[] = [
  { table: 'companies', columns: ['id', 'name', 'org_number', 'entity_type', 'archived_at', 'created_at'] },
  {
    table: 'company_settings',
    columns: [
      'pays_salaries', 'f_skatt', 'vat_registered', 'vat_number', 'moms_period',
      'fiscal_year_start_month', 'accounting_method', 'default_voucher_series',
      'bookkeeping_locked_through', 'auto_lock_period_days', 'invoice_prefix',
      'next_invoice_number', 'invoice_default_days', 'is_sandbox',
    ],
  },
  {
    table: 'fiscal_periods',
    columns: ['id', 'name', 'period_start', 'period_end', 'is_closed', 'locked_at', 'closing_entry_id'],
  },
  { table: 'fiscal_periods', columns: ['id', 'name', 'period_start', 'period_end', 'locked_at'] },
  { table: 'customers', columns: ['id'] },
  { table: 'suppliers', columns: ['id'] },
  { table: 'invoices', columns: ['id'] },
  { table: 'supplier_invoices', columns: ['id'] },
  { table: 'open_bank_rows', columns: ['id'] },
  {
    table: 'voucher_sequences',
    columns: [
      'voucher_series', 'last_number', 'fiscal_period_id',
      'fiscal_periods!inner(name, period_start, period_end)',
    ],
  },
  { table: 'journal_entries', columns: ['created_at'] },
  { table: 'invoice_deliveries', columns: ['sent_at'] },
  { table: 'bank_connections', columns: ['last_synced_at'] },
  { table: 'deadlines', columns: ['id', 'title', 'due_date', 'deadline_type', 'priority', 'status'] },
  { table: 'company_inboxes', columns: ['local_part'] },
  { table: 'arkiv_usage_daily', columns: ['activity', 'units'] },
  // countUnbookedBankTransactions' business leg, issued after its untriaged
  // head count (the `open_bank_rows` entry above) resolves.
  { table: 'open_bank_rows', columns: ['id'] },
]

/** One empty result per query, so the resource can run end to end. */
function emptyResults(): QueryResult[] {
  const results: QueryResult[] = EXPECTED_QUERIES.map(() => ({ data: null, count: 0 }))
  results[0] = { data: { id: 'company-1', name: 'Test AB' } }
  return results
}

function parseColumns(select: string | null): string[] {
  if (!select) return []
  // Split on commas that are not inside an embedded-resource parenthesis.
  const columns: string[] = []
  let depth = 0
  let current = ''
  for (const char of select) {
    if (char === '(') depth++
    if (char === ')') depth--
    if (char === ',' && depth === 0) {
      columns.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  if (current.trim()) columns.push(current.trim())
  return columns.filter(Boolean)
}

function findCall(calls: RecordedCall[], table: string) {
  return calls.filter((c) => c.table === table)
}

function argsOf(call: RecordedCall, method: string) {
  return call.methods.filter((m) => m.name === method).map((m) => m.args)
}

describe('Accounted://company/current query shape', () => {
  it('requests only tables and columns that exist in the schema', async () => {
    const { supabase, calls } = createRecordingSupabase(emptyResults())

    await companyCurrentResource.read(ctx(supabase))

    expect(calls.map((c) => c.table)).toEqual(EXPECTED_QUERIES.map((q) => q.table))
    calls.forEach((call, i) => {
      expect(parseColumns(call.select)).toEqual(EXPECTED_QUERIES[i].columns)
    })
  })

  it('reads the sent timestamp from invoice_deliveries, never from invoices', async () => {
    const { supabase, calls } = createRecordingSupabase(emptyResults())

    await companyCurrentResource.read(ctx(supabase))

    // invoices has no sent timestamp of any kind; selecting one there always
    // yields null, which the agent reads as "no invoice was ever sent".
    for (const call of findCall(calls, 'invoices')) {
      expect(parseColumns(call.select)).not.toContain('sent_at')
    }

    const [delivery] = findCall(calls, 'invoice_deliveries')
    expect(delivery).toBeDefined()
    expect(parseColumns(delivery.select)).toEqual(['sent_at'])
    expect(argsOf(delivery, 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(argsOf(delivery, 'not')).toContainEqual(['sent_at', 'is', null])
    expect(argsOf(delivery, 'order')).toContainEqual(['sent_at', { ascending: false }])
  })

  it('lists open deadlines only: neither completed nor dismissed (crm#1848, #207)', async () => {
    const { supabase, calls } = createRecordingSupabase(emptyResults())

    await companyCurrentResource.read(ctx(supabase))

    const [deadlines] = findCall(calls, 'deadlines')
    expect(argsOf(deadlines, 'eq')).toContainEqual(['is_completed', false])
    expect(argsOf(deadlines, 'is')).toEqual([['dismissed_at', null]])
  })

  it('filters categorizations on a source_type the engine actually writes', async () => {
    const { supabase, calls } = createRecordingSupabase(emptyResults())

    await companyCurrentResource.read(ctx(supabase))

    // journal_entries_source_type_check has no 'transaction' member; the
    // engine writes 'bank_transaction' when a bank transaction is booked.
    const [entries] = findCall(calls, 'journal_entries')
    expect(argsOf(entries, 'eq')).toContainEqual(['source_type', 'bank_transaction'])
    expect(argsOf(entries, 'eq')).not.toContainEqual(['source_type', 'transaction'])
  })

  it('counts only fakturor as open AR: proformas, delivery notes and quotes are never receivables', async () => {
    const { supabase, calls } = createRecordingSupabase(emptyResults())

    await companyCurrentResource.read(ctx(supabase))

    const [invoices] = findCall(calls, 'invoices')
    expect(invoices).toBeDefined()
    expect(argsOf(invoices, 'eq')).toContainEqual(['document_type', 'invoice'])
  })

  // It counted drafts and left a part paid invoice out: what is owed has one
  // population (filterOwedInvoices), the count an agent reads included.
  it('counts what customers owe: a part paid invoice in, a draft and a credit note out', async () => {
    const { supabase, calls } = createRecordingSupabase(emptyResults())

    await companyCurrentResource.read(ctx(supabase))

    const [invoices] = findCall(calls, 'invoices')
    expect(argsOf(invoices, 'in')).toEqual([['status', ['sent', 'overdue', 'partially_paid']]])
    expect(argsOf(invoices, 'is')).toContainEqual(['credited_invoice_id', null])
    expect(argsOf(invoices, 'gte')).toContainEqual(['total', 0])
    expect(argsOf(invoices, 'gt')).toContainEqual(['remaining_amount', 0])
  })
})

describe('Accounted://company/current intake', () => {
  it('composes the forwarding address from the active inbox (crm#1174)', async () => {
    const results = emptyResults()
    const inboxIndex = EXPECTED_QUERIES.findIndex((q) => q.table === 'company_inboxes')
    results[inboxIndex] = { data: { local_part: 'acme-7f3k' } }
    const { supabase, calls } = createRecordingSupabase(results)

    const result = (await companyCurrentResource.read(ctx(supabase))) as { intake: { email: string | null } }

    expect(result.intake.email).toBe('acme-7f3k@in.example.test')
    const [inbox] = findCall(calls, 'company_inboxes')
    expect(argsOf(inbox, 'eq')).toEqual([['company_id', 'company-1'], ['status', 'active']])
  })
})

describe('Accounted://company/current unbooked count', () => {
  it('counts unbooked transactions with the shared definition, not journal_entry_id IS NULL alone', async () => {
    const results = emptyResults()
    results[8] = { count: 3 } // untriaged head count
    results[16] = { count: 1 } // business head count
    const { supabase, calls } = createRecordingSupabase(results)

    const result = (await companyCurrentResource.read(ctx(supabase))) as {
      counts: { uncategorized_transactions: number | null }
    }

    const [untriaged, business] = findCall(calls, 'open_bank_rows')
    expect(argsOf(untriaged, 'is')).toContainEqual(['is_business', null])
    expect(argsOf(business, 'eq')).toContainEqual(['is_business', true])
    // 3 untriaged + 1 business row anchored nowhere.
    expect(result.counts.uncategorized_transactions).toBe(4)
  })

  it('reports null, not zero, when the count fails', async () => {
    const results = emptyResults()
    results[8] = { error: { message: 'statement timeout' } }
    const { supabase } = createRecordingSupabase(results)

    const result = (await companyCurrentResource.read(ctx(supabase))) as {
      counts: { uncategorized_transactions: number | null }
    }

    expect(result.counts.uncategorized_transactions).toBeNull()
  })
})

describe('Accounted://company/current: a read that fails is never nothing', () => {
  const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }

  it('reports a count that could not be read as null, not zero', async () => {
    const results = emptyResults()
    results[4] = { error: TIMEOUT } // customers
    results[5] = { error: TIMEOUT } // suppliers
    results[6] = { error: TIMEOUT } // open invoices
    results[7] = { error: TIMEOUT } // open supplier invoices
    const { supabase } = createRecordingSupabase(results)

    const result = (await companyCurrentResource.read(ctx(supabase))) as { counts: Record<string, number | null> }

    expect(result.counts).toMatchObject({ customers: null, suppliers: null, open_invoices: null, open_supplier_invoices: null })
  })

  it.each([
    [1, /Failed to read company settings/],
    [2, /Failed to read active fiscal period/],
    [3, /Failed to read open fiscal periods/],
    [9, /Failed to read voucher series/],
    [13, /Failed to read upcoming deadlines/],
  ])('throws instead of answering slot %i as missing or empty', async (slot, message) => {
    const results = emptyResults()
    results[slot] = { error: TIMEOUT }
    await expect(companyCurrentResource.read(ctx(createRecordingSupabase(results).supabase))).rejects.toThrow(message)
  })
})

describe('Accounted://company/current recency signals', () => {
  it('surfaces the delivery timestamp as last_invoice_sent_at', async () => {
    const results = emptyResults()
    results[10] = { data: { created_at: '2026-07-20T08:00:00.000Z' } }
    results[11] = { data: { sent_at: '2026-07-25T13:09:31.130Z' } }
    results[12] = { data: { last_synced_at: '2026-07-26T04:00:00.000Z' } }
    const { supabase } = createRecordingSupabase(results)

    const result = (await companyCurrentResource.read(ctx(supabase))) as {
      recent: {
        last_categorization_at: string | null
        last_invoice_sent_at: string | null
        last_bank_sync_at: string | null
      }
    }

    expect(result.recent).toEqual({
      last_categorization_at: '2026-07-20T08:00:00.000Z',
      last_invoice_sent_at: '2026-07-25T13:09:31.130Z',
      last_bank_sync_at: '2026-07-26T04:00:00.000Z',
    })
  })

  it('reports no activity as null when the tables are genuinely empty', async () => {
    const { supabase } = createRecordingSupabase(emptyResults())

    const result = (await companyCurrentResource.read(ctx(supabase))) as {
      recent: Record<string, string | null>
    }

    expect(result.recent).toEqual({
      last_categorization_at: null,
      last_invoice_sent_at: null,
      last_bank_sync_at: null,
    })
  })

  it('throws instead of reporting a failed delivery read as "never sent"', async () => {
    const results = emptyResults()
    results[11] = { error: { code: '42703', message: 'column invoice_deliveries.sent_at does not exist' } }
    const { supabase } = createRecordingSupabase(results)

    await expect(companyCurrentResource.read(ctx(supabase))).rejects.toThrow(
      /Failed to read last invoice delivery/,
    )
  })

  it('throws when the categorization or bank-sync read fails', async () => {
    const categorizationFailed = emptyResults()
    categorizationFailed[10] = { error: { code: '57014', message: 'statement timeout' } }
    await expect(
      companyCurrentResource.read(ctx(createRecordingSupabase(categorizationFailed).supabase)),
    ).rejects.toThrow(/Failed to read last categorization/)

    const bankSyncFailed = emptyResults()
    bankSyncFailed[12] = { error: { code: '57014', message: 'statement timeout' } }
    await expect(
      companyCurrentResource.read(ctx(createRecordingSupabase(bankSyncFailed).supabase)),
    ).rejects.toThrow(/Failed to read last bank sync/)
  })

  it('treats PGRST116 as no rows, not as a failure', async () => {
    const results = emptyResults()
    results[11] = { error: { code: 'PGRST116', message: 'no rows returned' } }
    const { supabase } = createRecordingSupabase(results)

    const result = (await companyCurrentResource.read(ctx(supabase))) as {
      recent: Record<string, string | null>
    }

    expect(result.recent.last_invoice_sent_at).toBeNull()
  })
})
