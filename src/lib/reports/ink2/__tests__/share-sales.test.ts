/**
 * INK2S 4.7 Avyttring av delägarrätter and 4.8 a/c from the books and the
 * company's answer per sale. The figures follow SKV 294 utgåva 25's own
 * examples ("Exempel: Försäljning av näringsbetingade aktier", "Exempel:
 * Försäljning av kapitalplaceringsaktier"); the file waits for every answer
 * and for 4.7 e and f.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/bookkeeping/entry-lines', () => ({ fetchEntryLines: vi.fn() }))
vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn() }))
vi.mock('@/lib/core/bookkeeping/period-service', () => ({ resolvePreviousFiscalPeriod: vi.fn() }))

import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { resolvePreviousFiscalPeriod } from '@/lib/core/bookkeeping/period-service'
import type { TrialBalanceRow } from '@/types'
import { confirmFigurePatch } from '../confirmed-figures'
import { applyInk2InputsPatch, Ink2InputsBodySchema, type Ink2DeclarationInputs, type Ink2FieldValues } from '../inputs'
import { isShareSaleAccount, shareSaleRow, SHARE_SALE_ANSWERS } from '../share-sale-answers'
import {
  carryShareLossForward,
  hasTaxedShareSale,
  ink2ShareSales,
  loadBookedShareSales,
  loadShareLossBroughtForward,
  loadShareSalesForTax,
  shareSaleContextFrom,
  shareSaleTaxEffect,
  taxedSalesBasis,
  type BookedShareSale,
  type BookedShareSales,
} from '../share-sales'

const NO_CONTEXT = { manualAdjustments: 0, dividends: 0 }

function sale(entryId: string, result: number, overrides: Partial<BookedShareSale> = {}): BookedShareSale {
  return {
    entryId,
    voucher: `A${entryId.slice(-1)}`,
    date: '2026-03-14',
    description: 'Försäljning av aktier',
    accounts: ['8221'],
    result,
    ...overrides,
  }
}

function booked(sales: BookedShareSale[], unexplained = 0): BookedShareSales {
  return { sales, accounts: [...new Set(sales.flatMap((s) => s.accounts))].sort(), unexplained }
}

/** The company's answers, with 4.7 e and f as confirmed and the basis each was confirmed for. */
function inputs(
  shareSales: Ink2DeclarationInputs['shareSales'],
  fieldValues: Ink2FieldValues = {},
  confirmedAgainst: Record<string, string> = {},
): Ink2DeclarationInputs {
  return { fieldValues, confirmedAgainst, shareSales }
}

/** The answers with `amounts` confirmed for these `taxed` sales. */
function confirmedFor(
  taxed: BookedShareSale[],
  shareSales: Ink2DeclarationInputs['shareSales'],
  amounts: Ink2FieldValues,
  lossBroughtForward = 0,
): Ink2DeclarationInputs {
  const basis = taxedSalesBasis(taxed, lossBroughtForward)
  return inputs(shareSales, amounts, Object.fromEntries(Object.keys(amounts).map((code) => [code, basis])))
}

describe('isShareSaleAccount', () => {
  it.each(['8020', '8029', '8120', '8121', '8123', '8220', '8221', '8222', '8223', '8350'])('%s books the result of a sale', (account) => {
    expect(isShareSaleAccount(account)).toBe(true)
  })

  it.each(['8010', '8030', '8070', '8130', '8210', '8240', '8270', '8310', '8340', '8370', '3973', '82210', '822'])(
    '%s does not',
    (account) => {
      expect(isShareSaleAccount(account)).toBe(false)
    },
  )
})

describe('shareSaleRow', () => {
  it('files every answer on its row, and kapitalplacering and a listed share within a year as taxed', () => {
    expect(SHARE_SALE_ANSWERS.map((answer) => [answer, shareSaleRow(answer)])).toEqual([
      ['naringsbetingad', '4.7'],
      ['naringsbetingad_inom_ett_ar', '4.7-taxed'],
      ['kapitalplacering', '4.7-taxed'],
      ['handelsbolagsandel', '4.8'],
      ['annat', null],
    ])
  })
})

