import { describe, expect, it } from 'vitest'
import type { SpendExpenseKind } from '@accounted/connect-contract'
import { roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import { chartVatTreatmentsOf } from '@/lib/bookkeeping/vat-entries'
import type { CreateJournalEntryLineInput } from '@/types'
import {
  NO_ENTRY_KINDS,
  buildSpendItemEntry,
  evaluateSpendExpense,
  resolveWalletAccount,
  spendItemDescription,
  spendItemNotes,
  spendRepresentationJson,
  type SpendEntryContext,
  type SpendEvaluationContext,
} from '../evaluate'
import { DEFAULT_SPEND_SETTINGS } from '../settings'
import type { SpendExpenseModel } from '../types'
import { SIMPLIFIED_RECEIPT_VAT_LIMIT } from '../vat-codes'

const RECEIPT = {
  fileRef: 'file-1',
  name: 'kvitto.pdf',
  contentType: 'application/pdf',
  size: 48_213,
  sha256: 'a'.repeat(64),
  downloadUrl: 'https://files.example.test/file-1',
  downloadExpiresAt: '2026-10-17T12:00:00Z',
}

type Line = SpendExpenseModel['lines'][number]

function line(overrides: Partial<Line> = {}): Line {
  return {
    account: '5410',
    amount: 1250,
    vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 250 },
    dimensions: {},
    description: null,
    ...overrides,
  }
}

function expense(overrides: Partial<SpendExpenseModel> = {}): SpendExpenseModel {
  return {
    externalId: 'exp-1',
    batchRef: 'job-1',
    kind: 'card_purchase',
    subKind: null,
    date: '2026-10-14',
    currency: 'SEK',
    amount: 1250,
    original: null,
    walletAccount: '1940',
    lines: [line()],
    merchant: { name: 'Clas Ohlson', country: 'SE', taxId: null, categoryCode: null },
    person: { name: 'Anna Berg', ref: null },
    note: null,
    attendees: [],
    reference: 'P-1001',
    settles: [],
    files: [RECEIPT],
    providerUrl: null,
    issues: [],
    ...overrides,
  }
}

const BOOKABLE = new Set([
  '1610', '1685', '1910', '1930', '1940', '1941', '2013', '2820', '2893',
  '4010', '5410', '5460', '5611', '5615', '5800', '6071', '6540', '6570', '7331',
])

function ctx(overrides: Partial<SpendEvaluationContext> = {}): SpendEvaluationContext {
  return {
    isBookableAccount: (account) => BOOKABLE.has(account),
    vatRegistered: true,
    settings: DEFAULT_SPEND_SETTINGS,
    providerName: 'Pleo',
    period: { locked: false, hasFiscalPeriod: true },
    dimensionProblem: null,
    ...overrides,
  }
}

const EMPTY_CHART = chartVatTreatmentsOf([])

function entryCtx(overrides: Partial<SpendEntryContext> = {}): SpendEntryContext {
  return { settings: DEFAULT_SPEND_SETTINGS, vatRegistered: true, chart: EMPTY_CHART, providerName: 'Pleo', ...overrides }
}

function sides(lines: CreateJournalEntryLineInput[]) {
  return lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
}

const sum = (values: number[]) => roundOre(values.reduce((a, b) => a + b, 0))

/** sum(debit) === sum(credit) > 0, exactly one side per line (never a zero line), every amount to the öre. */
function expectBalanced(lines: CreateJournalEntryLineInput[]) {
  const debit = sum(lines.map((l) => l.debit_amount))
  const credit = sum(lines.map((l) => l.credit_amount))
  expect(debit).toBe(credit)
  expect(debit).toBeGreaterThan(0)
  for (const l of lines) {
    expect(l.debit_amount).toBeGreaterThanOrEqual(0)
    expect(l.credit_amount).toBeGreaterThanOrEqual(0)
    expect((l.debit_amount > 0) !== (l.credit_amount > 0)).toBe(true)
    expect(roundOre(l.debit_amount)).toBe(l.debit_amount)
    expect(roundOre(l.credit_amount)).toBe(l.credit_amount)
  }
}

