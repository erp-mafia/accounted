/**
 * The guard of one account per person's approval catches payment orders
 * grouped or counted by their account outside ordersByPayeeAccount, in every
 * shape its why names, and leaves the lines that only carry an account.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/person-approval-one-account.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('person-approval-one-account', () => {
  it.each([
    // By the account key.
    'const keys = new Set(orders.map((o) => paymentOrderPayeeKey(o)))',
    'if (new Set(orders.map(paymentOrderPayeeKey)).size > 1) return refuse()',
    'const byKey = new Map(orders.map((o) => [paymentOrderPayeeKey(o), o]))',
    'const byAccount = Object.groupBy(orders, (o) => paymentOrderPayeeKey(o) ?? o.id)',
    'const byAccount = Map.groupBy(orders, paymentOrderPayeeKey)',
    // A Map loop keyed on it.
    'const key = paymentOrderPayeeKey(order) ?? `order:${order.id}`',
    'groups.set(paymentOrderPayeeKey(order), [...(groups.get(paymentOrderPayeeKey(order)) ?? []), order])',
    // The key a payment already carries.
    'const accounts = new Set(subject.orders.map((o) => o.payeeKey))',
    'const group = groups.get(order.payeeKey) ?? []',
    // Another form of the account, or the payee's name.
    'if (new Set(orders.map((o) => o.payee_account)).size > 1) return null',
    'const byAccount = Object.groupBy(rows, (r) => r.payee_bankgiro ?? r.payee_iban ?? r.payee_account)',
    'const shown = new Set(orders.map((o) => payeeAccountShown(o)))',
    'const masked = new Set(rows.map((r) => maskPayeeAccount(r.payee_clearing, r.payee_account)))',
    'const labels = new Set(orders.map(payeeAccountInFull))',
    'const payees = new Set(orders.map((o) => o.payee_name))',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    // The home's answer, asked.
    'const accounts = payeeAccountGroups(orders)',
    'if (ordersByPayeeAccount(found).length > 1) return closed',
    // One payment's account, carried or bound, not grouped.
    'payeeKey: paymentOrderPayeeKey(row),',
    'account: o.payeeKey,',
    'payee_account: payeeAccountShown(group[0]!),',
    'export function paymentOrderPayeeKey(order: PaymentOrderPayeeSource): string | null {',
    // Other maps and sets.
    'const byId = new Map(rows.map((row) => [row.id, row]))',
    'const onFile = new Set(filed.map((iu) => payeeKey(iu.betalningsmottagarId, iu.specificationNumber)))',
    'const label = payeeKeyLabel(key)',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