describe('ink2ShareSales', () => {
  it('takes away the booked vinst on näringsbetingade aktier at 4.7 a and files nothing at 4.7 e (SKV 294 example)', () => {
    const result = ink2ShareSales(booked([sale('e1', 50_000)]), inputs({ e1: 'naringsbetingad' }), NO_CONTEXT)
    expect(result.rutor).toEqual({ '7755': 50_000, '7656': 0, '7658': 0, '7757': 0, '7758': 0, '7660': 0 })
    expect(result.shareSales.figures).toEqual([])
    expect(result.blockers).toEqual([])
    expect(result.warnings).toEqual([])
  })

  it('adds back a förlust on näringsbetingade aktier at 4.7 b and deducts nothing', () => {
    const result = ink2ShareSales(booked([sale('e1', -120_000)]), inputs({ e1: 'naringsbetingad' }), NO_CONTEXT)
    expect(result.rutor['7656']).toBe(120_000)
    expect(result.rutor['7757']).toBe(0)
    expect(result.shareSales.lossNotDeducted).toBe(0)
  })

  it('proposes the booked vinst and förlust of kapitalplacering for 4.7 e and f, with f at most e, and waits for both', () => {
    // SKV 294: vinst 30 000 and förlust 200 000 on kapitalplaceringsaktier.
    const sales = booked([sale('e1', 30_000), sale('e2', -200_000)])
    const answers = { e1: 'kapitalplacering', e2: 'kapitalplacering' } as const
    const result = ink2ShareSales(sales, inputs(answers), NO_CONTEXT)
    expect(result.rutor).toMatchObject({ '7755': 30_000, '7656': 200_000, '7658': 30_000, '7757': 30_000 })
    expect(result.shareSales.figures.map((f) => [f.code, f.ruta, f.proposal, f.confirmed])).toEqual([
      ['7658', '4.7 e', 30_000, null],
      ['7757', '4.7 f', 30_000, null],
    ])
    expect(result.shareSales.figures[0].guidance).toContain('genomsnittsmetoden')
    expect(result.shareSales.figures[1].guidance).toContain('får summan av punkterna 4.7 c till f inte vara negativ')
    expect(result.blockers).toHaveLength(1)
    expect(result.blockers[0]).toContain('4.7 e Kapitalvinst för beskattningsåret och 4.7 f Kapitalförlust som ska dras av är inte bekräftade')
    expect(result.shareSales.lossNotDeducted).toBe(170_000)
    expect(result.warnings.join(' ')).toContain('IL 48 kap. 26 §')
  })

  it('files the confirmed 4.7 e and f and lets the file through', () => {
    const sales = booked([sale('e1', 30_000), sale('e2', -200_000)])
    const answers = { e1: 'kapitalplacering', e2: 'kapitalplacering' } as const
    const result = ink2ShareSales(sales, confirmedFor(sales.sales, answers, { '7658': 28_000, '7757': 28_000 }), NO_CONTEXT)
    expect(result.rutor).toMatchObject({ '7658': 28_000, '7757': 28_000 })
    expect(result.shareSales.figures.map((f) => f.confirmed)).toEqual([28_000, 28_000])
    expect(result.blockers).toEqual([])
    expect(result.shareSales.lossNotDeducted).toBe(172_000)
  })

  it('refuses a 4.7 f above 4.7 e, quoting the rule that 4.7 c to f may not sum below zero', () => {
    const sales = [sale('e1', 30_000), sale('e2', -200_000)]
    const result = ink2ShareSales(
      booked(sales),
      confirmedFor(sales, { e1: 'kapitalplacering', e2: 'kapitalplacering' }, { '7658': 30_000, '7757': 80_000 }),
      NO_CONTEXT,
    )
    expect(result.blockers).toHaveLength(1)
    expect(result.blockers[0]).toContain('Punkt 4.7 f (80000 kr) är större än punkt 4.7 e (30000 kr)')
    // The form, and the tax on it, take no more than the vinst until the figure is changed.
    expect(result.blockers[0]).toContain('räknar därför med 30000 kr vid punkt 4.7 f')
    expect(result.rutor).toMatchObject({ '7658': 30_000, '7757': 30_000 })
    expect(result.shareSales.figures[1].confirmed).toBe(80_000)
    // The confirmed 80 000 is what was deducted for next year, which the text says.
    expect(result.shareSales.lossNotDeducted).toBe(120_000)
    expect(result.blockers[0]).toContain('till högst 30000 kr')
    expect(result.blockers[0]).toContain('med 80000 kr sparas 120000 kr')
  })

  it('files a 4.7 f above what the books show, within 4.7 e: a förlust a group company handed over', () => {
    const sales = [sale('e1', 100_000), sale('e2', -10_000)]
    const answers = { e1: 'kapitalplacering', e2: 'kapitalplacering' } as const
    const result = ink2ShareSales(booked(sales), confirmedFor(sales, answers, { '7658': 100_000, '7757': 100_000 }), NO_CONTEXT)
    expect(result.rutor['7757']).toBe(100_000)
    expect(result.blockers).toEqual([])
    expect(result.shareSales.lossNotDeducted).toBe(0)
  })

  it('caps 4.7 f at the confirmed 4.7 e, not at the booked vinst', () => {
    const sales = [sale('e1', 50_000), sale('e2', -60_000)]
    const answers = { e1: 'kapitalplacering', e2: 'kapitalplacering' } as const
    const result = ink2ShareSales(booked(sales), confirmedFor(sales, answers, { '7658': 45_000, '7757': 48_000 }), NO_CONTEXT)
    expect(result.rutor).toMatchObject({ '7658': 45_000, '7757': 45_000 })
    expect(result.blockers[0]).toContain('Punkt 4.7 f (48000 kr) är större än punkt 4.7 e (45000 kr)')
  })

  it('asks about a 4.7 f below what the vinst takes, and says that the rest is not saved', () => {
    const sales = [sale('e1', 50_000), sale('e2', -60_000)]
    const answers = { e1: 'kapitalplacering', e2: 'kapitalplacering' } as const
    const below = ink2ShareSales(booked(sales), confirmedFor(sales, answers, { '7658': 50_000, '7757': 30_000 }), NO_CONTEXT)
    expect(below.blockers).toEqual([])
    expect(below.rutor['7757']).toBe(30_000)
    expect(below.shareSales.lossNotDeducted).toBe(0)
    expect(below.warnings).toHaveLength(1)
    expect(below.warnings[0]).toContain('Punkt 4.7 f är 30000 kr, men 50000 kr av förlusten på delägarrätter ryms mot punkt 4.7 e')
    // With an uppskov less fits, and the SRU file has no 4.7 c.
    expect(below.warnings[0]).toContain('Inkomstdeklaration 2, 3 och 4, med uppskovet i punkt 4.7 c')
    const atTheLimit = ink2ShareSales(booked(sales), confirmedFor(sales, answers, { '7658': 50_000, '7757': 50_000 }), NO_CONTEXT)
    expect(atTheLimit.warnings).toHaveLength(1)
    expect(atTheLimit.warnings[0]).toContain('10000 kr av förlusten på delägarrätter dras inte av i år')
  })

  it('asks nothing about a 4.7 f that deducts the whole förlust, below what the vinst takes', () => {
    const sales = [sale('e1', 50_000), sale('e2', -20_000)]
    const answers = { e1: 'kapitalplacering', e2: 'kapitalplacering' } as const
    const result = ink2ShareSales(booked(sales), confirmedFor(sales, answers, { '7658': 50_000, '7757': 20_000 }), NO_CONTEXT)
    expect(result.warnings).toEqual([])
    expect(result.shareSales.lossNotDeducted).toBe(0)
  })

  it('proposes 4.7 f no higher than a confirmed 4.7 e below the booked vinst', () => {
    const sales = [sale('e1', 30_000), sale('e2', -200_000)]
    const result = ink2ShareSales(
      booked(sales),
      confirmedFor(sales, { e1: 'kapitalplacering', e2: 'kapitalplacering' }, { '7658': 25_000 }),
      NO_CONTEXT,
    )
    expect(result.shareSales.figures[1].proposal).toBe(25_000)
  })

  it('taxes a näringsbetingad listed share sold within a year like kapitalplacering', () => {
    const result = ink2ShareSales(booked([sale('e1', 40_000)]), inputs({ e1: 'naringsbetingad_inom_ett_ar' }), NO_CONTEXT)
    expect(result.rutor).toMatchObject({ '7755': 40_000, '7658': 40_000 })
    expect(result.shareSales.figures).toHaveLength(2)
  })

  it('warns that a dividend on a listed share sold within a year is taxed (IL 24 kap. 40 §)', () => {
    const result = ink2ShareSales(booked([sale('e1', 40_000)]), inputs({ e1: 'naringsbetingad_inom_ett_ar' }), { manualAdjustments: 0, dividends: 5_000 })
    expect(result.warnings.join(' ')).toContain('IL 24 kap. 40 §')
  })

  it('files a sold handelsbolagsandel on 4.8 a and c, not on 4.7, and says N3B is outside the file', () => {
    const result = ink2ShareSales(
      booked([sale('e1', 70_000, { accounts: ['8020'] }), sale('e2', -10_000, { accounts: ['8020'] })]),
      inputs({ e1: 'handelsbolagsandel', e2: 'handelsbolagsandel' }),
      NO_CONTEXT,
    )
    expect(result.rutor).toEqual({ '7755': 0, '7656': 0, '7658': 0, '7757': 0, '7758': 70_000, '7660': 10_000 })
    expect(result.warnings.join(' ')).toContain('bilaga N3B')
    expect(result.blockers).toEqual([])
  })

  it('leaves a sale of something other than delägarrätter as booked', () => {
    const result = ink2ShareSales(booked([sale('e1', -9_000, { accounts: ['8350'] })]), inputs({ e1: 'annat' }), NO_CONTEXT)
    expect(result.rutor).toEqual({ '7755': 0, '7656': 0, '7658': 0, '7757': 0, '7758': 0, '7660': 0 })
    expect(result.blockers).toEqual([])
  })

  it('files nothing for an unanswered sale and keeps the file back, naming the verifikat', () => {
    const result = ink2ShareSales(booked([sale('e1', 50_000), sale('e2', -3_000)]), inputs({ e2: 'naringsbetingad' }), NO_CONTEXT)
    expect(result.rutor).toMatchObject({ '7755': 0, '7656': 3_000 })
    expect(result.shareSales.sales.map((s) => s.answer)).toEqual([null, 'naringsbetingad'])
    expect(result.blockers).toHaveLength(1)
    expect(result.blockers[0]).toContain('en försäljning på konto 8221 där det inte är angivet vad som såldes (verifikat A1)')
  })

  it('names at most five verifikat in the question', () => {
    const sales = ['1', '2', '3', '4', '5', '6', '7'].map((n) => sale(`e${n}`, 100))
    const result = ink2ShareSales(booked(sales), inputs({}), NO_CONTEXT)
    expect(result.blockers[0]).toContain('7 försäljningar')
    expect(result.blockers[0]).toContain('A1, A2, A3, A4, A5 och 2 till')
  })

  it('drops öre per row, after adding the sales', () => {
    const result = ink2ShareSales(
      booked([sale('e1', 1_000.6), sale('e2', 2_000.6)]),
      inputs({ e1: 'naringsbetingad', e2: 'naringsbetingad' }),
      NO_CONTEXT,
    )
    expect(result.rutor['7755']).toBe(3_001)
  })

  it('ignores confirmed 4.7 e and f when no sale is taxed any longer', () => {
    const sales = [sale('e1', 50_000)]
    const result = ink2ShareSales(booked(sales), confirmedFor(sales, { e1: 'naringsbetingad' }, { '7658': 50_000, '7757': 0 }), NO_CONTEXT)
    expect(result.rutor).toMatchObject({ '7658': 0, '7757': 0 })
    expect(result.shareSales.figures).toEqual([])
  })

  describe('4.7 e and f, confirmed for a vinst of 50 000 and a förlust of 60 000', () => {
    const CAPITAL = 'kapitalplacering' as const
    const gain = sale('e1', 50_000)
    const loss = sale('e2', -60_000)
    const otherGain = sale('e3', 30_000)
    const otherLoss = sale('e4', -10_000)
    const sameGain = sale('e5', 50_000)
    const answers = { e1: CAPITAL, e2: CAPITAL }
    /** The vinst taxed at 45 000 (genomsnittsmetoden), and as much of the förlust deducted. */
    const amounts = { '7658': 45_000, '7757': 45_000 }
    const confirmed = (answersNow: Ink2DeclarationInputs['shareSales']) => confirmedFor([gain, loss], answersNow, amounts)
    const NOT_CONFIRMED = expect.stringContaining('är inte bekräftade')

    it('stand while the taxed sales are the same, whatever is answered of a sale that is not taxed', () => {
      const result = ink2ShareSales(booked([gain, loss, otherGain]), confirmed({ ...answers, e3: 'naringsbetingad' }), NO_CONTEXT)
      expect(result.rutor).toMatchObject({ '7755': 80_000, '7656': 60_000, '7658': 45_000, '7757': 45_000 })
      expect(result.blockers).toEqual([])
    })

    it.each([
      ['another vinst is taxed', [gain, loss, otherGain], { ...answers, e3: CAPITAL }, [80_000, 60_000]],
      ['another förlust is taxed, beyond what the vinst allows', [gain, loss, otherLoss], { ...answers, e4: CAPITAL }, [50_000, 50_000]],
      ['another vinst is taxed instead', [gain, loss, otherGain], { ...answers, e1: 'naringsbetingad', e3: CAPITAL }, [30_000, 30_000]],
      ['another vinst of the same amount is taxed instead', [gain, loss, sameGain], { ...answers, e1: 'naringsbetingad', e5: CAPITAL }, [50_000, 50_000]],
      ['the taxed vinst is reversed', [loss], answers, [0, 0]],
      ['the taxed vinst is corrected to another amount', [sale('e1', 52_000), loss], answers, [52_000, 52_000]],
      ['the taxed förlust is answered as not deductible', [gain, loss], { ...answers, e2: 'naringsbetingad' }, [50_000, 0]],
    ] as const)('are asked again when %s', (_case, sales, answersNow, proposed) => {
      const result = ink2ShareSales(booked([...sales]), confirmed(answersNow), NO_CONTEXT)
      expect([result.rutor['7658'], result.rutor['7757']]).toEqual(proposed)
      expect(result.shareSales.figures.map((f) => f.confirmed)).toEqual([null, null])
      expect(result.blockers).toEqual([NOT_CONFIRMED])
    })

    it('are asked again when earlier years leave another förlust', () => {
      const result = ink2ShareSales(booked([gain, loss]), confirmed(answers), NO_CONTEXT, 10_000)
      expect(result.shareSales.figures.map((f) => f.confirmed)).toEqual([null, null])
      expect(result.blockers).toEqual([NOT_CONFIRMED])
    })

    it.each([
      ['4.7 e', { '7658': 45_000 }],
      ['4.7 f', { '7757': 45_000 }],
    ])('keep the file back while only %s is confirmed', (_ruta, amount) => {
      const result = ink2ShareSales(booked([gain, loss]), confirmedFor([gain, loss], answers, amount), NO_CONTEXT)
      expect(result.blockers).toEqual([NOT_CONFIRMED])
    })

    it('are asked again when they were saved without a basis', () => {
      const result = ink2ShareSales(booked([gain, loss]), inputs(answers, amounts), NO_CONTEXT)
      expect(result.shareSales.figures.map((f) => f.confirmed)).toEqual([null, null])
      expect(result.blockers).toEqual([NOT_CONFIRMED])
    })

    it.each([
      ['e and then f', ['7658', '7757']],
      ['f and then e', ['7757', '7658']],
    ] as const)('both stand when they are typed and confirmed in a row, %s, on the page as it was opened', (_order, codes) => {
      const sales = booked([gain, loss])
      const { figures } = ink2ShareSales(sales, inputs(answers), NO_CONTEXT).shareSales
      let saved = inputs(answers)
      for (const code of codes) {
        const patch = Ink2InputsBodySchema.parse(confirmFigurePatch(figures.find((f) => f.code === code)!, amounts[code]))
        saved = inputs(
          answers,
          applyInk2InputsPatch(saved.fieldValues, patch.field_values!),
          applyInk2InputsPatch(saved.confirmedAgainst, patch.confirmed_against!),
        )
      }
      const result = ink2ShareSales(sales, saved, NO_CONTEXT)
      expect(result.shareSales.figures.map((f) => f.confirmed)).toEqual([45_000, 45_000])
      expect(result.blockers).toEqual([])
    })
  })

  it('warns that a sale already in the manual 4.3c or 4.5c is counted twice', () => {
    const result = ink2ShareSales(booked([sale('e1', 50_000)]), inputs({ e1: 'naringsbetingad' }), { manualAdjustments: 50_000, dividends: 0 })
    expect(result.warnings.join(' ')).toContain('räknas den två gånger')
  })

  it('keeps the file back when the verifikat do not add up to the accounts', () => {
    const result = ink2ShareSales(booked([sale('e1', 50_000)], 125.5), inputs({ e1: 'naringsbetingad' }), NO_CONTEXT)
    expect(result.blockers.join(' ')).toContain('summerar inte till kontonas resultat för året (skillnad 125,50 kr)')
  })
})