describe('evaluateSpendExpense', () => {
  it('is ready for a coded card purchase with its receipt', () => {
    expect(evaluateSpendExpense(expense(), ctx())).toEqual({ status: 'ready', reasons: [], rejection: null })
  })

  it.each(['wallet_topup', 'wallet_unload', 'external_reimbursement'] as const)(
    '%s moves money between own accounts: no_entry, booked from the bank row',
    (kind) => {
      expect(NO_ENTRY_KINDS.has(kind)).toBe(true)
      // Nothing else is checked: not the currency, the wallet or the period.
      const evaluation = evaluateSpendExpense(
        expense({ kind, currency: 'EUR', walletAccount: null, lines: [] }),
        ctx({ period: { locked: true, hasFiscalPeriod: false } }),
      )
      expect(evaluation).toEqual({ status: 'no_entry', reasons: [], rejection: null })
    },
  )

  describe('sends back to the provider what cannot be booked here', () => {
    const cases: Array<[string, Partial<SpendExpenseModel>, Partial<SpendEvaluationContext>, string, Record<string, string | number>]> = [
      ['a supplier invoice', { kind: 'invoice' }, {}, 'kind_unsupported', { kind: 'invoice' }],
      ['an invoice payment', { kind: 'invoice_payment' }, {}, 'kind_unsupported', { kind: 'invoice_payment' }],
      ['a balance adjustment', { kind: 'balance_adjustment' }, {}, 'kind_unsupported', { kind: 'balance_adjustment' }],
      ['an unrecognised type', { kind: 'other' }, {}, 'kind_unsupported', { kind: 'other' }],
      ['a wallet in another currency', { currency: 'EUR' }, {}, 'currency_unsupported', { currency: 'EUR' }],
      ['no lines at all', { lines: [] }, {}, 'account_missing', {}],
      ['a line without an account', { lines: [line({ account: null })] }, {}, 'account_missing', {}],
      ['an account the company cannot book on', { lines: [line({ account: '9999' })] }, {}, 'account_unknown', { account: '9999' }],
      ['a line without VAT', { lines: [line({ vat: null })] }, {}, 'vat_code_missing', {}],
      [
        'a line with a VAT type but no code',
        { lines: [line({ vat: { code: null, type: 'standard', rate: 0.25, amount: 250 } })] },
        {},
        'vat_code_missing',
        {},
      ],
      [
        'a VAT code Accounted never published',
        { lines: [line({ vat: { code: 'DE19', type: 'standard', rate: 0.19, amount: 200 } })] },
        {},
        'vat_code_unknown',
        { vat_code: 'DE19' },
      ],
      ['lines that do not add up to the expense', { amount: 1300 }, {}, 'amounts_mismatch', { lines_total: 1250, amount: 1300 }],
      ['no account for the wallet anywhere', { walletAccount: null }, {}, 'wallet_account_unknown', {}],
      ['a wallet account the company cannot book on', { walletAccount: '1999' }, {}, 'account_unknown', { account: '1999' }],
      [
        'an utlägg account the company cannot book on',
        { kind: 'out_of_pocket' },
        { settings: { ...DEFAULT_SPEND_SETTINGS, out_of_pocket_account: '2899' } },
        'account_unknown',
        { account: '2899' },
      ],
      ['a locked period', {}, { period: { locked: true, hasFiscalPeriod: true } }, 'period_locked', { date: '2026-10-14' }],
      [
        'a dimension value the registry refuses',
        {},
        { dimensionProblem: { dimension: 'Kostnadsställe', value: 'K99' } },
        'dimension_unknown',
        { dimension: 'Kostnadsställe', value: 'K99' },
      ],
    ]

    it.each(cases)('%s', (_name, overrides, context, code, params) => {
      const evaluation = evaluateSpendExpense(expense(overrides), ctx(context))
      expect(evaluation.status).toBe('rejected')
      expect(evaluation.reasons).toEqual([{ code, params }])
      expect(evaluation.rejection?.code).toBe(code)
      // What the provider shows the person, in Swedish.
      expect(evaluation.rejection?.reasonSv.length).toBeGreaterThan(20)
    })

    it('names the kind, the account and the code in the sentence the provider shows', () => {
      expect(evaluateSpendExpense(expense({ kind: 'invoice' }), ctx()).rejection?.reasonSv).toBe(
        'Accounted tar ännu inte emot leverantörsfaktura härifrån. Bokför den direkt i Accounted.',
      )
      expect(evaluateSpendExpense(expense({ lines: [line({ account: '9999' })] }), ctx()).rejection?.reasonSv).toContain('Konto 9999')
      expect(
        evaluateSpendExpense(expense({ lines: [line({ vat: { code: 'DE19', type: 'standard', rate: 0.19, amount: 200 } })] }), ctx())
          .rejection?.reasonSv,
      ).toContain('Momskoden DE19')
      expect(evaluateSpendExpense(expense({ walletAccount: null }), ctx()).rejection?.reasonSv).toContain('Pleo')
    })

    it('rejects a VAT code a company that is not VAT registered never got', () => {
      const evaluation = evaluateSpendExpense(expense(), ctx({ vatRegistered: false }))
      expect(evaluation.reasons).toEqual([{ code: 'vat_code_unknown', params: { vat_code: 'SE25' } }])
    })

    it('matches a VAT code without regard to case, like the provider', () => {
      const lower = expense({ lines: [line({ vat: { code: 'se25', type: 'standard', rate: 0.25, amount: 250 } })] })
      expect(evaluateSpendExpense(lower, ctx()).status).toBe('ready')
    })
  })

  describe('waits for a person when the coding alone cannot decide', () => {
    it('Swedish VAT without a receipt', () => {
      const evaluation = evaluateSpendExpense(expense({ files: [] }), ctx())
      expect(evaluation.status).toBe('review')
      expect(evaluation.reasons).toEqual([{ code: 'vat_without_receipt', params: {} }])
      expect(evaluation.rejection).toBeNull()
    })

    it('reverse charge without a receipt, but not a VAT-free line without one', () => {
      const reverse = expense({
        files: [],
        merchant: { name: 'Figma', country: 'IE', taxId: 'IE1234567T', categoryCode: null },
        lines: [line({ account: '6540', amount: 1250, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: 312.5 } })],
      })
      expect(evaluateSpendExpense(reverse, ctx()).reasons).toEqual([{ code: 'vat_without_receipt', params: {} }])

      const fee = expense({ kind: 'fee', amount: 49, files: [], lines: [line({ account: '6570', amount: 49, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })] })
      expect(evaluateSpendExpense(fee, ctx()).status).toBe('ready')
    })

    it('Swedish VAT on more than a simplified receipt carries, refunds included', () => {
      const over = expense({ amount: 5000, lines: [line({ amount: 5000, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 1000 } })] })
      expect(evaluateSpendExpense(over, ctx()).reasons).toEqual([
        { code: 'vat_over_simplified_limit', params: { amount_sek: 5000, limit_sek: SIMPLIFIED_RECEIPT_VAT_LIMIT } },
      ])

      const atLimit = expense({ amount: 4000, lines: [line({ amount: 4000, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 800 } })] })
      expect(evaluateSpendExpense(atLimit, ctx()).status).toBe('ready')

      const refund = expense({ kind: 'refund', amount: -5000, lines: [line({ amount: -5000, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: -1000 } })] })
      expect(evaluateSpendExpense(refund, ctx()).reasons.map((r) => r.code)).toEqual(['vat_over_simplified_limit'])
    })

    describe('leasing or hire of a personbil with its moms in full', () => {
      // 1 000 kr and 250 kr moms: at most 125 kr of it is deductible.
      const lease = (overrides: Partial<SpendExpenseModel> = {}) => expense({ lines: [line({ account: '5615' })], ...overrides })

      it('asks a person: the receipt books all of it as ingående moms', () => {
        expect(evaluateSpendExpense(lease(), ctx())).toEqual({
          status: 'review',
          reasons: [{ code: 'personbil_vat', params: { accounts: '5615', input_vat_sek: 250 } }],
          rejection: null,
        })
        expect(sides(buildSpendItemEntry(lease(), entryCtx()).lines)).toEqual([['5615', 1000, 0], ['2641', 250, 0], ['1940', 0, 1250]])
      })

      it('asks when fuel with moms is on the same receipt', () => {
        const withFuel = lease({
          amount: 1875,
          lines: [line({ account: '5615' }), line({ account: '5611', amount: 625, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 125 } })],
        })
        expect(evaluateSpendExpense(withFuel, ctx()).reasons).toEqual([{ code: 'personbil_vat', params: { accounts: '5615', input_vat_sek: 250 } }])
      })

      it('asks when a larger cost without moms is on the same receipt', () => {
        const withInsurance = lease({
          amount: 6250,
          lines: [line({ account: '5615' }), line({ account: '5611', amount: 5000, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })],
        })
        expect(evaluateSpendExpense(withInsurance, ctx()).reasons.map((r) => r.code)).toContain('personbil_vat')
      })

      it.each([
        ['a receipt that has not come: nothing is deducted', lease({ files: [] }), ctx(), ['vat_without_receipt']],
        ['a line without moms', lease({ lines: [line({ account: '5615', vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })] }), ctx(), []],
        ['a refund, which gives the moms back', lease({ kind: 'refund', amount: -1250, lines: [line({ account: '5615', amount: -1250, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: -250 } })] }), ctx(), []],
        ['half the moms, coded on two lines', lease({ lines: [line({ account: '5615', amount: 625, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 125 } }), line({ account: '5615', amount: 625, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })] }), ctx(), []],
        ['another cost account', expense(), ctx(), []],
        ['reverse charge, which the rule leaves out', lease({ lines: [line({ account: '5615', vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: 312.5 } })] }), ctx(), []],
        ['a company that is not VAT registered: nothing is deducted', lease(), ctx({ vatRegistered: false }), ['vat_code_unknown']],
      ])('does not ask about %s', (_name, model, context, reasons) => {
        expect(evaluateSpendExpense(model, context).reasons.map((r) => r.code)).toEqual(reasons)
      })
    })

    it('representation, with the number of attendees', () => {
      const lunch = expense({
        amount: 1120,
        lines: [line({ account: '6071', amount: 1120, vat: { code: 'SE12', type: 'standard', rate: 0.12, amount: 120 } })],
        attendees: [
          { name: 'Anna Berg', company: null, internal: true },
          { name: 'Erik Lund', company: 'Kund AB', internal: false },
        ],
      })
      expect(evaluateSpendExpense(lunch, ctx()).reasons).toEqual([{ code: 'representation', params: { attendees: 2 } }])
    })

    it('Swedish VAT from a merchant abroad, but not foreign VAT coded as such', () => {
      const merchant = { name: 'Hotel Adlon', country: 'DE', taxId: null, categoryCode: '7011' }
      expect(evaluateSpendExpense(expense({ merchant }), ctx()).reasons).toEqual([
        { code: 'foreign_merchant_domestic_vat', params: { country: 'DE' } },
      ])
      const foreignVat = expense({ merchant, lines: [line({ vat: { code: 'UTLMOMS', type: 'standard', rate: 0, amount: null } })] })
      expect(evaluateSpendExpense(foreignVat, ctx()).status).toBe('ready')
    })

    it('a stated VAT more than a krona off the rate, but not one within it', () => {
      const off = expense({ lines: [line({ vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 200 } })] })
      expect(evaluateSpendExpense(off, ctx()).reasons).toEqual([{ code: 'vat_amount_mismatch', params: { stated_sek: 200, expected_sek: 250 } }])
      const close = expense({ lines: [line({ vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 249.5 } })] })
      expect(evaluateSpendExpense(close, ctx()).status).toBe('ready')
    })

    it.each(['mileage', 'per_diem'] as const)('%s belongs to payroll', (kind) => {
      const claim = expense({
        kind,
        amount: 750,
        walletAccount: null,
        lines: [line({ account: '7331', amount: 750, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })],
      })
      expect(evaluateSpendExpense(claim, ctx())).toEqual({ status: 'review', reasons: [{ code: 'payroll_related', params: { kind } }], rejection: null })
    })

    it.each(['personal_spend', 'atm_withdrawal'] as const)('%s needs the person to choose the debit side', (kind) => {
      const evaluation = evaluateSpendExpense(expense({ kind, amount: 500, lines: [] }), ctx())
      expect(evaluation).toEqual({ status: 'review', reasons: [{ code: 'counter_account_needed', params: { kind } }], rejection: null })
    })

    it('a wallet account at the provider other than the one chosen here', () => {
      const evaluation = evaluateSpendExpense(
        expense({ walletAccount: '1941' }),
        ctx({ settings: { ...DEFAULT_SPEND_SETTINGS, wallet_account: '1940' } }),
      )
      expect(evaluation.reasons).toEqual([{ code: 'wallet_account_differs', params: { settings: '1940', provider: '1941' } }])
    })

    it('a date with no fiscal year yet', () => {
      const evaluation = evaluateSpendExpense(expense(), ctx({ period: { locked: false, hasFiscalPeriod: false } }))
      expect(evaluation.reasons).toEqual([{ code: 'no_fiscal_period', params: { date: '2026-10-14' } }])
    })

    it("an issue the provider reported, in the provider's own words", () => {
      const evaluation = evaluateSpendExpense(
        expense({ issues: [{ code: 'MISSING_CONTRA_ACCOUNTS', message: 'Kontokonto saknas för SEK' }] }),
        ctx(),
      )
      expect(evaluation.reasons).toEqual([
        { code: 'provider_issue', params: { code: 'MISSING_CONTRA_ACCOUNTS' }, message: 'Kontokonto saknas för SEK' },
      ])
    })

    it('collects every reason at once', () => {
      const evaluation = evaluateSpendExpense(
        expense({ files: [], merchant: { name: 'Hotel Adlon', country: 'DE', taxId: null, categoryCode: null } }),
        ctx({ period: { locked: false, hasFiscalPeriod: false } }),
      )
      expect(evaluation.status).toBe('review')
      expect(evaluation.reasons.map((r) => r.code)).toEqual(['no_fiscal_period', 'vat_without_receipt', 'foreign_merchant_domestic_vat'])
    })
  })

  it('needs no wallet for an utlägg and books no VAT question for a reimbursement', () => {
    const utlagg = expense({ kind: 'out_of_pocket', walletAccount: null })
    expect(evaluateSpendExpense(utlagg, ctx())).toEqual({ status: 'ready', reasons: [], rejection: null })
    const reimbursement = expense({ kind: 'reimbursement', lines: [], files: [] })
    expect(evaluateSpendExpense(reimbursement, ctx())).toEqual({ status: 'ready', reasons: [], rejection: null })
  })
})

