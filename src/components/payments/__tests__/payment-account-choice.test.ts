import { describe, expect, it } from 'vitest'
import { pickPaymentAccount, primaryPaymentAccount, remembersPaymentAccount } from '../payment-account-choice'

const checking = { id: 'checking', ledger_account: '1930' }
const savings = { id: 'savings', ledger_account: '1931' }
const payable = [checking, savings]

describe('pickPaymentAccount', () => {
  it('opens a salary run on the account its verifikat credits, over the account a supplier payment used last (PH 220)', () => {
    expect(pickPaymentAccount(payable, { preferred: 'checking', remembered: 'savings' })).toBe(checking)
  })

  it('keeps the account paid from last time when the dialog has no preferred account', () => {
    expect(pickPaymentAccount(payable, { preferred: null, remembered: 'savings' })).toBe(savings)
  })

  it('passes over a preferred account that cannot pay: the remembered one, else the first payable', () => {
    expect(pickPaymentAccount(payable, { preferred: 'card-or-disabled', remembered: 'savings' })).toBe(savings)
    expect(pickPaymentAccount(payable, { preferred: 'card-or-disabled', remembered: null })).toBe(checking)
  })

  it('falls back to the first payable account, and to nothing without one', () => {
    expect(pickPaymentAccount(payable, {})).toBe(checking)
    expect(pickPaymentAccount([], { preferred: 'checking', remembered: 'savings' })).toBeUndefined()
  })
})

describe("pickPaymentAccount for a giro number, which Nordea takes only from a company's PlusGiro account", () => {
  const ordinary = { id: 'ordinary', ledger_account: '1930', giro_account_id: 'plusgiro' as string | null }
  const plusgiro = { id: 'plusgiro', ledger_account: '1920' }
  const elsewhere = { id: 'elsewhere', ledger_account: '1940' }
  const accounts = [plusgiro, ordinary, elsewhere]

  it('opens on the PlusGiro account where the dialog would have opened on the ordinary one, whichever rule chose it', () => {
    expect(pickPaymentAccount(accounts, { preferred: 'ordinary', toGiro: true })).toBe(plusgiro)
    expect(pickPaymentAccount(accounts, { remembered: 'ordinary', toGiro: true })).toBe(plusgiro)
    expect(pickPaymentAccount([ordinary, plusgiro], { toGiro: true })).toBe(plusgiro)
  })

  it('keeps the account for a payee that is not a giro number', () => {
    expect(pickPaymentAccount(accounts, { preferred: 'ordinary' })).toBe(ordinary)
    expect(pickPaymentAccount(accounts, { remembered: 'ordinary', toGiro: false })).toBe(ordinary)
  })

  it('keeps an account that pays giro numbers itself', () => {
    expect(pickPaymentAccount(accounts, { preferred: 'elsewhere', toGiro: true })).toBe(elsewhere)
    expect(pickPaymentAccount(accounts, { remembered: 'elsewhere', toGiro: true })).toBe(elsewhere)
  })

  it('stays on the ordinary account when no PlusGiro account is connected: the refusal then says what to do', () => {
    const alone = { ...ordinary, giro_account_id: null }
    expect(pickPaymentAccount([alone], { preferred: 'ordinary', toGiro: true })).toBe(alone)
  })
})

describe('remembersPaymentAccount: which account the next dialog opens on', () => {
  const ordinary = { id: 'ordinary', giro_account_id: 'plusgiro' }
  const plusgiro = { id: 'plusgiro' }
  const accounts = [ordinary, plusgiro]

  it('keeps the account a dialog opened on, and the one the person picked', () => {
    expect(remembersPaymentAccount(accounts, 'ordinary', { picked: null })).toBe(true)
    expect(remembersPaymentAccount(accounts, 'ordinary', { picked: null, preferred: 'ordinary', remembered: 'plusgiro' })).toBe(true)
    expect(remembersPaymentAccount(accounts, 'plusgiro', { picked: null, remembered: 'plusgiro' })).toBe(true)
    expect(remembersPaymentAccount(accounts, 'plusgiro', { picked: 'plusgiro', remembered: 'ordinary' })).toBe(true)
  })

  it('does not keep the PlusGiro account a giro number moved the dialog to: the next payment to a bank account leaves from the usual one', () => {
    const remembered = 'ordinary'
    const paidFrom = pickPaymentAccount(accounts, { remembered, toGiro: true })!
    expect(paidFrom).toBe(plusgiro)
    expect(remembersPaymentAccount(accounts, paidFrom.id, { picked: null, remembered })).toBe(false)
  })
})

