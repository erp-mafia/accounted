/**
 * The contract every operation in the registry must meet (see ../types.ts).
 * An operation is defined once, but a few client-imported data tables still
 * have to know about it: the MCP scope catalogue, the risk tiers, the
 * approval vocabulary and its messages, the v1 scope map. This test names
 * exactly what is missing, so adding an operation is a matter of following
 * its failures.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { describe, expect, it } from 'vitest'
import { DIRECT_WRITE_SCOPES, STAGING_SCOPES, TOOL_SCOPE_MAP } from '@/lib/auth/scope-catalog'
import { OPERATION_RISK_TIERS, PENDING_OPERATION_TYPES } from '@/lib/pending-operations/risk-tiers'
import { OPERATION_LABEL_KEYS, SINGLE_ACTION_WARNING_KEYS } from '@/components/pending-operations/vocabulary'
import { listEndpoints } from '@/lib/api/v1/registry'
import '@/lib/api/v1/load-routes'
import { ALL_OPERATIONS as OPERATIONS } from '../registry'

const messages = (lang: 'sv' | 'en') =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../messages/${lang}.json`, import.meta.url)), 'utf8')) as {
    pending: Record<string, string>
  }

describe('operation registry contract', () => {
  it('has unique operation ids, tool names and pending types', () => {
    const ids = OPERATIONS.map((op) => op.id)
    expect(new Set(ids).size).toBe(ids.length)
    const tools = OPERATIONS.flatMap((op) => (op.mcp ? [op.mcp.name] : []))
    expect(new Set(tools).size).toBe(tools.length)
    const pending = OPERATIONS.flatMap((op) => (op.mcp?.stage ? [op.mcp.stage.pendingType] : []))
    expect(new Set(pending).size).toBe(pending.length)
  })

  it('names every operation <resource>.<verb>', () => {
    for (const op of OPERATIONS) expect(op.id, op.id).toMatch(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/)
  })

  it('takes a JSON object as input', () => {
    for (const op of OPERATIONS) expect(op.input instanceof z.ZodObject, op.id).toBe(true)
  })

  it('maps every path segment to an input field', () => {
    for (const op of OPERATIONS) {
      const shape = (op.input as unknown as z.ZodObject<z.ZodRawShape>).shape
      for (const [segment, field] of Object.entries(op.http?.pathParams ?? {})) {
        expect(op.http!.path, `${op.id}: :${segment}`).toContain(`:${segment}`)
        expect(Object.keys(shape), `${op.id}: ${field}`).toContain(field)
      }
    }
  })

  it('is registered in the v1 spec under its scope', () => {
    const registered = new Map(listEndpoints().map((e) => [e.operation, e]))
    for (const op of OPERATIONS.filter((o) => o.http)) {
      const endpoint = registered.get(op.id)
      expect(endpoint, `${op.id}: route file missing or not imported by load-routes.ts`).toBeDefined()
      expect(endpoint!.path).toBe(op.http!.path)
      expect(endpoint!.scope, `${op.id}: endpoint scope`).toBe(op.scope)
    }
  })

  it('gates every MCP tool by the operation scope', () => {
    for (const op of OPERATIONS.filter((o) => o.mcp)) {
      expect(TOOL_SCOPE_MAP[op.mcp!.name], `${op.mcp!.name}: TOOL_SCOPE_MAP`).toBe(op.scope)
    }
  })

  it('stages every MCP write, described as staging, within the description budget', () => {
    for (const op of OPERATIONS.filter((o) => o.mcp && o.kind === 'write' && !o.mcp.direct)) {
      expect(op.mcp!.stage, `${op.id}: MCP writes stage unless they are direct`).toBeDefined()
      const description = op.mcp!.description ?? op.docs.summary
      expect(description, op.id).toMatch(/\bstage\b/i)
      expect(description.length, op.id).toBeLessThanOrEqual(280)
    }
  })

  it('writes directly over MCP only what never reaches the books (DIRECT_WRITE_SCOPES), never described as staging', () => {
    const direct = OPERATIONS.filter((o) => o.mcp?.direct)
    for (const op of direct) {
      expect(op.kind, op.id).toBe('write')
      expect(op.mcp!.stage, `${op.id}: direct and stage are exclusive`).toBeUndefined()
      expect(DIRECT_WRITE_SCOPES, `${op.id}: scope ${op.scope}`).toContain(op.scope)
      expect(STAGING_SCOPES, `${op.id}: a direct scope never stages`).not.toContain(op.scope)
      const description = op.mcp!.description ?? op.docs.summary
      expect(description, op.id).not.toMatch(/\bstage/i)
      expect(description.length, op.id).toBeLessThanOrEqual(280)
    }
    // Every operation under a direct scope is a read or a direct write: none of them stages.
    for (const op of OPERATIONS.filter((o) => DIRECT_WRITE_SCOPES.includes(o.scope))) {
      expect(op.mcp?.stage, op.id).toBeUndefined()
    }
    // The liquidity forecast's rows (decision 2026-10-28), the accounting firm's recurring tasks (#4166) and what its clients pay.
    expect(direct.map((o) => o.id).sort()).toEqual([
      'byra-agreements.set',
      'byra-tasks.complete',
      'byra-tasks.create',
      'byra-tasks.remove',
      'byra-tasks.update',
      'cash-forecast-rows.cancel',
      'cash-forecast-rows.upsert-batch',
    ])
  })

  it('labels every pending operation type in both languages, so none shows its raw name', () => {
    const sv = messages('sv').pending
    const en = messages('en').pending
    const missing = PENDING_OPERATION_TYPES.filter((type) => {
      const key = OPERATION_LABEL_KEYS[type]
      return !key || !sv[key] || !en[key]
    })
    expect(missing).toEqual([])
  })

  it('declares every pending type in the risk tiers, the vocabulary and both languages', () => {
    const sv = messages('sv').pending
    const en = messages('en').pending
    for (const op of OPERATIONS.filter((o) => o.mcp?.stage)) {
      const type = op.mcp!.stage!.pendingType
      expect(OPERATION_RISK_TIERS[type], `${type}: OPERATION_RISK_TIERS`).toBe(op.risk)
      const labelKey = OPERATION_LABEL_KEYS[type]
      expect(labelKey, `${type}: OPERATION_LABEL_KEYS`).toBeDefined()
      expect(sv[labelKey], `${type}: messages/sv.json pending.${labelKey}`).toBeTruthy()
      expect(en[labelKey], `${type}: messages/en.json pending.${labelKey}`).toBeTruthy()
      if (op.risk !== 'low') {
        // A consequence sentence: a message key in both languages.
        const warningKey = SINGLE_ACTION_WARNING_KEYS[type]
        expect(warningKey, `${type}: SINGLE_ACTION_WARNING_KEYS (risk ${op.risk})`).toBeDefined()
        expect(sv[warningKey], `${type}: messages/sv.json pending.${warningKey}`).toBeTruthy()
        expect(en[warningKey], `${type}: messages/en.json pending.${warningKey}`).toBeTruthy()
      }
    }
  })
})
