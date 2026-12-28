/**
 * The OpenAPI generator emits machine-readable request contracts:
 * path `parameters` derived from the route pattern and `requestBody` from
 * the registered Zod body schema. Historically the spec only carried
 * response schemas + prose, which forced spec consumers (agent skills,
 * client generators) to guess request shapes.
 *
 * The registered body schema is also what withApiV1 judges a request's unknown
 * fields by (../ignored-fields.ts), so a route has to register the schema it
 * parses, in constructs that walk understands.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { generateOpenApiSpec, listEndpoints, zodToJsonSchema } from '../registry'
// Side-effect import: populates the ENDPOINTS registry from every route file.
import '../load-routes'

type OperationObject = {
  parameters?: Array<{ name: string; in: string; required: boolean; description?: string; schema: unknown }>
  requestBody?: {
    required: boolean
    content: Record<string, { schema: { properties?: Record<string, unknown>; required?: string[] } }>
  }
}

const spec = generateOpenApiSpec('https://unit.test')

function operation(path: string, method: string): OperationObject {
  const op = (spec.paths[path] as Record<string, OperationObject> | undefined)?.[method]
  expect(op, `${method.toUpperCase()} ${path} missing from spec`).toBeDefined()
  return op as OperationObject
}

describe('generateOpenApiSpec request contracts', () => {
  it('declares a path parameter for every templated segment, on every operation', () => {
    for (const [path, item] of Object.entries(spec.paths)) {
      const templated = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1])
      for (const [method, op] of Object.entries(item as Record<string, OperationObject>)) {
        const declared = (op.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name)
        expect(declared.sort(), `${method.toUpperCase()} ${path}`).toEqual([...templated].sort())
      }
    }
  })

  it('emits requestBody from the registered Zod body schema', () => {
    const op = operation('/api/v1/companies/{companyId}/invoices', 'post')
    expect(op.requestBody?.required).toBe(true)
    const schema = op.requestBody?.content['application/json']?.schema
    expect(schema?.properties).toHaveProperty('customer_id')
    expect(schema?.properties).toHaveProperty('items')
    expect(schema?.required).toContain('customer_id')
  })

  it('renders a z.preprocess field by its output schema and keeps it optional', () => {
    // CreateSupplierSchema wraps email and default_expense_account in a
    // preprocess pipe (empty string means absent). The callable sits on the
    // pipe's input side, so describing the input would yield a required
    // untyped field; the spec must show the output schema and not require it.
    const op = operation('/api/v1/companies/{companyId}/suppliers', 'post')
    const schema = op.requestBody?.content['application/json']?.schema
    expect(schema?.properties?.email).toEqual({ type: 'string' })
    expect(schema?.properties?.default_expense_account).toEqual({ type: 'string' })
    expect(schema?.required).toContain('name')
    expect(schema?.required).not.toContain('email')
    expect(schema?.required).not.toContain('default_expense_account')
  })

  it('publishes a field that only takes null as null, not as anything', () => {
    const schema = operation('/api/v1/companies/{companyId}/customers/{id}', 'patch').requestBody?.content['application/json']?.schema
    expect(schema?.properties?.archived_at).toEqual({ type: 'null', description: 'null un-archives an archived customer.' })
  })

  it('renders multipart z.unknown() parts as binary file parts', () => {
    const op = operation('/api/v1/companies/{companyId}/documents', 'post')
    const schema = op.requestBody?.content['multipart/form-data']?.schema
    expect(schema?.properties?.file).toEqual({ type: 'string', format: 'binary' })
    // Non-file parts keep their real schema.
    expect(schema?.properties?.journal_entry_id).toMatchObject({ type: 'string' })
  })

  it('omits requestBody on endpoints without a registered body', () => {
    expect(operation('/api/v1/companies', 'get').requestBody).toBeUndefined()
  })

  it('converts wrapped Zod constructs (.default, z.record) instead of degrading to {}', () => {
    const op = operation('/api/v1/companies/{companyId}/journal-entries', 'post')
    const schema = op.requestBody?.content['application/json']?.schema as {
      properties: Record<string, { type?: string; enum?: unknown[]; items?: { properties: Record<string, { type?: string; additionalProperties?: unknown }> } }>
      required?: string[]
    }
    // JournalEntrySourceTypeSchema.default('manual'): enum survives, field not required.
    expect(schema.properties.source_type.enum).toContain('manual')
    expect(schema.required).not.toContain('source_type')
    const line = schema.properties.lines.items!.properties
    // nonNegativeAmount.default(0) is a number, and z.record renders as an
    // object with additionalProperties rather than an empty schema.
    expect(line.debit_amount.type).toBe('number')
    expect(line.dimensions.additionalProperties).toBeTruthy()
  })
})

describe('the text of a field', () => {
  it('is what the field does here, then what the values of a shared schema mean', () => {
    const account = z.string().describe('A BAS account.')
    const { properties } = zodToJsonSchema(
      z.object({ settles_on: account.nullable().optional().describe('Where the payment is booked.'), account_number: account.optional() }),
    )
    expect(properties?.settles_on.description).toBe('Where the payment is booked. A BAS account.')
    expect(properties?.account_number.description).toBe('A BAS account.')
  })

  it('gives a filter no default it does not have', () => {
    const { parameters } = operation('/api/v1/companies/{companyId}/salary/pay-inputs', 'get')
    expect(parameters?.find((p) => p.name === 'source')?.description).toBe('Only the rows one source sent.')
  })
})

describe('the registered body is the body the route reads', () => {
  const writes = listEndpoints().filter((ep) => ep.method !== 'GET')
  const jsonWrites = writes.filter((ep) => ep.request?.contentType !== 'multipart/form-data')

  it('a hand-written route parses the schema it registers, and registers one when it reads a body', () => {
    const problems: string[] = []
    const files = new Set(
      jsonWrites.map((ep) => join(process.cwd(), 'src', 'app', ep.path.slice(1).replace(/:([^/]+)/g, '[$1]'), 'route.ts')),
    )
    let checked = 0
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      // An operation's door (v1OperationHandler) registers and parses one input.
      if (!/\bregisterEndpoint\(/.test(source)) continue
      const parsed = new Set(
        [...source.matchAll(/([A-Za-z_]\w*)\s*\.\s*(?:safeParse|parse)(?:Async)?\(/g)].map((m) => m[1]),
      )
      const registered = [...source.matchAll(/\brequest:\s*\{[^}]*?\bbody:\s*([A-Z]\w*|input)\b(?![^}]*multipart)/g)].map((m) => m[1]!)
      checked += registered.length
      for (const name of registered) if (!parsed.has(name)) problems.push(`${file}: registers ${name} and never parses it`)
      const readsJson = /\breadV1(?:Optional)?JsonBody\(|\brequest\.(?:json|text)\(/.test(source)
      if (readsJson && registered.length === 0) problems.push(`${file}: reads a JSON body and registers none`)
    }
    expect(problems).toEqual([])
    // The scan sees the bodies: none found would pass everything above.
    expect(checked).toBeGreaterThan(70)
  })

  it('uses only constructs ignored-fields.ts can walk', () => {
    const LEAVES = new Set(['string', 'number', 'boolean', 'enum', 'literal', 'null', 'unknown', 'transform'])
    const unknown = new Set<string>()
    const seen = new Set<z.ZodType>()
    const visit = (schema: z.ZodType, at: string) => {
      if (seen.has(schema)) return
      seen.add(schema)
      if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) {
        visit(schema.unwrap() as z.ZodType, at)
      } else if (schema instanceof z.ZodPipe) {
        visit(schema.in as z.ZodType, at)
        visit(schema.out as z.ZodType, at)
      } else if (schema instanceof z.ZodUnion) {
        for (const option of schema.options as z.ZodType[]) visit(option, at)
      } else if (schema instanceof z.ZodArray) {
        visit(schema.element as z.ZodType, `${at}[]`)
      } else if (schema instanceof z.ZodRecord) {
        visit(schema.valueType as z.ZodType, `${at}.*`)
      } else if (schema instanceof z.ZodObject) {
        for (const [key, field] of Object.entries(schema.shape as Record<string, z.ZodType>)) visit(field, `${at}.${key}`)
      } else if (!LEAVES.has(schema.def.type)) {
        unknown.add(`${at}: ${schema.def.type}`)
      }
    }
    for (const ep of jsonWrites) if (ep.request?.body) visit(ep.request.body, ep.operation)
    // A new kind here: teach collect() in ../ignored-fields.ts about it, then this list.
    expect([...unknown]).toEqual([])
    expect(seen.size).toBeGreaterThan(1000)
  })
})
