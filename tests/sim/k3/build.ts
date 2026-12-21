/**
 * Plays the K3 case's events (./generate.ts) into a real database through the
 * doors a customer's agent uses (../doors.ts), as ../build.ts does for the
 * simulated company, whose company, bank rows, verifikat and payroll figures
 * it shares.
 *
 * Unlike that build it takes no figure from an answer key: what a later event
 * pays (moms, löneskatter, bolagsskatt, the year's result) is read from the
 * product, and the judge compares the documents afterwards.
 *
 * Four doors are not MCP tools, because there is none. Each is the function
 * the dashboard's route calls (README.md lists the routes):
 *   - registering a supplier invoice (createSupplierInvoice, as in ../build.ts);
 *   - choosing K3 for a year (changeAccountingFramework, behind the settings);
 *   - posting the year's deferred tax (postDeferredTax, behind the bokslut's
 *     step Dispositioner);
 *   - recording a signature (./annual-report.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { closingDeficitOnLedger, requireClosingRatesForDeferredTax } from '@/lib/bokslut/dispositions-proposal-builder'
import { postDeferredTax } from '@/lib/bokslut/tax-provision/deferred-tax-service'
import { changeAccountingFramework } from '@/lib/company/accounting-framework-change'
import { createLogger } from '@/lib/logger'
import { createSupplierInvoice } from '@/lib/supplier-invoices/create'
import { monthKey, vatKey } from '../answer-key'
import { confirmingDuplicate, createCompany, ensurePayrollYears, simBooks } from '../build'
import { installSimClock, setSimDay } from '../clock'
import { SimDoors } from '../doors'
import { giveAuditorStatement, lockAndSign, recordMeeting, writeAnnualReport, type K3AnnualReport } from './annual-report'
import { BUILDING, CUSTOMERS, DIVIDEND, EMPLOYEES, generateK3Company, K2_YEAR, K3_COMPANY, LAND, LOAN, REVALUATION, SHARES, SUPPLIERS, type K3Event } from './generate'

/** What the files and the judge need to find the company again. */
export interface K3State {
  companyId: string
  userId: string
  /** Fiscal period id by year. */
  fiscalPeriods: Record<number, string>
  /** The årsredovisning the board signed, by year. */
  versions: Record<number, string>
  /** Events played. */
  events: number
  until: string | null
  seconds: number
}

/** The principles the move from K2 changes, as the note on it states them (K3 35.33). */
const CHANGED_PRINCIPLES = [
  'Byggnader skrivs av per komponent (K3 punkt 17.4). Enligt K2 skrevs byggnaden av som en enhet.',
  'Uppskjuten skatt redovisas på skillnaden mellan byggnadens redovisade och skattemässiga värde (K3 kapitel 29).',
  'Utgifter för eget utvecklingsarbete som uppfyller villkoren i K3 kapitel 18 tas upp som tillgång enligt aktiveringsmodellen. Enligt K2 kostnadsfördes de.',
].join('\n')

export interface K3BuildOptions {
  supabase: SupabaseClient
  userId: string
  until?: string
  onProgress?: (line: string) => void
}

