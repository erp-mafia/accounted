/**
 * The K3 case of the simulated company, as facts: a small aktiebolag that
 * closes one year under K2 (2023) and the next two under K3 (2024 and 2025),
 * for the årsredovisning files Bolagsverket asks for. Pure, like ../generate.ts:
 * nothing here knows how the product books anything.
 *
 * Every amount is whole kronor, moms and arbetsgivaravgifter included (net
 * amounts divide by 4, salaries by 5,000), and the building's amounts are
 * picked so that its depreciation, write-down and deferred tax come out in
 * whole kronor too: the documents can then be compared to the krona.
 *
 * Bolagsverket's test bench takes only a company registered in its accept
 * environment, so the name, the organisation number and the säte can be given
 * in the environment (SIM_K3_COMPANY_NAME, SIM_K3_ORG_NUMBER,
 * SIM_K3_REGISTERED_OFFICE). What stands here is made up.
 */
import { addDays, iso, lastDayOfMonth, samordningsnummer, weekday, type SimEmployee } from '../generate'

const fromEnvironment = (name: string, madeUp: string): string => process.env[name]?.trim() || madeUp

export const K3_COMPANY = {
  name: fromEnvironment('SIM_K3_COMPANY_NAME', 'Simulerad Automation AB'),
  orgNumber: fromEnvironment('SIM_K3_ORG_NUMBER', '556677-8907'),
  registeredOffice: fromEnvironment('SIM_K3_REGISTERED_OFFICE', 'Stockholm'),
  bankgiro: '991-2346',
  address: { line1: 'Simuleringsgatan 7', postalCode: '11122', city: 'Stockholm' },
  contact: { name: 'Kajsa Kretsson', email: 'ekonomi@simulerad-automation.example', phone: '08-1234567' },
  shareCapital: 500_000,
  shares: 5_000,
  firstDay: '2023-01-02',
  lastDay: '2026-06-30',
} as const

/** The only K2 year, then the first K3 year and the one after it. */
export const K2_YEAR = 2023
export const K3_YEARS = [2024, 2025] as const
const YEARS = [K2_YEAR, ...K3_YEARS] as const
type Year = (typeof YEARS)[number]

/** The board, and the revisor the årsredovisning names. The VD signs the fastställelseintyg. */
export const BOARD = [
  { firstName: 'Olle', lastName: 'Ohmsson', role: 'Styrelseordförande' },
  { firstName: 'Kajsa', lastName: 'Kretsson', role: 'Verkställande direktör' },
] as const
export const CERTIFICATE_SIGNER = BOARD[1]
export const REVISOR = { name: 'Rut Revisorsson', role: 'Huvudansvarig revisor', firm: 'Simulerad Revision AB' } as const

/**
 * The building, on the books from the company's first day. K2 depreciates it
 * as one unit over 50 years. At the transition (K3 35.18) its carrying amount
 * is divided on five components, each with its whole useful life counted from
 * the first day of use, so 12 months less are left of each. The tax plan
 * (IL 19 kap. 5 §) runs faster than the books: the case's one temporary
 * difference until the land is written up (REVALUATION).
 */
export const BUILDING = {
  name: 'Verkstads- och kontorsbyggnad',
  acquired: '2023-01-01',
  cost: 6_250_000,
  usefulLifeMonths: 600,
  taxDepreciationPercent: 4,
  components: [
    { name: 'Stomme och grund', carryingAmount: 2_475_000, usefulLifeMonths: 1200 },
    { name: 'Fasad', carryingAmount: 1_078_000, usefulLifeMonths: 600 },
    { name: 'Tak', carryingAmount: 780_000, usefulLifeMonths: 480 },
    { name: 'Installationer', carryingAmount: 1_512_000, usefulLifeMonths: 300 },
    { name: 'Inre ytskikt', carryingAmount: 280_000, usefulLifeMonths: 180 },
  ],
  /** Written down by two per cent on the last day of the first K3 year, the year's depreciation booked. */
  writeDown: { year: 2024, recoverableAmount: 5_855_500 },
} as const

