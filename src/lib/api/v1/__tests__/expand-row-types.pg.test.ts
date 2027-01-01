/**
 * What ?expand= embeds is documented as loosely as the database holds it.
 *
 * A field documented stricter than its column makes a strict generated
 * client refuse a real answer: that is what every nullable field did when the
 * spec dropped null (#2515). So a column that can be null is documented as
 * one that can be, and with the type PostgREST answers it in, also after a
 * later migration changes the column.
 *
 * Which fields an embed has is held in expand-answers-documented.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { getPool } from '@/tests/pg/setup'
import { InvoiceRowShape } from '../invoice-columns'
import { listEndpoints, queryParameters, responseJsonSchema, zodToJsonSchema, type JsonSchema } from '../registry'
// Side-effect import: populates the ENDPOINTS registry from every route file.
import '../load-routes'

/** The table behind each embedded record, by operation and key. */
const TABLES: Record<string, string> = {
  'customers.get invoices': 'invoices',
  'invoices.get customer': 'customers',
  'invoices.get items': 'invoice_items',
  'invoices.get payments': 'invoice_payments',
  'invoices.list customer': 'customers',
  'invoices.list items': 'invoice_items',
  'supplier-invoices.get supplier': 'suppliers',
  'supplier-invoices.get items': 'supplier_invoice_items',
  'supplier-invoices.get payments': 'supplier_invoice_payments',
  'suppliers.get supplier_invoices': 'supplier_invoices',
}

/**
 * Not a selected row: lib/parties/party-api.ts composes a party, lib/documents/reading a reading,
 * lib/invoices/deduction-buyers-stored.ts the buyers who share a skattereduktion.
 */
const COMPOSED = new Set([
  'customers.get party',
  'invoices.get deduction_buyers',
  'suppliers.get party',
  'supplier-invoices.get reading',
])

/** Computed by the handler, so no column: lib/invoices/amount-to-pay-fields.ts. */
const COMPUTED = new Set(['amount_to_pay', 'ore_rounding_amount'])

/** Null in the table, never in the answer: the read takes only the owed statuses. */
const FILTERED = new Set(['customers.get invoices.status'])

/**
 * Nullable in the table, documented as always there since the API's first
 * version: null here would change the type for every client that has one.
 */
const ALWAYS_STATED = new Set(['customer_id', 'status', 'currency', 'total'].map((field) => `invoices.${field}`))

const JSON_TYPE: Record<string, string> = {
  uuid: 'string',
  text: 'string',
  date: 'string',
  'timestamp with time zone': 'string',
  integer: 'number',
  numeric: 'number',
  boolean: 'boolean',
  jsonb: 'object',
}

const embeds = new Map<string, JsonSchema>()
for (const ep of listEndpoints()) {
  if (!queryParameters(ep).some((p) => p.name === 'expand')) continue
  const data = responseJsonSchema(ep).properties!.data!
  for (const [key, embed] of Object.entries((data.items ?? data).properties!)) {
    const row = embed.items ?? embed
    if (row.properties) embeds.set(`${ep.operation} ${key}`, row)
  }
}

/** What the documentation of a row says that its table does not, one line per field. */
async function againstTable(name: string, table: string, documentedRow: JsonSchema): Promise<string[]> {
  const { rows: columns } = await getPool().query<{ column_name: string; data_type: string; is_nullable: string }>(
    `SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  )
  const problems: string[] = []
  for (const [field, documented] of Object.entries(documentedRow.properties!)) {
    if (COMPUTED.has(field)) continue
    const column = columns.find((c) => c.column_name === field)
    const types = [documented.type].flat()
    if (!column) problems.push(`${field} is not a column`)
    else if (!types.includes(JSON_TYPE[column.data_type])) {
      problems.push(`${field} is ${column.data_type}, documented as ${types.join(' or ')}`)
    } else if (column.is_nullable === 'YES' && !types.includes('null') && !FILTERED.has(`${name}.${field}`) && !ALWAYS_STATED.has(`${name}.${field}`)) {
      problems.push(`${field} can be null, documented as never null`)
    }
  }
  return problems
}

describe('the rows ?expand= embeds, against their tables', () => {
  it('knows the table behind every embed: add a new one to TABLES', () => {
    expect([...embeds.keys()].sort()).toEqual([...Object.keys(TABLES), ...COMPOSED].sort())
  })

  it.each(Object.entries(TABLES))('%s is documented as %s holds it', async (name, table) => {
    expect(await againstTable(name, table, embeds.get(name)!)).toEqual([])
  })
})

describe('the invoice itself, against its table', () => {
  it('InvoiceRowShape is documented as invoices holds it', async () => {
    expect(await againstTable('invoices', 'invoices', zodToJsonSchema(z.object(InvoiceRowShape)))).toEqual([])
  })
})
