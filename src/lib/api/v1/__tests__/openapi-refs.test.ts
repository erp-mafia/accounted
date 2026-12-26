/**
 * Every `$ref` in the published OpenAPI document points at something the
 * document defines. Client generators (openapi-typescript, openapi-generator)
 * refuse a document with one dangling reference, so a single missing
 * component breaks every generated client.
 */

import { describe, expect, it } from 'vitest'
import { generateOpenApiSpec } from '../registry'
// Side-effect import: populates the ENDPOINTS registry from every route file.
import '../load-routes'

const spec = generateOpenApiSpec('https://unit.test')

function collectRefs(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out)
    return
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') out.add(value)
      else collectRefs(value, out)
    }
  }
}

/** Resolve a local JSON pointer (`#/a/b`) against the document. */
function resolvePointer(doc: unknown, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined
  let current: unknown = doc
  for (const raw of ref.slice(2).split('/')) {
    const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

describe('OpenAPI document references', () => {
  it('resolves every $ref to a defined component', () => {
    const refs = new Set<string>()
    collectRefs(spec, refs)
    expect(refs.size).toBeGreaterThan(0)
    const dangling = [...refs].filter((ref) => resolvePointer(spec, ref) === undefined)
    expect(dangling).toEqual([])
  })

  it('describes the error envelope every operation answers with on failure', () => {
    const op = (spec.paths['/api/v1/companies'] as Record<string, { responses: Record<string, { $ref?: string }> }>).get
    for (const status of ['401', '503']) expect(op.responses[status].$ref).toBe('#/components/responses/Error')
    const response = resolvePointer(spec, '#/components/responses/Error') as {
      content: Record<string, { schema: { $ref: string } }>
    }
    const schema = resolvePointer(spec, response.content['application/json'].schema.$ref) as {
      properties: { error: { properties: Record<string, unknown>; required: string[] } }
    }
    expect(Object.keys(schema.properties.error.properties)).toEqual(
      expect.arrayContaining(['code', 'message', 'message_en', 'recovery_hint', 'docs_url', 'request_id']),
    )
    expect(schema.properties.error.required).toEqual(expect.arrayContaining(['code', 'message']))
  })
})