export const LAND = { name: 'Mark', acquired: '2023-01-01', cost: 1_250_000 } as const

/** A plain asset from before the transition: no components, so nothing to split. */
export const EQUIPMENT = { name: 'Testutrustning', acquired: '2023-03-15', cost: 180_000, usefulLifeMonths: 60 } as const

/**
 * Bought on the first day of 2024 and sold on the last day of 2025, when two
 * of its five years are written off: 72,000 kr is left of it, and it goes for
 * 100,000 kr.
 */
export const SOLD_INSTRUMENT = { name: 'Mätinstrument', acquired: '2024-01-01', cost: 120_000, usefulLifeMonths: 60, sold: '2025-12-31', soldForNet: 100_000 } as const

/** Shares held for the long term in another company: a third of them goes at cost, so no gain is taxed. */
export const SHARES = { name: 'Simulerad Sensorteknik AB', bought: '2024-05-15', cost: 300_000, sold: '2025-05-15', soldAtCost: 100_000 } as const

/**
 * The land written up on the last day of 2025 (ÅRL 4 kap. 6 §). Its deferred
 * tax goes against the uppskrivningsfond with it, not through the result. Land
 * is not written off, so the fund stays as it is.
 */
export const REVALUATION = { year: 2025, amount: 200_000, deferredTax: 41_200 } as const

/**
 * The company's own development, capitalised under K3 (18.7, the
 * aktiveringsmodell): consultants' invoices and its own hours, in use from
 * the day it went to the first customer.
 */
export const DEVELOPMENT = [
  { name: 'Styrsystem, version 1', inUse: '2024-07-01', usefulLifeMonths: 60, invoices: { year: 2024, months: [2, 3, 4, 5, 6], net: 84_000 }, ownWork: { date: '2024-06-28', amount: 180_000 } },
  { name: 'Styrsystem, version 2', inUse: '2025-10-01', usefulLifeMonths: 60, invoices: { year: 2025, months: [7, 8, 9], net: 60_000 }, ownWork: { date: '2025-09-30', amount: 60_000 } },
] as const
export const developmentCost = (project: (typeof DEVELOPMENT)[number]): number =>
  project.invoices.months.length * project.invoices.net + project.ownWork.amount

export const OWNER_CONTRIBUTION = 2_500_000

/** The loan behind the building: 200,000 kr a year, so that much of it is always a short-term liability. */
export const LOAN = { amount: 5_000_000, amortisation: 200_000, interest: { 2023: 200_000, 2024: 192_000, 2025: 184_000 } } as const

/** What the årsstämma the year after decides to pay out of each year's result. */
export const DIVIDEND: Record<Year, number> = { 2023: 0, 2024: 300_000, 2025: 400_000 }

const HOURLY_RATE = 1_000
const MONTH: Record<Year, { hoursSold: number; consultants: number; property: number }> = {
  2023: { hoursSold: 220, consultants: 90_000, property: 18_000 },
  2024: { hoursSold: 360, consultants: 70_000, property: 18_000 },
  2025: { hoursSold: 400, consultants: 80_000, property: 18_000 },
}

/** Both work in the company from its second year. */
export const EMPLOYEES: SimEmployee[] = [
  {
    key: 'vd',
    firstName: 'Kajsa',
    lastName: 'Kretsson',
    personnummer: samordningsnummer(1981, 4, 17, 12),
    owner: true,
    start: '2024-01-01',
    taxTable: 30,
    salary: { 2024: 45_000, 2025: 50_000 },
  },
  {
    key: 'chair',
    firstName: 'Olle',
    lastName: 'Ohmsson',
    personnummer: samordningsnummer(1978, 9, 8, 24),
    owner: true,
    start: '2024-01-01',
    taxTable: 30,
    salary: { 2024: 40_000, 2025: 45_000 },
  },
]

