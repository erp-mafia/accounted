import { describe, expect, it } from 'vitest'
import type { TaxDeadlineType } from '@/types'
import { deadlineHref, type DeadlineCompany } from '../deadline-href'

const AB: DeadlineCompany = {
  entityType: 'aktiebolag',
  fiscalPeriods: [
    { id: 'fy-2027', period_start: '2027-01-01', period_end: '2027-12-31' },
    { id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31' },
    { id: 'fy-2025', period_start: '2025-01-01', period_end: '2025-12-31' },
  ],
  today: '2026-12-29',
}
const href = (type: TaxDeadlineType | null, period: string | null, company: Partial<DeadlineCompany> = {}) =>
  deadlineHref({ tax_deadline_type: type, tax_period: period }, { ...AB, ...company })

describe('deadlineHref', () => {
  it('opens Moms on the period the deadline names, at every cadence', () => {
    expect(href('moms_quarterly', '2026-Q4')).toBe('/reports/vat-declaration?tax_period=2026-Q4')
    expect(href('moms_monthly', '2026-11')).toBe('/reports/vat-declaration?tax_period=2026-11')
    expect(href('moms_yearly', '2025/2026')).toBe('/reports/vat-declaration?tax_period=2025%2F2026')
    expect(href('moms_quarterly', null)).toBe('/reports/vat-declaration')
  })

  it.each<[TaxDeadlineType, string]>([
    ['arbetsgivardeklaration', '/salary'],
    ['skatteinbetalning', '/skattekonto'],
    ['f_skatt', '/skattekonto'],
    ['kvarskatt', '/skattekonto'],
    ['fyllnadsinbetalning', '/skattekonto'],
    ['periodisk_sammanstallning', '/reports/periodisk-sammanstallning'],
    ['oss_quarterly', '/reports/oss-underlag'],
    ['rot_rut_begaran', '/invoices/rot-rut'],
  ])('leads %s to %s', (type, page) => {
    expect(href(type, '2026-12')).toBe(page)
  })

  it('opens the income return the form files, on the year it is for', () => {
    expect(href('inkomstdeklaration_ab', '2025')).toBe('/reports/ink2-declaration?from_date=2025-01-01&to_date=2025-12-31')
    expect(href('inkomstdeklaration_ef', '2026', { entityType: 'enskild_firma' })).toBe('/reports/ne-declaration?from_date=2026-01-01&to_date=2026-12-31')
    // The year is not in Accounted: the report opens on the one it picks itself.
    expect(href('inkomstdeklaration_ab', '2023')).toBe('/reports/ink2-declaration')
  })

  it('opens the year-end document on its year, a broken one by the year it ends in', () => {
    expect(href('arsredovisning', '2025')).toBe('/bookkeeping/year-end/arsredovisning?period=fy-2025')
    const broken = [{ id: 'fy-broken', period_start: '2025-07-01', period_end: '2026-06-30' }]
    expect(href('arsredovisning', '2025/2026', { fiscalPeriods: broken })).toBe('/bookkeeping/year-end/arsredovisning?period=fy-broken')
    expect(href('forenklat_arsbokslut', '2025', { entityType: 'ideell_forening' })).toBe('/bookkeeping/year-end/forenklat-arsbokslut?period=fy-2025')
  })

  it('leads to the list where Accounted has no page for it: another form, a date someone wrote in, an årsstämma', () => {
    // A bostadsrättsförening's income return is prepared outside Accounted; its årsredovisning is not.
    expect(href('inkomstdeklaration_ekonomisk_forening', '2025', { entityType: 'bostadsrattsforening' })).toBe('/deadlines')
    expect(href('arsredovisning_ekonomisk_forening', '2025', { entityType: 'bostadsrattsforening' })).toBe('/bookkeeping/year-end/arsredovisning?period=fy-2025')
    expect(href('arsredovisning', '2025', { entityType: 'enskild_firma' })).toBe('/deadlines')
    expect(href('inkomstdeklaration_ab', '2025', { entityType: null })).toBe('/deadlines')
    expect(href('arsstamma', '2025')).toBe('/deadlines')
    expect(href(null, null)).toBe('/deadlines')
  })
})