describe('resolveWalletAccount', () => {
  it("takes the company's choice first, the provider's contra account second", () => {
    expect(resolveWalletAccount({ walletAccount: '1941' }, { ...DEFAULT_SPEND_SETTINGS, wallet_account: '1940' })).toBe('1940')
    expect(resolveWalletAccount({ walletAccount: '1941' }, DEFAULT_SPEND_SETTINGS)).toBe('1941')
    expect(resolveWalletAccount({ walletAccount: null }, DEFAULT_SPEND_SETTINGS)).toBeNull()
  })
})

describe('buildSpendItemEntry', () => {
  it('books Swedish VAT from the receipt on 2641 and the net on the cost account', () => {
    const entry = buildSpendItemEntry(expense(), entryCtx())
    expect(entry.problems).toEqual([])
    expect(entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.line_description])).toEqual([
      ['5410', 1000, 0, 'Clas Ohlson'],
      ['2641', 250, 0, 'Ingående moms 25 %'],
      ['1940', 0, 1250, 'Betalt med företagskort'],
    ])
    expectBalanced(entry.lines)
    expect(entry.deductibleVat).toBe(250)
    // Without the receipt nothing is deducted.
    expect(buildSpendItemEntry(expense({ files: [] }), entryCtx()).deductibleVat).toBe(0)
  })

  it('gives a line whose description is blank the merchant, then the kind, as its text', () => {
    const blank = buildSpendItemEntry(expense({ lines: [line({ description: '  ' })] }), entryCtx())
    expect(blank.lines[0]).toMatchObject({ account_number: '5410', line_description: 'Clas Ohlson' })
    const noMerchant = buildSpendItemEntry(expense({ merchant: null, lines: [line({ description: '' })] }), entryCtx())
    expect(noMerchant.lines[0]).toMatchObject({ account_number: '5410', line_description: 'Kortköp' })
  })

  it.each([
    ['SE25', 0.25, 1250, 250, '25'],
    ['SE12', 0.12, 1120, 120, '12'],
    ['SE6', 0.06, 1060, 60, '6'],
  ] as const)('computes the VAT inside the gross at %s when the provider states none', (code, rate, gross, vat, label) => {
    const entry = buildSpendItemEntry(
      expense({ amount: gross, lines: [line({ amount: gross, vat: { code, type: 'standard', rate, amount: null } })] }),
      entryCtx(),
    )
    expect(entry.problems).toEqual([])
    expect(sides(entry.lines)).toEqual([
      ['5410', roundOre(gross - vat), 0],
      ['2641', vat, 0],
      ['1940', 0, gross],
    ])
    expect(entry.lines[1].line_description).toBe(`Ingående moms ${label} %`)
    expectBalanced(entry.lines)
  })

  it('rounds computed VAT to the öre and keeps the entry balanced', () => {
    const entry = buildSpendItemEntry(
      expense({ amount: 10.05, lines: [line({ amount: 10.05, vat: { code: 'SE12', type: 'standard', rate: 0.12, amount: null } })] }),
      entryCtx(),
    )
    expect(sides(entry.lines)).toEqual([
      ['5410', 8.97, 0],
      ['2641', 1.08, 0],
      ['1940', 0, 10.05],
    ])
    expectBalanced(entry.lines)
  })

  it('computes the VAT instead of trusting a stated VAT larger than the line', () => {
    const entry = buildSpendItemEntry(
      expense({ amount: 100, lines: [line({ amount: 100, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 150 } })] }),
      entryCtx(),
    )
    expect(sides(entry.lines)).toEqual([
      ['5410', 80, 0],
      ['2641', 20, 0],
      ['1940', 0, 100],
    ])
  })

  it('books the gross as cost when the receipt is missing: no input VAT without a receipt', () => {
    const entry = buildSpendItemEntry(expense({ files: [] }), entryCtx())
    expect(entry.problems).toEqual([])
    expect(sides(entry.lines)).toEqual([
      ['5410', 1250, 0],
      ['1940', 0, 1250],
    ])
    expectBalanced(entry.lines)
  })

  it('books the gross for a company that is not VAT registered, which has EJMOMS in place of receipt VAT', () => {
    const entry = buildSpendItemEntry(
      expense({ lines: [line({ vat: { code: 'EJMOMS', type: 'standard', rate: 0, amount: null } })] }),
      entryCtx({ vatRegistered: false }),
    )
    expect(entry.problems).toEqual([])
    expect(sides(entry.lines)).toEqual([
      ['5410', 1250, 0],
      ['1940', 0, 1250],
    ])

    const domestic = buildSpendItemEntry(expense(), entryCtx({ vatRegistered: false }))
    expect(domestic).toEqual({ lines: [], problems: [{ code: 'vat_code_unknown', params: { vat_code: 'SE25' } }], deductibleVat: 0 })
  })

  it('books foreign VAT and VAT-free lines as gross cost with no ruta', () => {
    const entry = buildSpendItemEntry(
      expense({
        amount: 1700,
        merchant: { name: 'Hotel Adlon', country: 'DE', taxId: null, categoryCode: null },
        lines: [
          line({ account: '5800', amount: 1650, vat: { code: 'UTLMOMS', type: 'standard', rate: 0, amount: null } }),
          line({ account: '6570', amount: 50, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } }),
        ],
      }),
      entryCtx(),
    )
    expect(sides(entry.lines)).toEqual([
      ['5800', 1650, 0],
      ['6570', 50, 0],
      ['1940', 0, 1700],
    ])
  })

  describe('reverse charge through the sanctioned generator', () => {
    it.each([
      ['EUTJ', 'eu services (ruta 21)', '6540', '4535'],
      ['UTLTJ', 'non-EU services (ruta 22)', '6540', '4531'],
      ['EUVARA', 'EU goods (ruta 20)', '5460', '4515'],
    ] as const)('%s: %s books 2645 / 2614 and the basis pair beside the cost', (code, _name, cost, basis) => {
      const entry = buildSpendItemEntry(
        expense({
          amount: 1000,
          merchant: { name: 'Supplier Ltd', country: 'IE', taxId: null, categoryCode: null },
          lines: [line({ account: cost, amount: 1000, vat: { code, type: 'reverse', rate: 0.25, amount: 250 } })],
        }),
        entryCtx(),
      )
      expect(entry.problems).toEqual([])
      expect(sides(entry.lines)).toEqual([
        [cost, 1000, 0],
        ['2645', 250, 0],
        ['2614', 0, 250],
        [basis, 1000, 0],
        ['4598', 0, 1000],
        ['1940', 0, 1000],
      ])
      expectBalanced(entry.lines)
    })

    it('holds reverse charge for a company that is not VAT registered, on any account, and asks a person from the start', () => {
      // EUTJ 1 000 kr on 6540: the set would deduct 250 kr on 2645 for a company that deducts no input VAT.
      const services = expense({ amount: 1000, lines: [line({ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: 250 } })] })
      const held = buildSpendItemEntry(services, entryCtx({ vatRegistered: false }))
      expect(held.lines).toEqual([])
      expect(held.problems).toEqual([{ code: 'reverse_charge_not_registered', params: {} }])
      // Beside an ordinary line, on a representation account, or a refund: the same.
      const mixed = expense({
        amount: 1500,
        lines: [line({ amount: 500 }), line({ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: 250 } })],
      })
      const dinner = expense({ amount: 1000, lines: [line({ account: '6071', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: 250 } })] })
      const refund = expense({ kind: 'refund', amount: -1000, lines: [line({ account: '6540', amount: -1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: -250 } })] })
      for (const other of [mixed, dinner, refund]) {
        expect(buildSpendItemEntry(other, entryCtx({ vatRegistered: false })).problems).toEqual([{ code: 'reverse_charge_not_registered', params: {} }])
      }
      // It waits for a person, so a batch never books it.
      const evaluation = evaluateSpendExpense(services, ctx({ vatRegistered: false }))
      expect(evaluation.status).toBe('review')
      expect(evaluation.reasons).toContainEqual({ code: 'reverse_charge_not_registered', params: {} })
      // A registered company books it as before.
      expect(buildSpendItemEntry(services, entryCtx()).problems).toEqual([])
      expect(evaluateSpendExpense(services, ctx()).reasons.map((reason) => reason.code)).not.toContain('reverse_charge_not_registered')
    })

    it('adds no second basis pair on a cost account that reports ruta 21 itself', () => {
      const chart = chartVatTreatmentsOf([{ account_number: '6540', default_vat_treatment: 'reverse_charge_eu_services', default_vat_rate: 0.25 }])
      const entry = buildSpendItemEntry(
        expense({ amount: 1000, lines: [line({ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: 250 } })] }),
        entryCtx({ chart }),
      )
      expect(sides(entry.lines)).toEqual([
        ['6540', 1000, 0],
        ['2645', 250, 0],
        ['2614', 0, 250],
        ['1940', 0, 1000],
      ])
      expectBalanced(entry.lines)
    })

    it('books one set per rate group across lines of the same kind', () => {
      const entry = buildSpendItemEntry(
        expense({
          amount: 1500,
          lines: [
            line({ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null } }),
            line({ account: '6212', amount: 500, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null } }),
          ],
        }),
        entryCtx(),
      )
      expect(sides(entry.lines)).toEqual([
        ['6540', 1000, 0],
        ['6212', 500, 0],
        ['2645', 375, 0],
        ['2614', 0, 375],
        ['4535', 1500, 0],
        ['4598', 0, 1500],
        ['1940', 0, 1500],
      ])
      expectBalanced(entry.lines)
    })

    it('builds no verifikat for reverse charge before the receipt has arrived', () => {
      const entry = buildSpendItemEntry(
        expense({ files: [], amount: 1000, lines: [line({ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: 250 } })] }),
        entryCtx(),
      )
      expect(entry.lines).toEqual([])
      expect(entry.problems).toEqual([{ code: 'reverse_charge_without_receipt', params: {} }])
    })

    it('holds an expense whose reverse-charge set mixes a purchase and a refund, and says why before booking', () => {
      const mixed = expense({
        amount: 800,
        lines: [
          line({ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null } }),
          line({ account: '6540', amount: -200, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null } }),
        ],
      })
      const entry = buildSpendItemEntry(mixed, entryCtx())
      expect(entry.lines).toEqual([])
      expect(entry.problems).toEqual([{ code: 'reverse_charge_mixed_signs', params: {} }])
      const evaluation = evaluateSpendExpense(mixed, ctx())
      expect(evaluation.status).toBe('review')
      expect(evaluation.reasons.map((r) => r.code)).toContain('reverse_charge_mixed_signs')
    })

    it('books a purchase and a refund under different reverse codes, each set one sign', () => {
      const entry = buildSpendItemEntry(
        expense({
          amount: 800,
          lines: [
            line({ account: '6540', amount: 1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null } }),
            line({ account: '5460', amount: -200, vat: { code: 'EUVARA', type: 'reverse', rate: 0.25, amount: null } }),
          ],
        }),
        entryCtx(),
      )
      expect(entry.problems).toEqual([])
      expectBalanced(entry.lines)
    })
  })

  describe('a refund swaps every side', () => {
    it('with Swedish VAT', () => {
      const entry = buildSpendItemEntry(
        expense({ kind: 'refund', amount: -1250, lines: [line({ amount: -1250, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: -250 } })] }),
        entryCtx(),
      )
      expect(entry.problems).toEqual([])
      expect(sides(entry.lines)).toEqual([
        ['5410', 0, 1000],
        ['2641', 0, 250],
        ['1940', 1250, 0],
      ])
      expectBalanced(entry.lines)
    })

    it('with reverse charge, the whole set mirrored', () => {
      const entry = buildSpendItemEntry(
        expense({ kind: 'refund', amount: -1000, lines: [line({ account: '6540', amount: -1000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: -250 } })] }),
        entryCtx(),
      )
      expect(sides(entry.lines)).toEqual([
        ['6540', 0, 1000],
        ['2645', 0, 250],
        ['2614', 250, 0],
        ['4535', 0, 1000],
        ['4598', 1000, 0],
        ['1940', 1000, 0],
      ])
      expectBalanced(entry.lines)
    })
  })

  it('credits the utlägg account for what is owed to the person who paid', () => {
    const utlagg = expense({
      kind: 'out_of_pocket',
      walletAccount: null,
      amount: 212,
      merchant: { name: 'Taxi Stockholm', country: 'SE', taxId: null, categoryCode: null },
      lines: [line({ account: '5800', amount: 212, vat: { code: 'SE6', type: 'standard', rate: 0.06, amount: 12 } })],
    })
    const entry = buildSpendItemEntry(utlagg, entryCtx())
    expect(entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.line_description])).toEqual([
      ['5800', 200, 0, 'Taxi Stockholm'],
      ['2641', 12, 0, 'Ingående moms 6 %'],
      ['2820', 0, 212, 'Att betala till den som la ut'],
    ])
    expectBalanced(entry.lines)

    // An owner's own utlägg in an AB: the company's choice of liability.
    const owner = buildSpendItemEntry(utlagg, entryCtx({ settings: { ...DEFAULT_SPEND_SETTINGS, out_of_pocket_account: '2893' } }))
    expect(owner.lines.at(-1)).toMatchObject({ account_number: '2893', credit_amount: 212 })
  })

  it('books a paid-back utlägg from the wallet against the utlägg account', () => {
    const entry = buildSpendItemEntry(expense({ kind: 'reimbursement', amount: 212, lines: [], files: [] }), entryCtx())
    expect(entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.line_description])).toEqual([
      ['2820', 212, 0, 'Återbetalt utlägg'],
      ['1940', 0, 212, 'Utbetalt från kortkontot'],
    ])
    expectBalanced(entry.lines)
  })

  it.each([
    ['personal_spend', '1685', 'Privat köp'],
    ['atm_withdrawal', '1910', 'Kontantuttag'],
  ] as const)('%s books against the account the person chose, never a cost on its own', (kind, debitAccount, text) => {
    const item = expense({ kind, amount: 500, lines: [] })
    expect(buildSpendItemEntry(item, entryCtx())).toEqual({ lines: [], problems: [{ code: 'counter_account_needed', params: { kind } }], deductibleVat: 0 })

    const entry = buildSpendItemEntry(item, entryCtx({ debitAccount }))
    expect(entry.problems).toEqual([])
    expect(entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.line_description])).toEqual([
      [debitAccount, 500, 0, text],
      ['1940', 0, 500, text],
    ])
    expectBalanced(entry.lines)
  })

  it('keeps the dimensions on the cost lines of a split expense, never on VAT or the wallet', () => {
    const entry = buildSpendItemEntry(
      expense({
        amount: 1000,
        lines: [
          line({ account: '5410', amount: 800, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 160 }, dimensions: { '1': 'K100' }, description: 'Skärmar' }),
          line({ account: '6540', amount: 200, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null }, dimensions: { '6': 'P7' } }),
        ],
      }),
      entryCtx(),
    )
    expect(entry.problems).toEqual([])
    expect(entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.line_description, l.dimensions])).toEqual([
      ['5410', 640, 0, 'Skärmar', { '1': 'K100' }],
      ['2641', 160, 0, 'Ingående moms 25 %', undefined],
      ['6540', 200, 0, 'Clas Ohlson', { '6': 'P7' }],
      ['1940', 0, 1000, 'Betalt med företagskort', undefined],
    ])
    expectBalanced(entry.lines)
  })

  it('uses the wallet account chosen here over the provider mapping', () => {
    const entry = buildSpendItemEntry(
      expense({ walletAccount: '1941' }),
      entryCtx({ settings: { ...DEFAULT_SPEND_SETTINGS, wallet_account: '1940' } }),
    )
    expect(entry.lines.at(-1)).toMatchObject({ account_number: '1940', credit_amount: 1250 })
  })

  it('names what keeps a verifikat from being built instead of building a wrong one', () => {
    const cases: Array<[Partial<SpendExpenseModel>, string]> = [
      [{ kind: 'invoice' }, 'kind_unsupported'],
      [{ kind: 'wallet_topup' }, 'kind_unsupported'],
      [{ walletAccount: null }, 'wallet_account_unknown'],
      [{ lines: [] }, 'account_missing'],
      [{ lines: [line({ account: null })] }, 'account_missing'],
      [{ lines: [line({ vat: { code: 'XX', type: 'standard', rate: 0.25, amount: null } })] }, 'vat_code_unknown'],
      [{ amount: 0, lines: [line({ amount: 0, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: 0 } })] }, 'amounts_mismatch'],
    ]
    for (const [overrides, code] of cases) {
      const entry = buildSpendItemEntry(expense(overrides), entryCtx())
      expect(entry.lines, code).toEqual([])
      expect(entry.problems.map((p) => p.code), code).toEqual([code])
    }
    // A reimbursement or a private purchase without a wallet has nothing to credit.
    expect(buildSpendItemEntry(expense({ kind: 'reimbursement', walletAccount: null, lines: [] }), entryCtx()).problems[0].code).toBe('wallet_account_unknown')
    expect(
      buildSpendItemEntry(expense({ kind: 'personal_spend', walletAccount: null, lines: [] }), entryCtx({ debitAccount: '1685' })).problems[0].code,
    ).toBe('wallet_account_unknown')
  })

  it('balances to the öre for every kind it books', () => {
    const kinds: Array<[SpendExpenseKind, Partial<SpendExpenseModel>, Partial<SpendEntryContext>]> = [
      ['card_purchase', { amount: 333.33, lines: [line({ amount: 333.33, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: null } })] }, {}],
      ['card_invoice', { amount: 99.99, lines: [line({ amount: 99.99, vat: { code: 'SE12', type: 'standard', rate: 0.12, amount: null } })] }, {}],
      ['fee', { amount: 0.01, lines: [line({ account: '6570', amount: 0.01, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })] }, {}],
      ['chargeback', { amount: -77.77, lines: [line({ amount: -77.77, vat: { code: 'SE6', type: 'standard', rate: 0.06, amount: null } })] }, {}],
      ['cashback', { amount: -12.34, lines: [line({ account: '6570', amount: -12.34, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })] }, {}],
      [
        'card_purchase',
        {
          amount: 1001.01,
          lines: [
            line({ amount: 333.67, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: null } }),
            line({ account: '6540', amount: 333.67, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null } }),
            line({ account: '5800', amount: 333.67, vat: { code: 'SE6', type: 'standard', rate: 0.06, amount: null } }),
          ],
        },
        {},
      ],
      ['out_of_pocket', { amount: 45.5, lines: [line({ amount: 45.5, vat: { code: 'SE25', type: 'standard', rate: 0.25, amount: null } })] }, {}],
      ['mileage', { amount: 375, lines: [line({ account: '7331', amount: 375, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })] }, {}],
      ['per_diem', { amount: 290, lines: [line({ account: '7321', amount: 290, vat: { code: 'MOMSFRI', type: 'standard', rate: 0, amount: null } })] }, {}],
      ['reimbursement', { amount: 45.5, lines: [] }, {}],
      ['personal_spend', { amount: 89.9, lines: [] }, { debitAccount: '2013' }],
      ['atm_withdrawal', { amount: 500, lines: [] }, { debitAccount: '1910' }],
    ]
    for (const [kind, overrides, context] of kinds) {
      const entry = buildSpendItemEntry(expense({ kind, ...overrides }), entryCtx(context))
      expect(entry.problems, kind).toEqual([])
      expectBalanced(entry.lines)
    }
  })
})

