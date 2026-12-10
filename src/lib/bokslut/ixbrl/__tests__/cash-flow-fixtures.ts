/**
 * Chapter 7 kassaflödesanalys statements for tests: the lines are given,
 * the subtotals, totals and likvida medel at the end follow from them as the
 * statement builder computes them (lib/reports/kassaflodesanalys-statement.ts).
 * Amounts invented.
 */
import {
  KASSAFLODESANALYS_LAYOUT,
  type KassaflodesanalysLineKey,
  type KassaflodesanalysStatement,
  type KassaflodesanalysYear,
} from '@/lib/reports/kassaflodesanalys-layout'
import { likvidaMedelDefinition } from '@/lib/reports/kassaflodesanalys-statement'

type Lines = Partial<Record<KassaflodesanalysLineKey, number>>

const composition = (bank: number, koncernkonto = 0) => ({
  kassamedel: 0,
  bank,
  kortfristiga_placeringar: 0,
  koncernkonto,
  total: bank + koncernkonto,
})

export function cashFlowYear(input: {
  start: string
  end: string
  lines: Lines
  /** Likvida medel at the start (bank, 1930). */
  ib: number
  kursdifferens?: number
  /** The koncernkonto (1960) part of likvida medel at the start and the end. */
  koncernkonto?: { ib: number; ub: number }
  accounts?: string[]
  unclassifiedAccounts?: string[]
  /** Likvida medel at the end, when it should differ from what the lines give. */
  ub?: number
}): KassaflodesanalysYear {
  const amounts = Object.fromEntries(
    KASSAFLODESANALYS_LAYOUT.map((row) => [row.key, input.lines[row.key] ?? 0]),
  ) as Record<KassaflodesanalysLineKey, number>
  amounts.koncernbidrag = 0
  const sectionTotals: number[] = []
  let running = 0
  for (const row of KASSAFLODESANALYS_LAYOUT) {
    if (row.section === 'likvida_medel') continue
    if (row.kind === 'line') running += amounts[row.key]
    else {
      amounts[row.key] = running
      if (row.kind === 'total') {
        sectionTotals.push(running)
        running = 0
      }
    }
  }
  const kursdifferens = input.kursdifferens ?? 0
  amounts.arets_kassaflode = sectionTotals.reduce((sum, amount) => sum + amount, 0)
  amounts.likvida_medel_ib = input.ib
  amounts.kursdifferens_likvida_medel = kursdifferens
  const calculated = input.ib + amounts.arets_kassaflode + kursdifferens
  amounts.likvida_medel_ub = input.ub ?? calculated
  const koncernkonto = input.koncernkonto ?? { ib: 0, ub: 0 }
  return {
    period_start: input.start,
    period_end: input.end,
    amounts,
    justeringar: {
      avskrivningar_nedskrivningar: amounts.justeringar_ej_kassaflode,
      realisationsresultat: 0,
      orealiserade_kursdifferenser: 0,
      ovriga: 0,
    },
    likvida_medel: {
      definition: likvidaMedelDefinition(input.start),
      ib: composition(input.ib - koncernkonto.ib, koncernkonto.ib),
      ub: composition(amounts.likvida_medel_ub - koncernkonto.ub, koncernkonto.ub),
      accounts: input.accounts ?? ['1930'],
    },
    total_tax_payments: amounts.betald_inkomstskatt,
    unclassified_accounts: input.unclassifiedAccounts ?? [],
    reconciliation: {
      delta_actual: amounts.likvida_medel_ub - input.ib,
      delta_calculated: amounts.arets_kassaflode + kursdifferens,
      mismatch_amount: amounts.likvida_medel_ub - calculated,
      is_reconciled: amounts.likvida_medel_ub === calculated,
    },
  }
}

/**
 * A full statement over 2025 with 2024 to compare: every category, loans
 * taken up and amortised gross (K3 7.11), a koncernbidrag received and one
 * paid as financing, a dividend paid. Likvida medel 1930: 150 000 at the
 * start of 2024, 185 000 at the end of it, 270 000 at the end of 2025.
 */
export function makeFullCashFlowStatement(): KassaflodesanalysStatement {
  return {
    method: 'indirect',
    current: cashFlowYear({
      start: '2025-01-01',
      end: '2025-12-31',
      ib: 185_000,
      lines: {
        rorelseresultat: 154_340,
        justeringar_ej_kassaflode: 20_000,
        erhallen_ranta: 1_000,
        erlagd_ranta: -4_000,
        betald_inkomstskatt: -1_340,
        forandring_varulager: -5_000,
        forandring_rorelsefordringar: -50_000,
        forandring_rorelseskulder: 15_000,
        investering_materiella: -80_000,
        forsaljning_materiella: 10_000,
        upptagna_lan: 100_000,
        amortering_lan: -25_000,
        erhallna_koncernbidrag: 40_000,
        lamnade_koncernbidrag: -15_000,
        utbetald_utdelning: -75_000,
      },
    }),
    previous: cashFlowYear({
      start: '2024-01-01',
      end: '2024-12-31',
      ib: 150_000,
      lines: {
        rorelseresultat: 60_000,
        justeringar_ej_kassaflode: 15_000,
        erlagd_ranta: -2_000,
        betald_inkomstskatt: -8_000,
        forandring_rorelsefordringar: -10_000,
        forandring_rorelseskulder: 5_000,
        investering_materiella: -30_000,
        amortering_lan: -20_000,
        erhallna_koncernbidrag: 25_000,
      },
    }),
    previous_status: 'included',
  }
}
