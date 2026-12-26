import { describe, expect, it } from 'vitest'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { VAT_SETTLEMENT_NET_ACCOUNTS } from '@/lib/reports/vat-declaration'
import { SKATTEKONTO_ACCOUNT_DEFAULT } from '@/lib/skatteverket/skattekonto-account'
import { OSS_VAT_ACCOUNT } from '@/lib/webshop-orders/country-routing'
import { isDeclarationVatAccount } from '../moms-box-mapping'
import {
  accountSuitsPurpose,
  isRegistrationCountry,
  missingRegistrationSlots,
  planRegistrationAccounts,
  registrationAccountFor,
  registrationCovers,
  registrationDefaultCurrency,
  registrationRates,
  registrationSlots,
  registrationVatNumber,
  VAT_REGISTRATION_PURPOSES,
  type VatRegistrationAccount,
} from '../vat-registration-rules'

const account = (
  account_number: string,
  purpose: VatRegistrationAccount['purpose'],
  rate: number | null = null,
  is_default = true,
): VatRegistrationAccount => ({ account_number, purpose, rate, is_default })

describe('registrationVatNumber', () => {
  it.each([
    ['NL', 'NL 1234.56.789 B01', 'NL123456789B01'],
    ['NL', '123456789B01', 'NL123456789B01'],
    ['FR', 'fr 12 345678901', 'FR12345678901'],
    ['DE', '123456789', 'DE123456789'],
    // Greece's prefix is EL, and is often written GR.
    ['GR', 'GR123456789', 'EL123456789'],
    ['GR', 'EL123456789', 'EL123456789'],
    // Outside the EU the number is kept as it is printed.
    ['CH', 'che-123.456.789 mwst', 'CHE-123.456.789 MWST'],
    ['NO', '123456789 MVA', '123456789 MVA'],
  ])('stores %s %s as %s', (country, input, value) => {
    expect(registrationVatNumber(country, input)).toEqual({ ok: true, value })
  })

  it.each([
    ['NL', 'NL12345'],
    ['NL', 'DE123456789'],
    ['FR', 'SE556677889901'],
    ['CH', '!'],
  ])('refuses %s %s', (country, input) => {
    expect(registrationVatNumber(country, input)).toMatchObject({ ok: false })
  })

  it('names the form the country gives its numbers', () => {
    expect(registrationVatNumber('NL', 'NL1')).toMatchObject({
      messageSv: expect.stringMatching(/^Ett momsnummer i Nederländerna är NL följt av /),
      messageEn: expect.stringMatching(/^Netherlands: a VAT number is NL followed by /),
    })
  })
})

describe('the country', () => {
  it('is any assigned country with a VAT of its own, but Sweden and Northern Ireland', () => {
    expect(isRegistrationCountry('NL')).toBe(true)
    expect(isRegistrationCountry('NO')).toBe(true)
    expect(isRegistrationCountry('SE')).toBe(false)
    expect(isRegistrationCountry('EU')).toBe(false)
    expect(isRegistrationCountry('nl')).toBe(false)
    expect(isRegistrationCountry('MC')).toBe(false)
    expect(isRegistrationCountry('IM')).toBe(false)
    expect(isRegistrationCountry('XI')).toBe(false)
  })

  it('gives the currency of an EU return and leaves the others to be said', () => {
    expect(registrationDefaultCurrency('NL')).toBe('EUR')
    expect(registrationDefaultCurrency('DK')).toBe('DKK')
    expect(registrationDefaultCurrency('BG')).toBe('EUR')
    expect(registrationDefaultCurrency('NO')).toBeNull()
  })

  it('covers a document dated inside the period, both ends included', () => {
    const period = { valid_from: '2026-01-01', valid_to: '2026-12-31' }
    expect(registrationCovers(period, '2026-01-01')).toBe(true)
    expect(registrationCovers(period, '2026-12-31')).toBe(true)
    expect(registrationCovers(period, '2025-12-31')).toBe(false)
    expect(registrationCovers(period, '2027-01-01')).toBe(false)
    expect(registrationCovers({ valid_from: null, valid_to: null }, '1999-01-01')).toBe(true)
  })
})