function tbRow(account: string, debit: number, credit: number): TrialBalanceRow {
  return {
    account_number: account,
    account_name: `Konto ${account}`,
    account_class: 8,
    opening_debit: 0,
    opening_credit: 0,
    period_debit: debit,
    period_credit: credit,
    closing_debit: debit,
    closing_credit: credit,
  } as TrialBalanceRow
}

function entry(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    voucher_series: 'A',
    voucher_number: Number(id.replace(/\D/g, '')) || null,
    entry_date: '2026-03-14',
    description: `Verifikat ${id}`,
    status: 'posted',
    reverses_id: null,
    ...overrides,
  }
}

function line(account: string, debit: number, credit: number, journalEntry: ReturnType<typeof entry>) {
  return { account_number: account, debit_amount: debit, credit_amount: credit, journal_entries: journalEntry }
}

describe('loadBookedShareSales', () => {
  const rpc = vi.fn()
  const supabase = { rpc } as never

  beforeEach(() => {
    vi.clearAllMocks()
    rpc.mockResolvedValue({ data: ['closing-1'], error: null })
  })

  it('reads nothing when no share-sale account moved', async () => {
    const result = await loadBookedShareSales(supabase, 'company-1', { id: 'period-1' }, [tbRow('8310', 0, 500), tbRow('3001', 0, 9_000)])
    expect(result).toEqual({ sales: [], accounts: [], unexplained: 0 })
    expect(rpc).not.toHaveBeenCalled()
    expect(fetchEntryLines).not.toHaveBeenCalled()
  })

  it('makes one sale per verifikat, leaves out a storno pair, the resultatavslut and the opening balance, and ties to the trial balance', async () => {
    const sold = entry('e1')
    const second = entry('e2', { entry_date: '2026-02-01' })
    const wrong = entry('e3', { status: 'reversed' })
    const storno = entry('e4', { reverses_id: 'e3' })
    const closing = entry('closing-1')
    const opening = entry('ob-1')
    vi.mocked(fetchEntryLines).mockResolvedValue([
      line('8221', 0, 50_000, sold),
      line('8350', 2_000, 0, second),
      line('8350', 0, 500, second),
      line('8221', 0, 7_000, wrong),
      line('8221', 7_000, 0, storno),
      line('8221', 50_000, 0, closing),
      line('8350', 0, 1_500, closing),
      line('8221', 0, 1, opening),
    ] as never)
    // The year's movement in the 'exclude-final' trial balance: no resultatavslut, no opening balance.
    const result = await loadBookedShareSales(supabase, 'company-1', { id: 'period-1', opening_balance_entry_id: 'ob-1' }, [
      tbRow('8221', 7_000, 57_000),
      tbRow('8350', 2_000, 500),
    ])
    expect(rpc).toHaveBeenCalledWith('result_closing_entry_ids', { p_company_id: 'company-1', p_fiscal_period_id: 'period-1' })
    expect(result.accounts).toEqual(['8221', '8350'])
    expect(result.unexplained).toBe(0)
    expect(result.sales).toEqual([
      { entryId: 'e2', voucher: 'A2', date: '2026-02-01', description: 'Verifikat e2', accounts: ['8350'], result: -1_500 },
      { entryId: 'e1', voucher: 'A1', date: '2026-03-14', description: 'Verifikat e1', accounts: ['8221'], result: 50_000 },
    ])
  })

  it('reads the posted and reversed verifikat of the year, on the share-sale accounts that moved', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
    await loadBookedShareSales(supabase, 'company-1', { id: 'period-1' }, [tbRow('8221', 0, 100), tbRow('8020', 0, 0)])
    const options = vi.mocked(fetchEntryLines).mock.calls[0][0]
    const calls: unknown[][] = []
    const query = new Proxy({}, { get: (_t, method: string) => (...args: unknown[]) => (calls.push([method, ...args]), query) })
    options.filterEntries(query)
    options.filterLines?.(query)
    expect(calls).toEqual([
      ['eq', 'company_id', 'company-1'],
      ['eq', 'fiscal_period_id', 'period-1'],
      ['in', 'status', ['posted', 'reversed']],
      ['in', 'account_number', ['8221']],
    ])
  })

  it('says how much the verifikat read leave unexplained', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue([line('8221', 0, 40_000, entry('e1'))] as never)
    const result = await loadBookedShareSales(supabase, 'company-1', { id: 'period-1' }, [tbRow('8221', 0, 50_000)])
    expect(result.unexplained).toBe(10_000)
  })

  it('fails loudly when the resultatavslut cannot be read', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    await expect(loadBookedShareSales(supabase, 'company-1', { id: 'period-1' }, [tbRow('8221', 0, 100)])).rejects.toThrow(
      /result_closing_entry_ids failed/,
    )
  })
})

