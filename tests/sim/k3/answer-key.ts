/**
 * What the K3 case's årsredovisningar must say, worked out from its events
 * (./generate.ts) and the rules alone, as ../answer-key.ts does for the
 * simulated company. No product code but the öre rounding: payroll and the
 * day-share depreciation of a plain asset come from that key.
 *
 * Every event posts balanced amounts, positive for debit, on the lines of the
 * K3 document rather than on accounts.
 *
 * Rules:
 *   komponenter    the building's carrying amount at the transition is divided
 *                  on its components (K3 35.18), each written off over what is
 *                  left of its own life (17.13)
 *   nedskrivning   down to the recoverable amount (27.2), divided on the
 *                  components in proportion to their carrying amounts (27.12 b);
 *                  what is left is written off over the lives that remain
 *   fond           what is capitalised of own development goes from balanserat
 *                  resultat to the fund, and what is written off of it comes
 *                  back (ÅRL 4 kap. 2 and 8 §§)
 *   uppskjuten     20.6 % of the building's carrying amount less its tax value
 *   skatt          (29.14, 29.25), the opening one against equity (35.11), the
 *                  rest through the result (29.22)
 *   bolagsskatt    20.6 % of the result with the building's depreciation and
 *                  write-down added back and the tax plan taken off instead
 *                  (IL 19 kap.), the base floored to a whole ten kronor and the
 *                  öre of the tax dropped (SFF 22 kap. 1 §)
 *   uppskrivning   the land's value up, the uppskrivningsfond by it less 20.6 % and
 *                  the uppskjuten skatt by the rest (ÅRL 4 kap. 6 §): nothing of it
 *                  in the result, and nothing in the kassaflödesanalys (K3 kap. 7:
 *                  no payment)
 *   kassaflöde     every payment on the row for what it paid (K3 kap. 7), added up
 *                  from the events and not from the balances; the rows of the
 *                  indirect method follow from the result and the balances
 *   jämförelsetal  the K2 year stands as it was closed (35.7 andra stycket)
 *   utdelning      the stämma's decision in the changes in eget kapital as
 *                  Bolagsverket's K3 example 1 (rev 2024-02-14) shows it: the
 *                  whole result balanseras i ny räkning and the dividend
 *                  leaves balanserat resultat. The K3 taxonomy's eget kapital
 *                  matrix also has a cell for a dividend out of årets
 *                  resultat; the example does not use it
 */
import { roundOre } from '@/lib/money'
import { depreciationFor, payrollFor, vatKey } from '../answer-key'
import type { SimPlan } from '../generate'
import { BUILDING, DEVELOPMENT, EMPLOYEES, EQUIPMENT, generateK3Company, K2_YEAR, K3_YEARS, LAND, LOAN, REVALUATION, SOLD_INSTRUMENT, developmentCost, type K3Event } from './generate'

const TAX_RATE = 0.206

const INCOME = ['netRevenue', 'ownWork', 'otherIncome', 'externalCosts', 'personnelCosts', 'depreciation', 'interest', 'tax'] as const
const BALANCE = [
  'development', 'buildingsAndLand', 'equipment', 'shares', 'receivables', 'cash',
  'shareCapital', 'revaluationFund', 'developmentFund', 'retained', 'result',
  'deferredTax', 'longTermLoan', 'payables', 'currentTax', 'shortTermLoan', 'otherLiabilities',
] as const
type IncomeLine = (typeof INCOME)[number]
type BalanceLine = (typeof BALANCE)[number]
type Line = IncomeLine | BalanceLine

/** What a payment outside the operating activities, or one the statement names, was for. All as amounts paid or received, positive. */
const PAYMENTS = [
  'interestPaid', 'taxPaid', 'developmentBought', 'equipmentBought', 'propertyBought', 'equipmentSold',
  'sharesBought', 'sharesSold', 'borrowed', 'amortised', 'sharesIssued', 'contributed', 'dividendPaid',
] as const
type Payment = (typeof PAYMENTS)[number]

/** One post of the anläggningsnot: what it held, what came in, what was written off and down. */
interface AssetNote {
  cost: number
  bought: number
  depreciated: number
  yearsDepreciation: number
  writtenDown: number
  yearsWriteDown: number
  /** What an asset sold in the year took with it. */
  sold: number
  soldDepreciation: number
  revalued: number
  yearsRevaluation: number
}