export async function buildK3Company(options: K3BuildOptions): Promise<K3State> {
  const { supabase, userId, until, onProgress } = options
  const started = performance.now()
  const log = createLogger('sim-k3')
  const events = generateK3Company()
  installSimClock()
  setSimDay(K3_COMPANY.firstDay)
  await ensurePayrollYears(supabase)
  const companyId = await createCompany(supabase, userId, {
    name: K3_COMPANY.name,
    orgNumber: K3_COMPANY.orgNumber,
    address: K3_COMPANY.address,
    firstFiscalYear: { start: `${K2_YEAR}-01-01`, end: `${K2_YEAR}-12-31` },
  })
  // K3 is switched on for this company only, in this process only.
  process.env.K3_ARSREDOVISNING_COMPANY_IDS = companyId
  const doors = new SimDoors(supabase, companyId, userId)
  const { voucher, bankVoucher, linkBankRow } = simBooks(doors)

  await doors.write('gnubok_update_company_settings', {
    bankgiro: K3_COMPANY.bankgiro,
    registered_office: K3_COMPANY.registeredOffice,
    contact_person: K3_COMPANY.contact.name,
    email: K3_COMPANY.contact.email,
    phone: K3_COMPANY.contact.phone,
  })
  await doors.write('gnubok_update_company_tax_profile', { aktiekapital: K3_COMPANY.shareCapital, antal_aktier: K3_COMPANY.shares })
  const customers = new Map<string, string>()
  for (const customer of CUSTOMERS) {
    const created = await doors.write('gnubok_create_customer', {
      name: customer.name,
      customer_type: 'swedish_business',
      country: 'SE',
      email: `${customer.key}@kund.example`,
      address: 'Simuleringsvägen 2',
      postal_code: '11122',
      city: 'Simuleringsstad',
    })
    customers.set(customer.key, created.customer_id)
  }
  const suppliers = new Map<string, string>()
  for (const supplier of SUPPLIERS) {
    const created = await doors.write('gnubok_create_supplier', { name: supplier.name, supplier_type: 'swedish_business', country: 'SE' })
    suppliers.set(supplier.key, created.supplier_id)
  }

  const { periods } = await doors.call('gnubok_list_fiscal_periods')
  const fiscalPeriods: Record<number, string> = { [K2_YEAR]: periods[0].id }
  const versions: Record<number, string> = {}
  const employees = new Map<string, string>()
  const assets = new Map<string, string>()
  const invoices = new Map<string, { id: string; total: number }>()
  const supplierInvoices = new Map<string, { id: string; gross: number }>()
  /** What the product says is owed, kept from the event that made it until the one that pays it. */
  const vatOwed = new Map<string, number>()
  const payrollOwed = new Map<string, { tax: number; avgifter: number }>()
  const taxOwed = new Map<number, number>()

  const report = (year: number): K3AnnualReport => ({ doors, supabase, companyId, userId, year, fiscalPeriodId: fiscalPeriods[year] })
  const assetId = (name: string): string => {
    const id = assets.get(name)
    if (!id) throw new Error(`no asset named ${name}`)
    return id
  }
  /** What the books hold on an account, credit positive. */
  const credit = async (year: number, account: string): Promise<number> => {
    const { rows } = await doors.call('gnubok_get_trial_balance', { period_id: fiscalPeriods[year] })
    const row = (rows as Array<{ account_number: string; closing_debit: number; closing_credit: number }>).find((candidate) => candidate.account_number === account)
    return row ? row.closing_credit - row.closing_debit : 0
  }

  async function play(event: K3Event): Promise<void> {
    switch (event.type) {
      case 'share_capital':
        await bankVoucher(event.date, 'Inbetalt aktiekapital', event.amount, [{ account_number: '2081', credit_amount: event.amount }])
        return
      case 'owner_contribution':
        await bankVoucher(event.date, 'Ovillkorat aktieägartillskott', event.amount, [{ account_number: '2093', credit_amount: event.amount }])
        return
      case 'loan':
        await bankVoucher(event.date, 'Banklån för fastigheten', event.amount, [
          { account_number: '2350', credit_amount: event.amount - event.currentPart },
          { account_number: '2417', credit_amount: event.currentPart },
        ])
        return
      case 'loan_security': {
        const agreement = await doors.write('gnubok_create_agreement', {
          kind: 'loan',
          title: 'Banklån för fastigheten',
          counterparty_name: 'Simulerad Bank AB',
          starts_on: event.date,
          principal: LOAN.amount,
        })
        await doors.write('gnubok_create_security', {
          kind: 'fastighetsinteckning',
          description: 'Fastighetsinteckning för banklånet',
          amount: event.amount,
          in_favour_of_name: 'Simulerad Bank AB',
          agreement_id: agreement.agreement_id,
          valid_from: event.date,
        })
        return
      }
      case 'shares_bought':
        await bankVoucher(event.date, `Köp av aktier i ${SHARES.name}`, -event.amount, [{ account_number: '1350', debit_amount: event.amount }])
        return
      case 'shares_sold':
        await bankVoucher(event.date, `Försäljning av aktier i ${SHARES.name} till anskaffningsvärdet`, event.amount, [{ account_number: '1350', credit_amount: event.amount }])
        return
      case 'asset_sold': {
        const year = Number(event.date.slice(0, 4))
        const gross = event.net * 1.25
        const sold = await doors.write('gnubok_dispose_asset', {
          asset_id: assetId(event.name),
          disposal_type: 'sale',
          disposed_at: event.date,
          disposed_proceeds: gross,
          proceeds_account: '1930',
          vat_treatment: 'standard_25',
          fiscal_period_id: fiscalPeriods[year],
        })
        await linkBankRow(event.date, gross, `Försäljning av ${event.name}`, sold.disposal_journal_entry_id)
        return
      }
      case 'land_revaluation':
        await voucher(event.date, 'Uppskrivning av mark', [
          { account_number: '1130', debit_amount: event.amount },
          { account_number: '2085', credit_amount: event.amount - event.deferredTax },
          { account_number: '2240', credit_amount: event.deferredTax },
        ])
        return
      case 'loan_payment':
        await bankVoucher(event.date, 'Ränta och amortering på banklånet', -(event.interest + event.amortisation), [
          { account_number: '8410', debit_amount: event.interest },
          { account_number: '2417', debit_amount: event.amortisation },
        ])
        return
      case 'loan_current_part':
        await voucher(event.date, 'Nästa års amortering som kortfristig skuld', [
          { account_number: '2350', debit_amount: event.amount },
          { account_number: '2417', credit_amount: event.amount },
        ])
        return
      case 'property':
        await bankVoucher(event.date, 'Förvärv av fastighet', -(event.building + event.land), [
          { account_number: '1110', debit_amount: event.building },
          { account_number: '1130', debit_amount: event.land },
        ])
        return
      case 'asset': {
        const created = await doors.write('gnubok_create_asset', {
          name: event.name,
          category: event.category,
          acquisition_date: event.acquisitionDate,
          acquisition_cost: event.cost,
          useful_life_months: event.usefulLifeMonths,
          ...(event.ownDevelopment ? { internally_generated: true } : {}),
        })
        assets.set(event.name, created.asset_id)
        return
      }
      case 'tax_plan':
        await doors.write('gnubok_set_asset_tax_plan', {
          asset_id: assetId(event.assetName),
          tax_depreciation_rate: event.percent,
          tax_depreciation_from: event.from,
          tax_primary_allowance: false,
        })
        return
      case 'sale': {
        const invoice = await doors.write('gnubok_create_invoice', {
          customer_id: customers.get(event.customer),
          invoice_date: event.date,
          due_date: event.dueDate,
          items: [{ description: 'Konstruktion och programmering av styrsystem', quantity: event.hours, unit: 'tim', unit_price: event.rate, vat_rate: 25 }],
        })
        await doors.write('gnubok_mark_invoice_as_sent', { invoice_id: invoice.invoice_id })
        invoices.set(event.id, { id: invoice.invoice_id, total: event.hours * event.rate * 1.25 })
        return
      }
      case 'sale_payment': {
        const invoice = invoices.get(event.saleId)!
        const payment = { invoice_id: invoice.id, payment_date: event.date }
        const paid = await confirmingDuplicate(
          () => doors.write('gnubok_mark_invoice_as_paid', payment),
          () => doors.write('gnubok_mark_invoice_as_paid', { ...payment, allow_duplicate: true }),
        )
        await linkBankRow(event.date, invoice.total, `Inbetalning ${event.saleId}`, paid.journal_entry_id)
        return
      }
      case 'purchase': {
        const body = CreateSupplierInvoiceSchema.parse({
          supplier_id: suppliers.get(event.supplier),
          supplier_invoice_number: event.number,
          invoice_date: event.date,
          due_date: event.dueDate,
          items: [{ description: event.text, quantity: 1, unit_price: event.net, account_number: event.account, vat_rate: 0.25 }],
        })
        const created = await createSupplierInvoice({ supabase, companyId, userId, log }, body)
        if (!created.ok || created.dryRun) throw new Error(`supplier invoice ${event.id} refused: ${JSON.stringify(created).slice(0, 500)}`)
        supplierInvoices.set(event.id, { id: created.invoice.id, gross: Number(created.invoice.total) })
        return
      }
      case 'purchase_payment': {
        const invoice = supplierInvoices.get(event.purchaseId)!
        const posted = await bankVoucher(
          event.date,
          `Betalning leverantörsfaktura ${event.purchaseId}`,
          -invoice.gross,
          [{ account_number: '2440', debit_amount: invoice.gross }],
          ['OPEN_INVOICE_COVERS_POSTING'],
        )
        await doors.write('gnubok_link_supplier_invoice_to_voucher', { supplier_invoice_id: invoice.id, journal_entry_id: posted.journal_entry_id })
        return
      }
      case 'own_work':
        await voucher(event.date, `Aktiverat eget arbete: ${event.project}`, [
          { account_number: '1010', debit_amount: event.amount },
          { account_number: '3870', credit_amount: event.amount },
        ])
        return
      case 'salary_change':
        await doors.write('gnubok_update_employee', { employee_id: employees.get(event.employee), monthly_salary: event.monthlySalary })
        return
      case 'payroll': {
        // They are hired with their first payroll: the company has none in its first year.
        for (const employee of EMPLOYEES.filter((person) => !employees.has(person.key))) {
          const created = await doors.write('gnubok_create_employee', {
            first_name: employee.firstName,
            last_name: employee.lastName,
            personnummer: employee.personnummer,
            employment_type: 'company_owner',
            employment_start: employee.start,
            salary_type: 'monthly',
            monthly_salary: employee.salary[event.year],
            tax_table_number: employee.taxTable,
            tax_column: 1,
            tax_municipality: 'Stockholm',
            f_skatt_status: 'a_skatt',
            vacation_rule: 'none',
          })
          employees.set(employee.key, created.employee_id)
        }
        const run = await doors.write('gnubok_create_salary_run', { period_year: event.year, period_month: event.month, payment_date: event.date })
        const salary_run_id = run.salary_run_id ?? run.id
        await doors.call('gnubok_calculate_salary_run', { salary_run_id })
        const booked = await doors.write('gnubok_book_salary_run', { salary_run_id })
        await doors.write('gnubok_generate_agi', { salary_run_id })
        const paid = await doors.call('gnubok_get_salary_run', { salary_run_id })
        payrollOwed.set(monthKey(event.year, event.month), { tax: Number(paid.total_tax), avgifter: Number(paid.total_avgifter) })
        await linkBankRow(event.date, -Number(paid.total_net), `Löner ${monthKey(event.year, event.month)}`, booked.journal_entry_ids[0])
        return
      }
      case 'payroll_taxes_paid': {
        const owed = payrollOwed.get(monthKey(event.year, event.month))!
        await bankVoucher(event.date, `Skatt och avgifter ${monthKey(event.year, event.month)}`, -(owed.tax + owed.avgifter), [
          { account_number: '2710', debit_amount: owed.tax },
          { account_number: '2731', debit_amount: owed.avgifter },
        ])
        return
      }
      case 'vat_settlement': {
        const quarter = { period_type: 'quarterly', year: event.year, period: event.quarter }
        const { rutor } = await doors.call('gnubok_get_vat_report', quarter)
        vatOwed.set(vatKey(event.year, event.quarter), Number(rutor.ruta49))
        await doors.write('gnubok_book_vat_settlement', quarter)
        return
      }
      case 'vat_paid': {
        const owed = vatOwed.get(vatKey(event.year, event.quarter))!
        await bankVoucher(event.date, `Moms ${vatKey(event.year, event.quarter)}`, -owed, [{ account_number: '2650', debit_amount: owed }])
        return
      }
      case 'open_fiscal_year': {
        const created = await doors.write('gnubok_create_fiscal_period', {
          name: `Räkenskapsår ${event.year}`,
          period_start: `${event.year}-01-01`,
          period_end: `${event.year}-12-31`,
        })
        fiscalPeriods[event.year] = created.fiscal_period.id
        return
      }
      case 'elect_k3':
        await changeAccountingFramework({ supabase, companyId, userId }, { framework: 'k3', fiscal_period_id: fiscalPeriods[event.year] })
        return
      case 'development_model':
        await doors.write('gnubok_set_development_model', { development_expenditure_model: 'capitalise' })
        return
      case 'k3_transition':
        await doors.write('gnubok_start_k3_transition', { fiscal_period_id: fiscalPeriods[event.year] })
        await doors.write('gnubok_split_asset_at_k3_transition', {
          asset_id: assetId(BUILDING.name),
          components: BUILDING.components.map((component) => ({
            name: component.name,
            carrying_amount: component.carryingAmount,
            useful_life_months: component.usefulLifeMonths,
          })),
        })
        await doors.write('gnubok_update_k3_transition', { deferred_tax_relief: false, relief_rules: [], changed_principles: CHANGED_PRINCIPLES })
        await doors.write('gnubok_commit_k3_transition', { adjustments: [], loss_carryforward: null, manual_items: [] })
        return
      case 'depreciation':
        await doors.write('gnubok_post_annual_depreciation', { fiscal_period_id: fiscalPeriods[event.year] })
        return
      case 'impairment':
        await doors.write('gnubok_post_asset_value_adjustment', {
          asset_id: assetId(event.assetName),
          kind: 'impairment',
          fiscal_period_id: fiscalPeriods[event.year],
          recoverable_amount: event.recoverableAmount,
          reason: 'En oberoende värdering per balansdagen visar ett lägre värde än det redovisade, sedan ränteläget stigit och värdet på liknande byggnader fallit.',
        })
        return
      case 'corporate_tax': {
        // The tax on the books as they stand: the company sets nothing aside.
        const { taxBasis } = await doors.call('gnubok_propose_dispositioner', { fiscal_period_id: fiscalPeriods[event.year] })
        const tax = Number(taxBasis.taxAsBooked)
        taxOwed.set(event.year, tax)
        await voucher(event.date, `Bolagsskatt ${event.year}`, [
          { account_number: '8910', debit_amount: tax },
          { account_number: '2512', credit_amount: tax },
        ])
        return
      }
      case 'corporate_tax_paid': {
        const tax = taxOwed.get(event.year)!
        await bankVoucher(event.date, `Slutlig skatt ${event.year}`, -tax, [{ account_number: '2512', debit_amount: tax }])
        return
      }
      case 'deferred_tax': {
        const period = { id: fiscalPeriods[event.year], period_end: `${event.year}-12-31` }
        // Land has no tax plan the register could follow: its tax value is stated.
        const manualDifferences =
          event.year >= REVALUATION.year
            ? [{ label: 'Uppskriven mark', nature: 'asset', carrying_amount: LAND.cost + REVALUATION.amount, tax_value: LAND.cost }]
            : []
        await doors.write('gnubok_set_deferred_tax_inputs', { fiscal_period_id: period.id, loss_recognised: false, loss_reason: null, manual_items: manualDifferences })
        await requireClosingRatesForDeferredTax(supabase, companyId, period)
        const entry = await postDeferredTax(supabase, companyId, userId, period, {
          closingDeficit: () => closingDeficitOnLedger(supabase, companyId, period.id),
        })
        if (!entry) throw new Error(`the bokslut of ${event.year} posted no deferred tax`)
        return
      }
      case 'development_fund': {
        const proposed = await doors.call('gnubok_propose_dispositioner', { fiscal_period_id: fiscalPeriods[event.year] })
        const fund = (proposed.proposals as Array<{ kind: string; label: string; lines: Array<Record<string, unknown>> }>).find((proposal) => proposal.kind === 'fond_for_utvecklingsutgifter')
        if (!fund) throw new Error(`the bokslut of ${event.year} proposes no fond för utvecklingsutgifter: ${JSON.stringify(proposed.warnings ?? [])}`)
        await voucher(event.date, `Bokslutsdisposition: ${fund.label}`, fund.lines)
        return
      }
      case 'year_end':
        await doors.write('gnubok_run_year_end', { fiscal_period_id: fiscalPeriods[event.year] })
        return
      case 'annual_report':
        await writeAnnualReport(report(event.year), DIVIDEND[event.year as keyof typeof DIVIDEND])
        return
      case 'annual_report_signed':
        versions[event.year] = await lockAndSign(report(event.year), event.date)
        return
      case 'auditor_statement':
        await giveAuditorStatement(report(event.year), versions[event.year], event.date)
        return
      case 'annual_meeting': {
        if (event.year !== K2_YEAR) await recordMeeting(report(event.year), event.date)
        // The year's result waits on 2098 for the stämma's decision.
        const result = await credit(event.year + 1, '2098')
        await voucher(event.date, `Årsstämmans beslut om ${event.year} års resultat`, [
          { account_number: '2098', debit_amount: result },
          { account_number: '2091', credit_amount: result - event.dividend },
          ...(event.dividend > 0 ? [{ account_number: '2898', credit_amount: event.dividend }] : []),
        ])
        return
      }
      case 'dividend_paid':
        await bankVoucher(event.date, `Utdelning för ${event.year}`, -event.amount, [{ account_number: '2898', debit_amount: event.amount }])
        return
    }
  }

  let played = 0
  for (const event of events) {
    if (until && event.date > until) break
    setSimDay(event.date)
    try {
      await play(event)
    } catch (error) {
      // A database refusal arrives as a plain object: its fields are the finding.
      const message = error instanceof Error ? error.message : JSON.stringify(error)
      throw new Error(`${event.date} ${event.type}: ${message}\n${JSON.stringify(event)}`, { cause: error })
    }
    played += 1
    if (played % 50 === 0) onProgress?.(`${played} of ${events.length} events, at ${event.date}`)
  }

  return { companyId, userId, fiscalPeriods, versions, events: played, until: until ?? null, seconds: Math.round((performance.now() - started) / 1000) }
}