describe('primaryPaymentAccount: the skattekonto dialog opens on the primary bank account', () => {
  const primaryChecking = { ...checking, is_primary: true }
  const plainSavings = { ...savings, is_primary: false }

  it('opens on the primary account, over the account a supplier payment used last', () => {
    const accounts = [primaryChecking, plainSavings]
    const primary = primaryPaymentAccount(accounts)
    expect(primary).toBe(primaryChecking)
    expect(pickPaymentAccount(accounts, { preferred: primary?.id, remembered: 'savings' })).toBe(primaryChecking)
  })

  it('names the primary account even when it cannot pay, and the dialog then opens on the remembered one', () => {
    const accounts = [primaryChecking, plainSavings]
    const payableOnly = [plainSavings]
    const primary = primaryPaymentAccount(accounts)
    expect(primary).toBe(primaryChecking)
    expect(pickPaymentAccount(payableOnly, { preferred: primary?.id, remembered: 'savings' })).toBe(plainSavings)
  })

  it('answers null without a primary account or from a server before the flag, keeping the remembered account', () => {
    expect(primaryPaymentAccount([plainSavings])).toBeNull()
    expect(primaryPaymentAccount(payable)).toBeNull()
    expect(pickPaymentAccount(payable, { preferred: primaryPaymentAccount(payable)?.id, remembered: 'savings' })).toBe(savings)
  })
})

describe('the supplier invoice dialog opens on the primary bank account, as its payment file pays from it', () => {
  // The dialog's choice as useBankPaymentDialog makes it with preferPrimary (PayViaBankDialog): the primary
  // account is looked up among all the company's accounts, the choice is made among the payable ones.
  const supplierDialogAccount = <T extends { id: string; is_primary?: boolean; payable?: boolean; giro_account_id?: string | null }>(
    accounts: T[],
    remembered: string | null,
    toGiro = false,
  ) =>
    pickPaymentAccount(
      accounts.filter((a) => a.payable !== false),
      { preferred: primaryPaymentAccount(accounts)?.id ?? null, remembered, toGiro },
    )

  const primaryChecking = { ...checking, is_primary: true }
  const savingsTheBankRefuses = { ...savings, is_primary: false }

  it('opens on the primary account after a payment was prepared from a savings account the bank then refused', () => {
    expect(supplierDialogAccount([primaryChecking, savingsTheBankRefuses], 'savings')).toBe(primaryChecking)
  })

  it('opens on the primary account wherever it stands in the list', () => {
    const primarySavings = { ...savings, is_primary: true }
    const plainChecking = { ...checking, is_primary: false }
    expect(supplierDialogAccount([plainChecking, primarySavings], 'checking')).toBe(primarySavings)
  })

  it('keeps the remembered account when no account is marked primary', () => {
    expect(supplierDialogAccount([checking, savings], 'savings')).toBe(savings)
  })

  it('passes over a primary account that cannot pay: the remembered one, else the first payable', () => {
    const primaryThatCannotPay = { ...checking, is_primary: true, payable: false }
    const plainChecking = { id: 'checking-2', ledger_account: '1932', is_primary: false }
    expect(supplierDialogAccount([primaryThatCannotPay, plainChecking, savingsTheBankRefuses], 'savings')).toBe(savingsTheBankRefuses)
    expect(supplierDialogAccount([primaryThatCannotPay, plainChecking, savingsTheBankRefuses], null)).toBe(plainChecking)
  })

  it("still moves to the company's PlusGiro account for a giro number the primary account pays none to", () => {
    const plusgiro = { id: 'plusgiro', is_primary: false }
    const primaryNordea = { id: 'ordinary', is_primary: true, giro_account_id: 'plusgiro' as string | null }
    expect(supplierDialogAccount([plusgiro, primaryNordea], null)).toBe(primaryNordea)
    expect(supplierDialogAccount([plusgiro, primaryNordea], null, true)).toBe(plusgiro)
  })
})