export interface K3YearKey {
  year: number
  /** As the resultaträkning counts them: income and costs both positive. */
  income: Record<IncomeLine, number>
  /** As the balansräkning counts them: assets, equity and liabilities all positive. */
  balance: Record<BalanceLine, number>
  operatingResult: number
  resultBeforeTax: number
  equity: number
  totalAssets: number
  employees: number
  notes: Record<'development' | 'buildingsAndLand' | 'equipment', AssetNote>
  /**
   * The year's changes in eget kapital; the transition's is the opening
   * balance's own. `previousResult` is the year before's result, which the
   * stämma disposes of: `dividend` of it is paid out, the rest carried forward.
   */
  changes: { transition: number; previousResult: number; dividend: number; toFund: number; fromFund: number }
  /** What the year's payments were for (PAYMENTS). */
  payments: Record<Payment, number>
  /** What the stämma is asked to pay out of the year's result. */
  proposedDividend: number
}

const sum = (amounts: number[]): number => amounts.reduce((total, amount) => roundOre(total + amount), 0)
const plain = (asset: { acquired: string; cost: number; usefulLifeMonths: number }, year: number) =>
  depreciationFor({ date: asset.acquired, cost: asset.cost, usefulLifeMonths: asset.usefulLifeMonths }, year)

const instrumentYear = Number(SOLD_INSTRUMENT.acquired.slice(0, 4))
const soldYear = Number(SOLD_INSTRUMENT.sold.slice(0, 4))
const instrumentDepreciation = (year: number) => plain(SOLD_INSTRUMENT, year)
const instrumentDepreciationThrough = (year: number) =>
  sum([K2_YEAR, ...K3_YEARS].filter((candidate) => candidate <= year).map(instrumentDepreciation))
const nothingSoldOrWrittenUp = { sold: 0, soldDepreciation: 0, revalued: 0, yearsRevaluation: 0 }

/** The building at the end of each year: its depreciation, write-down and carrying amount, per component from the transition. */
function buildingByYear(): Record<number, { depreciation: number; writeDown: number; carrying: number }> {
  const years: Record<number, { depreciation: number; writeDown: number; carrying: number }> = {}
  const first = plain(BUILDING, K2_YEAR)
  years[K2_YEAR] = { depreciation: first, writeDown: 0, carrying: BUILDING.cost - first }
  let components = BUILDING.components.map((component) => ({ carrying: component.carryingAmount as number, life: component.usefulLifeMonths as number }))
  for (const year of K3_YEARS) {
    const used = (year - K2_YEAR) * 12
    const charged = components.map((component) => Math.round((component.carrying * 12) / (component.life - used)))
    components = components.map((component, index) => ({ ...component, carrying: component.carrying - charged[index] }))
    const before = sum(components.map((component) => component.carrying))
    const writeDown = year === BUILDING.writeDown.year ? roundOre(before - BUILDING.writeDown.recoverableAmount) : 0
    components = components.map((component) => ({ ...component, carrying: roundOre(component.carrying - (writeDown * component.carrying) / before) }))
    years[year] = { depreciation: sum(charged), writeDown, carrying: sum(components.map((component) => component.carrying)) }
  }
  return years
}