describe('buildSpendItemEntry: representation with Swedish VAT', () => {
  /** A representation line (6071) with its receipt VAT stated, as a receipt shows it. */
  const meal = (gross: number, vat: number, code: 'SE6' | 'SE12' | 'SE25' = 'SE12', overrides: Partial<Line> = {}) =>
    line({ account: '6071', amount: gross, vat: { code, type: 'standard', rate: Number(code.slice(2)) / 100, amount: vat }, description: 'Kundlunch', ...overrides })
  const lunch = (lines: Line[], overrides: Partial<SpendExpenseModel> = {}) =>
    expense({ amount: sum(lines.map((l) => l.amount)), lines, merchant: { name: 'Restaurang Kajen', country: 'SE', taxId: null, categoryCode: null }, ...overrides })
  /** Confirmed for `participants` people: the card holder (Anna Berg) and guests named for the rest. */
  const guests = (count: number) => Array.from({ length: Math.max(0, count) }, (_, i) => `Gäst ${i + 1}`)
  const confirmed = (participants: number, overrides: Partial<SpendEntryContext> = {}) =>
    entryCtx({
      representationParticipants: participants,
      representationMealConfirmed: true,
      representationParticipantNames: guests(participants - 1),
      ...overrides,
    })

  it('deducts the VAT on at most 300 kr per person and books the rest of it as cost', () => {
    // Three people, 1 000 kr excl. VAT at 12 %: at most 36 kr per person, 108 kr of the 120 kr.
    const entry = buildSpendItemEntry(lunch([meal(1120, 120)]), confirmed(3))
    expect(entry.problems).toEqual([])
    expect(entry.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount, l.line_description])).toEqual([
      ['6071', 1012, 0, 'Kundlunch'],
      ['2641', 108, 0, 'Ingående moms representation, 3 deltagare'],
      ['1940', 0, 1120, 'Betalt med företagskort'],
    ])
    expectBalanced(entry.lines)
    expect(entry.deductibleVat).toBe(108)
    expect(entry.representation).toEqual({
      participants: 3,
      suggestedParticipants: 0,
      mealConfirmed: true,
      participantNames: ['Gäst 1', 'Gäst 2'],
      namedParticipants: ['Gäst 1', 'Gäst 2', 'Anna Berg'],
      unnamed: 0,
      namesFit: true,
      sameDay: [],
      separateOccasion: false,
      deduction: { rule: 'cap_single_rate', vat: 120, deductibleVat: 108, nonDeductibleVat: 12, perPersonCap: 36 },
    })
  })

  it('deducts all of the VAT within the cap, and none without participants', () => {
    const within = buildSpendItemEntry(lunch([meal(672, 72)]), confirmed(2))
    expect(sides(within.lines)).toEqual([
      ['6071', 600, 0],
      ['2641', 72, 0],
      ['1940', 0, 672],
    ])
    expect(within.representation?.deduction?.rule).toBe('actual')

    const nobody = buildSpendItemEntry(lunch([meal(560, 60)]), confirmed(0))
    expect(nobody.problems).toEqual([])
    expect(sides(nobody.lines)).toEqual([
      ['6071', 560, 0],
      ['1940', 0, 560],
    ])
    expect(nobody.deductibleVat).toBe(0)
    expect(nobody.representation?.deduction).toMatchObject({ rule: 'no_participants', deductibleVat: 0, nonDeductibleVat: 60 })
  })

  it('caps the representation lines only: an ordinary line on the same receipt keeps its VAT', () => {
    const entry = buildSpendItemEntry(lunch([meal(1120, 120), line({ amount: 1250 })]), confirmed(3))
    expect(sides(entry.lines)).toEqual([
      ['6071', 1012, 0],
      ['5410', 1000, 0],
      ['2641', 250, 0],
      ['2641', 108, 0],
      ['1940', 0, 2370],
    ])
    expectBalanced(entry.lines)
    expect(entry.deductibleVat).toBe(358)
  })

  it('shares what is deducted over the lines by their VAT, to the öre', () => {
    // One person, 444 kr excl. VAT at 25 %: 75 kr of 111 kr, shared 31 : 37 : 43.
    const entry = buildSpendItemEntry(lunch([meal(155, 31, 'SE25'), meal(185, 37, 'SE25'), meal(215, 43, 'SE25')]), confirmed(1))
    expect(sides(entry.lines)).toEqual([
      ['6071', 134.05, 0],
      ['6071', 160, 0],
      ['6071', 185.95, 0],
      ['2641', 75, 0],
      ['1940', 0, 555],
    ])
    expectBalanced(entry.lines)
  })

  it("shares a bill with several rates above 300 kr per person over the rates (Skatteverket's example)", () => {
    // Three people, 900 kr at 12 % and 600 kr at 25 %: 258 kr x 900 / 1 500 = 154,80 kr, above the 46 kr schablon (138 kr).
    const entry = buildSpendItemEntry(lunch([meal(1008, 108), meal(750, 150, 'SE25')]), confirmed(3))
    expect(entry.representation?.deduction).toEqual({ rule: 'proportional_mixed', vat: 258, deductibleVat: 154.8, nonDeductibleVat: 103.2, perPersonCap: null })
    expect(sides(entry.lines)).toEqual([
      ['6071', 943.2, 0],
      ['6071', 660, 0],
      ['2641', 154.8, 0],
      ['1940', 0, 1758],
    ])
    expectBalanced(entry.lines)
  })

  it('caps food at 6 % at 18 kr per person', () => {
    const entry = buildSpendItemEntry(lunch([meal(424, 24, 'SE6')]), confirmed(1))
    expect(entry.representation?.deduction).toMatchObject({ rule: 'cap_single_rate', deductibleVat: 18, nonDeductibleVat: 6, perPersonCap: 18 })
    expect(sides(entry.lines)).toEqual([
      ['6071', 406, 0],
      ['2641', 18, 0],
      ['1940', 0, 424],
    ])
  })

  it('builds no verifikat until a person gives the head count and confirms the meal, and says which is missing', () => {
    const attendees = [
      { name: 'Anna Berg', company: null, internal: true },
      { name: 'Erik Lund', company: 'Kund AB', internal: false },
    ]
    const receipt = lunch([meal(1120, 120)], { attendees })
    const neither = buildSpendItemEntry(receipt, entryCtx())
    expect(neither.lines).toEqual([])
    expect(neither.problems).toEqual([
      { code: 'representation_participants_needed', params: { suggested: 2 } },
      { code: 'representation_meal_unconfirmed', params: {} },
    ])
    expect(neither.representation).toMatchObject({ participants: null, suggestedParticipants: 2, mealConfirmed: false, unnamed: 0, deduction: null })

    // The head count alone shows what would be deducted, and still waits for the meal.
    const counted = buildSpendItemEntry(receipt, entryCtx({ representationParticipants: 2 }))
    expect(counted.lines).toEqual([])
    expect(counted.problems.map((p) => p.code)).toEqual(['representation_meal_unconfirmed'])
    expect(counted.representation?.deduction).toMatchObject({ rule: 'cap_single_rate', deductibleVat: 72 })

    const meal_ = buildSpendItemEntry(receipt, entryCtx({ representationMealConfirmed: true }))
    expect(meal_.problems.map((p) => p.code)).toEqual(['representation_participants_needed'])
  })

  it('holds representation it cannot compute, whoever took part: a seller abroad or unknown, a refund, a VAT line without VAT', () => {
    const held = (receipt: SpendExpenseModel) => buildSpendItemEntry(receipt, confirmed(2))
    for (const [receipt, cause] of [
      [lunch([meal(1120, 120)], { merchant: { name: 'Kro i Köpenhamn', country: 'DK', taxId: null, categoryCode: null } }), 'vat_not_swedish'],
      [lunch([meal(1120, 120)], { merchant: null }), 'vat_not_swedish'],
      [lunch([meal(1120, 120)], { merchant: { name: 'Restaurang Kajen', country: null, taxId: null, categoryCode: null } }), 'vat_not_swedish'],
      [lunch([meal(-1120, -120)], { kind: 'refund' }), 'invalid_input'],
      [lunch([meal(500, 0)]), 'invalid_input'],
    ] as const) {
      const entry = held(receipt)
      expect(entry.lines, cause).toEqual([])
      expect(entry.problems, cause).toEqual([{ code: 'representation_vat', params: { account: '6071', cause } }])
      expect(entry.representation, cause).toBeUndefined()
    }
  })

  it('books the gross as cost and asks nothing without the receipt or for a company that is not VAT registered', () => {
    const noReceipt = buildSpendItemEntry(lunch([meal(1120, 120)], { files: [] }), entryCtx())
    expect(noReceipt.problems).toEqual([])
    expect(sides(noReceipt.lines)).toEqual([
      ['6071', 1120, 0],
      ['1940', 0, 1120],
    ])
    expect(noReceipt.representation).toBeUndefined()
    const unregistered = buildSpendItemEntry(lunch([meal(1120, 120, 'SE12', { vat: { code: 'EJMOMS', type: 'standard', rate: 0, amount: null } })]), entryCtx({ vatRegistered: false }))
    expect(unregistered.problems).toEqual([])
    expect(unregistered.deductibleVat).toBe(0)
    expect(unregistered.representation).toBeUndefined()
  })

  it('holds reverse charge on a representation account, whoever took part, with or without the receipt', () => {
    // 4 000 kr from a seller in Denmark for four: the self-assessed 1 000 kr would be deducted in full.
    const abroad = lunch([line({ account: '6071', amount: 4000, vat: { code: 'EUTJ', type: 'reverse', rate: 0.25, amount: null }, description: 'Konferensmiddag' })], {
      merchant: { name: 'Restaurant Nyhavn', country: 'DK', taxId: null, categoryCode: null },
    })
    const cases: Array<[SpendExpenseModel, SpendEntryContext]> = [
      [abroad, confirmed(4)],
      [{ ...abroad, files: [] }, confirmed(4)],
      [abroad, entryCtx()],
    ]
    for (const [receipt, context] of cases) {
      const entry = buildSpendItemEntry(receipt, context)
      expect(entry.lines).toEqual([])
      expect(entry.problems).toEqual([{ code: 'representation_vat', params: { account: '6071', cause: 'reverse_charge' } }])
    }
    // A company that is not VAT registered books no reverse charge from here at all.
    expect(buildSpendItemEntry(abroad, confirmed(4, { vatRegistered: false })).problems).toEqual([{ code: 'reverse_charge_not_registered', params: {} }])
  })

  it('needs a name for everyone in the head count beyond the attendees and the card holder, and puts them on the verifikat', () => {
    // Alex from the customer and the card holder are named: a count of four rests on two people nobody named.
    const receipt = lunch([meal(1120, 120)], { attendees: [{ name: 'Alex Kund', company: 'Kund AB', internal: false }], note: 'Avtalsmöte' })
    const unnamed = buildSpendItemEntry(receipt, entryCtx({ representationParticipants: 4, representationMealConfirmed: true }))
    expect(unnamed.lines).toEqual([])
    expect(unnamed.problems).toEqual([{ code: 'representation_names_needed', params: { unnamed: 2 } }])
    expect(unnamed.representation).toMatchObject({ unnamed: 2, namedParticipants: ['Alex Kund (Kund AB)', 'Anna Berg'] })
    // A name already there, in another case or spacing, names nobody new.
    const repeated = buildSpendItemEntry(receipt, entryCtx({ representationParticipants: 4, representationMealConfirmed: true, representationParticipantNames: ['alex  kund', 'Sara Holm'] }))
    expect(repeated.problems).toEqual([{ code: 'representation_names_needed', params: { unnamed: 1 } }])

    const named = buildSpendItemEntry(receipt, entryCtx({ representationParticipants: 4, representationMealConfirmed: true, representationParticipantNames: [' Sara Holm ', 'Per Ek'] }))
    expect(named.problems).toEqual([])
    expect(named.deductibleVat).toBe(120)
    expect(named.representation?.participantNames).toEqual(['Sara Holm', 'Per Ek'])
    expect(spendItemNotes(receipt, 'Pleo', named.representation)).toContain('Syfte: Avtalsmöte. Deltagare: Alex Kund (Kund AB), Sara Holm, Per Ek, Anna Berg')
    // The card holder is named only when the count needs them.
    const two = buildSpendItemEntry(receipt, entryCtx({ representationParticipants: 1, representationMealConfirmed: true }))
    expect(two.representation?.namedParticipants).toEqual(['Alex Kund (Kund AB)'])
  })

  it('counts a person once in any form of their name, and tells two people of one name apart only by two companies', () => {
    const receipt = lunch([meal(1120, 120)], { attendees: [{ name: 'Alex Kund', company: 'Kund AB', internal: false }] })
    const three = (names: string[]) => entryCtx({ representationParticipants: 3, representationMealConfirmed: true, representationParticipantNames: names })
    // Alex typed as the dialog shows the attendees names nobody new: three people rest on two names.
    const typed = buildSpendItemEntry(receipt, three(['Alex Kund (Kund AB)']))
    expect(typed.problems).toEqual([{ code: 'representation_names_needed', params: { unnamed: 1 } }])
    expect(typed.representation?.namedParticipants).toEqual(['Alex Kund (Kund AB)', 'Anna Berg'])
    // Nor does the name without its company, or a name in another Unicode form (Å as A and a ring).
    expect(buildSpendItemEntry(receipt, three(['alex kund'])).problems).toEqual([{ code: 'representation_names_needed', params: { unnamed: 1 } }])
    const asa = lunch([meal(1120, 120)], { attendees: [{ name: 'Åsa Lind', company: null, internal: false }] })
    expect(buildSpendItemEntry(asa, three(['A\u030asa Lind'])).problems).toEqual([{ code: 'representation_names_needed', params: { unnamed: 1 } }])
    // Two attendees of one name from two companies are two people, both on the verifikat.
    const namesakes = lunch([meal(1120, 120)], {
      attendees: [
        { name: 'Kim Berg', company: 'Kund AB', internal: false },
        { name: 'Kim Berg', company: 'Lev AB', internal: false },
      ],
    })
    const both = buildSpendItemEntry(namesakes, three([]))
    expect(both.problems).toEqual([])
    expect(both.representation?.namedParticipants).toEqual(['Kim Berg (Kund AB)', 'Kim Berg (Lev AB)', 'Anna Berg'])
    // The card holder among the attendees, with a company, is counted once.
    const host = lunch([meal(1120, 120)], { attendees: [{ name: 'Anna Berg', company: 'Exempel AB', internal: true }] })
    expect(buildSpendItemEntry(host, entryCtx({ representationParticipants: 2, representationMealConfirmed: true })).problems).toEqual([
      { code: 'representation_names_needed', params: { unnamed: 1 } },
    ])
  })

  it('asks for another name instead of counting a variant of an attendee or the card holder, and names a namesake guest beside the card holder', () => {
    // Alex Kund (Kund AB) and the card holder Anna Berg are two of three: a variant of Alex as the third would deduct 3 x 36 = 108 on two names.
    const receipt = lunch([meal(1120, 120)], { attendees: [{ name: 'Alex Kund', company: 'Kund AB', internal: false }] })
    const three = (names: string[]) => entryCtx({ representationParticipants: 3, representationMealConfirmed: true, representationParticipantNames: names })
    for (const variant of ['Alex Kund, Kund AB', 'Alex Kund (Kund)', 'Alex Kund (Annat AB)', 'Kund, Alex', 'Anna Berg (Kund AB)', 'Berg, Anna']) {
      const held = buildSpendItemEntry(receipt, three([variant]))
      expect(held.lines, variant).toEqual([])
      expect(held.deductibleVat, variant).toBe(0)
      expect(held.problems, variant).toEqual([{ code: 'representation_names_needed', params: { unnamed: 1 } }])
      expect(held.representation?.namedParticipants, variant).toEqual(['Alex Kund (Kund AB)', 'Anna Berg'])
    }
    // Two names added for one person count once, whatever company each gives.
    expect(buildSpendItemEntry(receipt, three(['Bo Ek (X AB)', 'Bo Ek, Y AB'])).representation?.namedParticipants).toEqual([
      'Alex Kund (Kund AB)',
      'Bo Ek (X AB)',
      'Anna Berg',
    ])
    // Another person books the three.
    const named = buildSpendItemEntry(receipt, three(['Cia Ny, Kund AB']))
    expect(named.problems).toEqual([])
    expect(named.deductibleVat).toBe(108)
    expect(named.representation?.namedParticipants).toEqual(['Alex Kund (Kund AB)', 'Cia Ny, Kund AB', 'Anna Berg'])

    // Two attendees of one name and no company are two people: the provider listed them apart.
    const twins = lunch([meal(1120, 120)], {
      attendees: [
        { name: 'Kim Berg', company: null, internal: false },
        { name: 'Kim Berg', company: null, internal: false },
      ],
    })
    const both = buildSpendItemEntry(twins, three([]))
    expect(both.problems).toEqual([])
    expect(both.representation?.namedParticipants).toEqual(['Kim Berg', 'Kim Berg', 'Anna Berg'])
    // A guest of the card holder's name is someone else: the card holder is named beside them, not in their place.
    const holder = { ref: 'person-kim', name: 'Kim Berg' }
    for (const guest of [
      { name: 'Kim Berg', company: 'Kund AB', internal: false },
      { name: 'Kim Berg', company: null, internal: false },
    ]) {
      const namesake = buildSpendItemEntry(lunch([meal(1120, 120)], { person: holder, attendees: [guest] }), entryCtx({ representationParticipants: 2, representationMealConfirmed: true }))
      expect(namesake.problems).toEqual([])
      expect(namesake.representation?.namedParticipants).toEqual([guest.company ? 'Kim Berg (Kund AB)' : 'Kim Berg', 'Kim Berg'])
    }
  })

  it('holds representation whose names and purpose do not fit on the verifikat notes, never cutting them', () => {
    // Fifty at 12 %: 1 800 kr deducted on fifty people, whose notes would lose names, the card holder and the purpose.
    const receipt = lunch([meal(20160, 2160)], { attendees: [{ name: 'Alex Kund', company: 'Kund AB', internal: false }], note: 'Kundkonferens' })
    const fifty = (names: string[]) => entryCtx({ representationParticipants: 50, representationMealConfirmed: true, representationParticipantNames: names })
    const crowd = buildSpendItemEntry(receipt, fifty(Array.from({ length: 48 }, (_, i) => `Gäst nummer ${i + 1} från Kund och Partner i Sverige AB`)))
    expect(crowd.lines).toEqual([])
    expect(crowd.deductibleVat).toBe(0)
    expect(crowd.problems).toEqual([{ code: 'representation_names_too_long', params: { max: 2000 } }])
    expect(crowd.representation).toMatchObject({ unnamed: 0, namesFit: false })
    expect(spendRepresentationJson(crowd.representation!).names_fit).toBe(false)
    // Shorter names fit, every one with the card holder and the purpose, and it books.
    const fits = buildSpendItemEntry(receipt, fifty(Array.from({ length: 48 }, (_, i) => `Gäst ${i + 1}`)))
    expect(fits.problems).toEqual([])
    expect(fits.deductibleVat).toBe(1800)
    const notes = spendItemNotes(receipt, 'Pleo', fits.representation)
    expect(notes.length).toBeLessThanOrEqual(2000)
    expect(notes).toContain('Syfte: Kundkonferens. Deltagare: Alex Kund (Kund AB), Gäst 1, Gäst 2,')
    expect(notes.endsWith('Gäst 48, Anna Berg')).toBe(true)
  })

  it("books here only once a person confirms it is an occasion of its own when the card holder has other representation that day", () => {
    const other = [{ item_id: 'item-2', status: 'booked', journal_entry_id: 'je-2', voucher_series: 'A', voucher_number: 12 }]
    const held = buildSpendItemEntry(lunch([meal(672, 72)]), confirmed(2, { representationSameDay: other }))
    expect(held.lines).toEqual([])
    // It says how many of them stand booked: those deducted on their own and are reversed before one meal is booked by hand.
    expect(held.problems).toEqual([{ code: 'representation_occasion_unconfirmed', params: { same_day: 1, booked: 1 } }])
    expect(held.representation).toMatchObject({ sameDay: other, separateOccasion: false })
    const waiting = [{ item_id: 'item-3', status: 'review', journal_entry_id: null, voucher_series: null, voucher_number: null }]
    expect(buildSpendItemEntry(lunch([meal(672, 72)]), confirmed(2, { representationSameDay: [...other, ...waiting] })).problems).toEqual([
      { code: 'representation_occasion_unconfirmed', params: { same_day: 2, booked: 1 } },
    ])

    const separate = buildSpendItemEntry(lunch([meal(672, 72)]), confirmed(2, { representationSameDay: other, representationSeparateOccasion: true }))
    expect(separate.problems).toEqual([])
    expect(separate.deductibleVat).toBe(72)
  })

  it('reads as snake_case for the API', () => {
    const entry = buildSpendItemEntry(lunch([meal(1120, 120)]), confirmed(3))
    expect(spendRepresentationJson(entry.representation!)).toEqual({
      participants: 3,
      participants_suggested: 0,
      meal_confirmed: true,
      participant_names: ['Gäst 1', 'Gäst 2'],
      unnamed: 0,
      names_fit: true,
      same_day: [],
      separate_occasion: false,
      deduction: { rule: 'cap_single_rate', vat: 120, deductible_vat: 108, non_deductible_vat: 12, per_person_cap: 36 },
    })
  })
})

