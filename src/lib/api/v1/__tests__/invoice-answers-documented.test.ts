/**
 * What an invoice answers is in its documented answer.
 *
 * POST, GET and PATCH select INVOICE_FULL_COLUMNS, and their response schemas
 * are written by hand. The spec publishes `additionalProperties: false`, so a
 * column left out of a schema reads as a field the API does not have, and a
 * strict generated client refuses the answer that carries it. Their types and
 * nulls are held against the table in expand-row-types.pg.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { INVOICE_FULL_COLUMNS } from '../invoice-columns'
import { listEndpoints, responseJsonSchema } from '../registry'
// Side-effect import: populates the ENDPOINTS registry from every route file.
import '../load-routes'

const columns = INVOICE_FULL_COLUMNS.split(',').map((column) => column.trim())

function documentedFields(operation: string): string[] {
  const endpoint = listEndpoints().find((ep) => ep.operation === operation)!
  return Object.keys(responseJsonSchema(endpoint).properties!.data!.properties!)
}

describe('the documented invoice', () => {
  it.each(['invoices.get', 'invoices.create', 'invoices.update'])('%s documents every column it answers', (operation) => {
    const documented = documentedFields(operation)
    expect(columns.filter((column) => !documented.includes(column))).toEqual([])
  })

  // The rows come with POST always, and with PATCH when they were replaced.
  it.each(['invoices.create', 'invoices.update'])('%s documents the rows it answers', (operation) => {
    expect(documentedFields(operation)).toContain('items')
  })
})
