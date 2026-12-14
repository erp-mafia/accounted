import { describe, it, expect } from 'vitest'
import {
  debitedPreliminaryTaxBetween,
  namesPreliminaryTax,
  skattekontoDecidedCharges,
  type SkattekontoRowForDeadlines,
} from '../skattekonto-decided-charges'

const TODAY = '2026-12-13'

function upcoming(
  forfallodatum: string,
  ranteberakningsdatum: string | null,
  transaktionstext: string,
  belopp: number,
): SkattekontoRowForDeadlines {
  return {
    status: 'upcoming',
    transaktionsdatum: forfallodatum,
    forfallodatum,
    ranteberakningsdatum,
    transaktionstext,
    belopp_skatteverket: belopp,
  }
}

function booked(transaktionsdatum: string, ranteberakningsdatum: string | null, transaktionstext: string, belopp: number): SkattekontoRowForDeadlines {
  return { status: 'booked', transaktionsdatum, forfallodatum: null, ranteberakningsdatum, transaktionstext, belopp_skatteverket: belopp }
}

describe('skattekontoDecidedCharges: kvarskatt', () => {
  it('nets the slutskatteberäkning registered with the slutlig skatt, as SKV 408 lists it', () => {
    // SKV 408 utgåva 13, p. 11: three kommande rows, one förfallodag, one "Ränta fr.o.m." day.
    const charges = skattekontoDecidedCharges([
      upcoming('2027-03-12', '2027-02-13', 'Slutlig skatt', -185656),
      upcoming('2027-03-12', '2027-02-13', 'Tillgodoförd debiterad preliminärskatt', 115524),
      upcoming('2027-03-12', '2027-02-13', 'Avdragen skatt enligt kontrolluppgifter', 15002),
    ], TODAY)
    expect(charges.kvarskatt).toEqual([{ dueDate: '2027-03-12', amount: 55130 }])
    expect(charges.fSkatt).toEqual([])
  })

  it('leaves out a moms or AGI charge due the same day: it has its own ränteberäkningsdag', () => {
    const charges = skattekontoDecidedCharges([
      upcoming('2027-03-12', '2027-02-13', 'Slutlig skatt', -40000),
      upcoming('2027-03-12', '2027-02-13', 'Tillgodoförd debiterad preliminärskatt', 30000),
      upcoming('2027-03-12', '2027-03-13', 'Arbetsgivaravgift februari 2027', -12000),
      upcoming('2027-03-12', '2027-03-13', 'Moms januari 2027', 5000),
    ], TODAY)
    expect(charges.kvarskatt).toEqual([{ dueDate: '2027-03-12', amount: 10000 }])
  })

  it('keeps the förfallodag without an amount when the slutlig skatt row has no ränteberäkningsdag', () => {
    const charges = skattekontoDecidedCharges([
      upcoming('2027-03-12', null, 'Slutlig skatt', -40000),
      upcoming('2027-03-12', '2027-02-13', 'Tillgodoförd debiterad preliminärskatt', 30000),
    ], TODAY)
    expect(charges.kvarskatt).toEqual([{ dueDate: '2027-03-12', amount: null }])
  })

  it('reads an omräkning of the slutlig skatt as a kvarskatt on its own förfallodag', () => {
    const charges = skattekontoDecidedCharges([
      upcoming('2027-01-26', '2026-12-27', 'Omräkning slutlig skatt', -2500),
    ], TODAY)
    expect(charges.kvarskatt).toEqual([{ dueDate: '2027-01-26', amount: 2500 }])
  })

  it('ignores rows due before today', () => {
    const charges = skattekontoDecidedCharges([
      upcoming('2026-11-12', '2026-02-13', 'Slutlig skatt', -40000),
      booked('2026-11-12', '2026-02-13', 'Slutlig skatt', -40000),
    ], TODAY)
    expect(charges.kvarskatt).toEqual([])
  })

  // Friday 12 March 2027: a förfallodag of SFL 62 kap. 9 §.
  const FORFALLODAG = '2027-03-12'

  it('keeps a kvarskatt booked today on its förfallodag, so the day keeps its row', () => {
    const charges = skattekontoDecidedCharges([
      booked(FORFALLODAG, '2027-02-13', 'Slutlig skatt', -40000),
      booked(FORFALLODAG, '2027-02-13', 'Tillgodoförd debiterad preliminärskatt', 30000),
    ], FORFALLODAG)
    expect(charges.kvarskatt).toEqual([{ dueDate: FORFALLODAG, amount: 10000 }])
  })

  it('reads a förfallodag moved off a weekend: 12 December 2026 is a Saturday, so Monday the 14th', () => {
    const charges = skattekontoDecidedCharges([
      booked('2026-12-14', '2026-02-13', 'Slutlig skatt', -4000),
    ], '2026-12-14')
    expect(charges.kvarskatt).toEqual([{ dueDate: '2026-12-14', amount: 4000 }])
  })

  it('makes no kvarskatt of a slutskatteberäkning booked today that ends in a credit (SFL 61 kap. 5 § 2)', () => {
    const charges = skattekontoDecidedCharges([
      booked(FORFALLODAG, '2027-02-13', 'Slutlig skatt', -20000),
      booked(FORFALLODAG, '2027-02-13', 'Tillgodoförd debiterad preliminärskatt', 30000),
    ], FORFALLODAG)
    expect(charges.kvarskatt).toEqual([])
  })

  it('makes no kvarskatt of one booked at once on another day: a surplus covered it (SFL 61 kap. 6 §)', () => {
    // Wednesday 10 March 2027 is no förfallodag of 62 kap. 9 §.
    const charges = skattekontoDecidedCharges([
      booked('2027-03-10', '2027-02-13', 'Slutlig skatt', -40000),
      booked('2027-03-10', '2027-02-13', 'Tillgodoförd debiterad preliminärskatt', 30000),
    ], '2027-03-10')
    expect(charges.kvarskatt).toEqual([])
  })

  it('reads amounts stored as numeric strings', () => {
    const charges = skattekontoDecidedCharges([
      { ...upcoming('2027-03-12', '2027-02-13', 'Slutlig skatt', 0), belopp_skatteverket: '-1590.00' },
    ], TODAY)
    expect(charges.kvarskatt).toEqual([{ dueDate: '2027-03-12', amount: 1590 }])
  })
})

