/**
 * What a model is asked to answer is written three times: the schema its
 * answer is read with, the shape in the instructions, and the JSON schema an
 * endpoint in strict mode holds it to. A key only the first has is never
 * answered: the instructions do not ask for it, or strict mode refuses it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'

const { extractFromDocument } = vi.hoisted(() => ({ extractFromDocument: vi.fn() }))
vi.mock('@/lib/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai')>()),
  getAiService: () => ({ extractFromDocument }),
}))

import { ExtractionSchema, extractInvoiceFields } from '../extract-invoice-fields'

/** The keys of an object and of every object and list in it; a value has none. */
type Keys = { [key: string]: Keys }
type JsonSchema = { properties?: Record<string, JsonSchema>; items?: JsonSchema; required?: string[]; additionalProperties?: boolean }

async function asked(): Promise<{ system: string; jsonSchema: JsonSchema }> {
  await extractInvoiceFields({ buffer: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf', fileName: 'faktura.pdf' })
  return extractFromDocument.mock.calls[0]![0]
}

/** What the answer is read with, but for the one key the code sets itself. */
function keysRead(): Keys {
  const keysOf = (schema: z.core.$ZodType): Keys => {
    const def = schema._zod.def as { innerType?: z.core.$ZodType; element?: z.core.$ZodType; shape?: Record<string, z.core.$ZodType> }
    const inner = def.innerType ?? def.element
    if (inner) return keysOf(inner)
    return Object.fromEntries(Object.entries(def.shape ?? {}).map(([key, value]) => [key, keysOf(value)]))
  }
  const { totalSource: _setByTheCode, ...keys } = keysOf(ExtractionSchema)
  return keys
}

/** The shape the instructions show: from the first line that opens an object to the one that closes it. */
function keysShown(system: string): Keys {
  const shape = system.slice(system.indexOf('\n{\n'), system.indexOf('\n}\n') + 2).replace(/\/\/.*$/gm, '')
  const root: Keys = {}
  const open: Keys[] = []
  let next = root
  for (const [token, key] of shape.matchAll(/"(\w+)"\s*:|[{}]/g)) {
    if (token === '{') open.push(next)
    else if (token === '}') open.pop()
    else next = open[open.length - 1]![key!] = {}
  }
  return root
}

function keysAllowed(schema: JsonSchema): Keys {
  const { properties = {} } = schema.items ?? schema
  return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, keysAllowed(value)]))
}

/** Every object in a JSON schema, itself and those in its lists included. */
function objectsOf(schema: JsonSchema): JsonSchema[] {
  const object = schema.items ?? schema
  return object.properties ? [object, ...Object.values(object.properties).flatMap(objectsOf)] : []
}

beforeEach(() => {
  vi.clearAllMocks()
  extractFromDocument.mockResolvedValue({ ok: false, skipped: 'ai_unconfigured' })
})

describe('the answer a model is asked for has every key it is read with', () => {
  it('in the shape the instructions show', async () => {
    const { system } = await asked()
    expect(keysShown(system)).toEqual(keysRead())
  })

  it('in the schema strict mode holds it to', async () => {
    const { jsonSchema } = await asked()
    expect(keysAllowed(jsonSchema)).toEqual(keysRead())
  })

  it('and strict mode is told that each of them is required, and nothing else allowed', async () => {
    const { jsonSchema } = await asked()
    const objects = objectsOf(jsonSchema)
    // The answer, payment, supplier, buyer, invoice, totals and the three lists.
    expect(objects).toHaveLength(9)
    for (const object of objects) {
      expect([...(object.required ?? [])].sort()).toEqual(Object.keys(object.properties!).sort())
      expect(object.additionalProperties).toBe(false)
    }
  })
})