export function computeK3AnswerKey(events: K3Event[] = generateK3Company()): Record<number, K3YearKey> {
  const building = buildingByYear()
  const taxDepreciation = (BUILDING.cost * BUILDING.taxDepreciationPercent) / 100
  /** The deferred tax on the building and the land at the end of a year, a liability. */
  const deferredTaxAt = (year: number): number => {
    const taxValue = BUILDING.cost - taxDepreciation * (year - K2_YEAR + 1)
    const writtenUp = year >= REVALUATION.year ? REVALUATION.amount : 0
    return roundOre((building[year].carrying - taxValue + writtenUp) * TAX_RATE)
  }
  const developmentDepreciation = (year: number) =>
    sum(DEVELOPMENT.map((project) => depreciationFor({ date: project.inUse, cost: developmentCost(project), usefulLifeMonths: project.usefulLifeMonths }, year)))
  const capitalised = (year: number) => sum(DEVELOPMENT.filter((project) => project.inUse.startsWith(`${year}-`)).map(developmentCost))

  const balance = new Map<Line, number>()
  const income = new Map<number, Map<Line, number>>()
  const vat = new Map<string, number>()
  const currentTax = new Map<number, number>()
  const sales = new Map<string, number>()
  const purchases = new Map<string, number>()
  const paid: Record<number, Record<Payment, number>> = {}
  const key: Record<number, K3YearKey> = {}
  const changesOf: Record<number, K3YearKey['changes']> = {}
  const changes = (year: number) => (changesOf[year] ??= { transition: 0, previousResult: 0, dividend: 0, toFund: 0, fromFund: 0 })
  const paymentsOf = (year: number) => (paid[year] ??= Object.fromEntries(PAYMENTS.map((payment) => [payment, 0])) as Record<Payment, number>)
  const pay = (date: string, payment: Payment, amount: number) => {
    const year = paymentsOf(Number(date.slice(0, 4)))
    year[payment] = roundOre(year[payment] + amount)
  }
  const held = (line: Line) => balance.get(line) ?? 0
  const ofYear = (year: number, line: Line) => income.get(year)?.get(line) ?? 0

  function post(date: string, amounts: Array<[Line, number]>): void {
    const off = sum(amounts.map(([, amount]) => amount))
    if (off !== 0) throw new Error(`the K3 answer key does not balance on ${date}: ${off}`)
    const year = Number(date.slice(0, 4))
    for (const [line, amount] of amounts) {
      const isIncome = (INCOME as readonly string[]).includes(line)
      const ledger = isIncome ? (income.get(year) ?? new Map<Line, number>()) : balance
      if (isIncome) income.set(year, ledger)
      ledger.set(line, roundOre((ledger.get(line) ?? 0) + amount))
    }
  }
  const owedVat = (date: string, amount: number) => {
    const quarter = vatKey(Number(date.slice(0, 4)), Math.ceil(Number(date.slice(5, 7)) / 3))
    vat.set(quarter, roundOre((vat.get(quarter) ?? 0) + amount))
  }
  /** The year's result so far, a profit positive. */
  const resultOf = (year: number) => roundOre(-sum(INCOME.map((line) => ofYear(year, line))))

  for (const [index, event] of events.entries()) {
    const { date } = event
    const year = Number(date.slice(0, 4))
    switch (event.type) {
      case 'share_capital':
        post(date, [['cash', event.amount], ['shareCapital', -event.amount]])
        pay(date, 'sharesIssued', event.amount)
        break
      case 'owner_contribution':
        post(date, [['cash', event.amount], ['retained', -event.amount]])
        pay(date, 'contributed', event.amount)
        break
      case 'loan':
        post(date, [['cash', event.amount], ['longTermLoan', -(event.amount - event.currentPart)], ['shortTermLoan', -event.currentPart]])
        pay(date, 'borrowed', event.amount)
        break
      case 'loan_payment':
        post(date, [['interest', event.interest], ['shortTermLoan', event.amortisation], ['cash', -(event.interest + event.amortisation)]])
        pay(date, 'interestPaid', event.interest)
        pay(date, 'amortised', event.amortisation)
        break
      case 'shares_bought':
        post(date, [['shares', event.amount], ['cash', -event.amount]])
        pay(date, 'sharesBought', event.amount)
        break
      case 'shares_sold':
        post(date, [['cash', event.amount], ['shares', -event.amount]])
        pay(date, 'sharesSold', event.amount)
        break
      case 'asset_sold': {
        // Its last year's depreciation first, then what is left of it against the price.
        const last = instrumentDepreciation(year)
        const left = roundOre(SOLD_INSTRUMENT.cost - instrumentDepreciationThrough(year))
        owedVat(date, event.net * 0.25)
        post(date, [['depreciation', last], ['equipment', -last]])
        post(date, [['cash', event.net * 1.25], ['otherLiabilities', -event.net * 0.25], ['equipment', -left], ['otherIncome', roundOre(left - event.net)]])
        pay(date, 'equipmentSold', event.net)
        break
      }
      case 'land_revaluation':
        post(date, [['buildingsAndLand', event.amount], ['revaluationFund', -roundOre(event.amount - event.deferredTax)], ['deferredTax', -event.deferredTax]])
        break
      case 'loan_current_part':
        post(date, [['longTermLoan', event.amount], ['shortTermLoan', -event.amount]])
        break
      case 'property':
        post(date, [['buildingsAndLand', event.building + event.land], ['cash', -(event.building + event.land)]])
        pay(date, 'propertyBought', event.building + event.land)
        break
      case 'sale': {
        const net = event.hours * event.rate
        sales.set(event.id, net * 1.25)
        owedVat(date, net * 0.25)
        post(date, [['receivables', net * 1.25], ['netRevenue', -net], ['otherLiabilities', -net * 0.25]])
        break
      }
      case 'sale_payment': {
        const gross = sales.get(event.saleId)!
        post(date, [['cash', gross], ['receivables', -gross]])
        break
      }
      case 'purchase': {
        const line = event.account === '1010' ? 'development' : event.account === '1220' ? 'equipment' : 'externalCosts'
        purchases.set(event.id, event.net * 1.25)
        // Every invoice for an asset is paid in the year it is dated, so the day it was paid decides nothing.
        if (line === 'development') pay(date, 'developmentBought', event.net)
        if (line === 'equipment') pay(date, 'equipmentBought', event.net)
        owedVat(date, -event.net * 0.25)
        post(date, [[line, event.net], ['otherLiabilities', event.net * 0.25], ['payables', -event.net * 1.25]])
        break
      }
      case 'purchase_payment': {
        const gross = purchases.get(event.purchaseId)!
        post(date, [['payables', gross], ['cash', -gross]])
        break
      }
      case 'own_work':
        post(date, [['development', event.amount], ['ownWork', -event.amount]])
        // The salaries behind it were paid: the statement moves them from the result to the investment.
        pay(date, 'developmentBought', event.amount)
        break
      case 'payroll': {
        const month = payrollFor({ employees: EMPLOYEES } as unknown as SimPlan, event.year, event.month)
        post(date, [
          ['personnelCosts', roundOre(month.totalGross + month.totalAvgifter)],
          ['cash', -month.totalNet],
          ['otherLiabilities', -roundOre(month.totalTax + month.totalAvgifter)],
        ])
        break
      }
      case 'payroll_taxes_paid': {
        const month = payrollFor({ employees: EMPLOYEES } as unknown as SimPlan, event.year, event.month)
        const owed = roundOre(month.totalTax + month.totalAvgifter)
        post(date, [['otherLiabilities', owed], ['cash', -owed]])
        break
      }
      case 'vat_paid': {
        const owed = vat.get(vatKey(event.year, event.quarter)) ?? 0
        post(date, [['otherLiabilities', owed], ['cash', -owed]])
        break
      }
      case 'k3_transition': {
        const opening = deferredTaxAt(K2_YEAR)
        changes(year).transition = -opening
        post(date, [['retained', opening], ['deferredTax', -opening]])
        break
      }
      case 'depreciation': {
        // The instrument is gone before the bokslut of the year it was sold in.
        const equipment = plain(EQUIPMENT, event.year) + (event.year < soldYear ? instrumentDepreciation(event.year) : 0)
        const development = developmentDepreciation(event.year)
        const own = building[event.year].depreciation
        post(date, [['depreciation', equipment + development + own], ['equipment', -equipment], ['development', -development], ['buildingsAndLand', -own]])
        break
      }
      case 'impairment': {
        const { writeDown } = building[event.year]
        post(date, [['depreciation', writeDown], ['buildingsAndLand', -writeDown]])
        break
      }
      case 'corporate_tax': {
        const book = building[event.year].depreciation + building[event.year].writeDown
        const base = roundOre(resultOf(event.year) + book - taxDepreciation)
        const tax = Math.trunc(roundOre((Math.floor(Math.max(0, base) / 10) * 10) * TAX_RATE))
        currentTax.set(event.year, tax)
        post(date, [['tax', tax], ['currentTax', -tax]])
        break
      }
      case 'corporate_tax_paid': {
        const tax = currentTax.get(event.year)!
        post(date, [['currentTax', tax], ['cash', -tax]])
        pay(date, 'taxPaid', tax)
        break
      }
      case 'deferred_tax': {
        const change = roundOre(deferredTaxAt(event.year) + held('deferredTax'))
        post(date, [['tax', change], ['deferredTax', -change]])
        break
      }
      case 'development_fund': {
        const toFund = capitalised(event.year)
        const fromFund = developmentDepreciation(event.year)
        Object.assign(changes(year), { toFund, fromFund })
        post(date, [['retained', roundOre(toFund - fromFund)], ['developmentFund', -roundOre(toFund - fromFund)]])
        break
      }
      case 'annual_meeting': {
        // The stämma pays the dividend out of the year's result and carries the rest forward.
        const result = -held('result')
        Object.assign(changes(year), { previousResult: result, dividend: event.dividend })
        post(date, [['result', result], ['retained', -roundOre(result - event.dividend)], ['otherLiabilities', -event.dividend]])
        break
      }
      case 'dividend_paid':
        post(date, [['otherLiabilities', event.amount], ['cash', -event.amount]])
        pay(date, 'dividendPaid', event.amount)
        break
      // No money moves on the document's lines: the rest is the year's order of work.
      case 'asset':
      case 'loan_security':
      case 'tax_plan':
      case 'salary_change':
      case 'vat_settlement':
      case 'open_fiscal_year':
      case 'elect_k3':
      case 'development_model':
      case 'year_end':
      case 'annual_report':
      case 'annual_report_signed':
      case 'auditor_statement':
        break
    }

    const next = events[index + 1]
    if (next?.date.slice(0, 4) === date.slice(0, 4)) continue
    if (year !== K2_YEAR && !(K3_YEARS as readonly number[]).includes(year)) continue
    key[year] = closeYear(year)
  }
  return key

  function closeYear(year: number): K3YearKey {
    const result = resultOf(year)
    balance.set('result', roundOre(held('result') - result))
    const cost = (line: Line) => ofYear(year, line)
    const operatingResult = roundOre(-sum((['netRevenue', 'ownWork', 'otherIncome', 'externalCosts', 'personnelCosts', 'depreciation'] as const).map(cost)))
    const years = [K2_YEAR, ...K3_YEARS].filter((candidate) => candidate <= year)
    const through = (yearly: (candidate: number) => number) => sum(years.map(yearly))
    const asset = (line: BalanceLine) => held(line)
    const claim = (line: BalanceLine) => roundOre(-held(line))
    const figures = Object.fromEntries(
      BALANCE.map((line, position) => [line, position < BALANCE.indexOf('shareCapital') ? asset(line) : claim(line)]),
    ) as Record<BalanceLine, number>
    return {
      year,
      income: Object.fromEntries(
        INCOME.map((line) => [line, line === 'netRevenue' || line === 'ownWork' || line === 'otherIncome' ? roundOre(-cost(line)) : cost(line)]),
      ) as Record<IncomeLine, number>,
      balance: figures,
      operatingResult,
      resultBeforeTax: roundOre(operatingResult - cost('interest')),
      equity: sum([figures.shareCapital, figures.revaluationFund, figures.developmentFund, figures.retained, figures.result]),
      totalAssets: sum([figures.development, figures.buildingsAndLand, figures.equipment, figures.shares, figures.receivables, figures.cash]),
      employees: EMPLOYEES.filter((employee) => employee.salary[year] !== undefined).length,
      notes: {
        development: {
          cost: through(capitalised),
          bought: capitalised(year),
          depreciated: through(developmentDepreciation),
          yearsDepreciation: developmentDepreciation(year),
          writtenDown: 0,
          yearsWriteDown: 0,
          ...nothingSoldOrWrittenUp,
        },
        buildingsAndLand: {
          cost: BUILDING.cost + LAND.cost,
          bought: year === K2_YEAR ? BUILDING.cost + LAND.cost : 0,
          depreciated: through((candidate) => building[candidate].depreciation),
          yearsDepreciation: building[year].depreciation,
          writtenDown: through((candidate) => building[candidate].writeDown),
          yearsWriteDown: building[year].writeDown,
          ...nothingSoldOrWrittenUp,
          revalued: year >= REVALUATION.year ? REVALUATION.amount : 0,
          yearsRevaluation: year === REVALUATION.year ? REVALUATION.amount : 0,
        },
        equipment: {
          cost: EQUIPMENT.cost + (year >= instrumentYear && year < soldYear ? SOLD_INSTRUMENT.cost : 0),
          bought: year === K2_YEAR ? EQUIPMENT.cost : year === instrumentYear ? SOLD_INSTRUMENT.cost : 0,
          depreciated: through((candidate) => plain(EQUIPMENT, candidate)) + (year < soldYear ? instrumentDepreciationThrough(year) : 0),
          yearsDepreciation: plain(EQUIPMENT, year) + (year <= soldYear ? instrumentDepreciation(year) : 0),
          writtenDown: 0,
          yearsWriteDown: 0,
          ...nothingSoldOrWrittenUp,
          sold: year === soldYear ? SOLD_INSTRUMENT.cost : 0,
          soldDepreciation: year === soldYear ? instrumentDepreciationThrough(year) : 0,
        },
      },
      changes: changes(year),
      payments: paymentsOf(year),
      proposedDividend: events.flatMap((event) => (event.type === 'annual_meeting' && event.year === year ? [event.dividend] : []))[0] ?? 0,
    }
  }
}

