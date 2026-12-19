/**
 * reconcileStatements: the comparison a customer used to do for us.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: vi.fn(),
}))
vi.mock('@/lib/bokslut/tax-provision/tax-adjustment-service', () => ({
  // INK2S 4.9 (lib/bokslut/assets/building-tax-service): no buildings here.
  loadBuildingTaxAdjustment: vi.fn(async () => ({ net: 0, lines: [], warnings: [] })),
  // INK2S 4.17 and 4.18: no buildings or markanläggningar either.
  loadAccumulatedTaxDeductions: vi.fn(async () => ({
    buildings: { amount: 0, assets: [], withoutPlan: [] },
    landImprovements: { amount: 0, assets: [], withoutPlan: [] },
  })),
  loadTaxAdjustmentSnapshot: vi.fn(),
}))

import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { loadTaxAdjustmentSnapshot } from '@/lib/bokslut/tax-provision/tax-adjustment-service'
import { reconcileStatements } from '../statement-reconciliation'
import { CLOSED_ROWS, EXPECTED, rowsForMode, tbRow, verifikat } from './closed-year-fixture'

const COMPANY_ID = 'company-1'
const PERIOD_ID = 'period-1'

/** The texts with ordinary spaces where an amount has no-break ones. */
const plain = (texts: string[]) => texts.map((text) => text.replace(/\u00a0/g, ' '))

/** `moved`: what the resultatavslut put on 2099, from 8999. */
function makeSupabase(isClosed = true, entityType = 'aktiebolag', moved: number = EXPECTED.netResult) {
  const period = {
    id: PERIOD_ID,
    name: 'Räkenskapsår 2025',
    period_start: '2025-01-01',
    period_end: '2025-12-31',
    is_closed: isClosed,
    closing_entry_id: isClosed ? 'closing-1' : null,
    previous_period_id: null,
  }
  function chain(result: unknown): Record<string, unknown> {
    const c: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'gte', 'lte', 'lt', 'neq', 'or', 'order', 'limit', 'contains', 'not']) {
      c[m] = () => c
    }
    c.single = async () => result
    c.maybeSingle = async () => result
    c.range = async () => result
    return c
  }
  return {
    from: (table: string) => {
      if (table === 'fiscal_periods') return chain({ data: period, error: null })
      if (table === 'company_settings') {
        return chain({
          data: {
            company_name: 'Testbolaget',
            org_number: '5560000000',
            entity_type: entityType,
            address_line1: 'Testgatan 1',
            postal_code: '11122',
            city: 'Stockholm',
            email: 'test@example.com',
          },
          error: null,
        })
      }
      if (table === 'companies') return chain({ data: { entity_type: entityType }, error: null })
      if (table === 'journal_entries') {
        return chain({ data: isClosed ? { status: 'posted' } : null, error: null })
      }
      return chain({ data: [], error: null })
    },
    rpc: async () => ({ data: [verifikat({ '8999': moved, '2099': -moved })], error: null }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(loadTaxAdjustmentSnapshot).mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { nonDeductibleExpenses: 0, nonTaxableIncome: 0 } as any,
  )
  vi.mocked(generateTrialBalance).mockImplementation(async (_s, _c, _p, opts) => ({
    rows: rowsForMode(opts.closingEntry),
    totalDebit: 0,
    totalCredit: 0,
    isBalanced: true,
  }))
})

