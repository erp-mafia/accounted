import { describe, expect, it } from 'vitest'
import {
  InvoicePaymentAccountMissingError,
  NON_IBAN_CURRENCIES,
  assertInvoicePaymentAccountForRender,
  companyWithInvoicePaymentAccount,
  describeMissingInvoicePaymentAccount,
  isInvoicePaymentAccountCurrency,
  hasRequiredInvoicePaymentAccount,
  hasUsableInvoicePaymentAccount,
  invoiceRequiresPaymentAccount,
  printedLegacySekAccount,
  resolveInvoicePaymentAccount,
  summarizeInvoicePaymentAccount,
} from '@/lib/cash-accounts/invoice-payment-accounts'
import { invoicingRulesSkill } from '@/lib/agent-skills/workflows/invoicing-rules'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { makeInvoice } from '@/tests/helpers'
import type { CompanySettings } from '@/types'

function company(overrides: Partial<CompanySettings> = {}): CompanySettings {
  return {
    bank_name: 'Legacy bank',
    clearing_number: '1234',
    account_number: '1234567',
    bankgiro: '123-4567',
    plusgiro: null,
    swish: null,
    iban: 'SE0011111111111111111111',
    bic: 'LEGASESS',
    ...overrides,
  } as CompanySettings
}

describe('invoice payment accounts', () => {
  it('uses legacy payment details for SEK only', () => {
    const settings = company()

    expect(resolveInvoicePaymentAccount(settings, 'SEK')?.iban).toBe('SE0011111111111111111111')
    expect(resolveInvoicePaymentAccount(settings, 'EUR')).toBeNull()
  })

  it('selects the account matching the invoice currency', () => {
    const settings = company({
      invoice_payment_accounts: {
        EUR: {
          bank_name: 'EUR bank',
          clearing_number: null,
          account_number: null,
          bankgiro: null,
          plusgiro: null,
          swish: null,
          iban: 'SE0022222222222222222222',
          bic: 'EURRSESS',
        },
      },
    })

    const rendered = companyWithInvoicePaymentAccount(settings, 'EUR')
    expect(rendered.bank_name).toBe('EUR bank')
    expect(rendered.iban).toBe('SE0022222222222222222222')
    expect(rendered.bankgiro).toBeNull()
  })

  it('clears legacy SEK details when a foreign account is missing', () => {
    const rendered = companyWithInvoicePaymentAccount(company(), 'EUR')

    expect(rendered.iban).toBeNull()
    expect(rendered.bankgiro).toBeNull()
  })

  it('requires an IBAN for a foreign-currency payment account', () => {
    const withoutIban = resolveInvoicePaymentAccount(company({
      invoice_payment_accounts: {
        EUR: {
          bank_name: 'EUR bank',
          clearing_number: '1234',
          account_number: '1234567',
          bankgiro: null,
          plusgiro: null,
          swish: null,
          iban: null,
          bic: null,
        },
      },
    }), 'EUR')

    expect(hasUsableInvoicePaymentAccount(withoutIban, 'EUR')).toBe(false)
  })

  it('accepts a USD account identified by routing number + account number + BIC without an IBAN', () => {
    // gnubok_feedback 2026-08-03: a Wise US receiving account has no IBAN
    // (US banking does not use them); the only way past the old validation
    // was pasting an IBAN from another currency, which then printed on the
    // invoice and misrouted the payment.
    const usd = resolveInvoicePaymentAccount(company({
      invoice_payment_accounts: {
        USD: {
          bank_name: 'Wise US Inc',
          clearing_number: null,
          account_number: null,
          bankgiro: null,
          plusgiro: null,
          swish: null,
          iban: null,
          bic: 'TRWIUS35XXX',
          bank_code: '084009519',
          foreign_account_number: '9600001234567890',
        },
      },
    }), 'USD')

    expect(hasUsableInvoicePaymentAccount(usd, 'USD')).toBe(true)
    expect(usd?.bank_code).toBe('084009519')
    expect(usd?.foreign_account_number).toBe('9600001234567890')

    const rendered = companyWithInvoicePaymentAccount(company({
      invoice_payment_accounts: {
        USD: {
          bank_name: 'Wise US Inc',
          clearing_number: null,
          account_number: null,
          bankgiro: null,
          plusgiro: null,
          swish: null,
          iban: null,
          bic: 'TRWIUS35XXX',
          bank_code: '084009519',
          foreign_account_number: '9600001234567890',
        },
      },
    }), 'USD')
    expect(rendered.iban).toBeNull()
    expect(rendered.bank_code).toBe('084009519')
    expect(rendered.foreign_account_number).toBe('9600001234567890')
  })

  it('still requires an IBAN for a non-IBAN-currency account that lacks the routing triple', () => {
    const partial = resolveInvoicePaymentAccount(company({
      invoice_payment_accounts: {
        GBP: {
          bank_name: 'UK bank',
          clearing_number: null,
          account_number: null,
          bankgiro: null,
          plusgiro: null,
          swish: null,
          iban: null,
          bic: null,
          bank_code: '12-34-56',
          foreign_account_number: '12345678',
        },
      },
    }), 'GBP')
    // Sort code + account number but no BIC: not payable from abroad.
    expect(hasUsableInvoicePaymentAccount(partial, 'GBP')).toBe(false)
  })

  it('does not accept the routing triple for an IBAN currency', () => {
    const eur = resolveInvoicePaymentAccount(company({
      invoice_payment_accounts: {
        EUR: {
          bank_name: 'EUR bank',
          clearing_number: null,
          account_number: null,
          bankgiro: null,
          plusgiro: null,
          swish: null,
          iban: null,
          bic: 'DEUTDEFF',
          bank_code: '37040044',
          foreign_account_number: '0532013000',
        },
      },
    }), 'EUR')
    expect(hasUsableInvoicePaymentAccount(eur, 'EUR')).toBe(false)
  })

  it('blocks payable rendering in every currency without a usable account', () => {
    const emptySettings = company({
      clearing_number: null,
      account_number: null,
      bankgiro: null,
      plusgiro: null,
      swish: null,
      iban: null,
    })

    expect(() => assertInvoicePaymentAccountForRender(company(), 'EUR')).toThrow(
      InvoicePaymentAccountMissingError,
    )
    expect(() => assertInvoicePaymentAccountForRender(emptySettings, 'SEK')).toThrow(
      InvoicePaymentAccountMissingError,
    )
    expect(() => assertInvoicePaymentAccountForRender(company(), 'SEK')).not.toThrow()
  })

  it('requires payment accounts only for payable invoice documents', () => {
    expect(invoiceRequiresPaymentAccount(makeInvoice())).toBe(true)
    expect(invoiceRequiresPaymentAccount(makeInvoice({ total: -500 }))).toBe(false)
    expect(invoiceRequiresPaymentAccount(makeInvoice({ credited_invoice_id: 'invoice-original' }))).toBe(false)
    expect(invoiceRequiresPaymentAccount(makeInvoice({ document_type: 'delivery_note' }))).toBe(false)
    expect(invoiceRequiresPaymentAccount(makeInvoice({ document_type: 'proforma' }))).toBe(false)
    expect(invoiceRequiresPaymentAccount(makeInvoice({ document_type: 'quote' }))).toBe(false)
    // Render-only, so not an Invoice: a seller with no payee can still confirm an order.
    expect(invoiceRequiresPaymentAccount({ credited_invoice_id: null, document_type: 'order_confirmation', total: 1250 })).toBe(false)
  })

  it('accepts non-payable documents without an account', () => {
    const emptySettings = company({
      clearing_number: null,
      account_number: null,
      bankgiro: null,
      plusgiro: null,
      swish: null,
      iban: null,
    })

    expect(hasRequiredInvoicePaymentAccount(
      emptySettings,
      makeInvoice({ document_type: 'proforma' }),
    )).toBe(true)
    expect(hasRequiredInvoicePaymentAccount(
      emptySettings,
      makeInvoice({ document_type: 'quote' }),
    )).toBe(true)
    expect(hasRequiredInvoicePaymentAccount(emptySettings, makeInvoice())).toBe(false)
  })
})

