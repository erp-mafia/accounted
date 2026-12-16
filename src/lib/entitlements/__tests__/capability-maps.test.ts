import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  MCP_TOOL_CAPABILITY_MAP,
  PAID_OPERATION_CAPABILITY_MAP,
  PAID_CAPABILITIES,
  CAPABILITY,
} from '../keys'

/**
 * These maps are the contract that gates the paid MCP/agent path (dispatch +
 * commit). Locking the exact entries is the guard against a future paid
 * external-service tool silently bypassing the paywall: mirrors the
 * TOOL_SCOPE_MAP assertions in the mcp-server tests.
 */

beforeEach(() => {
  vi.clearAllMocks()
})
/**
 * MCP tools that invoke a paid capability directly (no stage→commit round-trip),
 * so they are gated at DISPATCH only and have no commit-time (operation-map)
 * counterpart.
 */
const DISPATCH_ONLY_MCP_TOOLS = new Set<string>([
  // Onboarding connect-link tools: read status + hand out a browser link; no commit counterpart.
  'gnubok_connect_bank',
  'gnubok_connect_skatteverket',
  // Agent-triggered PSD2 sync: inline Enable Banking call, no staged operation.
  'gnubok_sync_bank',
])

describe('MCP_TOOL_CAPABILITY_MAP', () => {
  it('gates exactly the paid MCP tools (the external-service tools; the document uploads gate only their OCR call)', () => {
    expect(MCP_TOOL_CAPABILITY_MAP).toEqual({
      gnubok_send_invoice: CAPABILITY.email_send,
      gnubok_bulk_send_invoices: CAPABILITY.email_send,
      // salary-runs.send-payslips emails employees: the same paid chokepoint.
      gnubok_send_payslips: CAPABILITY.email_send,
      gnubok_vat_declaration_submit: CAPABILITY.skatteverket,
      gnubok_agi_submit: CAPABILITY.skatteverket,
      gnubok_connect_bank: CAPABILITY.bank_sync,
      gnubok_sync_bank: CAPABILITY.bank_sync,
      gnubok_connect_skatteverket: CAPABILITY.skatteverket,
      // Sending a document (or a locked årsredovisning) for BankID signing.
      gnubok_request_signature: CAPABILITY.signing,
      gnubok_request_arsredovisning_signatures: CAPABILITY.signing,
    })
  })

  it('only maps tools to PAID capabilities', () => {
    for (const key of Object.values(MCP_TOOL_CAPABILITY_MAP)) {
      expect(PAID_CAPABILITIES).toContain(key)
    }
  })
})

describe('PAID_OPERATION_CAPABILITY_MAP', () => {
  it('gates exactly the paid pending-operation types', () => {
    expect(PAID_OPERATION_CAPABILITY_MAP).toEqual({
      send_invoice: CAPABILITY.email_send,
      bulk_send_invoices: CAPABILITY.email_send,
      send_payslips: CAPABILITY.email_send,
      reminder_daily_batch: CAPABILITY.email_send,
      submit_vat_declaration: CAPABILITY.skatteverket,
      submit_agi: CAPABILITY.skatteverket,
      request_signature: CAPABILITY.signing,
      request_arsredovisning_signatures: CAPABILITY.signing,
    })
  })

  it('only maps operations to PAID capabilities', () => {
    for (const key of Object.values(PAID_OPERATION_CAPABILITY_MAP)) {
      expect(PAID_CAPABILITIES).toContain(key)
    }
  })

  it('covers the same capabilities as the STAGING MCP tools (dispatch ↔ commit parity)', () => {
    // Parity applies to staging tools only: an op that can be staged via MCP OR
    // approved in the UI must be gated on both transports. Dispatch-only tools
    // (inline AI OCR) have no commit counterpart and are excluded.
    const stagingMcpCaps = new Set(
      Object.entries(MCP_TOOL_CAPABILITY_MAP)
        .filter(([tool]) => !DISPATCH_ONLY_MCP_TOOLS.has(tool))
        .map(([, cap]) => cap),
    )
    expect(new Set(Object.values(PAID_OPERATION_CAPABILITY_MAP))).toEqual(stagingMcpCaps)
  })
})

describe('CONNECTOR_CAPABILITIES', () => {
  it('names only real capability keys, with the two connector-only keys outside the paid set', async () => {
    const { CAPABILITY, CONNECTOR_CAPABILITIES, PAID_CAPABILITIES, isConnectorCapability } = await import('../keys')
    const all = new Set(Object.values(CAPABILITY))
    for (const key of CONNECTOR_CAPABILITIES) expect(all.has(key), key).toBe(true)
    expect(CONNECTOR_CAPABILITIES).toEqual(['bank_sync', 'skatteverket', 'org_lookup', 'migration', 'peppol', 'collections', 'mail'])
    // org_lookup and migration stay free on hosted (not PAID) but still need
    // Accounted's services, hence connector-gated on a self-host.
    expect(PAID_CAPABILITIES).not.toContain('org_lookup')
    expect(PAID_CAPABILITIES).not.toContain('migration')
    // The mail reader is switched on per company (company_features), not sold.
    expect(PAID_CAPABILITIES).not.toContain('mail')
    expect(isConnectorCapability('ai')).toBe(false)
    expect(isConnectorCapability('bank_sync')).toBe(true)
  })
})

describe('PAID_PLAN_ONLY_CAPABILITIES and TRIAL_CAPABILITIES', () => {
  it('puts collections in the trial like every other paid key (product decision 2026-10-22)', async () => {
    const { PAID_CAPABILITIES, PAID_PLAN_ONLY_CAPABILITIES, TRIAL_CAPABILITIES } = await import('../keys')
    expect(PAID_PLAN_ONLY_CAPABILITIES).toEqual([])
    expect(PAID_CAPABILITIES).toContain('collections')
    expect(TRIAL_CAPABILITIES).toContain('collections')
  })

  it('makes the trial set exactly the paid set minus the paid-plan-only keys, in order', async () => {
    const { PAID_CAPABILITIES, PAID_PLAN_ONLY_CAPABILITIES, TRIAL_CAPABILITIES } = await import('../keys')
    expect(TRIAL_CAPABILITIES).toEqual(PAID_CAPABILITIES.filter((k) => !PAID_PLAN_ONLY_CAPABILITIES.includes(k)))
    expect(TRIAL_CAPABILITIES.length + PAID_PLAN_ONLY_CAPABILITIES.length).toBe(PAID_CAPABILITIES.length)
  })
})
