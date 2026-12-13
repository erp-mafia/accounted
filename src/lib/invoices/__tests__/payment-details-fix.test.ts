import { describe, expect, it } from 'vitest'
import {
  invoicePayeeFormBody,
  invoicePayeeFormFields,
  payeeFieldProblem,
  proposeInvoicePayeeFix,
} from '@/lib/invoices/payment-details-fix'
import { cashAccountPayee } from '@/lib/cash-accounts/invoice-payee-rules'
import { hasUsableInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import type { CashAccount, Currency } from '@/types'

const IBAN = 'SE4550000000058398257466'

/** A bank-connected account the way a sync leaves it: the bank's IBAN known, nothing printed. */
function account(overrides: Partial<CashAccount> = {}): CashAccount {
  return {
    id: 'ca-1930',
    company_id: 'company-1',
    bank_connection_id: 'conn-1',
    external_uid: null,
    iban: IBAN,
    bban: null,
    payee_iban: null,
    bank_name: null,
    clearing_number: null,
    account_number: null,
    bankgiro: null,
    plusgiro: null,
    swish: null,
    bic: null,
    bank_code: null,
    foreign_account_number: null,
    invoice_payee: false,
    name: 'Företagskonto',
    currency: 'SEK',
    ledger_account: '1930',
    balance: null,
    available_balance: null,
    balance_updated_at: null,
    enabled: true,
    is_primary: true,
    source: 'enable_banking',
    voucher_series: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

function propose(accounts: CashAccount[], currency: Currency, defaults: Array<{ currency: Currency; cash_account_id: string }> = []) {
  return proposeInvoicePayeeFix({ accounts, defaults, currency })
}

describe('proposeInvoicePayeeFix: the one click that gives an invoice something to pay to', () => {
  it('SEK, an account with clearing and account number typed but not chosen for SEK: choose it', () => {
    const typed = account({ iban: null, clearing_number: '9710', account_number: '1234567', invoice_payee: true })

    const fix = propose([typed], 'SEK')

    expect(fix.quick).toEqual([{ kind: 'choose', account: typed, printed: '9710-1234567' }])
    expect(fix.formAccount?.id).toBe('ca-1930')
  })

  it('SEK, the same account already chosen for SEK: nothing to choose again', () => {
    const typed = account({ iban: null, clearing_number: '9710', account_number: '1234567', invoice_payee: true })

    const fix = propose([typed], 'SEK', [{ currency: 'SEK', cash_account_id: 'ca-1930' }])

    expect(fix.quick).toEqual([])
    expect(fix.formAccount?.id).toBe('ca-1930')
  })

  it('SEK, only the bank connection knows the IBAN: offer that IBAN, never a bankgiro or account number', () => {
    const connected = account({ bban: '50000058398257466' })

    const fix = propose([connected], 'SEK')

    expect(fix.quick).toHaveLength(1)
    expect(fix.quick[0]).toMatchObject({ kind: 'bank_iban', iban: IBAN, printed: 'IBAN SE45 5000 0000 0583 9825 7466' })
    // Printing it is enough for a SEK invoice to be paid to.
    expect(hasUsableInvoicePaymentAccount({ ...cashAccountPayee(connected), iban: IBAN }, 'SEK')).toBe(true)
  })

  it('EUR, the bank connection knows the SEK account IBAN: offer it for EUR', () => {
    const fix = propose([account()], 'EUR')

    expect(fix.quick).toEqual([
      expect.objectContaining({ kind: 'bank_iban', iban: IBAN, printed: 'IBAN SE45 5000 0000 0583 9825 7466' }),
    ])
    expect(fix.formAccount?.id).toBe('ca-1930')
  })

  it('EUR, an account that prints an IBAN but is not chosen for EUR: choose it, showing only what a foreign payer uses', () => {
    const printing = account({ payee_iban: IBAN, bankgiro: '5050-1055', invoice_payee: true })

    const fix = propose([printing], 'EUR', [{ currency: 'SEK', cash_account_id: 'ca-1930' }])

    expect(fix.quick).toEqual([{ kind: 'choose', account: printing, printed: 'IBAN SE45 5000 0000 0583 9825 7466' }])
  })

  it('none: no IBAN known and nothing typed, so the details are typed on the primary account', () => {
    const fix = propose([account({ iban: null })], 'SEK')

    expect(fix.quick).toEqual([])
    expect(fix.formAccount?.id).toBe('ca-1930')
  })

  it('no bank account at all: nowhere to type them', () => {
    expect(propose([], 'SEK')).toEqual({ currency: 'SEK', quick: [], formAccount: null })
  })

  it('the primary account comes first; a disabled account is never offered', () => {
    const savings = account({ id: 'ca-1940', ledger_account: '1940', name: 'Sparkonto', is_primary: false, iban: 'SE7280000810340009783242' })
    const closed = account({ id: 'ca-1941', ledger_account: '1941', is_primary: false, enabled: false })
    const primary = account()

    const fix = propose([savings, closed, primary], 'SEK')

    expect(fix.quick.map((q) => q.account.id)).toEqual(['ca-1930', 'ca-1940'])
    expect(fix.formAccount?.id).toBe('ca-1930')
  })

  it('a typed account is offered before a bank IBAN: the choice is the likelier gap', () => {
    const typed = account({ id: 'ca-1940', ledger_account: '1940', is_primary: false, iban: null, bankgiro: '5050-1055', invoice_payee: true })

    const fix = propose([account(), typed], 'SEK')

    expect(fix.quick.map((q) => q.kind)).toEqual(['choose', 'bank_iban'])
  })

  it('a SEK invoice is offered SEK accounts only: a EUR account and its IBAN are no payee for it', () => {
    const eur = account({
      id: 'ca-1931', ledger_account: '1931', currency: 'EUR', is_primary: false,
      iban: 'DE89370400440532013000', payee_iban: 'DE89370400440532013000', invoice_payee: true,
    })
    const sek = account({ iban: null })

    expect(propose([sek, eur], 'SEK').quick).toEqual([])
    // The same EUR account still carries a EUR invoice.
    expect(propose([sek, eur], 'EUR').quick.map((q) => [q.kind, q.account.id])).toEqual([['choose', 'ca-1931']])
  })

  it('one entry per account: an account that prints something is offered as the choice, not again with its bank IBAN', () => {
    const both = account({ bankgiro: '5050-1055', invoice_payee: true })

    const fix = propose([both], 'SEK')

    expect(fix.quick).toEqual([{ kind: 'choose', account: both, printed: 'BG 5050-1055' }])
  })

  it('the bank IBAN option names everything the invoice will print once it is added', () => {
    // Typed but hidden from invoices: not usable as it stands, so the bank IBAN is the click.
    const hidden = account({ bankgiro: '5050-1055', invoice_payee: false })

    const [option] = propose([hidden], 'SEK').quick

    expect(option).toMatchObject({ kind: 'bank_iban', iban: IBAN, printed: 'BG 5050-1055 · IBAN SE45 5000 0000 0583 9825 7466' })
  })

  it('typed details land on the currency default when there is one, else an account in the invoice currency', () => {
    const eur = account({ id: 'ca-1931', ledger_account: '1931', currency: 'EUR', is_primary: false, iban: null })
    const sek = account({ iban: null })

    expect(propose([sek, eur], 'EUR').formAccount?.id).toBe('ca-1931')
    expect(propose([sek, eur], 'EUR', [{ currency: 'EUR', cash_account_id: 'ca-1930' }]).formAccount?.id).toBe('ca-1930')
  })
})

describe('invoicePayeeFormFields', () => {
  it('SEK asks for bankgiro, plusgiro, bank account and Swish; other currencies for IBAN and BIC', () => {
    expect(invoicePayeeFormFields('SEK')).toEqual(['bankgiro', 'plusgiro', 'clearing_number', 'account_number', 'swish'])
    expect(invoicePayeeFormFields('EUR')).toEqual(['iban', 'bic'])
    expect(invoicePayeeFormFields('USD')).toEqual(['iban', 'bic', 'bank_code', 'foreign_account_number'])
    expect(invoicePayeeFormFields('AUD')).toEqual(['iban', 'bic', 'bank_code', 'foreign_account_number'])
  })
})

describe('invoicePayeeFormBody: the PATCH the panel sends', () => {
  const target = account({ iban: null })

  it('a SEK bankgiro typed as digits is sent in its printed form, the empty fields as null', () => {
    const outcome = invoicePayeeFormBody({ account: target, form: { bankgiro: ' 50501055 ', swish: '' }, currency: 'SEK' })

    expect(outcome).toEqual({
      ok: true,
      payee: { bankgiro: '5050-1055', plusgiro: null, clearing_number: null, account_number: null, swish: null },
    })
  })

  it('clearing and account number, a plusgiro and a Swish number in their stored shapes', () => {
    const outcome = invoicePayeeFormBody({
      account: target,
      form: { clearing_number: '9710', account_number: '1234567', plusgiro: '1234566', swish: '123 456 78 90' },
      currency: 'SEK',
    })

    expect(outcome).toEqual({
      ok: true,
      payee: { bankgiro: null, plusgiro: '123456-6', clearing_number: '9710', account_number: '1234567', swish: '1234567890' },
    })
  })

  it('a field that breaks its rule is refused with the settings page message key', () => {
    expect(invoicePayeeFormBody({ account: target, form: { bankgiro: '1234-5678' }, currency: 'SEK' })).toEqual({
      ok: false,
      problem: { key: 'validation_bankgiro', values: { currency: 'SEK' } },
    })
  })

  it('nothing to pay to after the save (a clearing number alone) is refused', () => {
    expect(invoicePayeeFormBody({ account: target, form: { clearing_number: '9710' }, currency: 'SEK' })).toEqual({
      ok: false,
      problem: { key: 'validation_payee_missing', values: { currency: 'SEK' } },
    })
  })

  it('EUR needs an IBAN; one typed with spaces is sent compact and upper case', () => {
    expect(invoicePayeeFormBody({ account: target, form: { bic: 'EXMPSESS' }, currency: 'EUR' })).toEqual({
      ok: false,
      problem: { key: 'validation_foreign_iban', values: { currency: 'EUR' } },
    })
    expect(
      invoicePayeeFormBody({ account: target, form: { iban: 'se45 5000 0000 0583 9825 7466', bic: 'exmpsess' }, currency: 'EUR' }),
    ).toEqual({ ok: true, payee: { iban: IBAN, bic: 'EXMPSESS' } })
  })

  it('every message key it can answer exists in Swedish and English', () => {
    const keys = ['validation_payee_missing', 'validation_foreign_iban', 'validation_foreign_non_iban', 'validation_bankgiro']
    for (const key of keys) {
      expect(sv.settings_invoice_payment_accounts).toHaveProperty(key)
      expect(en.settings_invoice_payment_accounts).toHaveProperty(key)
    }
  })
})

describe('payeeFieldProblem: the settings page rules, one definition', () => {
  it('passes a valid SEK account and refuses a foreign account without an IBAN or routing', () => {
    expect(payeeFieldProblem({ bankgiro: '5050-1055', clearing_number: '9710', account_number: '1234567' }, 'SEK')).toBeNull()
    expect(payeeFieldProblem({ bic: 'EXMPSESS' }, 'EUR')?.key).toBe('validation_foreign_iban')
    expect(payeeFieldProblem({ bank_code: '021000021', foreign_account_number: '12345678', bic: 'EXMPUS33' }, 'USD')).toBeNull()
    expect(payeeFieldProblem({ bank_code: '021000021' }, 'USD')?.key).toBe('validation_foreign_non_iban')
    expect(payeeFieldProblem({ bank_code: '123-456', foreign_account_number: '12345678', bic: 'EXMPAU2S' }, 'AUD')).toBeNull()
  })
})