export const CUSTOMERS = [
  { key: 'customer-1', name: 'Simulerad Industri AB' },
  { key: 'customer-2', name: 'Simulerade Maskiner AB' },
] as const
export const SUPPLIERS = [
  { key: 'consultants', name: 'Simulerad Teknikkonsult AB' },
  { key: 'property', name: 'Simulerad Energi AB' },
  { key: 'equipment', name: 'Simulerad Hårdvara AB' },
  { key: 'developers', name: 'Simulerad Utveckling AB' },
] as const

type AssetEvent = {
  type: 'asset'
  name: string
  category: 'building' | 'land' | 'equipment' | 'immaterial'
  acquisitionDate: string
  cost: number
  usefulLifeMonths: number
  ownDevelopment?: true
}

export type K3Event = { date: string } & (
  | { type: 'share_capital'; amount: number }
  | { type: 'owner_contribution'; amount: number }
  | { type: 'loan'; amount: number; currentPart: number }
  | { type: 'loan_security'; amount: number }
  | { type: 'shares_bought'; amount: number }
  | { type: 'shares_sold'; amount: number }
  | { type: 'asset_sold'; name: string; net: number }
  | { type: 'land_revaluation'; amount: number; deferredTax: number }
  | { type: 'loan_payment'; interest: number; amortisation: number }
  | { type: 'loan_current_part'; amount: number }
  | { type: 'property'; building: number; land: number }
  | AssetEvent
  | { type: 'tax_plan'; assetName: string; percent: number; from: string }
  | { type: 'sale'; id: string; customer: string; dueDate: string; hours: number; rate: number }
  | { type: 'sale_payment'; saleId: string }
  | { type: 'purchase'; id: string; supplier: string; number: string; dueDate: string; account: string; text: string; net: number }
  | { type: 'purchase_payment'; purchaseId: string }
  | { type: 'own_work'; amount: number; project: string }
  | { type: 'salary_change'; employee: string; monthlySalary: number }
  | { type: 'payroll'; year: number; month: number }
  | { type: 'payroll_taxes_paid'; year: number; month: number }
  | { type: 'vat_settlement'; year: number; quarter: number }
  | { type: 'vat_paid'; year: number; quarter: number }
  | { type: 'open_fiscal_year'; year: number }
  | { type: 'elect_k3'; year: number }
  | { type: 'development_model' }
  | { type: 'k3_transition'; year: number }
  | { type: 'depreciation'; year: number }
  | { type: 'impairment'; year: number; assetName: string; recoverableAmount: number }
  | { type: 'corporate_tax'; year: number }
  | { type: 'corporate_tax_paid'; year: number }
  | { type: 'deferred_tax'; year: number }
  | { type: 'development_fund'; year: number }
  | { type: 'year_end'; year: number }
  | { type: 'annual_report'; year: number }
  | { type: 'annual_report_signed'; year: number }
  | { type: 'auditor_statement'; year: number }
  | { type: 'annual_meeting'; year: number; dividend: number }
  | { type: 'dividend_paid'; year: number; amount: number }
)

/** Moms and arbetsgivaravgifter: the 12th, the 17th in January and August. */
const taxDay = (year: number, month: number) => weekday(iso(year, month, month === 1 || month === 8 ? 17 : 12))

/** The month after, counted over the year end. */
const monthsLater = (year: number, month: number, count: number): [year: number, month: number] => {
  const total = year * 12 + month - 1 + count
  return [Math.floor(total / 12), (total % 12) + 1]
}

