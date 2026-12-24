import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: vi.fn(),
}))

import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { detectedTaxAdjustmentAccounts, typedAndBookedWarnings } from '@/lib/reports/tax-adjustments'
import { createTaxAdjustmentDraft } from '../tax-provision/tax-adjustment-draft'
import { loadTaxAdjustmentSnapshot, saveTaxAdjustments } from '../tax-provision/tax-adjustment-service'

function makeClient(rows: unknown[] = []) {
  const result = { data: rows, error: null }
  const handler: ProxyHandler<object> = {
    get(_target, property) {
      if (property === 'then') {
        return (resolve: (value: unknown) => void) => resolve(result)
      }
      return () => new Proxy({}, handler)
    },
  }
  return {
    from: () => new Proxy({}, handler),
  } as unknown as Parameters<typeof loadTaxAdjustmentSnapshot>[0]
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(generateTrialBalance).mockResolvedValue({
    rows: [
      {
        account_number: '6992',
        closing_debit: 2_994,
        closing_credit: 0,
      },
      {
        account_number: '8423',
        closing_debit: 2_250,
        closing_credit: 0,
      },
    ],
    totalDebit: 5_244,
    totalCredit: 0,
    isBalanced: false,
  } as Awaited<ReturnType<typeof generateTrialBalance>>)
})

