import { describe, expect, it } from 'vitest'
import { equitySpecificationTable, type EquitySpecificationYear } from '../../equity-specification'
import { equityTableOnScreen } from '../directors-report-equity'

function year(overrides: Partial<EquitySpecificationYear> = {}): EquitySpecificationYear {
  return {
    fiscal_period_id: 'fy-2026',
    name: '2026',
    period_start: '2026-01-01',
    period_end: '2026-12-31',
    derived: false,
    unclassified: [],
    posts: [
      { concept: 'Aktiekapital', label: 'Aktiekapital', bound: true, opening: 25000, movements: {}, closing: 25000 },
      {
        concept: 'BalanseratResultat',
        label: 'Balanserat resultat',
        bound: false,
        opening: 91927,
        movements: { resultatdisposition: 333400, utdelning: -60000 },
        closing: 365327,
      },
      {
        concept: 'AretsResultatEgetKapital',
        label: 'Årets resultat',
        bound: false,
        opening: 333400,
        movements: { resultatdisposition: -333400, arets_resultat: 387674.5 },
        closing: 387674.5,
      },
    ],
    totals: {
      opening: 450327,
      movements: { resultatdisposition: 0, utdelning: -60000, arets_resultat: 387674.5 },
      closing: 778001.5,
    },
    ...overrides,
  }
}

describe('the equity table on the Förvaltningsberättelse step', () => {
  it('is the table the PDF prints, for a K2 and a K3 year and a version locked before their row labels', () => {
    for (const framework of ['k2', 'k3', undefined] as const) {
      expect(equityTableOnScreen(year(), framework)).toEqual(equitySpecificationTable(year(), framework))
    }
    expect(equityTableOnScreen(year(), 'k3').rows.map((row) => row.label)).toEqual([
      'Ingående balans',
      'Balanseras i ny räkning',
      'Utdelning',
      'Årets resultat',
      'Utgående balans',
    ])
  })

  it('prints a movement with no stated total, and no row for a kind the year never moved', () => {
    const moved = year({
      posts: year().posts.map((post) =>
        post.concept === 'Aktiekapital'
          ? { ...post, movements: { omforing: 5000 }, closing: 30000 }
          : post.concept === 'BalanseratResultat'
            ? { ...post, movements: { ...post.movements, omforing: -5000 }, closing: 360327 }
            : post,
      ),
    })
    const table = equityTableOnScreen(moved, 'k2')
    expect(table).toEqual(equitySpecificationTable(moved, 'k2'))
    expect(table.rows.map((row) => row.key)).toEqual(['opening', 'resultatdisposition', 'utdelning', 'omforing', 'arets_resultat', 'closing'])
    expect(table.rows.find((row) => row.key === 'omforing')?.total).toBe(0)
  })

  it('prints a K3 year\'s opening adjustment under its heading, then the adjusted opening balance; a K2 year as before', () => {
    const transition = year({
      posts: year().posts.map((post) =>
        post.concept === 'BalanseratResultat'
          ? { ...post, movements: { andrad_redovisningsprincip: -50000, ...post.movements }, closing: 315327 }
          : post,
      ),
      totals: { ...year().totals, movements: { andrad_redovisningsprincip: -50000, ...year().totals.movements }, closing: 728001.5 },
    })
    for (const framework of ['k2', 'k3', undefined] as const) {
      expect(equityTableOnScreen(transition, framework)).toEqual(equitySpecificationTable(transition, framework))
    }
    const k3 = equitySpecificationTable(transition, 'k3')
    expect(k3.rows.map((row) => row.label)).toEqual([
      'Ingående balans',
      'Justering av ingående balans',
      'Effekt av byte av redovisningsprincip',
      'Justerad ingående balans',
      'Balanseras i ny räkning',
      'Utdelning',
      'Årets resultat',
      'Utgående balans',
    ])
    expect(k3.rows[1]).toMatchObject({ key: 'opening_adjustments', is_heading: true, cells: [] })
    expect(k3.rows[3]).toMatchObject({ key: 'adjusted_opening', cells: [25000, 41927, 333400], total: 400327, is_total: true })
    expect(equitySpecificationTable(transition, 'k2').rows.map((row) => row.key)).toEqual([
      'opening',
      'andrad_redovisningsprincip',
      'resultatdisposition',
      'utdelning',
      'arets_resultat',
      'closing',
    ])
  })

  it('keeps a kind whose stated total is zero, as the PDF does', () => {
    const stated = year({ totals: { ...year().totals, movements: { ...year().totals.movements, nyemission: 0 } } })
    expect(equityTableOnScreen(stated)).toEqual(equitySpecificationTable(stated))
    expect(equityTableOnScreen(stated).rows.some((row) => row.key === 'nyemission')).toBe(true)
  })
})
