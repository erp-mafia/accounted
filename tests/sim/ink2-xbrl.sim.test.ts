/**
 * The INK2 of each closed year as the XBRL instance for Skatteverket's API
 * Inkomstdeklaration 2-4 (lib/reports/income-tax-xbrl), against the answer
 * key: the figures ink2.sim.test.ts checks in the declaration, read back from
 * the instance by the elements Skatteverket's workbook gives their fields.
 * Whole kronor with the öre dropped, so a figure may sit one krona from the key.
 */
import { describe, expect, it } from 'vitest'
import { buildInk2Xbrl } from '@/lib/reports/income-tax-xbrl/ink2-xbrl'
import { parseInstance } from '@/lib/reports/income-tax-xbrl/__tests__/parse-instance'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { loadSimCompany } from './company'

const { state, plan, key, supabase } = loadSimCompany()

const closedYears = plan.events.flatMap((event) => (event.type === 'year_end' ? [event.year] : []))

function expectKronor(actual: number, expected: number): void {
  expect(Math.abs(actual - expected), `${actual} against ${expected}`).toBeLessThanOrEqual(1)
}

describe.each(closedYears)('INK2 XBRL %i', (year) => {
  const figures = key.years[year]
  const instance = async () => {
    const declaration = await generateINK2Declaration(supabase, state.companyId, state.fiscalPeriods[year])
    return { declaration, parsed: parseInstance(buildInk2Xbrl(declaration)) }
  }

  it('carries the statements under the räkenskapsschema elements', async () => {
    const { parsed } = await instance()
    const value = (name: string) => Number(parsed.facts.find((fact) => fact.name === name)?.value ?? 0)
    expectKronor(value('MaskinerInventarierOvrigaMateriellaAnlaggningstillgangar'), figures.tangibleAssets)
    expectKronor(value('LagerFardigaVarorHandelsvaror'), figures.stock)
    expectKronor(value('Kundfordringar'), figures.receivables)
    expectKronor(value('KassaBank'), figures.cash)
    expectKronor(value('BundetEgetKapital'), figures.shareCapital)
    expectKronor(value('FrittEgetKapital'), figures.retainedEarnings + figures.result)
    expectKronor(value('Leverantorsskulder'), figures.supplierPayables)
    expectKronor(value('Skatteskulder'), figures.corporateTaxLiability + figures.pensionTaxLiability)
    expectKronor(value('KortfristigaSkulderOvrigaForetagAgarintresseOvrigaKortfristigaSkulder'), figures.vatLiability + figures.payrollLiabilities)
    expectKronor(value('UpplupnaKostnaderForutbetaldaIntakter'), figures.accruedVacation)
    expectKronor(value('Nettoomsattning'), figures.revenue)
    expectKronor(value('HandelsvarorKostnader'), figures.stockChange)
    expectKronor(value('OvrigaExternaKostnader'), figures.externalCosts)
    expectKronor(value('Personalkostnader'), figures.personnelCosts)
    expectKronor(value('AvskrivningarNedskrivningarMateriellaImmateriellaAnlaggningstillgangar'), figures.depreciation)
    expectKronor(value('SkattPeriodensResultatOvrigaSkattekostnader'), figures.corporateTax)
    expectKronor(value('AretsResultat'), figures.result)
  })

  it('carries the tax adjustments, the överskott and the underlag för särskild löneskatt', async () => {
    const { parsed } = await instance()
    const value = (name: string) => Number(parsed.facts.find((fact) => fact.name === name)?.value ?? 0)
    expectKronor(value('SkattPeriodensResultatInteSkattemassigtAvdragsgill'), figures.corporateTax)
    expect(value('AndraBokfordaKostnaderInteSkattemassigtAvdragsgilla')).toBe(figures.nonDeductibleCosts)
    expect(value('PositivtUnderlagForSarskildLoneskattPaPensionskostnader')).toBe(figures.pensionCosts)
    expect(parsed.facts.some((fact) => fact.name === 'NegativtUnderlagForSarskildLoneskattPaPensionskostnader')).toBe(false)
    expectKronor(value('OverskottAvNaringsverksamhet'), figures.resultBeforeTax + figures.nonDeductibleCosts)
    expectKronor(value('OverskottEllerUnderskott'), figures.resultBeforeTax + figures.nonDeductibleCosts)
  })

  it('names the company and the räkenskapsår of the declaration', async () => {
    const { declaration, parsed } = await instance()
    const value = (name: string) => parsed.facts.find((fact) => fact.name === name)?.value
    expect(value('Organisationsnummer')).toBe((declaration.companyInfo.orgNumber ?? '').replace('-', ''))
    expect(value('RakenskapsarForstaDag')).toBe(declaration.fiscalYear.start)
    expect(value('RakenskapsarSistaDag')).toBe(declaration.fiscalYear.end)
    expect(parsed.contexts.balans0?.period).toEqual({ instant: declaration.fiscalYear.end })
  })
})