describe('loadTaxAdjustmentSnapshot', () => {
  it("reads every voucher of the year but the resultatavslut, a bokslut voucher's cost included", async () => {
    await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'aktiebolag')

    // A kontantmetod year-end carry or an accrual is a year_end voucher: its
    // 6072 representation is the year's non-deductible cost like any other.
    expect(generateTrialBalance).toHaveBeenCalledWith(expect.anything(), 'company-1', 'period-1', {
      closingEntry: 'exclude-final',
    })
  })

  it('detects Miles account balances as non-deductible expenses', async () => {
    const snapshot = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'aktiebolag')

    expect(snapshot.nonDeductibleExpenses).toBe(5_244)
    expect(snapshot.nonTaxableIncome).toBe(0)
    expect(snapshot.items.find((item) => item.accountNumber === '6992')).toMatchObject({
      amount: 2_994,
      included: true,
    })
    expect(snapshot.items.find((item) => item.accountNumber === '8423')).toMatchObject({
      amount: 2_250,
      included: true,
    })
  })

  it('adds non-deductible representation (6072) to 4.3c and tax-free interest (8314) to 4.5c (crm#1681)', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValueOnce({
      rows: [
        { account_number: '6992', closing_debit: 7_035, closing_credit: 0 },
        { account_number: '8423', closing_debit: 980, closing_credit: 0 },
        { account_number: '6072', closing_debit: 1_209.82, closing_credit: 0 },
        { account_number: '8314', closing_debit: 0, closing_credit: 82 },
      ],
      totalDebit: 9_224.82,
      totalCredit: 82,
      isBalanced: false,
    } as Awaited<ReturnType<typeof generateTrialBalance>>)

    const snapshot = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'aktiebolag')

    expect(snapshot.nonDeductibleExpenses).toBe(9_224.82)
    expect(snapshot.nonTaxableIncome).toBe(82)
    expect(snapshot.items.find((item) => item.accountNumber === '6072')).toMatchObject({
      adjustmentType: 'non_deductible_expense',
      amount: 1_209.82,
      included: true,
    })
    expect(snapshot.items.find((item) => item.accountNumber === '8314')).toMatchObject({
      adjustmentType: 'non_taxable_income',
      amount: 82,
      included: true,
    })
  })

  it('leaves tax-free allowances (73xx) alone: tax-free for the employee, deductible for the company', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValueOnce({
      rows: [
        { account_number: '7321', closing_debit: 1_500, closing_credit: 0 },
        { account_number: '7331', closing_debit: 2_500, closing_credit: 0 },
      ],
      totalDebit: 4_000,
      totalCredit: 0,
      isBalanced: false,
    } as Awaited<ReturnType<typeof generateTrialBalance>>)

    const snapshot = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'aktiebolag')

    expect(snapshot.nonDeductibleExpenses).toBe(0)
    expect(snapshot.items.some((item) => item.accountNumber === '7321' || item.accountNumber === '7331')).toBe(false)
  })

  it('fails loudly instead of dropping form-specific accounts when the company row cannot be resolved', async () => {
    // Without a form the snapshot would silently fall back to the base
    // accounts and omit 3901 for an ekonomisk förening; the lookup error
    // must surface instead.
    await expect(loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1')).rejects.toThrow(
      /entity_type/,
    )
  })

  it('honors saved exclusions and includes manual adjustments', async () => {
    const snapshot = await loadTaxAdjustmentSnapshot(
      makeClient([
        {
          source_key: 'account:8423',
          adjustment_type: 'non_deductible_expense',
          source: 'detected',
          description: 'Räntekostnader för skatter och avgifter',
          account_number: '8423',
          amount: 2_250,
          included: false,
        },
        {
          source_key: 'manual:non_deductible_expenses',
          adjustment_type: 'non_deductible_expense',
          source: 'manual',
          description: 'Ytterligare ej avdragsgilla kostnader',
          account_number: null,
          amount: 100,
          included: true,
        },
      ]),
      'company-1',
      'period-1',
      'aktiebolag',
    )

    expect(snapshot.nonDeductibleExpenses).toBe(3_094)
    expect(snapshot.items.find((item) => item.accountNumber === '8423')?.included).toBe(false)
    expect(snapshot.deficitCarryforward).toBe(0)
  })

  it('keeps the prior-year deficit (INK2S 4.14 a) in its own total, apart from non-taxable income', async () => {
    const snapshot = await loadTaxAdjustmentSnapshot(
      makeClient([
        {
          source_key: 'manual:non_taxable_income',
          adjustment_type: 'non_taxable_income',
          source: 'manual',
          description: 'Ej skattepliktiga intäkter',
          account_number: null,
          amount: 1_000,
          included: true,
        },
        {
          source_key: 'manual:deficit_carryforward',
          adjustment_type: 'deficit_carryforward',
          source: 'manual',
          description: 'Outnyttjat underskott från föregående beskattningsår',
          account_number: null,
          amount: 250_000.5,
          included: true,
        },
      ]),
      'company-1',
      'period-1',
      'aktiebolag',
    )

    expect(snapshot.nonTaxableIncome).toBe(1_000)
    expect(snapshot.deficitCarryforward).toBe(250_000.5)
    const deficit = snapshot.items.find((item) => item.sourceKey === 'manual:deficit_carryforward')
    expect(deficit?.adjustmentType).toBe('deficit_carryforward')
    expect(deficit?.included).toBe(true)
  })
})

describe('loadTaxAdjustmentSnapshot: ekonomisk förening membership fees', () => {
  it('proposes the 3901 credit balance as non-taxable income (INK2S 4.5c) for the form only', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '3901', closing_debit: 0, closing_credit: 48_000 },
        { account_number: '6992', closing_debit: 1_000, closing_credit: 0 },
      ],
      totalDebit: 1_000,
      totalCredit: 48_000,
      isBalanced: false,
    } as Awaited<ReturnType<typeof generateTrialBalance>>)

    const forening = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'ekonomisk_forening')
    expect(forening.items.find((item) => item.accountNumber === '3901')).toMatchObject({
      adjustmentType: 'non_taxable_income',
      amount: 48_000,
      included: true,
    })
    expect(forening.nonTaxableIncome).toBe(48_000)
    expect(forening.nonDeductibleExpenses).toBe(1_000)

    const ab = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'aktiebolag')
    expect(ab.items.find((item) => item.accountNumber === '3901')).toBeUndefined()
    expect(ab.nonTaxableIncome).toBe(0)
  })

  it('never proposes a debit balance on 3901 as income', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [{ account_number: '3901', closing_debit: 500, closing_credit: 0 }],
      totalDebit: 500,
      totalCredit: 0,
      isBalanced: false,
    } as Awaited<ReturnType<typeof generateTrialBalance>>)
    const snapshot = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'ekonomisk_forening')
    expect(snapshot.items.find((item) => item.accountNumber === '3901')?.amount).toBe(0)
    expect(snapshot.nonTaxableIncome).toBe(0)
  })
})

