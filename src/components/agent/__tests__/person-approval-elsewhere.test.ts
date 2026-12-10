/**
 * The assistant's approval card offers no approve button for a person's
 * approval of payments to an account nobody confirmed: it shows the staged
 * preview, where an employee's account is masked, and approving confirms the
 * account. It sends the person to the proposal in Att göra instead, which
 * shows the account in full to whoever may decide it, or to the BankID link.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { operationTypeFromToolName } from '@/lib/pending-operations/tool-name'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { approvesInCard, PersonApprovalElsewhere } from '../person-approval-elsewhere'

describe('the approval card and a person\'s approval of payments to an unconfirmed account', () => {
  it('offers no approve button for it, and keeps it for every other proposal', () => {
    expect(approvesInCard('approve_payment_orders_new_payee')).toBe(false)
    for (const type of ['approve_payment_orders', 'confirm_supplier_payee', 'create_voucher', 'request_payment_signature', '']) {
      expect(approvesInCard(type)).toBe(true)
    }
  })

  it('recognises it on a live streamed card too, whose type the card derives from the staging tool\'s name in either prefix', () => {
    for (const toolName of ['gnubok_request_payment_approval', 'accounted_request_payment_approval']) {
      // As ApprovalCard derives it when the stream carries no operation_type.
      expect(approvesInCard(operationTypeFromToolName(toolName))).toBe(false)
      expect(approvesInCard(toolName)).toBe(false)
    }
    for (const toolName of ['gnubok_approve_payment_orders', 'accounted_approve_payment_orders', 'gnubok_request_payment_signature']) {
      expect(approvesInCard(operationTypeFromToolName(toolName))).toBe(true)
    }
  })

  it('says where the person approves it instead and links to the proposal in Att göra, in both languages', () => {
    for (const locale of ['sv', 'en'] as const) {
      const html = renderInLocale(createElement(PersonApprovalElsewhere, { operationId: 'op-1' }), locale)
      expect(html).toContain('href="/pending/op-1"')
      const text = visibleText(html).join(' ')
      expect(text).toContain(locale === 'sv' ? 'Öppna i Att göra' : 'Open in To do')
      expect(text).toContain(locale === 'sv' ? 'där du ser hela kontonumret' : 'where you see the whole account number')
      expect(text).toContain('BankID')
    }
  })
})
