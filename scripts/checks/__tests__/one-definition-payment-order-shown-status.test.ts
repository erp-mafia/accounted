/**
 * The payment-order-shown-status guard catches a payment labelled from its
 * status column, and leaves the callers that ask the definition and the
 * labels of other things.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/payment-order-shown-status.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('payment-order-shown-status', () => {
  it.each([
    '<span className="text-muted-foreground">{tb(`status_${order.status}`)}</span>',
    'const label = t(`status_${bankPayment.status}`)',
    '{tb(`status_${listedStatus(order)}`)}',
    "order.signing_stopped ? tStatus('status_signing_stopped') : label",
    "{order.not_found_at_bank && <Badge variant=\"warning\">{t('status_not_found_at_bank')}</Badge>}",
    "{held && <Badge variant=\"warning\">{tStatus('status_outcome_unknown')}</Badge>}",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    '<PaymentOrderStatusMark order={order} />',
    'const { labelKey, badge } = shownStatus(order)',
    '<span>{t(`mandate_status_${mandate.status}`)}</span>',
    '<Badge>{t(`status_${request.status}`)}</Badge>',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