describe('loadTaxAdjustmentSnapshot: dividends on shares in an aktiebolag (crm#1726)', () => {
  const dividendBalances = () =>
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '8210', closing_debit: 0, closing_credit: 50_000 },
        { account_number: '8012', closing_debit: 0, closing_credit: 20_000 },
      ],
      totalDebit: 0,
      totalCredit: 70_000,
      isBalanced: false,
    } as Awaited<ReturnType<typeof generateTrialBalance>>)

  it('offers each dividend account unticked: the user confirms the shares are näringsbetingade', async () => {
    dividendBalances()
    const snapshot = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'aktiebolag')

    expect(snapshot.items.find((item) => item.accountNumber === '8210')).toMatchObject({
      source: 'detected',
      adjustmentType: 'non_taxable_income',
      amount: 50_000,
      included: false,
    })
    expect(snapshot.items.find((item) => item.accountNumber === '8012')).toMatchObject({
      amount: 20_000,
      included: false,
    })
    // Unconfirmed, the dividend stays in the tax base.
    expect(snapshot.nonTaxableIncome).toBe(0)
  })

  it('takes a confirmed dividend out of the tax base', async () => {
    dividendBalances()
    const snapshot = await loadTaxAdjustmentSnapshot(
      makeClient([
        {
          source_key: 'account:8210',
          adjustment_type: 'non_taxable_income',
          source: 'detected',
          description: 'Utdelningar på andelar i andra företag',
          account_number: '8210',
          amount: 50_000,
          included: true,
        },
      ]),
      'company-1',
      'period-1',
      'aktiebolag',
    )

    expect(snapshot.items.find((item) => item.accountNumber === '8210')?.included).toBe(true)
    expect(snapshot.nonTaxableIncome).toBe(50_000)
    // Filed on INK2S 4.5b (Utdelning), not the catch-all 4.5c.
    expect(snapshot.items.find((item) => item.accountNumber === '8210')?.ink2sField).toBe('7753')
    expect(snapshot.dividends).toBe(50_000)
  })

  it('does not count a dividend twice when it was already typed in as a manual figure', async () => {
    dividendBalances()
    const snapshot = await loadTaxAdjustmentSnapshot(
      makeClient([
        {
          source_key: 'manual:non_taxable_income',
          adjustment_type: 'non_taxable_income',
          source: 'manual',
          description: 'Ej skattepliktiga intäkter',
          account_number: null,
          amount: 50_000,
          included: true,
        },
      ]),
      'company-1',
      'period-1',
      'aktiebolag',
    )

    expect(snapshot.nonTaxableIncome).toBe(50_000)
  })

  it('is offered to an aktiebolag only', async () => {
    dividendBalances()
    const forening = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'ekonomisk_forening')
    expect(forening.items.find((item) => item.accountNumber === '8210')).toBeUndefined()
  })
})

