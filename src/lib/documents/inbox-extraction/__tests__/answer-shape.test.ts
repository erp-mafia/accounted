/**
 * What a model is asked to answer is written three times: the schema its
 * answer is read with, the shape in the instructions, and the JSON schema an
 * endpoint in strict mode holds it to. A key only the first has is never
 * answered: the instructions do not ask for it, or strict mode refuses it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { extractFromDocument } = vi.hoisted(() => ({ extractFromDocument: vi.fn() }))
vi.mock('@/lib/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai')>()),
  getAiService: () => ({ extractFromDocument }),
}))

import { ExtractionSchema, extractInvoiceFields } from '../extract-invoice-fields'

type JsonObject = { properties: Record<string, JsonObject & { items?: JsonObject }>; required: string[] }

async function asked(): Promise<{ system: string; jsonSchema: JsonObject }> {
  await extractInvoiceFields({ buffer: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf', fileName: 'faktura.pdf' })
  return extractFromDocument.mock.calls[0]![0]
}

/** The keys of one object in the shape the instructions show, by the lines between its braces. */
function keysInShape(system: string, opens: string, closes: string): string[] {
  const from = system.indexOf(opens)
  const block = system.slice(from + opens.length, system.indexOf(closes, from))
  return [...block.matchAll(/^\s*"(\w+)":/gm)].map((match) => match[1]!)
}

beforeEach(() => {
  vi.clearAllMocks()
  extractFromDocument.mockResolvedValue({ ok: false, skipped: 'ai_unconfigured' })
})

describe('the answer a model is asked for has every key it is read with', () => {
  it.each([
    ['invoice', ExtractionSchema.shape.invoice, '"invoice": {', '\n  },'],
    ['lineItems', ExtractionSchema.shape.lineItems.element, '"lineItems": [', '\n  ],'],
  ] as const)('%s', async (part, schema, opens, closes) => {
    const { system, jsonSchema } = await asked()
    const keys = Object.keys(schema.shape).sort()
    const strict = part === 'lineItems' ? jsonSchema.properties[part]!.items! : jsonSchema.properties[part]!

    expect(keysInShape(system, opens, closes).sort()).toEqual(keys)
    expect(Object.keys(strict.properties).sort()).toEqual(keys)
    expect([...strict.required].sort()).toEqual(keys)
  })
})