describe('spendItemDescription', () => {
  it('says what, who and from which system', () => {
    expect(spendItemDescription(expense(), 'Pleo')).toBe('Kortköp Clas Ohlson (Anna Berg), Pleo')
    expect(spendItemDescription(expense({ note: 'Kablar till\n  kontoret' }), 'Pleo')).toBe('Kortköp Clas Ohlson (Anna Berg): Kablar till kontoret, Pleo')
    expect(spendItemDescription(expense({ person: null }), 'Pleo')).toBe('Kortköp Clas Ohlson, Pleo')
  })

  it('names the kind once when there is no merchant', () => {
    expect(spendItemDescription(expense({ kind: 'out_of_pocket', merchant: null }), 'Pleo')).toBe('Utlägg (Anna Berg), Pleo')
  })

  it('stays within 200 characters', () => {
    expect(spendItemDescription(expense({ note: 'x'.repeat(500) }), 'Pleo')).toHaveLength(200)
  })

  it('shortens a long note, never the system the expense came from', () => {
    const text = spendItemDescription(expense({ note: 'x'.repeat(500) }), 'Pleo')
    expect(text.endsWith(', Pleo')).toBe(true)
    expect(text.startsWith('Kortköp Clas Ohlson (Anna Berg): xxx')).toBe(true)
  })
})