describe('skattekontoDecidedCharges: debiterad preliminärskatt', () => {
  it('reads each kommande preliminärskatt debit as that förfallodag\'s F-skatt charge', () => {
    const charges = skattekontoDecidedCharges([
      upcoming('2027-01-18', '2027-01-19', 'Debiterad preliminärskatt', -9627),
      upcoming('2027-02-12', '2027-02-13', 'Debiterad preliminärskatt', -9627),
    ], TODAY)
    expect(charges.fSkatt).toEqual([
      { dueDate: '2027-01-18', amount: 9627 },
      { dueDate: '2027-02-12', amount: 9627 },
    ])
    expect(charges.kvarskatt).toEqual([])
  })

  it('never counts the preliminärskatt credited in a slutskatteberäkning, nor a row of its group', () => {
    const charges = skattekontoDecidedCharges([
      upcoming('2027-03-12', '2027-02-13', 'Slutlig skatt', -40000),
      upcoming('2027-03-12', '2027-02-13', 'Tillgodoförd debiterad preliminärskatt', 30000),
      upcoming('2027-03-12', '2027-02-13', 'Återförd debiterad preliminärskatt', -1000),
      upcoming('2027-03-12', '2027-03-13', 'Debiterad preliminärskatt', -9627),
    ], TODAY)
    expect(charges.fSkatt).toEqual([{ dueDate: '2027-03-12', amount: 9627 }])
    expect(charges.kvarskatt).toEqual([{ dueDate: '2027-03-12', amount: 11000 }])
  })

  it('sums two preliminärskatt debits on one förfallodag', () => {
    const charges = skattekontoDecidedCharges([
      upcoming('2027-02-12', '2027-02-13', 'Debiterad preliminärskatt', -9627),
      upcoming('2027-02-12', '2027-02-13', 'Debiterad preliminärskatt beslut 2027-01-20', -1200),
    ], TODAY)
    expect(charges.fSkatt).toEqual([{ dueDate: '2027-02-12', amount: 10827 }])
  })

  it('names preliminärskatt in any case', () => {
    expect(namesPreliminaryTax('Debiterad preliminärskatt')).toBe(true)
    expect(namesPreliminaryTax('DEBITERAD PRELIMINÄRSKATT')).toBe(true)
    expect(namesPreliminaryTax('Arbetsgivaravgift mars 2027')).toBe(false)
  })
})

describe('debitedPreliminaryTaxBetween', () => {
  it('sums the preliminärskatt debited in the window, booked or kommande, less a lowered debitering', () => {
    const rows = [
      booked('2026-02-12', '2026-02-13', 'Debiterad preliminärskatt', -9000),
      booked('2026-06-12', '2026-06-13', 'Debiterad preliminärskatt', 4000),
      upcoming('2027-01-18', '2027-01-19', 'Debiterad preliminärskatt', -5000),
      // Outside the window: the last payment of the year before.
      booked('2026-01-19', '2026-01-20', 'Debiterad preliminärskatt', -9000),
      booked('2026-03-12', '2026-03-13', 'Arbetsgivaravgift februari 2026', -12000),
    ]
    expect(debitedPreliminaryTaxBetween(rows, '2026-02-01', '2027-01-31')).toBe(10000)
  })

  it('never counts the preliminärskatt a slutskatteberäkning credits back', () => {
    const rows = [
      booked('2026-02-12', '2026-02-13', 'Debiterad preliminärskatt', -9000),
      booked('2026-11-12', '2025-02-13', 'Slutlig skatt', -50000),
      booked('2026-11-12', '2025-02-13', 'Tillgodoförd debiterad preliminärskatt', 40000),
    ]
    expect(debitedPreliminaryTaxBetween(rows, '2026-02-01', '2027-01-31')).toBe(9000)
  })

  it('answers null when the skattekonto shows no preliminärskatt in the window', () => {
    expect(debitedPreliminaryTaxBetween([booked('2026-03-12', '2026-03-13', 'Moms februari 2026', -100)], '2026-02-01', '2027-01-31')).toBeNull()
  })
})