describe('describeMissingInvoicePaymentAccount (#2126)', () => {
  it('SEK: names the domestic options and never talks about currency accounts', () => {
    const { sv, en } = describeMissingInvoicePaymentAccount('SEK')
    expect(sv).toContain('bankgiro')
    expect(sv).toContain('plusgiro')
    expect(sv).toContain('Swish')
    expect(sv).toContain('Inställningar → Försäljning och inköp → Fakturor')
    expect(sv).not.toMatch(/valuta/i)
    expect(sv).not.toMatch(/IBAN/)
    expect(en).toContain('bankgiro')
    expect(en).toContain('Settings → Sales and purchases → Invoices')
    expect(en).not.toMatch(/currency/i)
  })

  it('EUR: asks for an IBAN account in that currency', () => {
    const { sv, en } = describeMissingInvoicePaymentAccount('EUR')
    expect(sv).toContain('EUR')
    expect(sv).toContain('IBAN')
    expect(sv).not.toContain('routing number')
    expect(sv).toContain('Inställningar → Försäljning och inköp → Fakturor')
    expect(en).toContain('EUR')
    expect(en).toContain('IBAN')
  })

  it('EUR: says a SEK account with an IBAN will do and names the setting that picks it (crm#1273)', () => {
    const { sv, en } = describeMissingInvoicePaymentAccount('EUR')
    // Not "a payment account for EUR": that read as an account in EUR.
    expect(sv).not.toContain('betalningskonto för EUR')
    expect(sv).toContain('konto i SEK')
    expect(sv).toContain('Lägg till valuta')
    expect(sv).toContain('Standard EUR')
    expect(en).toContain('SEK account')
    expect(en).toContain('Add currency')
    expect(en).toContain('Default EUR')
  })

  it('USD/GBP/AUD: also offers the non-IBAN routing path', () => {
    expect(describeMissingInvoicePaymentAccount('USD').sv).toContain('routing number')
    expect(describeMissingInvoicePaymentAccount('GBP').sv).toContain('sort code')
    expect(describeMissingInvoicePaymentAccount('GBP').en).toContain('sort code')
    expect(describeMissingInvoicePaymentAccount('AUD').sv).toContain('(eller BSB, kontonummer och BIC)')
    expect(describeMissingInvoicePaymentAccount('AUD').en).toContain('(or its BSB, account number and BIC)')
  })

  it('the settings help and the agent text name every currency that needs no IBAN', () => {
    const lines = invoicingRulesSkill.body.split('\n')
    const agentLine = lines.find((line) => line.includes('INVOICE_SEND_PAYMENT_ACCOUNT_MISSING'))
    const orientRow = lines.find((line) => line.startsWith('| Payment details on the invoice'))
    for (const currency of NON_IBAN_CURRENCIES) {
      expect(sv.settings_invoice_payment_accounts.description).toContain(currency)
      expect(en.settings_invoice_payment_accounts.description).toContain(currency)
      expect(agentLine).toContain(`(${currency})`)
      expect(orientRow).toContain(currency)
    }
  })

  it('isInvoicePaymentAccountCurrency guards the details field', () => {
    expect(isInvoicePaymentAccountCurrency('SEK')).toBe(true)
    expect(isInvoicePaymentAccountCurrency('NOK')).toBe(true)
    expect(isInvoicePaymentAccountCurrency('JPY')).toBe(false)
    expect(isInvoicePaymentAccountCurrency(undefined)).toBe(false)
    expect(isInvoicePaymentAccountCurrency(42)).toBe(false)
  })
})