/** A figure of the document: its concept in the K3 taxonomy and the year or the day it is stated for. */
export const fact = (concept: string, when: number | string) => `${concept} ${when}`

/**
 * Every figure the årsredovisning of a year must state, by concept. A
 * "Minskning av" concept states a decrease as a positive amount.
 */
export function expectedFacts(key: Record<number, K3YearKey>, year: number): Record<string, number> {
  const facts: Record<string, number> = {}
  const end = (closing: number) => `${closing}-12-31`
  for (const column of [year, year - 1]) {
    const { income, balance, operatingResult, resultBeforeTax, equity, totalAssets } = key[column]
    const result = balance.result
    Object.assign(facts, {
      [fact('Nettoomsattning', column)]: income.netRevenue,
      [fact('AktiveratArbeteEgenRakning', column)]: income.ownWork,
      [fact('OvrigaRorelseintakter', column)]: income.otherIncome,
      [fact('RorelseintakterLagerforandringarMm', column)]: income.netRevenue + income.ownWork + income.otherIncome,
      [fact('OvrigaExternaKostnader', column)]: income.externalCosts,
      [fact('Personalkostnader', column)]: income.personnelCosts,
      [fact('AvskrivningarNedskrivningarMateriellaImmateriellaAnlaggningstillgangar', column)]: income.depreciation,
      [fact('Rorelsekostnader', column)]: income.externalCosts + income.personnelCosts + income.depreciation,
      [fact('Rorelseresultat', column)]: operatingResult,
      [fact('RantekostnaderLiknandeResultatposter', column)]: income.interest,
      [fact('FinansiellaPoster', column)]: -income.interest,
      [fact('ResultatEfterFinansiellaPoster', column)]: resultBeforeTax,
      [fact('ResultatForeSkatt', column)]: resultBeforeTax,
      [fact('SkattAretsResultat', column)]: income.tax,
      [fact('AretsResultat', column)]: result,
      [fact('BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten', end(column))]: balance.development,
      [fact('ImmateriellaAnlaggningstillgangar', end(column))]: balance.development,
      [fact('ByggnaderMark', end(column))]: balance.buildingsAndLand,
      [fact('InventarierVerktygInstallationer', end(column))]: balance.equipment,
      [fact('MateriellaAnlaggningstillgangar', end(column))]: balance.buildingsAndLand + balance.equipment,
      [fact('AndraLangfristigaVardepappersinnehav', end(column))]: balance.shares,
      [fact('FinansiellaAnlaggningstillgangar', end(column))]: balance.shares,
      [fact('Anlaggningstillgangar', end(column))]: balance.development + balance.buildingsAndLand + balance.equipment + balance.shares,
      [fact('Kundfordringar', end(column))]: balance.receivables,
      [fact('KassaBank', end(column))]: balance.cash,
      [fact('Omsattningstillgangar', end(column))]: balance.receivables + balance.cash,
      [fact('Tillgangar', end(column))]: totalAssets,
      [fact('Aktiekapital', end(column))]: balance.shareCapital,
      [fact('FondUtvecklingsutgifter', end(column))]: balance.developmentFund,
      [fact('Uppskrivningsfond', end(column))]: balance.revaluationFund,
      [fact('BundetEgetKapital', end(column))]: balance.shareCapital + balance.revaluationFund + balance.developmentFund,
      [fact('BalanseratResultat', end(column))]: balance.retained,
      [fact('AretsResultatEgetKapital', end(column))]: result,
      [fact('FrittEgetKapital', end(column))]: balance.retained + result,
      [fact('EgetKapital', end(column))]: equity,
      [fact('UppskjutenSkatteskuld', end(column))]: balance.deferredTax,
      [fact('Avsattningar', end(column))]: balance.deferredTax,
      [fact('OvrigaLangfristigaSkulderKreditinstitut', end(column))]: balance.longTermLoan,
      [fact('LangfristigaSkulder', end(column))]: balance.longTermLoan,
      [fact('OvrigaKortfristigaSkulderKreditinstitut', end(column))]: balance.shortTermLoan,
      [fact('Leverantorsskulder', end(column))]: balance.payables,
      [fact('Skatteskulder', end(column))]: balance.currentTax,
      [fact('OvrigaKortfristigaSkulder', end(column))]: balance.otherLiabilities,
      [fact('KortfristigaSkulder', end(column))]: balance.shortTermLoan + balance.payables + balance.currentTax + balance.otherLiabilities,
      [fact('EgetKapitalSkulder', end(column))]: totalAssets,
      [fact('MedelantaletAnstallda', column)]: key[column].employees,
    })
  }

  // The flerårsöversikt: every year the company has.
  for (const column of Object.keys(key).map(Number).filter((candidate) => candidate <= year)) {
    Object.assign(facts, {
      [fact('Nettoomsattning', column)]: key[column].income.netRevenue,
      [fact('ResultatEfterFinansiellaPoster', column)]: key[column].resultBeforeTax,
      [fact('Tillgangar', end(column))]: key[column].totalAssets,
      [fact('Soliditet', end(column))]: Math.round((key[column].equity / key[column].totalAssets) * 1000) / 1000,
    })
  }

  // The changes in eget kapital: what the books show, per post and in total.
  const { changes, balance } = key[year]
  const before = key[year - 1].balance
  const change = (post: string, movement: string) => `ForandringEgetKapital${post}${movement}`
  if (changes.transition !== 0) {
    const opening = end(year - 1)
    Object.assign(facts, {
      [fact(change('BalanseratResultat', 'EffektByteRedovisningsprincip'), opening)]: changes.transition,
      [fact(change('Totalt', 'EffektByteRedovisningsprincip'), opening)]: changes.transition,
      [fact('ForandringEgetKapitalJusteradBalanseratResultat', opening)]: before.retained + changes.transition,
      [fact('ForandringEgetKapitalJusteradTotalt', opening)]: key[year - 1].equity + changes.transition,
    })
  }
  // The stämma's decision as the example shows it (see utdelning above).
  Object.assign(facts, {
    [fact(change('BalanseratResultat', 'BalanserasNyRakning'), year)]: changes.previousResult,
    [fact(change('AretsResultat', 'BalanserasNyRakning'), year)]: -changes.previousResult,
    [fact(change('FondUtvecklingsutgifter', 'AktiveringUtvecklingsutgifter'), year)]: changes.toFund,
    [fact(change('BalanseratResultat', 'AktiveringUtvecklingsutgifter'), year)]: changes.toFund,
    [fact(change('FondUtvecklingsutgifter', 'UpplosningFondUtvecklingsutgifter'), year)]: changes.fromFund,
    [fact(change('BalanseratResultat', 'UpplosningFondUtvecklingsutgifter'), year)]: changes.fromFund,
    [fact(change('AretsResultat', 'AretsResultat'), year)]: balance.result,
    [fact(change('Totalt', 'AretsResultat'), year)]: balance.result,
  })
  if (changes.dividend > 0) {
    Object.assign(facts, {
      [fact(change('BalanseratResultat', 'Utdelning'), year)]: changes.dividend,
      [fact(change('Totalt', 'Utdelning'), year)]: changes.dividend,
    })
  }

  const writtenUp = balance.revaluationFund - before.revaluationFund
  if (writtenUp !== 0) {
    Object.assign(facts, {
      [fact(change('Uppskrivningsfond', 'UppskrivningAnlaggningstillgang'), year)]: REVALUATION.amount,
      [fact(change('Totalt', 'UppskrivningAnlaggningstillgang'), year)]: REVALUATION.amount,
      [fact(change('Uppskrivningsfond', 'SkatteeffektUppskrivningsfond'), year)]: writtenUp - REVALUATION.amount,
      [fact(change('Totalt', 'Skatteeffekt'), year)]: writtenUp - REVALUATION.amount,
    })
  }

  Object.assign(facts, cashFlowFacts(key, year), {
    [fact('StalldaSakerheter', end(year))]: LOAN.amount,
    [fact('StalldaSakerheterEgnaSkulderAvsattningar', end(year))]: LOAN.amount,
  })

  // The resultatdisposition the board proposes.
  Object.assign(facts, {
    [fact('ForslagDispositionUtdelning', end(year))]: key[year].proposedDividend,
    [fact('ForslagDispositionBalanserasINyRakning', end(year))]: balance.retained + balance.result - key[year].proposedDividend,
  })

  // The anläggningsnot, per post: opening and closing, and the year's own movements.
  const notes = [
    ['BalanseradeUtgifterUtvecklingsarbetenLiknadeArbeten', 'development', 'AktiveradeUtgifter'],
    ['ByggnaderMark', 'buildingsAndLand', 'Inkop'],
    ['InventarierVerktygInstallationer', 'equipment', 'Inkop'],
  ] as const
  for (const [family, post, bought] of notes) {
    for (const column of [year, year - 1]) {
      const note = key[column].notes[post]
      Object.assign(facts, {
        [fact(`${family}Anskaffningsvarden`, end(column))]: note.cost,
        [fact(`${family}Avskrivningar`, end(column))]: note.depreciated,
        [fact(`${family}Nedskrivningar`, end(column))]: note.writtenDown,
      })
    }
    const note = key[year].notes[post]
    Object.assign(facts, {
      [fact(`${family}ForandringAnskaffningsvarden${bought}`, year)]: note.bought,
      [fact(`${family}ForandringAvskrivningarAretsAvskrivningar`, year)]: note.yearsDepreciation,
      [fact(`${family}ForandringNedskrivningarAretsNedskrivningar`, year)]: note.yearsWriteDown,
    })
    if (note.sold !== 0) {
      Object.assign(facts, {
        [fact(`${family}ForandringAnskaffningsvardenForsaljningarUtrangeringar`, year)]: note.sold,
        [fact(`${family}ForandringAvskrivningarAterfordaAvskrivningarForsaljningarRespUtrangeringar`, year)]: note.soldDepreciation,
      })
    }
    if (note.revalued !== 0) {
      Object.assign(facts, {
        [fact(`${family}Uppskrivningar`, end(year))]: note.revalued,
        [fact(`${family}ForandringUppskrivningarAretsUppskrivningar`, year)]: note.yearsRevaluation,
      })
    }
  }
  return facts
}