describe('shareSaleTaxEffect and shareSaleContextFrom', () => {
  it('moves the taxable result as INK2S adds the rows: 4.7 a and 4.8 a minus, 4.7 b, e and 4.8 c plus, 4.7 f minus', () => {
    expect(shareSaleTaxEffect({ '7755': 30_000, '7656': 200_000, '7658': 30_000, '7757': 30_000, '7758': 5_000, '7660': 1_000 })).toBe(166_000)
  })

  it('reads the manual 4.3c and 4.5c and the 4.5b dividends, not the deficit or a detected account', () => {
    const item = (source: 'manual' | 'detected', adjustmentType: string, amount: number, included = true) =>
      ({ sourceKey: `${source}:${adjustmentType}`, source, adjustmentType, description: '', accountNumber: null, amount, included }) as never
    expect(
      shareSaleContextFrom({
        items: [
          item('manual', 'non_taxable_income', 50_000),
          item('manual', 'non_deductible_expense', 1_000.5),
          item('manual', 'deficit_carryforward', 90_000),
          item('detected', 'non_deductible_expense', 7_000),
          item('manual', 'non_taxable_income', 3_000, false),
        ],
        dividends: 4_000,
      }),
    ).toEqual({ manualAdjustments: 51_000.5, dividends: 4_000 })
  })
})