describe('spendItemNotes', () => {
  it("carries the provider's reference, the original currency and the attendees", () => {
    const notes = spendItemNotes(
      expense({
        original: { currency: 'EUR', amount: 109.5 },
        attendees: [
          { name: 'Anna Berg', company: null, internal: true },
          { name: 'Erik Lund', company: 'Kund AB', internal: false },
        ],
      }),
      'Pleo',
    )
    expect(notes).toBe('Pleo P-1001. Ursprungligt belopp 109.5 EUR. Deltagare: Anna Berg, Erik Lund (Kund AB)')
  })

  it('says for representation how its VAT was split, then the purpose and the participants', () => {
    const receipt = expense({
      amount: 1120,
      lines: [line({ account: '6071', amount: 1120, vat: { code: 'SE12', type: 'standard', rate: 0.12, amount: 120 } })],
      note: 'Avtalsmöte\n med Kund AB',
      attendees: [
        { name: 'Anna Berg', company: null, internal: true },
        { name: 'Erik Lund', company: 'Kund AB', internal: false },
      ],
    })
    const plan = buildSpendItemEntry(receipt, entryCtx({ representationParticipants: 3, representationMealConfirmed: true })).representation
    expect(spendItemNotes(receipt, 'Pleo', plan)).toBe(
      `Pleo P-1001. Representation, 3 deltagare: ${formatCurrency(108)} av momsen ${formatCurrency(120)} dras av, högst ${formatCurrency(36)} per person, ` +
        `och ${formatCurrency(12)} bokförs som kostnad (ML 13 kap 24-25 §§). Syfte: Avtalsmöte med Kund AB. Deltagare: Anna Berg, Erik Lund (Kund AB)`,
    )
    // The split and the purpose come before the names, so a long list never cuts them; one too long is not booked here.
    const crowd = { ...receipt, attendees: Array.from({ length: 100 }, (_, i) => ({ name: `Gäst nummer ${i} med ett långt namn`, company: 'Kund AB', internal: false })) }
    const crowdEntry = buildSpendItemEntry(crowd, entryCtx({ representationParticipants: 100, representationMealConfirmed: true }))
    expect(crowdEntry.problems).toEqual([{ code: 'representation_names_too_long', params: { max: 2000 } }])
    const long = spendItemNotes(crowd, 'Pleo', crowdEntry.representation)
    expect(long).toHaveLength(2000)
    expect(long).toContain(`Representation, 100 deltagare: hela momsen ${formatCurrency(120)} dras av. Syfte: Avtalsmöte med Kund AB. Deltagare: Gäst nummer 0`)
    // Without the cap, the note is no purpose of representation.
    expect(spendItemNotes(receipt, 'Pleo')).toBe('Pleo P-1001. Deltagare: Anna Berg, Erik Lund (Kund AB)')
  })

  it('says when no receipt came with the expense', () => {
    expect(spendItemNotes(expense({ reference: null, files: [] }), 'Pleo')).toBe('Inget kvitto från utgiftsplattformen.')
    expect(spendItemNotes(expense({ reference: null }), 'Pleo')).toBe('')
  })
})
