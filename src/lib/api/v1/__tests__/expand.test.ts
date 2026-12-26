import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineExpand, parseExpand } from '../expand'
import { zodToJsonSchema } from '../registry'

const ALLOWED = ['customer', 'items', 'payments'] as const

const urlWith = (q: string): URL => new URL(`https://x.test/path${q}`)

describe('defineExpand', () => {
  const EXPAND = defineExpand({
    customer: z.object({ name: z.string() }).nullable(),
    items: z.array(z.object({ id: z.string() })).describe('Sort by sort_order.'),
  })

  it('documents each embed as optional, and which key it comes with before its own text', () => {
    const record = zodToJsonSchema(z.object({ id: z.string() }).extend(EXPAND.response))
    expect(record.required).toEqual(['id'])
    expect(record.properties?.customer).toMatchObject({
      type: ['object', 'null'],
      description: 'Only with ?expand=customer.',
    })
    expect(record.properties?.items).toMatchObject({
      type: 'array',
      description: 'Only with ?expand=items. Sort by sort_order.',
    })
  })

  it('names the same keys in the parameter and in the allowlist', () => {
    expect(zodToJsonSchema(z.object(EXPAND.query)).properties?.expand.description).toBe(
      'Comma-separated related records to embed: customer, items. An unknown key returns 400 VALIDATION_ERROR.',
    )
    expect(parseExpand(urlWith('?expand=items,bogus'), EXPAND.keys)).toEqual({
      ok: false,
      invalidKeys: ['bogus'],
      allowed: ['customer', 'items'],
    })
  })
})

describe('parseExpand', () => {
  it('returns an empty Set when no expand param is present', () => {
    const r = parseExpand(urlWith(''), ALLOWED)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.expand.size).toBe(0)
  })

  it('parses a single key', () => {
    const r = parseExpand(urlWith('?expand=customer'), ALLOWED)
    expect(r.ok).toBe(true)
    if (r.ok) expect([...r.expand]).toEqual(['customer'])
  })

  it('parses multiple comma-separated keys', () => {
    const r = parseExpand(urlWith('?expand=customer,items'), ALLOWED)
    expect(r.ok).toBe(true)
    if (r.ok) expect([...r.expand].sort()).toEqual(['customer', 'items'])
  })

  it('trims whitespace around keys', () => {
    const r = parseExpand(urlWith('?expand=customer , items'), ALLOWED)
    expect(r.ok).toBe(true)
    if (r.ok) expect([...r.expand].sort()).toEqual(['customer', 'items'])
  })

  it('collapses duplicates', () => {
    const r = parseExpand(urlWith('?expand=customer,customer'), ALLOWED)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.expand.size).toBe(1)
  })

  it('rejects unknown keys with VALIDATION_ERROR-shaped result', () => {
    const r = parseExpand(urlWith('?expand=customer,bogus'), ALLOWED)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.invalidKeys).toEqual(['bogus'])
      expect(r.allowed).toEqual(['customer', 'items', 'payments'])
    }
  })

  it('reports all invalid keys, not just the first', () => {
    const r = parseExpand(urlWith('?expand=foo,bar,customer'), ALLOWED)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.invalidKeys.sort()).toEqual(['bar', 'foo'])
  })

  it('ignores empty entries from trailing commas', () => {
    const r = parseExpand(urlWith('?expand=customer,'), ALLOWED)
    expect(r.ok).toBe(true)
    if (r.ok) expect([...r.expand]).toEqual(['customer'])
  })
})