/** The K3 case's events in the order they happen. */
export function generateK3Company(): K3Event[] {
  const events: K3Event[] = []
  let sales = 0
  let purchases = 0

  const buy = (date: string, supplier: string, account: string, text: string, net: number) => {
    const id = `purchase-${(purchases += 1)}`
    events.push({ type: 'purchase', date, id, supplier, number: `${supplier.slice(0, 3).toUpperCase()}-${purchases}`, dueDate: addDays(date, 30), account, text, net })
    events.push({ type: 'purchase_payment', date: weekday(addDays(date, 30)), purchaseId: id })
  }

  // The company, its money and its building.
  const first = K3_COMPANY.firstDay
  events.push(
    { type: 'share_capital', date: first, amount: K3_COMPANY.shareCapital },
    { type: 'owner_contribution', date: first, amount: OWNER_CONTRIBUTION },
    { type: 'loan', date: first, amount: LOAN.amount, currentPart: LOAN.amortisation },
    { type: 'loan_security', date: first, amount: LOAN.amount },
    { type: 'property', date: first, building: BUILDING.cost, land: LAND.cost },
    { type: 'asset', date: first, name: BUILDING.name, category: 'building', acquisitionDate: BUILDING.acquired, cost: BUILDING.cost, usefulLifeMonths: BUILDING.usefulLifeMonths },
    { type: 'asset', date: first, name: LAND.name, category: 'land', acquisitionDate: LAND.acquired, cost: LAND.cost, usefulLifeMonths: 0 },
    { type: 'tax_plan', date: first, assetName: BUILDING.name, percent: BUILDING.taxDepreciationPercent, from: BUILDING.acquired },
  )
  buy(EQUIPMENT.acquired, 'equipment', '1220', EQUIPMENT.name, EQUIPMENT.cost)
  events.push({ type: 'asset', date: EQUIPMENT.acquired, name: EQUIPMENT.name, category: 'equipment', acquisitionDate: EQUIPMENT.acquired, cost: EQUIPMENT.cost, usefulLifeMonths: EQUIPMENT.usefulLifeMonths })

  buy(SOLD_INSTRUMENT.acquired, 'equipment', '1220', SOLD_INSTRUMENT.name, SOLD_INSTRUMENT.cost)
  events.push(
    { type: 'asset', date: SOLD_INSTRUMENT.acquired, name: SOLD_INSTRUMENT.name, category: 'equipment', acquisitionDate: SOLD_INSTRUMENT.acquired, cost: SOLD_INSTRUMENT.cost, usefulLifeMonths: SOLD_INSTRUMENT.usefulLifeMonths },
    { type: 'asset_sold', date: SOLD_INSTRUMENT.sold, name: SOLD_INSTRUMENT.name, net: SOLD_INSTRUMENT.soldForNet },
    { type: 'shares_bought', date: SHARES.bought, amount: SHARES.cost },
    { type: 'shares_sold', date: SHARES.sold, amount: SHARES.soldAtCost },
  )

  // K3 from the second year: elected while that year is open, and the
  // transition booked once the last K2 year is closed.
  const firstK3 = K3_YEARS[0]
  events.push(
    { type: 'elect_k3', date: iso(firstK3, 1, 15), year: firstK3 },
    { type: 'development_model', date: iso(firstK3, 1, 16) },
    { type: 'k3_transition', date: iso(firstK3, 4, 9), year: firstK3 },
  )

  for (const project of DEVELOPMENT) {
    const { year, months, net } = project.invoices
    for (const month of months) buy(iso(year, month, 15), 'developers', '1010', `Utveckling ${project.name}`, net)
    events.push({ type: 'own_work', date: project.ownWork.date, amount: project.ownWork.amount, project: project.name })
    events.push({ type: 'asset', date: project.inUse, name: project.name, category: 'immaterial', acquisitionDate: project.inUse, cost: developmentCost(project), usefulLifeMonths: project.usefulLifeMonths, ownDevelopment: true })
  }

  for (const year of YEARS) {
    for (let month = 1; month <= 12; month += 1) {
      const id = `sale-${(sales += 1)}`
      const sold = weekday(iso(year, month, 25))
      events.push({ type: 'sale', date: sold, id, customer: CUSTOMERS[sales % CUSTOMERS.length].key, dueDate: addDays(sold, 30), hours: MONTH[year].hoursSold, rate: HOURLY_RATE })
      events.push({ type: 'sale_payment', date: weekday(addDays(sold, 30)), saleId: id })
      buy(iso(year, month, 10), 'consultants', '6550', 'Teknikkonsulter', MONTH[year].consultants)
      buy(iso(year, month, 12), 'property', '5120', 'El och värme', MONTH[year].property)

      const paid = EMPLOYEES.filter((employee) => employee.salary[year] !== undefined)
      if (paid.length > 0) {
        if (month === 1) {
          for (const employee of paid) {
            if (employee.start.startsWith(`${year}-`)) continue
            events.push({ type: 'salary_change', date: iso(year, 1, 2), employee: employee.key, monthlySalary: employee.salary[year] })
          }
        }
        events.push({ type: 'payroll', date: weekday(iso(year, month, 25)), year, month })
        events.push({ type: 'payroll_taxes_paid', date: taxDay(...monthsLater(year, month, 1)), year, month })
      }
      if (month % 3 === 0) {
        const quarter = month / 3
        events.push({ type: 'vat_settlement', date: iso(year, month, lastDayOfMonth(year, month)), year, quarter })
        events.push({ type: 'vat_paid', date: taxDay(...monthsLater(year, month, 2)), year, quarter })
      }
    }

    // The bokslut on the balansdag, in the order the year-end takes it.
    const balansdag = iso(year, 12, 31)
    events.push(
      { type: 'open_fiscal_year', date: iso(year, 12, 15), year: year + 1 },
      { type: 'loan_payment', date: weekday(iso(year, 12, 29)), interest: LOAN.interest[year], amortisation: LOAN.amortisation },
      { type: 'loan_current_part', date: balansdag, amount: LOAN.amortisation },
      { type: 'depreciation', date: balansdag, year },
    )
    if (year === BUILDING.writeDown.year) {
      events.push({ type: 'impairment', date: balansdag, year, assetName: BUILDING.name, recoverableAmount: BUILDING.writeDown.recoverableAmount })
    }
    if (year === REVALUATION.year) {
      events.push({ type: 'land_revaluation', date: balansdag, amount: REVALUATION.amount, deferredTax: REVALUATION.deferredTax })
    }
    events.push({ type: 'corporate_tax', date: balansdag, year })
    if (year !== K2_YEAR) {
      events.push({ type: 'deferred_tax', date: balansdag, year }, { type: 'development_fund', date: balansdag, year })
    }
    const next = year + 1
    events.push({ type: 'year_end', date: iso(next, 3, 20), year })
    if (year !== K2_YEAR) {
      // The revisionsberättelse reaches the board more than three weeks
      // before the stämma (ABL 9 kap. 28 §; the pre-flight's ACC-REVISOR-AGM).
      events.push(
        { type: 'annual_report', date: weekday(iso(next, 4, 20)), year },
        { type: 'annual_report_signed', date: weekday(iso(next, 4, 27)), year },
        { type: 'auditor_statement', date: weekday(iso(next, 5, 4)), year },
      )
    }
    const meeting = weekday(iso(next, 6, 12))
    events.push({ type: 'annual_meeting', date: meeting, year, dividend: DIVIDEND[year] })
    if (DIVIDEND[year] > 0) events.push({ type: 'dividend_paid', date: weekday(addDays(meeting, 4)), year, amount: DIVIDEND[year] })
    events.push({ type: 'corporate_tax_paid', date: weekday(iso(next, 11, 12)), year })
  }

  // What falls after the last day stays open, as in ../generate.ts.
  return events
    .filter((event) => event.date <= K3_COMPANY.lastDay)
    .map((event, position) => ({ event, position }))
    .sort((a, b) => a.event.date.localeCompare(b.event.date) || a.position - b.position)
    .map(({ event }) => event)
}
