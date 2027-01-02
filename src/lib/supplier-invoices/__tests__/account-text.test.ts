import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import { attestAccountLine, type AttestViewTranslator } from '../account-text'

const t = createTranslator({ locale: 'sv', messages: sv, namespace: 'attest_view' }) as unknown as AttestViewTranslator
const account = (number: string, name: string | null, amount = 100) => ({ account: number, name, amount })
const line = (accounts: ReturnType<typeof account>[], reason: Parameters<typeof attestAccountLine>[0]['reason'] = null) =>
  attestAccountLine({ accounts, accounts_currency: 'SEK', reason }, t).replace(/\u00a0/g, ' ')

describe('the account an invoice lands on, on one line', () => {
  it('names the account and how it compares with the earlier invoices', () => {
    const one = [account('4010', 'Inköp av varor')]
    expect(line(one, { kind: 'same', count: 6 })).toBe('4010 Inköp av varor, som de 6 senaste')
    expect(line(one, { kind: 'same', count: 1 })).toBe('4010 Inköp av varor, som förra')
    expect(line(one, { kind: 'differs', usual: '5460' })).toBe('4010 Inköp av varor, senast 5460')
    expect(line(one, { kind: 'first' })).toBe('4010 Inköp av varor, första fakturan')
    expect(line([account('4010', null)])).toBe('4010')
    expect(line([])).toBe('Inget konto')
  })

  it('says how much each account takes of a split, and counts those past the third', () => {
    const split = [account('4010', 'Varor', 3390), account('5460', 'Material', 200), account('6110', null, 50), account('6250', 'Porto', 10)]
    expect(line(split.slice(0, 2), { kind: 'same', count: 2 })).toMatch(/^4010 Varor 3 390(,00)? kr, som de 2 senaste · 5460 Material 200(,00)? kr$/)
    expect(line(split)).toMatch(/ · 6110 50(,00)? kr · \+1$/)
  })
})
