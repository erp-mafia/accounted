/**
 * The invoicer allowlist guard catches a door that writes the role's refusal
 * by hand (its code or either message) and a v1 handler that asks for the
 * role itself, and leaves the doors that answer with INVOICER_ROUTE_REFUSAL,
 * the rules of the role that have their own home, and prose about the code.
 * Like every rule here it reads one line at a time.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/invoicer-route-allowlist.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('invoicer-route-allowlist', () => {
  it.each([
    "details: { code: 'INVOICER_ROUTE_NOT_ALLOWED' },",
    "recordShadow({ outcome: 'deny', code: 'INVOICER_ROUTE_NOT_ALLOWED', by: 'gate' })",
    "messageSv: 'Rollen Fakturering når bara kunder, fakturor, offerter, order och artiklar.',",
    "messageEn: 'The Invoicing role reaches only customers, invoices, quotes, orders and articles.',",
    'if (isInvoicerRole(ctx.companyRole)) {',
    "if (ctx.companyRole === 'invoicer') return refusal",
    'if (ctx.companyRole === INVOICER_ROLE && dryRun) {',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'details: { code: INVOICER_ROUTE_REFUSAL.code },',
    'if (!roleAllowsApiOperation(membershipRole, operation)) {',
    'if (paidAtIssue && !roleMayIssueInvoicePaid(ctx.companyRole)) {',
    'if (isInvoicerRole(resolved.role)) {',
    "'An invoicer key gets 403 FORBIDDEN (details.code INVOICER_ROUTE_NOT_ALLOWED) here, as in the dashboard.',",
    "expect(body.error.details.code).toBe(INVOICER_ROUTE_REFUSAL.code)",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