describe('reconcileStatements', () => {
  it('reports the ledger, statutory and operational figures side by side', async () => {
    const result = await reconcileStatements(makeSupabase(), COMPANY_ID, PERIOD_ID)

    const byFamily = Object.fromEntries(result.figures.map((f) => [f.family, f]))
    expect(byFamily.ledger.aretsResultat).toBe(EXPECTED.netResult)
    expect(byFamily.statutory.aretsResultat).toBe(EXPECTED.netResult)
    expect(byFamily.statutory.surface).toBe('INK2R (3.26/3.27)')
    // Operational reports before dispositions and tax, and says so.
    expect(byFamily.operational.aretsResultat).toBe(EXPECTED.resultAfterFinancial)
    expect(byFamily.operational.note).toContain('före bokslutsdispositioner')
  })

  it('reconciles when the declaration matches the books', async () => {
    const result = await reconcileStatements(makeSupabase(), COMPANY_ID, PERIOD_ID)

    expect(result.disagreements).toEqual([])
    expect(result.isReconciled).toBe(true)
    // The same figure twice needs no word about öre.
    expect(result.figures.find((f) => f.family === 'statutory')?.note).toBeUndefined()
  })

  it('flags the declaration disagreeing with the booked result', async () => {
    // The reported shape: the form reads 0 while 2099 carries the real result.
    vi.mocked(generateTrialBalance).mockImplementation(async (_s, _c, _p, opts) => ({
      rows: opts.closingEntry === 'include' ? CLOSED_ROWS : CLOSED_ROWS,
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))

    const result = await reconcileStatements(makeSupabase(), COMPANY_ID, PERIOD_ID)

    expect(result.isReconciled).toBe(false)
    expect(plain(result.disagreements)).toEqual([
      'INK2R (3.26/3.27) bygger på ett resultat på 0,00 kr, men bokföringen visar 442 000,00 kr på konto 2099. Deklarationen stämmer inte med det fastställda bokslutet.',
    ])
  })

  it("does not flag a 2099 that still holds last year's result, and says so, as the INK2 page does", async () => {
    // 300 000 kr from last year on 2099 and in the bank, beside this year's 442 000 kr.
    const withLastYear = (rows: ReturnType<typeof rowsForMode>) =>
      rows.map((row) => {
        if (row.account_number === '2099') return tbRow('2099', row.account_name, row.closing_debit - row.closing_credit - 300_000)
        return row.account_number === '1930' ? tbRow('1930', row.account_name, row.closing_debit + 300_000) : row
      })
    vi.mocked(generateTrialBalance).mockImplementation(async (_s, _c, _p, opts) => ({
      rows: withLastYear(rowsForMode(opts.closingEntry)),
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))

    const result = await reconcileStatements(makeSupabase(), COMPANY_ID, PERIOD_ID)

    expect(result.disagreements).toEqual([])
    expect(result.isReconciled).toBe(true)
    expect(result.figures.slice(0, 2)).toMatchObject([
      { surface: 'Bokfört resultat (konto 2099)', aretsResultat: 742_000 },
      { surface: 'INK2R (3.26/3.27)', aretsResultat: 442_000 },
    ])
    expect(plain([result.figures[0].note ?? ''])).toEqual([
      'Konto 2099 står på 742 000,00 kr, men årets resultat är 442 000,00 kr. Bokslutet har fört hela resultatet till eget kapital, så det hindrar inte deklarationen. Skillnaden kan vara förra årets resultat som står kvar på kontot, eller en omföring inom eget kapital.',
    ])
  })

  it.each([
    ['reconciles books that tie to the öre, whose form is 5 kr from 2099', 0, []],
    ['flags a 2099 that is 4,50 kr from the result, and the same as the form in whole kronor', 4.5, [
      expect.stringContaining('bygger på ett resultat på 316 995,50 kr, men bokföringen visar 317 000,00 kr på konto 2099'),
    ]],
  ])('%s', async (_case, difference, disagreements) => {
    // Every row of INK2R drops its own öre: 317 000 kr against 316 995,50 kr.
    const costs = { '4010': 100_000.9, '5010': 100_000.9, '7010': 100_000.9, '7832': 20_000.9, '8410': 3_000.9, '8910': 60_000 }
    const rows = (balances: Record<string, number>) =>
      Object.entries(balances).map(([account, balance]) => tbRow(account, `Konto ${account}`, balance))
    const preClosing = rows({ '1930': 416_995.5, '2081': -25_000, '2440': -75_000, '3001': -700_000, ...costs })
    const moved = 316_995.5 + difference
    const closed = rows({ '1930': 416_995.5 + difference, '2081': -25_000, '2099': -moved, '2440': -75_000 })
    vi.mocked(generateTrialBalance).mockImplementation(async (_s, _c, _p, opts) => ({
      rows: opts.closingEntry === 'include' ? closed : preClosing,
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))

    const result = await reconcileStatements(makeSupabase(true, 'aktiebolag', moved), COMPANY_ID, PERIOD_ID)

    const statutory = result.figures.find((f) => f.family === 'statutory')
    expect(statutory?.aretsResultat).toBe(317_000)
    expect(plain(result.disagreements)).toEqual(disagreements)
    // 317 000 kr beside 316 995 kr and "Stämmer": say why they differ.
    expect(statutory?.note).toBe(
      disagreements.length === 0
        ? 'Blanketten fylls i med hela kronor på varje rad, utan ören, så summan kan skilja några kronor från bokföringen.'
        : undefined,
    )
  })

  it('does not flag an open year, where 2099 is legitimately empty', async () => {
    const result = await reconcileStatements(makeSupabase(false), COMPANY_ID, PERIOD_ID)

    expect(result.isReconciled).toBe(true)
    const ledger = result.figures.find((f) => f.family === 'ledger')
    expect(ledger?.note).toContain('inte stängt')
  })
})

describe('reconcileStatements: a failing generator must not read as reconciled', () => {
  it('surfaces a declaration that could not be generated', async () => {
    // Regression: the old implementation called the generator and caught ANY
    // throw as "wrong entity type", mapping it to a null figure that the
    // comparison then skipped. A real generator bug therefore reported
    // isReconciled: true, the exact opposite of this function's purpose.
    vi.mocked(generateTrialBalance).mockImplementation(async (_s, _c, _p, opts) => {
      if (opts.closingEntry === 'exclude-final') {
        throw new Error(
          'Closed fiscal period is missing closing_entry_id; statutory pre-closing balances cannot be generated safely',
        )
      }
      return { rows: rowsForMode(opts.closingEntry), totalDebit: 0, totalCredit: 0, isBalanced: true }
    })

    const result = await reconcileStatements(makeSupabase(), COMPANY_ID, PERIOD_ID)

    expect(result.isReconciled).toBe(false)
    expect(result.disagreements.some((d) => d.includes('kunde inte genereras'))).toBe(true)
    const statutory = result.figures.find((f) => f.family === 'statutory')
    expect(statutory?.aretsResultat).toBeNull()
    expect(statutory?.note).toContain('closing_entry_id')
  })

  it('reports no statutory figure for a form whose return is not supported, without inventing a disagreement', async () => {
    const result = await reconcileStatements(makeSupabase(true, 'bostadsrattsforening'), COMPANY_ID, PERIOD_ID)

    const statutory = result.figures.find((f) => f.family === 'statutory')
    expect(statutory?.aretsResultat).toBeNull()
    expect(statutory?.note).toContain('stöds')
    expect(result.isReconciled).toBe(true)
  })
})

describe('reconcileStatements: ekonomisk förening', () => {
  it('reconciles against INK2R like an aktiebolag', async () => {
    const supabase = {
      from: (table: string) => {
        function chain(result: unknown): Record<string, unknown> {
          const c: Record<string, unknown> = {}
          for (const m of ['select', 'eq', 'in', 'gte', 'lte', 'lt', 'neq', 'or', 'order', 'limit', 'contains', 'not']) {
            c[m] = () => c
          }
          c.single = async () => result
          c.maybeSingle = async () => result
          c.range = async () => result
          return c
        }
        if (table === 'company_settings') {
          return chain({
            data: {
              company_name: 'Testkooperativet',
              org_number: '7696001234',
              entity_type: 'ekonomisk_forening',
              address_line1: 'Testgatan 1',
              postal_code: '11122',
              city: 'Stockholm',
              email: 'test@example.com',
            },
            error: null,
          })
        }
        if (table === 'companies') return chain({ data: { entity_type: 'ekonomisk_forening' }, error: null })
        return makeSupabase().from(table)
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any

    const result = await reconcileStatements(supabase, COMPANY_ID, PERIOD_ID)

    const statutory = result.figures.find((f) => f.family === 'statutory')
    expect(statutory?.surface).toBe('INK2R (3.26/3.27)')
    // The surface alone is also emitted when INK2 generation throws (with a
    // null amount and a disagreement), so require the declaration itself.
    expect(statutory?.aretsResultat).not.toBeNull()
    expect(result.isReconciled).toBe(true)
  })
})

describe('reconcileStatements: enskild firma, which closes into 2010 with the rest of its equity', () => {
  /** Books with `before` on 2010 and `result` moved there by the resultatavslut, on 8999 as the year-end books it. */
  function stubBooks(balances: Record<string, number>, result: number, before = -50_000) {
    const rows = (own: Record<string, number>) =>
      Object.entries({ ...balances, ...own }).map(([account, balance]) => tbRow(account, `Konto ${account}`, balance))
    const preClosing = rows({ '2010': before })
    const closed = rows({ '2010': before - result, '8999': result })
    vi.mocked(generateTrialBalance).mockImplementation(async (_s, _c, _p, opts) => ({
      rows: opts.closingEntry === 'include' ? closed : preClosing,
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))
  }

  it('reads what the bokslut moved to 2010, not the equity that was there', async () => {
    stubBooks({ '1930': 150_000, '3001': -300_000, '5010': 200_000 }, 100_000)

    const result = await reconcileStatements(makeSupabase(true, 'enskild_firma'), COMPANY_ID, PERIOD_ID)

    expect(result.figures.slice(0, 2)).toMatchObject([
      { surface: 'Bokfört resultat (konto 2010)', aretsResultat: 100_000 },
      { surface: 'NE-bilaga (R11)', aretsResultat: 100_000 },
    ])
    expect(result.disagreements).toEqual([])
    expect(result.isReconciled).toBe(true)
  })

  it('reads a loss with its sign', async () => {
    stubBooks({ '1930': -50_000, '3001': -100_000, '5010': 200_000 }, -100_000)

    const result = await reconcileStatements(makeSupabase(true, 'enskild_firma'), COMPANY_ID, PERIOD_ID)

    expect(result.figures.slice(0, 2).map((f) => f.aretsResultat)).toEqual([-100_000, -100_000])
    expect(result.disagreements).toEqual([])
  })

  it('does not flag the öre the rutor drop', async () => {
    // Five cost rutor each drop 90 öre: R11 is 100 002 kr, the books 99 997,50 kr.
    const costs = { '4010': 50_000.9, '5010': 50_000.9, '7010': 50_000.9, '7832': 40_000.9, '8410': 10_000.9 }
    stubBooks({ '1930': 149_997.5, '3001': -300_002, ...costs }, 99_997.5)

    const result = await reconcileStatements(makeSupabase(true, 'enskild_firma'), COMPANY_ID, PERIOD_ID)

    expect(result.figures.slice(0, 2).map((f) => f.aretsResultat)).toEqual([99_997, 100_002])
    expect(result.disagreements).toEqual([])
    expect(result.figures[1].note).toBe(
      'NE-bilagan redovisar resultatet före skatt; det beskattas hos ägaren. ' +
        'Blanketten fylls i med hela kronor på varje rad, utan ören, så summan kan skilja några kronor från bokföringen.',
    )
  })

  it('flags an account the NE-bilaga has no ruta for', async () => {
    stubBooks({ '1930': 150_000, '3001': -300_000, '5010': 190_000, '8470': 10_000 }, 100_000)

    // Fritt eget kapital is INK2R's row: what it got does not speak for the NE-bilaga.
    const result = await reconcileStatements(makeSupabase(true, 'enskild_firma', 110_000), COMPANY_ID, PERIOD_ID)

    expect(plain(result.disagreements)).toEqual([
      'NE-bilaga (R11) bygger på ett resultat på 110 000,00 kr, men bokslutet förde 100 000,00 kr till konto 2010. Deklarationen stämmer inte med bokslutet.',
    ])
  })

  it('does not flag an open year, whose result is still on the result accounts', async () => {
    stubBooks({ '1930': 150_000, '3001': -300_000, '5010': 200_000 }, 0)

    const result = await reconcileStatements(makeSupabase(false, 'enskild_firma'), COMPANY_ID, PERIOD_ID)

    expect(result.figures[0]).toMatchObject({ aretsResultat: 0, note: expect.stringContaining('inte stängt') })
    expect(result.isReconciled).toBe(true)
  })
})

describe('reconcileStatements: ideell förening', () => {
  it('reads 2069, and does not say that no return is supported', async () => {
    const preClosing = [tbRow('1930', 'Bank', 50_000), tbRow('2067', 'Balanserat', -32_000), tbRow('3010', 'Avgifter', -100_000), tbRow('5010', 'Hyra', 82_000)]
    const closed = [...preClosing, tbRow('2069', 'Årets resultat', -18_000), tbRow('8999', 'Årets resultat', 18_000)]
    vi.mocked(generateTrialBalance).mockImplementation(async (_s, _c, _p, opts) => ({
      rows: opts.closingEntry === 'include' ? closed : preClosing,
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))

    const result = await reconcileStatements(makeSupabase(true, 'ideell_forening'), COMPANY_ID, PERIOD_ID)

    expect(result.figures[0]).toMatchObject({
      surface: 'Bokfört resultat (konto 2069)',
      aretsResultat: 18_000,
      // "Stämmer" says nothing about a return that is not compared here.
      note: 'INK3 ingår inte i jämförelsen. Den stäms av mot bokföringen på sidan INK3.',
    })
    expect(result.figures.some((f) => f.family === 'statutory')).toBe(false)
    expect(result.isReconciled).toBe(true)
  })
})

describe('reconcileStatements: entity-type resolution must not fail silently', () => {
  it('throws when the companies lookup genuinely fails', async () => {
    // Regression: the lookup ignored both queries' error, so a DB
    // failure returned null, landed in the unsupported-form branch and
    // reported isReconciled: true. That is the same silent-false-reconciled
    // bug the surrounding refactor exists to close, one level down.
    const chain = (result: unknown): Record<string, unknown> => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'gte', 'lte', 'lt', 'neq', 'or', 'order', 'limit', 'contains', 'not']) {
        c[m] = () => c
      }
      c.single = async () => result
      c.maybeSingle = async () => result
      c.range = async () => result
      return c
    }
    const supabase = {
      from: (table: string) => {
        if (table === 'company_settings') return chain({ data: null, error: { message: 'no rows' } })
        if (table === 'companies') return chain({ data: null, error: { message: 'permission denied' } })
        return makeSupabase().from(table)
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any

    await expect(reconcileStatements(supabase, COMPANY_ID, PERIOD_ID)).rejects.toThrow(
      /Failed to load company entity type: permission denied/,
    )
  })

  it('still tolerates a missing company_settings row', async () => {
    // .single() errors on zero rows and many companies have no settings row,
    // so that specific failure must fall through to companies, not throw.
    const chain = (result: unknown): Record<string, unknown> => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'gte', 'lte', 'lt', 'neq', 'or', 'order', 'limit', 'contains', 'not']) {
        c[m] = () => c
      }
      c.single = async () => result
      c.maybeSingle = async () => result
      c.range = async () => result
      return c
    }
    const base = makeSupabase()
    const supabase = {
      from: (table: string) => {
        if (table === 'company_settings') return chain({ data: null, error: { message: 'no rows' } })
        return base.from(table)
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any

    const result = await reconcileStatements(supabase, COMPANY_ID, PERIOD_ID)
    const statutory = result.figures.find((f) => f.family === 'statutory')
    expect(statutory?.surface).toBe('INK2R (3.26/3.27)')
  })
})
