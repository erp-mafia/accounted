import { describe, expect, it } from 'vitest'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { refuseOnPayingAccount } from '../inbox-paying-account'

type Row = [account: string, debit: number, credit: number]
const judge = (...rows: Row[]) =>
  refuseOnPayingAccount(rows.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })))
const refusal = (account: string) => ({ code: 'INBOX_BOOK_ON_PAYING_ACCOUNT', details: { account } })

describe('refuseOnPayingAccount', () => {
  // Every account "Vem betalade?" books against: owners, members, employees, cards, bank and cash.
  it.each(['2018', '2893', '2890', '2820', '2899', '2480', '1930', '1910'])('refuses %s in both debit and credit, alone and with moms', (account) => {
    expect(judge([account, 1000, 0], [account, 0, 1000])).toEqual(refusal(account))
    expect(judge([account, 800, 0], ['2641', 200, 0], [account, 0, 1000])).toEqual(refusal(account))
  })

  it.each<[string, Row[]]>([
    ['the moms of a purchase from abroad', [['2018', 1000, 0], ['2645', 250, 0], ['2614', 0, 250], ['2018', 0, 1000]]],
    ['the moms and the basis pair of a purchase from abroad', [['2018', 1000, 0], ['4535', 1000, 0], ['4598', 0, 1000], ['2645', 250, 0], ['2614', 0, 250], ['2018', 0, 1000]]],
    ['moms that waits for the payment', [['2018', 800, 0], ['2648', 200, 0], ['2018', 0, 1000]]],
    ['öresutjämning', [['2018', 99.6, 0], ['3740', 0.4, 0], ['2018', 0, 100]]],
    ['two lines for what was bought', [['2018', 600, 0], ['2018', 400, 0], ['2018', 0, 1000]]],
    ['a cost that is taken back again', [['5410', 500, 0], ['5410', 0, 500], ['2018', 1000, 0], ['2018', 0, 1000]]],
    ['amounts that do not add up exactly in binary', [['2018', 0.1, 0], ['2018', 0.2, 0], ['2018', 0, 0.3]]],
  ])('refuses it with %s', (_label, rows) => {
    expect(judge(...rows)).toEqual(refusal('2018'))
  })

  it.each<[string, Row[]]>([
    ['a purchase the owner paid', [['5410', 800, 0], ['2641', 200, 0], ['2018', 0, 1000]]],
    ['a private part beside the cost', [['5410', 640, 0], ['2641', 160, 0], ['2018', 200, 0], ['2018', 0, 1000]]],
    ['a cost on the basis account itself', [['4535', 1000, 0], ['2645', 250, 0], ['2614', 0, 250], ['2018', 100, 0], ['2018', 0, 1100]]],
    ['money back on the same receipt', [['5410', 100, 0], ['1930', 20, 0], ['1930', 0, 120]]],
    ['the moms and a private tax the owner paid in one sum', [['2650', 7000, 0], ['2018', 3000, 0], ['2018', 0, 10000]]],
    ['a punktskatt the owner paid with something private', [['2660', 700, 0], ['2018', 300, 0], ['2018', 0, 1000]]],
    ['a stock purchase', [['1400', 1000, 0], ['2018', 200, 0], ['2018', 0, 1200]]],
    ['a sale', [['1930', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]]],
    ['a private purchase from the company account', [['2013', 1000, 0], ['1930', 0, 1000]]],
    ['a card paid from the bank', [['2890', 1000, 0], ['1930', 0, 1000]]],
    ['a supplier credit set off', [['2440', 500, 0], ['2440', 0, 500]]],
    ['a loan renewed on its own account', [['2350', 5000, 0], ['2350', 0, 5000]]],
    ['an empty second line', [['2018', 0, 0], ['5410', 1000, 0], ['2018', 0, 1000]]],
  ])('passes %s', (_label, rows) => {
    expect(judge(...rows)).toBeNull()
  })

  it('has its text in both languages', () => {
    expect(getErrorEntry('INBOX_BOOK_ON_PAYING_ACCOUNT')).toMatchObject({
      httpStatus: 400,
      message_sv: expect.stringContaining('Välj ett annat konto för köpet'),
      message_en: expect.stringContaining('Choose another account for the purchase'),
    })
  })
})