describe('per-invoice payee override (invoices.payment_details)', () => {
  const frozen = {
    bank_name: 'Sparbanken',
    clearing_number: null,
    account_number: null,
    bankgiro: '5050-1055',
    plusgiro: null,
    swish: null,
    iban: null,
    bic: null,
    bank_code: null,
    foreign_account_number: null,
  }

  it('the invoice\'s frozen payee wins over the company account for the currency', () => {
    const settings = company({
      invoice_payment_accounts: {
        SEK: { ...frozen, bank_name: 'Huvudbanken', bankgiro: '991-2346' },
      },
    })
    expect(resolveInvoicePaymentAccount(settings, 'SEK', frozen)?.bankgiro).toBe('5050-1055')
    expect(resolveInvoicePaymentAccount(settings, 'SEK', null)?.bankgiro).toBe('991-2346')
    const rendered = companyWithInvoicePaymentAccount(settings, 'SEK', frozen)
    expect(rendered.bank_name).toBe('Sparbanken')
    expect(rendered.iban).toBeNull()
  })

  it('the send gate reads the frozen payee from the invoice row', () => {
    const settings = company({ bankgiro: null, iban: null, plusgiro: null, swish: null, clearing_number: null, account_number: null })
    const invoice = makeInvoice({ currency: 'SEK', document_type: 'invoice', credited_invoice_id: null })
    expect(hasRequiredInvoicePaymentAccount(settings, invoice)).toBe(false)
    expect(hasRequiredInvoicePaymentAccount(settings, { ...invoice, payment_details: frozen })).toBe(true)
    // A frozen bankgiro-only payee is not enough for a EUR invoice.
    expect(hasRequiredInvoicePaymentAccount(settings, { ...invoice, currency: 'EUR', payment_details: frozen })).toBe(false)
  })
})

