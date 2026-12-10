import { describe, expect, it } from 'vitest'
import { ENTITY_TYPES } from '@/lib/company/entity-type'
import { getLibrarySections, getReport } from '../catalog'
import { yearDocumentHref, yearDocumentReports } from '../year-documents'

const slugs = (entityType: Parameters<typeof yearDocumentReports>[0]) =>
  yearDocumentReports(entityType).map((r) => r.slug)

describe('yearDocumentReports (a closed year’s documents per legal form)', () => {
  it('gives an aktiebolag and an ekonomisk förening the årsredovisning and the INK2', () => {
    expect(slugs('aktiebolag')).toEqual(['arsredovisning', 'ink2-declaration'])
    expect(slugs('ekonomisk_forening')).toEqual(['arsredovisning', 'ink2-declaration'])
  })

  it('gives an enskild firma the NE-bilaga and no årsredovisning', () => {
    expect(slugs('enskild_firma')).toEqual(['ne-declaration'])
  })

  it('gives an ideell förening the förenklat årsbokslut and the INK3', () => {
    expect(slugs('ideell_forening')).toEqual(['forenklat-arsbokslut', 'ink3-declaration'])
  })

  it('offers nothing while the form is unknown', () => {
    expect(yearDocumentReports(undefined)).toEqual([])
  })

  it('offers each form only documents Rapporter lists for it', () => {
    for (const form of ENTITY_TYPES) {
      const library = new Set(getLibrarySections(form, true, true).flatMap((s) => s.items.map((i) => i.slug)))
      for (const slug of slugs(form)) expect(library.has(slug), `${form}: ${slug}`).toBe(true)
    }
  })
})

describe('yearDocumentHref', () => {
  const period = { id: 'fp-2025', period_end: '2025-12-31' }

  it('opens a document with a page of its own on the year by ?period=', () => {
    expect(yearDocumentHref(getReport('arsredovisning')!, period)).toBe(
      '/bookkeeping/year-end/arsredovisning?period=fp-2025',
    )
    expect(yearDocumentHref(getReport('forenklat-arsbokslut')!, period)).toBe(
      '/bookkeeping/year-end/forenklat-arsbokslut?period=fp-2025',
    )
  })

  it('opens a declaration on the year by a window on its last day', () => {
    expect(yearDocumentHref(getReport('ink2-declaration')!, period)).toBe(
      '/reports/ink2-declaration?from_date=2025-12-31&to_date=2025-12-31',
    )
    expect(yearDocumentHref(getReport('ne-declaration')!, period)).toBe(
      '/reports/ne-declaration?from_date=2025-12-31&to_date=2025-12-31',
    )
    expect(yearDocumentHref(getReport('ink3-declaration')!, period)).toBe(
      '/reports/ink3-declaration?from_date=2025-12-31&to_date=2025-12-31',
    )
  })
})