describe('accountSuitsPurpose', () => {
  it('never takes an account the Swedish declaration reads', () => {
    for (let number = 2600; number <= 2699; number++) {
      if (!isDeclarationVatAccount(String(number)) && number !== 2650) continue
      for (const purpose of VAT_REGISTRATION_PURPOSES) {
        expect(accountSuitsPurpose(String(number), purpose), `${number} ${purpose}`).toBe(false)
      }
    }
  })

  it('takes sales on class 3, VAT on 2651-2699 and what is owed on 16xx too', () => {
    expect(accountSuitsPurpose('3110', 'sales_local')).toBe(true)
    expect(accountSuitsPurpose('31101', 'sales_eu')).toBe(true)
    expect(accountSuitsPurpose('4110', 'sales_local')).toBe(false)
    expect(accountSuitsPurpose('2680', 'output_vat')).toBe(true)
    expect(accountSuitsPurpose('26801', 'input_vat')).toBe(true)
    expect(accountSuitsPurpose('1680', 'input_vat')).toBe(false)
    expect(accountSuitsPurpose('1680', 'settlement')).toBe(true)
    expect(accountSuitsPurpose('2683', 'settlement')).toBe(true)
  })

  it('never takes the accounts a momsredovisning settles on, skattekontot or the OSS VAT account', () => {
    for (const account of [...VAT_SETTLEMENT_NET_ACCOUNTS, SKATTEKONTO_ACCOUNT_DEFAULT, OSS_VAT_ACCOUNT]) {
      for (const purpose of VAT_REGISTRATION_PURPOSES) {
        expect(accountSuitsPurpose(account, purpose), `${account} ${purpose}`).toBe(false)
      }
    }
  })
})

describe('registrationAccountFor', () => {
  it('takes the default of the rate, else the one that holds every rate', () => {
    const accounts = [
      account('3110', 'sales_local', 21),
      account('3119', 'sales_local', 21, false),
      account('2680', 'output_vat'),
      account('2681', 'output_vat', 9),
    ]
    expect(registrationAccountFor(accounts, 'sales_local', 21)).toBe('3110')
    expect(registrationAccountFor(accounts, 'sales_local', 9)).toBeNull()
    expect(registrationAccountFor(accounts, 'output_vat', 21)).toBe('2680')
    expect(registrationAccountFor(accounts, 'output_vat', 9)).toBe('2681')
  })

  it('deducts VAT owed as the buyer on the input VAT account when it has none of its own', () => {
    const accounts = [account('2682', 'input_vat')]
    expect(registrationAccountFor(accounts, 'input_vat_self')).toBe('2682')
    expect(registrationAccountFor([...accounts, account('2683', 'input_vat_self')], 'input_vat_self')).toBe('2683')
  })
})

describe('the accounts a registration needs', () => {
  it('has a sales account per rate, and EU sales only from a country in the EU', () => {
    expect(registrationSlots('NL', [21, 9]).map((slot) => `${slot.purpose} ${slot.rate ?? ''}`.trim())).toEqual([
      'sales_local 21', 'sales_local 9', 'sales_reverse_charge', 'sales_eu', 'sales_export',
      'output_vat', 'output_vat_self', 'input_vat', 'settlement',
    ])
    const norway = registrationSlots('NO', [25]).map((slot) => slot.purpose)
    expect(norway).not.toContain('sales_eu')
    expect(norway).toContain('sales_export')
  })

  it('counts output VAT as covered by one account per rate', () => {
    const perRate = [account('2680', 'output_vat', 21), account('2681', 'output_vat', 9)]
    const missing = (accounts: VatRegistrationAccount[]) =>
      missingRegistrationSlots('NL', [21, 9], accounts).map((slot) => slot.purpose)
    expect(missing(perRate)).not.toContain('output_vat')
    expect(missing(perRate.slice(0, 1))).toContain('output_vat')
  })

  it('is complete once planned', () => {
    const planned = planRegistrationAccounts('NL', registrationSlots('NL', [21, 9]), () => false)!
    expect(missingRegistrationSlots('NL', [21, 9], planned)).toEqual([])
  })
})