describe('loadShareSalesForTax', () => {
  function supabaseWith(shareSales: Record<string, string>, confirmed: Record<string, unknown> = {}) {
    const chain = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      maybeSingle: vi.fn(async () => ({ data: { field_values: {}, share_sales: shareSales, ...confirmed }, error: null })),
    }
    return {
      rpc: vi.fn(async () => ({ data: [], error: null })),
      from: vi.fn(() => chain),
    }
  }

  beforeEach(() => vi.clearAllMocks())

  it('reads neither verifikat nor answers when no share-sale account moved', async () => {
    const supabase = supabaseWith({})
    const result = await loadShareSalesForTax(supabase as never, 'company-1', { id: 'period-1', period_start: '2026-01-01' }, [tbRow('3001', 0, 1_000)], NO_CONTEXT)
    expect(result).toEqual({ taxEffect: 0, shareSales: { sales: [], figures: [], lossNotDeducted: 0 }, unanswered: 0, warnings: [] })
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('gives the declaration\'s effect for the answered sales and counts the unanswered', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue([
      line('8221', 0, 50_000, entry('e1')),
      line('8221', 0, 8_000, entry('e2')),
    ] as never)
    const supabase = supabaseWith({ e1: 'naringsbetingad' })
    const result = await loadShareSalesForTax(supabase as never, 'company-1', { id: 'period-1', period_start: '2026-01-01' }, [tbRow('8221', 0, 58_000)], NO_CONTEXT)
    expect(result.taxEffect).toBe(-50_000)
    expect(result.unanswered).toBe(1)
    expect(result.shareSales.sales.map((sale) => [sale.entryId, sale.answer])).toEqual([
      ['e1', 'naringsbetingad'],
      ['e2', null],
    ])
  })

  it('taxes a sale answered after 4.7 e and f were confirmed for another', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue([
      line('8221', 0, 50_000, entry('e1')),
      line('8221', 0, 8_000, entry('e2')),
    ] as never)
    vi.mocked(resolvePreviousFiscalPeriod).mockResolvedValue(null as never)
    const firstOnly = taxedSalesBasis([sale('e1', 50_000)], 0)
    const supabase = supabaseWith(
      { e1: 'kapitalplacering', e2: 'kapitalplacering' },
      { field_values: { '7658': 50_000, '7757': 0 }, confirmed_against: { '7658': firstOnly, '7757': firstOnly } },
    )
    const result = await loadShareSalesForTax(supabase as never, 'company-1', { id: 'period-1', period_start: '2026-01-01' }, [tbRow('8221', 0, 58_000)], NO_CONTEXT)
    // 4.7 a takes the booked 58 000 out and 4.7 e puts the same 58 000 back.
    expect(result.taxEffect).toBe(0)
  })
})