describe('loadTaxAdjustmentSnapshot: write-downs of financial assets (INK2S 4.3b)', () => {
  it('adds a write-down back on 4.3b, ticked, and takes its reversal out as non-taxable', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [
        { account_number: '6992', closing_debit: 1_000, closing_credit: 0 },
        { account_number: '8271', closing_debit: 1_250_000, closing_credit: 0 },
        { account_number: '8370', closing_debit: 12_500, closing_credit: 0 },
        { account_number: '8281', closing_debit: 0, closing_credit: 40_000 },
      ],
      totalDebit: 1_263_500,
      totalCredit: 40_000,
      isBalanced: false,
    } as Awaited<ReturnType<typeof generateTrialBalance>>)

    const snapshot = await loadTaxAdjustmentSnapshot(makeClient(), 'company-1', 'period-1', 'aktiebolag')

    expect(snapshot.items.find((item) => item.accountNumber === '8271')).toMatchObject({
      adjustmentType: 'non_deductible_expense',
      amount: 1_250_000,
      included: true,
      ink2sField: '7652',
    })
    expect(snapshot.items.find((item) => item.accountNumber === '8370')).toMatchObject({
      included: true,
      ink2sField: '7652',
    })
    expect(snapshot.items.find((item) => item.accountNumber === '8281')).toMatchObject({
      adjustmentType: 'non_taxable_income',
      amount: 40_000,
      included: true,
    })
    expect(snapshot.items.find((item) => item.accountNumber === '8281')?.ink2sField).toBeUndefined()
    // 4.3b is part of the non-deductible total, beside the 6992 on 4.3c.
    expect(snapshot.nonDeductibleExpenses).toBe(1_263_500)
    expect(snapshot.financialWriteDowns).toBe(1_262_500)
    expect(snapshot.nonTaxableIncome).toBe(40_000)
    expect(snapshot.dividends).toBe(0)
  })

  it('leaves out a write-down the user unticked', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: [{ account_number: '8370', closing_debit: 12_500, closing_credit: 0 }],
      totalDebit: 12_500,
      totalCredit: 0,
      isBalanced: false,
    } as Awaited<ReturnType<typeof generateTrialBalance>>)

    const snapshot = await loadTaxAdjustmentSnapshot(
      makeClient([
        {
          source_key: 'account:8370',
          adjustment_type: 'non_deductible_expense',
          source: 'detected',
          description: 'Nedskrivningar av kortfristiga placeringar',
          account_number: '8370',
          amount: 12_500,
          included: false,
        },
      ]),
      'company-1',
      'period-1',
      'aktiebolag',
    )

    expect(snapshot.nonDeductibleExpenses).toBe(0)
    expect(snapshot.financialWriteDowns).toBe(0)
  })
})

