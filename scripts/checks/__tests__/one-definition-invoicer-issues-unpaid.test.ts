/**
 * The invoicer paid-issue guard catches a door that refuses the invoicing
 * role paid_at_issue by hand, or writes the refusal's code, and leaves a door
 * that asks roleMayIssueInvoicePaid and the prose that names the code. Like
 * every rule here it reads one line at a time: a condition split over lines
 * or a role flag computed earlier is not seen, but a hand-written answer
 * still is, by its code.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/invoicer-issues-unpaid.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('invoicer-issues-unpaid', () => {
  it.each([
    'if (paidAtIssue && isInvoicerRole(role)) {',
    'if (isInvoicerRole(ctx.role) && body.paid_at_issue) {',
    "if (paidAtIssue && role === 'invoicer') {",
    'if (body.paid_at_issue && membership.role === INVOICER_ROLE) {',
    "if (role === 'invoicer' && paidAtIssue) {",
    "details: { code: 'INVOICER_PAID_AT_ISSUE_NOT_ALLOWED' },",
    "return errorResponseFromCode('INVOICER_PAID_AT_ISSUE_NOT_ALLOWED', log, { requestId })",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (paidAtIssue && !roleMayIssueInvoicePaid(ctx.companyRole)) {',
    'details: { code: INVOICER_PAID_AT_ISSUE_REFUSAL.code },',
    "'paid_at_issue returns 403 FORBIDDEN (details.code INVOICER_PAID_AT_ISSUE_NOT_ALLOWED) before the invoice is read.',",
    'const isInvoicer = isInvoicerRole(role)',
    "if (role === 'invoicer') return null",
    'const paidAtIssue = bodyParse.data.paid_at_issue ?? null',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