describe('planRegistrationAccounts', () => {
  const plan = (country: string, rates: number[], taken: string[] = []) =>
    planRegistrationAccounts(country, registrationSlots(country, rates), (number) => taken.includes(number))

  it('gives a country its sales accounts in a row and its VAT accounts in a row, named after it', () => {
    expect(plan('NL', [21, 9])!.map((row) => `${row.account_number} ${row.account_name}`)).toEqual([
      '3110 Försäljning Nederländerna 21 %',
      '3111 Försäljning Nederländerna 9 %',
      '3112 Försäljning Nederländerna, omvänd moms',
      '3113 Försäljning från Nederländerna till annat EU-land',
      '3114 Export från Nederländerna',
      '2680 Utgående moms Nederländerna',
      '2681 Utgående moms Nederländerna, omvänd',
      '2682 Ingående moms Nederländerna',
      '2683 Momsredovisning Nederländerna',
    ])
  })

  it('starts the next country at the next free block', () => {
    const first = plan('NL', [21, 9])!.map((row) => row.account_number)
    expect(plan('FR', [20, 5.5], first)!.map((row) => row.account_number)).toEqual([
      '3120', '3121', '3122', '3123', '3124', '2684', '2685', '2686', '2687',
    ])
  })

  it('puts a new rate beside the accounts the country has, else in a block of its own', () => {
    const nine = [{ purpose: 'sales_local', rate: 9 }] as const
    const chart = ['3110', '3111', '3112', '3113', '2680', '2681', '2682', '2683']
    const next = (own: string[], taken = chart) =>
      planRegistrationAccounts('NL', nine, (number) => taken.includes(number), own)!.map((row) => row.account_number)
    expect(next(chart)).toEqual(['3114'])
    // The next number belongs to something else, and an own account may sit outside the range.
    expect(next(chart, [...chart, '3114'])).toEqual(['3120'])
    expect(next(['3050'])).toEqual(['3120'])
    expect(next(['3199'], [...chart, '3199'])).toEqual(['3120'])
  })

  it('takes scattered numbers when no block is free, and null when too few are', () => {
    const every = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i))
    const gaps = ['3113', '3150', '3177', '3178', '3199']
    const tight = every(3110, 3199).filter((number) => !gaps.includes(number))
    expect(plan('NL', [21, 9], tight)!.slice(0, 5).map((row) => row.account_number)).toEqual(gaps)
    expect(plan('NL', [21, 9], every(3110, 3199))).toBeNull()
    expect(plan('NL', [21, 9], every(2670, 2699))).toBeNull()
  })

  it('only hands out numbers BAS gives no meaning and the Swedish declaration does not read', () => {
    const taken = new Set<string>()
    for (;;) {
      const planned = planRegistrationAccounts('NL', registrationSlots('NL', [21]), (number) => taken.has(number))
      if (!planned) break
      for (const row of planned) {
        expect(getBASReference(row.account_number), row.account_number).toBeUndefined()
        expect(isDeclarationVatAccount(row.account_number), row.account_number).toBe(false)
        expect(accountSuitsPurpose(row.account_number, row.purpose), row.account_number).toBe(true)
        taken.add(row.account_number)
      }
    }
    expect(taken.size).toBeGreaterThan(40)
  })
})

describe('registrationRates', () => {
  it('stores each rate once, the highest first, with two decimals', () => {
    expect(registrationRates([5.5, 20, 10, 20, 2.1])).toEqual([20, 10, 5.5, 2.1])
  })
})