/**
 * The kassaflödesanalys of a year and the year before. The payments come from
 * the events; the operating rows are what the indirect method makes of the
 * result and the balances, and must end on what the bank account moved. A
 * concept for money paid out states it as a positive amount.
 */
function cashFlowFacts(key: Record<number, K3YearKey>, year: number): Record<string, number> {
  const facts: Record<string, number> = {}
  for (const column of [year, year - 1]) {
    const { payments: paid, income, balance, operatingResult } = key[column]
    const opening = key[column - 1]?.balance
    const change = (line: BalanceLine) => roundOre(balance[line] - (opening?.[line] ?? 0))
    const investing = roundOre(
      paid.equipmentSold + paid.sharesSold - paid.developmentBought - paid.equipmentBought - paid.propertyBought - paid.sharesBought,
    )
    const financing = roundOre(paid.borrowed + paid.sharesIssued + paid.contributed - paid.amortised - paid.dividendPaid)
    const operating = roundOre(change('cash') - investing - financing)
    const adjustments = roundOre(income.depreciation - income.otherIncome)
    const beforeWorkingCapital = roundOre(operatingResult + adjustments - paid.interestPaid - paid.taxPaid)
    const byTheIndirectMethod = roundOre(beforeWorkingCapital - change('receivables') + change('payables') + change('otherLiabilities'))
    if (byTheIndirectMethod !== operating) throw new Error(`the kassaflöde of ${column} is ${byTheIndirectMethod} by the balances and ${operating} by the payments`)
    Object.assign(facts, {
      [fact('JusteringPosterSomInteIngarIKassaflodet', column)]: adjustments,
      [fact('ErlagdRanta', column)]: paid.interestPaid,
      [fact('BetaldSkatt', column)]: paid.taxPaid,
      [fact('KassaflodeLopandeVerksamhetenForeForandringarRorelsekapital', column)]: beforeWorkingCapital,
      // The company's only claims are kundfordringar: that row stands without a sum of its own.
      [fact('ForandringKassaflodeKundfordringar', column)]: -change('receivables'),
      [fact('ForandringKassaflodeLeverantorsskulder', column)]: change('payables'),
      [fact('ForandringKassaflodeOvrigaKortfristigaSkulder', column)]: change('otherLiabilities'),
      [fact('ForandringKassaflodeRorelseskulder', column)]: change('payables') + change('otherLiabilities'),
      [fact('KassaflodeLopandeVerksamheten', column)]: operating,
      [fact('InvesteringImmateriellaAnlaggningstillgangar', column)]: paid.developmentBought,
      [fact('InvesteringMateriellaAnlaggningstillgangar', column)]: paid.equipmentBought + paid.propertyBought,
      [fact('ForsaljningMateriellaAnlaggningstillgangar', column)]: paid.equipmentSold,
      [fact('InvesteringFinansiellaAnlaggningstillgangar', column)]: paid.sharesBought,
      [fact('ForsaljningFinansiellaAnlaggningstillgangar', column)]: paid.sharesSold,
      [fact('KassaflodeInvesteringsverksamheten', column)]: investing,
      [fact('NyemissionKassaflode', column)]: paid.sharesIssued,
      [fact('ErhallnaAktieagartillskottKassaflode', column)]: paid.contributed,
      [fact('UpptagnaLan', column)]: paid.borrowed,
      [fact('AmorteringSkuld', column)]: paid.amortised,
      [fact('UtbetaldUtdelningKassaflode', column)]: paid.dividendPaid,
      [fact('KassaflodeFinansieringsverksamheten', column)]: financing,
      [fact('AretsKassaflode', column)]: change('cash'),
      [fact('LikvidaMedel', `${column - 1}-12-31`)]: opening?.cash ?? 0,
      [fact('LikvidaMedel', `${column}-12-31`)]: balance.cash,
    })
  }
  return facts
}