describe('the bokslut and a 4.7 f above 4.7 e', () => {
  beforeEach(() => vi.clearAllMocks())

  async function taxed(e: number, f: number) {
    vi.mocked(fetchEntryLines).mockResolvedValue([line('8221', 0, 50_000, entry('e1')), line('8221', 60_000, 0, entry('e2'))] as never)
    vi.mocked(resolvePreviousFiscalPeriod).mockResolvedValue(null as never)
    const basis = taxedSalesBasis([sale('e1', 50_000), sale('e2', -60_000)], 0)
    const row = {
      field_values: { '7658': e, '7757': f },
      confirmed_against: { '7658': basis, '7757': basis },
      share_sales: { e1: 'kapitalplacering', e2: 'kapitalplacering' },
    }
    const chain = { select: vi.fn(() => chain), eq: vi.fn(() => chain), maybeSingle: vi.fn(async () => ({ data: row, error: null })) }
    const supabase = { rpc: vi.fn(async () => ({ data: [], error: null })), from: vi.fn(() => chain) }
    return loadShareSalesForTax(supabase as never, 'company-1', { id: 'period-1', period_start: '2026-01-01' }, [tbRow('8221', 60_000, 50_000)], NO_CONTEXT)
  }

  it('deducts the förlust against the vinst and no further (IL 48 kap. 26 §), and says what the declaration refuses', async () => {
    const { taxEffect, warnings } = await taxed(50_000, 60_000)
    // 4.7 a and b take the booked -10 000 out; the vinst of 50 000 is used up by the förlust.
    expect(taxEffect).toBe(10_000)
    expect(warnings[0]).toContain('Punkt 4.7 f (60000 kr) är större än punkt 4.7 e (50000 kr)')
    expect(warnings[0]).toContain('bolagsskatten räknar därför med 50000 kr vid punkt 4.7 f')
    expect(warnings[0]).toContain('med 60000 kr sparas 0 kr')
  })

  it('takes the figures as confirmed when 4.7 f is within 4.7 e', async () => {
    const { taxEffect, warnings } = await taxed(50_000, 30_000)
    expect(taxEffect).toBe(30_000)
    expect(warnings.join(' ')).not.toContain('är större än punkt 4.7 e')
  })
})