describe('a saved choice, and an account the user was never asked about', () => {
  type Client = Parameters<typeof loadTaxAdjustmentSnapshot>[0]
  type Snapshot = Awaited<ReturnType<typeof loadTaxAdjustmentSnapshot>>

  /** Keeps what is saved as the table does: one row per source_key. */
  function makeSavingClient(stored: { source_key: string }[] = []) {
    const saved = new Map<string, unknown>(stored.map((row) => [row.source_key, row]))
    const read = {
      eq: () => read,
      then: (resolve: (value: unknown) => void) => resolve({ data: [...saved.values()], error: null }),
    }
    const client = {
      from: () => ({
        select: () => read,
        upsert: (rows: { source_key: string }[]) => {
          for (const row of rows) saved.set(row.source_key, row)
          return Promise.resolve({ error: null })
        },
      }),
    } as unknown as Client
    return { client, saved }
  }

  /** What the step's save used to store: a row for every account, unticked at 0 for those without a balance. */
  const everyAccountStored = (ticked: Record<string, number>) =>
    detectedTaxAdjustmentAccounts('aktiebolag').map((config) => ({
      source_key: config.sourceKey,
      adjustment_type: config.adjustmentType,
      source: 'detected',
      description: config.description,
      account_number: config.accountNumber,
      amount: ticked[config.accountNumber] ?? 0,
      included: config.accountNumber in ticked,
    }))

  /** The year's balances: a positive amount is debit, a negative one credit. */
  function booked(balances: Record<string, number>) {
    vi.mocked(generateTrialBalance).mockResolvedValue({
      rows: Object.entries(balances).map(([account_number, balance]) => ({
        account_number,
        closing_debit: Math.max(0, balance),
        closing_credit: Math.max(0, -balance),
      })),
    } as Awaited<ReturnType<typeof generateTrialBalance>>)
  }

  const load = (client: Client) => loadTaxAdjustmentSnapshot(client, 'company-1', 'period-1', 'aktiebolag')
  const item = (snapshot: Snapshot, account: string) => snapshot.items.find((i) => i.accountNumber === account)

  /** "Spara och räkna om" on the step as it was opened, after the user's `ticks` and what they `typed`. */
  const save = (
    client: Client,
    opened: Snapshot,
    ticks: Record<string, boolean> = {},
    typed: { nonDeductibleExpenses?: number; nonTaxableIncome?: number } = {},
  ) =>
    saveTaxAdjustments(
      client,
      'company-1',
      'period-1',
      'user-1',
      {
        manualAdjustments: { nonDeductibleExpenses: 0, nonTaxableIncome: 0, deficitCarryforward: 40_000, ...typed },
        detectedAccounts: { ...createTaxAdjustmentDraft(opened).detectedAccounts, ...ticks },
      },
      'aktiebolag',
    )

  it('adds back representation booked after a save that stored every account', async () => {
    const { client } = makeSavingClient(everyAccountStored({ '6992': 1_000 }))
    booked({ '6992': 1_000, '6072': 5_000, '8314': -300 })
    const snapshot = await load(client)

    expect(item(snapshot, '6072')).toMatchObject({ amount: 5_000, included: true })
    expect(snapshot.nonDeductibleExpenses).toBe(6_000)
    expect(snapshot.nonTaxableIncome).toBe(300)
  })

  it('adds back representation booked while the step was open, and stores a choice for the shown accounts only', async () => {
    const { client, saved } = makeSavingClient()
    booked({ '6992': 1_000 })
    const opened = await load(client)

    booked({ '6992': 1_000, '6072': 5_000 })
    await save(client, opened)

    expect([...saved.keys()].filter((key) => key.startsWith('account:'))).toEqual(['account:6992'])
    const snapshot = await load(client)
    expect(snapshot.nonDeductibleExpenses).toBe(6_000)
    expect(snapshot.deficitCarryforward).toBe(40_000)
  })

  it('leaves out an account the user unticked, also when more is booked on it', async () => {
    const { client } = makeSavingClient()
    booked({ '6992': 1_000, '8370': 12_500 })
    await save(client, await load(client), { '8370': false })

    booked({ '6992': 1_000, '8370': 20_000 })
    const snapshot = await load(client)

    expect(item(snapshot, '8370')).toMatchObject({ amount: 20_000, included: false })
    expect(snapshot.nonDeductibleExpenses).toBe(1_000)
  })

  it('keeps an untick when the voucher is reversed while the step is open, and booked again', async () => {
    const { client } = makeSavingClient()
    booked({ '6992': 1_000, '8370': 12_500 })
    await save(client, await load(client), { '8370': false })
    const opened = await load(client)

    booked({ '6992': 1_000 })
    await save(client, opened)
    booked({ '6992': 1_000, '8370': 12_500 })

    expect(item(await load(client), '8370')).toMatchObject({ amount: 12_500, included: false })
  })

  it('takes an untick given after the voucher was reversed in another tab, when it is booked again', async () => {
    const { client } = makeSavingClient()
    booked({ '8210': -50_000 })
    await save(client, await load(client), { '8210': true })
    const opened = await load(client)
    expect(item(opened, '8210')).toMatchObject({ amount: 50_000, included: true })

    booked({})
    await save(client, opened, { '8210': false })
    booked({ '8210': -50_000 })

    expect(item(await load(client), '8210')).toMatchObject({ amount: 50_000, included: false })
  })

  it('takes that untick also when the tick was saved at 0 kr', async () => {
    const { client } = makeSavingClient(everyAccountStored({ '8210': 0 }))
    booked({ '8210': -50_000 })
    const opened = await load(client)
    expect(item(opened, '8210')).toMatchObject({ amount: 50_000, included: true })

    booked({})
    await save(client, opened, { '8210': false })
    booked({ '8210': -50_000 })

    expect(item(await load(client), '8210')).toMatchObject({ amount: 50_000, included: false })
  })

  it.each([
    ['no row saved', []],
    ['a row saved unticked at 0 kr', everyAccountStored({ '6992': 1_000 })],
  ])('takes a tick given while the voucher is reversed, with %s', async (_stored, rows) => {
    const { client } = makeSavingClient(rows)
    booked({ '6992': 1_000, '8210': -50_000 })
    const opened = await load(client)

    booked({ '6992': 1_000 })
    await save(client, opened, { '8210': true })
    booked({ '6992': 1_000, '8210': -50_000 })

    expect(item(await load(client), '8210')).toMatchObject({ amount: 50_000, included: true })
  })

  it('keeps a dividend the user ticked when its voucher is reversed and booked again', async () => {
    // As stored after a save while the voucher was reversed: ticked, at 0.
    const { client } = makeSavingClient(everyAccountStored({ '8210': 0 }))
    booked({ '8210': -50_000 })

    expect(item(await load(client), '8210')).toMatchObject({ amount: 50_000, included: true })
  })

  it.each([
    ['no row saved', []],
    ['a row saved unticked at 0 kr', everyAccountStored({ '6992': 1_000 })],
    ['a tick saved at 0 kr', everyAccountStored({ '6072': 0 })],
  ])('takes an untick given while the voucher is reversed, with %s', async (_stored, rows) => {
    const { client } = makeSavingClient(rows)
    booked({ '6072': 5_000 })
    const opened = await load(client)
    expect(item(opened, '6072')).toMatchObject({ included: true })

    booked({})
    await save(client, opened, { '6072': false })
    booked({ '6072': 5_000 })

    expect(item(await load(client), '6072')).toMatchObject({ amount: 5_000, included: false })
  })

  it('keeps a tick through a save that did not show its account, and never makes one of an untick', async () => {
    const { client, saved } = makeSavingClient()
    booked({ '6072': 5_000, '8210': -50_000 })
    await save(client, await load(client), { '6072': false, '8210': true })
    booked({})
    await save(client, await load(client))
    expect(saved.get('account:6072')).toMatchObject({ amount: 5_000, included: false })
    expect(saved.get('account:8210')).toMatchObject({ amount: 0, included: true })

    booked({ '6072': 5_000, '8210': -80_000 })
    const snapshot = await load(client)
    expect(item(snapshot, '6072')).toMatchObject({ amount: 5_000, included: false })
    expect(item(snapshot, '8210')).toMatchObject({ amount: 80_000, included: true })
  })

  it('offers a dividend nobody has answered for unticked', async () => {
    const { client } = makeSavingClient(everyAccountStored({ '6992': 1_000 }))
    booked({ '6992': 1_000, '8210': -50_000 })
    const snapshot = await load(client)

    expect(item(snapshot, '8210')).toMatchObject({ amount: 50_000, included: false, needsConfirmation: true })
    expect(snapshot.nonTaxableIncome).toBe(0)
  })

  describe('beside a figure typed by hand', () => {
    /** The questions, with ordinary spaces where an amount has no-break ones. */
    const questions = (snapshot: Snapshot) => typedAndBookedWarnings(snapshot.items).map((text) => text.replace(/\s/g, ' '))

    it('asks whether representation booked after the save is the cost that was typed, and counts both until then', async () => {
      const { client } = makeSavingClient()
      booked({ '6071': 5_000 })
      await save(client, await load(client), {}, { nonDeductibleExpenses: 5_000 })
      expect(questions(await load(client))).toEqual([])

      // The meal is moved to the account for what may not be deducted.
      booked({ '6072': 5_000 })
      const snapshot = await load(client)
      expect(snapshot.nonDeductibleExpenses).toBe(10_000)
      expect(questions(snapshot)).toEqual([
        '5 000 kr på konto 6072 var inte med när 5 000 kr sparades under Ytterligare ej avdragsgilla kostnader, och nu räknas båda (INK2S punkt 4.3). Är det samma kostnad räknas den dubbelt: dra då av den från det inskrivna beloppet under Skattemässiga justeringar i bokslutets steg Dispositioner. Annars stämmer det, och frågan försvinner när justeringarna sparas igen.',
      ])
    })

    it.each([
      ['the same cost, taken off the typed figure', 0, 5_000],
      ['another cost, which stays', 5_000, 10_000],
    ])('has its answer when the adjustments are saved again: %s', async (_what, typed, counted) => {
      const { client } = makeSavingClient()
      booked({})
      await save(client, await load(client), {}, { nonDeductibleExpenses: 5_000 })
      booked({ '6072': 5_000 })
      await save(client, await load(client), {}, { nonDeductibleExpenses: typed })

      const snapshot = await load(client)
      expect(snapshot.nonDeductibleExpenses).toBe(counted)
      expect(questions(snapshot)).toEqual([])
    })

    it('names what came after the save on each account, not what was there', async () => {
      const { client } = makeSavingClient()
      booked({ '6072': 1_000, '6992': 700 })
      await save(client, await load(client), {}, { nonDeductibleExpenses: 5_000 })
      booked({ '6072': 5_800.5, '6992': 700, '8423': 240 })

      expect(questions(await load(client))).toEqual([
        expect.stringMatching(/^4 800,50 kr på konto 6072 och 240 kr på konto 8423 var inte med när 5 000 kr sparades/),
      ])
    })

    it('asks about an income beside a typed income, and not beside a typed cost', async () => {
      const { client } = makeSavingClient()
      booked({})
      await save(client, await load(client), {}, { nonTaxableIncome: 300 })
      booked({ '8314': -300, '6072': 5_000 })

      expect(questions(await load(client))).toEqual([
        expect.stringMatching(/^300 kr på konto 8314 .*Ej skattepliktiga intäkter.*\(INK2S punkt 4\.5\)\. Är det samma intäkt räknas den dubbelt/),
      ])
      expect(typedAndBookedWarnings((await load(client)).items, true)).toEqual([
        expect.stringContaining('eller dra av den från punkt 4.5c i deklarationen'),
      ])
    })

    describe('when 6072 was reversed, and booked again after a save that did not show it', () => {
      const typed = { nonDeductibleExpenses: 5_000 }
      const asked = [expect.stringMatching(/^5 000 kr på konto 6072 var inte med när 5 000 kr sparades/)]

      it.each([
        ['before the step was opened', false],
        ['while the step was open', true],
      ])('asks about it: reversed %s', async (_when, whileOpen) => {
        const { client } = makeSavingClient()
        booked({ '6072': 5_000 })
        await save(client, await load(client))
        const opened = await load(client)
        booked({})
        await save(client, whileOpen ? opened : await load(client), {}, typed)
        booked({ '6072': 5_000 })

        const snapshot = await load(client)
        expect(snapshot.nonDeductibleExpenses).toBe(10_000)
        expect(questions(snapshot)).toEqual(asked)
      })

      it('asks about all of it when it was booked while the step was open', async () => {
        const { client } = makeSavingClient()
        booked({ '6072': 3_000 })
        await save(client, await load(client))
        booked({})
        const opened = await load(client)
        booked({ '6072': 5_000 })
        await save(client, opened, {}, typed)

        expect(questions(await load(client))).toEqual(asked)
      })
    })

    it('asks nothing about an account the user unticked, or that lost some of its balance', async () => {
      const { client } = makeSavingClient()
      booked({ '6072': 5_000, '8370': 12_500 })
      await save(client, await load(client), { '8370': false }, { nonDeductibleExpenses: 5_000 })
      booked({ '6072': 4_000, '8370': 20_000 })

      expect(questions(await load(client))).toEqual([])
    })

    it('asks nothing when nothing is typed', async () => {
      const { client } = makeSavingClient()
      booked({})
      await save(client, await load(client))
      booked({ '6072': 5_000 })

      expect(questions(await load(client))).toEqual([])
    })

    it('asks about an account an old save stored unticked at 0 kr', async () => {
      const typed = {
        source_key: 'manual:non_deductible_expenses', adjustment_type: 'non_deductible_expense', source: 'manual', amount: 5_000, included: true,
      }
      const { client } = makeSavingClient([...everyAccountStored({}), typed])
      booked({ '6072': 5_000 })

      expect(questions(await load(client))).toHaveLength(1)
    })
  })
})