describe('summarizeInvoicePaymentAccount', () => {
  it('lists the printable identifiers in invoice order', () => {
    expect(summarizeInvoicePaymentAccount({
      bank_name: 'SEB',
      clearing_number: '5000',
      account_number: '1234567',
      bankgiro: '5317-5048',
      plusgiro: null,
      swish: '1235955695',
      iban: 'SE4550000000058398257466',
      bic: 'ESSESESS',
      bank_code: null,
      foreign_account_number: null,
    })).toBe('BG 5317-5048 · 5000-1234567 · Swish 1235955695 · IBAN SE45 5000 0000 0583 9825 7466')
  })

  it('falls back to the routing pair only without an IBAN, and is empty for nothing', () => {
    const base = {
      bank_name: null, clearing_number: null, account_number: null, bankgiro: null,
      plusgiro: null, swish: null, iban: null, bic: 'CHASUS33', bank_code: '021000021', foreign_account_number: '123456789',
    }
    expect(summarizeInvoicePaymentAccount(base)).toBe('021000021 123456789')
    expect(summarizeInvoicePaymentAccount({ ...base, iban: 'GB33BUKB20201555555555' })).toBe('IBAN GB33 BUKB 2020 1555 5555 55')
    expect(summarizeInvoicePaymentAccount({ ...base, bank_code: null, foreign_account_number: null, bic: null })).toBe('')
    expect(summarizeInvoicePaymentAccount(null)).toBe('')
  })
})

describe('printedLegacySekAccount', () => {
  it('returns the company profile details when no SEK entry is saved (what the invoice prints)', () => {
    const printed = printedLegacySekAccount(company({ invoice_payment_accounts: {} }))
    expect(printed).toEqual(resolveInvoicePaymentAccount(company({ invoice_payment_accounts: {} }), 'SEK'))
    expect(printed?.bankgiro).toBe('123-4567')
  })

  it('is null once a SEK entry exists, since the entry prints instead of the profile', () => {
    expect(printedLegacySekAccount(company({
      invoice_payment_accounts: { SEK: { bank_name: 'Acct', clearing_number: null, account_number: null, bankgiro: '5050-1234', plusgiro: null, swish: null, iban: null, bic: null, bank_code: null, foreign_account_number: null } },
    }))).toBeNull()
  })

  it('is null when the profile details cannot be paid to', () => {
    expect(printedLegacySekAccount(company({
      invoice_payment_accounts: {},
      bankgiro: null, plusgiro: null, swish: null, iban: null, clearing_number: null, account_number: null,
    }))).toBeNull()
    expect(printedLegacySekAccount(company({
      invoice_payment_accounts: {},
      bankgiro: null, plusgiro: null, swish: null, iban: null, clearing_number: '1234', account_number: null,
    }))).toBeNull()
  })
})