describe('the förlust earlier years did not deduct (IL 48 kap. 26 § andra stycket)', () => {
  beforeEach(() => vi.clearAllMocks())

  const capital = (entryId: string, result: number) => ({ sale: sale(entryId, result), answer: 'kapitalplacering' as const })
  /** A year with nothing brought into it, its 4.7 e and f confirmed when `fieldValues` are given. */
  function year(items: ReturnType<typeof capital>[], fieldValues: Record<string, number> = {}) {
    const sales = items.map((item) => item.sale)
    return {
      booked: booked(sales),
      inputs: confirmedFor(sales, Object.fromEntries(items.map((item) => [item.sale.entryId, item.answer])), fieldValues),
    }
  }

  it('follows SKV 294 "Exempel: Sparat avdrag" over two years', () => {
    // Year 1: förlust 200 000 and vinst 120 000 on kapitalplaceringsaktier; 80 000 is saved.
    const first = year([capital('e1', -200_000), capital('e2', 120_000)], { '7658': 120_000, '7757': 120_000 })
    expect(carryShareLossForward([first])).toBe(80_000)
    // Year 2: vinst 100 000; the saved 80 000 is deducted and 20 000 is taxed.
    const gain = sale('e3', 100_000)
    const second = ink2ShareSales(booked([gain]), confirmedFor([gain], { e3: 'kapitalplacering' }, { '7658': 100_000 }, 80_000), NO_CONTEXT, 80_000)
    expect(second.shareSales.figures[1].proposal).toBe(80_000)
    expect(second.rutor['7658'] - second.rutor['7757']).toBe(20_000)
    expect(second.shareSales.lossNotDeducted).toBe(0)
    expect(second.warnings.join(' ')).toContain('80000 kr förlust på delägarrätter som tidigare räkenskapsår i Accounted inte drog av')
  })

  it.each([
    // The vinst takes 50 000 of the booked förlust of 60 000: "Till den del en förlust inte kan dras av" is 10 000.
    ['all that the vinst takes', 50_000, 10_000],
    // There was room for 20 000 more, so nothing was left that could not be deducted.
    ['less than the vinst takes', 30_000, 0],
    // The företag's own förlust can be larger than the booked one; there is no förlust below 0.
    ['more than was booked', 65_000, 0],
  ])('is what the vinst could not take, when 4.7 f was confirmed at %s', (_what, f, saved) => {
    const before = year([capital('e1', 50_000), capital('e2', -60_000)], { '7658': 50_000, '7757': f })
    expect(carryShareLossForward([before])).toBe(saved)
  })

  it('follows SKV 294 "Exempel: Försäljning av kapitalplaceringsaktier", where a returned uppskov makes room at 4.7 f', () => {
    // Vinst 30 000, förlust 200 000 and an uppskov of 50 000 at 4.7 d: 80 000 is deducted, "Resten av förlusten, 120 000 kr, sparas".
    const before = year([capital('e1', 30_000), capital('e2', -200_000)], { '7658': 30_000, '7757': 80_000 })
    expect(carryShareLossForward([before])).toBe(120_000)
  })

  it.each([
    // The vinst of 50 000 is used up, so 30 000 of the 80 000 brought in goes on.
    ['what the vinst could not take', 80_000, 50_000, 30_000],
    ['nothing when the year had room for more', 40_000, 25_000, 0],
  ])('is, of a förlust brought in, %s', (_what, broughtIn, f, saved) => {
    const lossYear = year([capital('e1', -broughtIn)], { '7658': 0, '7757': 0 })
    const gain = sale('e2', 50_000)
    const next = { booked: booked([gain]), inputs: confirmedFor([gain], { e2: 'kapitalplacering' }, { '7658': 50_000, '7757': f }, broughtIn) }
    expect(carryShareLossForward([lossYear, next])).toBe(saved)
  })

  it('passes the förlust on through a year without a taxed sale', () => {
    const lossYear = year([capital('e1', -50_000)], { '7658': 0, '7757': 0 })
    const quietYear = { booked: booked([]), inputs: inputs({}) }
    expect(carryShareLossForward([lossYear, quietYear])).toBe(50_000)
  })

  it('carries what the books give from a year whose 4.7 e and f were confirmed for other sales', () => {
    const before = year([capital('e1', -60_000), capital('e2', 20_000)], { '7658': 20_000, '7757': 20_000 })
    expect(carryShareLossForward([before])).toBe(40_000)
    // The vinst is reversed afterwards, so nothing is deducted in that year.
    expect(carryShareLossForward([{ ...before, booked: booked([sale('e1', -60_000)]) }])).toBe(60_000)
  })

  it('asks for the brought-forward förlust only when a sale is taxed', () => {
    const sales = booked([sale('e1', 10_000), sale('e2', 5_000)])
    expect(hasTaxedShareSale(sales, { e1: 'naringsbetingad' })).toBe(false)
    expect(hasTaxedShareSale(sales, { e1: 'naringsbetingad', e2: 'kapitalplacering' })).toBe(true)
    expect(hasTaxedShareSale(sales, { e2: 'naringsbetingad_inom_ett_ar' })).toBe(true)
  })

  it('reads the earlier years Accounted holds, and fails when one cannot be read', async () => {
    const basis = taxedSalesBasis([sale('e1', -30_000)], 0)
    const chain = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      maybeSingle: vi.fn(async () => ({ data: { field_values: { '7658': 0, '7757': 0 }, confirmed_against: { '7658': basis, '7757': basis }, share_sales: { e1: 'kapitalplacering' } }, error: null })),
    }
    const supabase = { rpc: vi.fn(async () => ({ data: [], error: null })), from: vi.fn(() => chain) }
    const p2025 = { id: 'p2025', period_start: '2025-01-01', period_end: '2025-12-31', previous_period_id: null } as never
    vi.mocked(resolvePreviousFiscalPeriod).mockResolvedValueOnce(p2025).mockResolvedValueOnce(null as never)
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [tbRow('8221', 30_000, 0)] } as never)
    vi.mocked(fetchEntryLines).mockResolvedValue([line('8221', 30_000, 0, entry('e1'))] as never)

    expect(await loadShareLossBroughtForward(supabase as never, 'company-1', { period_start: '2026-01-01' })).toBe(30_000)
    expect(vi.mocked(resolvePreviousFiscalPeriod).mock.calls[0][2]).toEqual({ period_start: '2026-01-01', previous_period_id: null })
    expect(vi.mocked(resolvePreviousFiscalPeriod).mock.calls[1][2]).toEqual({ period_start: '2025-01-01', previous_period_id: null })

    vi.mocked(resolvePreviousFiscalPeriod).mockResolvedValueOnce(p2025).mockRejectedValueOnce(new Error('boom'))
    await expect(loadShareLossBroughtForward(supabase as never, 'company-1', { period_start: '2026-01-01' })).rejects.toThrow('boom')
  })
})

