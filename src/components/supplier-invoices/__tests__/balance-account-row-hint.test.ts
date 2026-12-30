import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { balanceAccountLineWarning } from '@/lib/supplier-invoices/balance-account-lines'
import { BalanceAccountRowHint } from '../BalanceAccountRowHint'

const says = (locale: 'sv' | 'en') => visibleText(renderInLocale(createElement(BalanceAccountRowHint, { account: '2893' }), locale)).join(' ')

describe('BalanceAccountRowHint', () => {
  it('says of the row what the warning says of the invoice: a balance sheet account it is rarely booked on', () => {
    expect(says('sv')).toBe('Konto 2893 är ett balanskonto som en leverantörsfaktura sällan bokförs på. Kontrollera att kontot är rätt.')
    expect(says('en')).toBe('Account 2893 is a balance sheet account a supplier invoice is rarely booked on. Check that the account is right.')

    const warning = balanceAccountLineWarning([{ account_number: '2893' }])!
    expect(warning.message_sv).toContain('ett balanskonto som en leverantörsfaktura sällan bokförs på')
    expect(warning.message_en).toContain('a balance sheet account a supplier invoice is rarely booked on')
  })
})
