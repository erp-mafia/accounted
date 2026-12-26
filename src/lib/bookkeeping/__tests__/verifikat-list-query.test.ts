import { describe, it, expect } from 'vitest'
import {
  DEFAULT_VERIFIKAT_LIST_QUERY,
  dateBoundFromShorthand,
  readVerifikatListQuery,
  writeVerifikatListQuery,
  type VerifikatListQuery,
} from '../verifikat-list-query'

/**
 * The verifikat list keeps its view in the address of /bookkeeping
 * (crm#1998): the filters, the search and the page came back empty after
 * opening a verifikat and pressing Back, because they lived only in the
 * list's component state.
 */
const PERIOD = '11111111-2222-3333-4444-555555555555'

const read = (query: string) => readVerifikatListQuery(new URLSearchParams(query))

const view = (patch: Partial<VerifikatListQuery>): VerifikatListQuery => ({
  ...DEFAULT_VERIFIKAT_LIST_QUERY,
  ...patch,
})

describe('readVerifikatListQuery', () => {
  it('reads plain /bookkeeping as the default view', () => {
    expect(read('')).toEqual(DEFAULT_VERIFIKAT_LIST_QUERY)
  })

  it('reads every key of the view', () => {
    expect(
      read(`series=B&from=2026-01-01&to=2026-03-31&q=hyra&corrections=hide&missing=true&scope=${PERIOD}&page=3`),
    ).toEqual({
      mode: 'committed',
      series: 'B',
      dateFrom: '2026-01-01',
      dateTo: '2026-03-31',
      createdFrom: '',
      createdTo: '',
      search: 'hyra',
      correctionView: 'hide',
      missingOnly: true,
      includeImported: false,
      who: null,
      visitScope: { periodId: PERIOD },
      page: 2,
    })
    expect(read('missing=true&imported=true').includeImported).toBe(true)
    expect(read('status=draft').mode).toBe('drafts')
    expect(read('scope=all').visitScope).toEqual({ periodId: null })
    expect(read('corrections=all').correctionView).toBe('all')
  })

  it('reads the Skapad days, on posted verifikat and never beside the saknade-underlag filter', () => {
    expect(read('created_from=2026-12-01&created_to=2026-12-21')).toMatchObject({ createdFrom: '2026-12-01', createdTo: '2026-12-21' })
    expect(read('created_from=2026-12-01&missing=true')).toMatchObject({ createdFrom: '', missingOnly: true })
    expect(read('created_to=2026-12-21&status=draft').createdTo).toBe('')
    expect(read('created_from=2026-02-31').createdFrom).toBe('')
  })

  it('leaves what it cannot read at the default', () => {
    expect(
      read('status=posted&series=AB&from=2026-02-31&to=31/03/2026&corrections=x&missing=1&scope=nope&page=0'),
    ).toEqual(DEFAULT_VERIFIKAT_LIST_QUERY)
    expect(read('series=1').series).toBeNull()
    expect(read('page=-2').page).toBe(0)
    expect(read('page=2.5').page).toBe(0)
  })

  it('never reads the saknade-underlag filter into the Utkast view', () => {
    expect(read('status=draft&missing=true').missingOnly).toBe(false)
  })

  it('reads the imported verifikat only beside the saknade-underlag filter', () => {
    expect(read('imported=true').includeImported).toBe(false)
    expect(read('status=draft&missing=true&imported=true').includeImported).toBe(false)
  })

  it('takes a lower-case series letter as the letter', () => {
    expect(read('series=k').series).toBe('K')
  })

  it('trims the search text', () => {
    expect(read('q=%20%20hyra%20').search).toBe('hyra')
  })

  it("reads Hem's link (missingUnderlag=true) as the filter over all years", () => {
    expect(read('missingUnderlag=true')).toEqual(view({ missingOnly: true, visitScope: { periodId: null } }))
  })

  it("reads the bokslut preflight's link (gaps=<id>) as a visit on that year", () => {
    expect(read(`gaps=${PERIOD}`)).toEqual(view({ visitScope: { periodId: PERIOD } }))
    expect(read('gaps=not-a-uuid').visitScope).toBeNull()
  })

  it('lets the written scope win over an arrival key', () => {
    expect(read(`missingUnderlag=true&scope=${PERIOD}`).visitScope).toEqual({ periodId: PERIOD })
    expect(read(`gaps=${PERIOD}&scope=all`).visitScope).toEqual({ periodId: null })
  })

  it('reads the filter turned on inside the list without widening the year', () => {
    expect(read('missing=true')).toEqual(view({ missingOnly: true }))
  })

  it('reads the who filter on the posted verifikat only, and never beside saknade underlag', () => {
    expect(read('who=person').who).toBe('person')
    expect(read('who=automatic').who).toBe('automatic')
    expect(read('who=corrections').who).toBe('corrections')
    expect(read('who=everyone').who).toBeNull()
    expect(read('status=draft&who=person').who).toBeNull()
    // The list query cannot narrow the saknade-underlag set: the filter keeps it.
    expect(read('who=person&missing=true')).toEqual(view({ missingOnly: true }))
  })
})

describe('writeVerifikatListQuery', () => {
  it('writes nothing for the default view', () => {
    expect(writeVerifikatListQuery('', DEFAULT_VERIFIKAT_LIST_QUERY).toString()).toBe('')
  })

  it('writes each part of the view under its key, the page 1-based', () => {
    const written = writeVerifikatListQuery(
      '',
      view({
        mode: 'drafts',
        series: 'D',
        dateFrom: '2026-01-01',
        dateTo: '2026-06-30',
        search: 'el och vatten',
        correctionView: 'all',
        missingOnly: true,
        visitScope: { periodId: null },
        page: 4,
      }),
    )
    expect(Object.fromEntries(written)).toEqual({
      status: 'draft',
      series: 'D',
      from: '2026-01-01',
      to: '2026-06-30',
      q: 'el och vatten',
      corrections: 'all',
      missing: 'true',
      scope: 'all',
      page: '5',
    })
  })

  it('writes the Skapad days under created_from and created_to, and none in the Utkast view', () => {
    expect(Object.fromEntries(writeVerifikatListQuery('', view({ createdFrom: '2026-12-01', createdTo: '2026-12-21' })))).toEqual({
      created_from: '2026-12-01',
      created_to: '2026-12-21',
    })
    expect(writeVerifikatListQuery('', view({ mode: 'drafts', createdFrom: '2026-12-01' })).toString()).toBe('status=draft')
  })

  it('writes the imported verifikat beside the saknade-underlag filter, and never alone', () => {
    expect(writeVerifikatListQuery('', view({ missingOnly: true, includeImported: true })).get('imported')).toBe('true')
    expect(writeVerifikatListQuery('', view({ includeImported: true })).has('imported')).toBe(false)
  })

  it('keeps parameters that are not the list view', () => {
    const written = writeVerifikatListQuery('copy_from=abc&series=A', view({ series: 'B' }))
    expect(written.get('copy_from')).toBe('abc')
    expect(written.getAll('series')).toEqual(['B'])
  })

  it('writes the who filter for the posted verifikat only', () => {
    expect(writeVerifikatListQuery('', view({ who: 'automatic' })).toString()).toBe('who=automatic')
    expect(writeVerifikatListQuery('', view({ mode: 'drafts', who: 'automatic' })).toString()).toBe('status=draft')
    expect(writeVerifikatListQuery('who=person', DEFAULT_VERIFIKAT_LIST_QUERY).toString()).toBe('')
  })

  it('drops a filter that was cleared', () => {
    expect(writeVerifikatListQuery('series=B&q=hyra&page=2', DEFAULT_VERIFIKAT_LIST_QUERY).toString()).toBe('')
  })

  it('replaces the arrival keys with the keys the list reads back the same way', () => {
    const arrived = read('missingUnderlag=true')
    const written = writeVerifikatListQuery('missingUnderlag=true', arrived)
    expect(written.has('missingUnderlag')).toBe(false)
    expect(read(written.toString())).toEqual(arrived)

    // The filter turned off again while the all-years visit lasts: the
    // address keeps the visit, not the filter.
    const off = writeVerifikatListQuery(written, { ...arrived, missingOnly: false })
    expect(read(off.toString())).toEqual(view({ visitScope: { periodId: null } }))
  })

  it('round-trips every view through the address', () => {
    const views: VerifikatListQuery[] = [
      DEFAULT_VERIFIKAT_LIST_QUERY,
      view({ series: 'K', page: 1 }),
      view({ mode: 'drafts', search: 'faktura 1042' }),
      view({ dateFrom: '2025-07-01', correctionView: 'hide', visitScope: { periodId: PERIOD } }),
      view({ missingOnly: true, visitScope: null }),
      view({ who: 'corrections', page: 2 }),
    ]
    for (const v of views) {
      expect(read(writeVerifikatListQuery('', v).toString())).toEqual(v)
    }
  })
})

describe('dateBoundFromShorthand', () => {
  it('reads a year-month as its first day for Från and its last day for Till', () => {
    expect(dateBoundFromShorthand('2026-03', 'from')).toBe('2026-03-01')
    expect(dateBoundFromShorthand('2026-03', 'to')).toBe('2026-03-31')
    expect(dateBoundFromShorthand(' 2026-2 ', 'to')).toBe('2026-02-28')
    expect(dateBoundFromShorthand('2024-02', 'to')).toBe('2024-02-29')
    expect(dateBoundFromShorthand('2026-12', 'to')).toBe('2026-12-31')
  })

  it('reads a bare year as its first and last day', () => {
    expect(dateBoundFromShorthand('2026', 'from')).toBe('2026-01-01')
    expect(dateBoundFromShorthand('2026', 'to')).toBe('2026-12-31')
  })

  it('reads nothing else: a whole date, a month that does not exist, a year out of range, other text', () => {
    for (const text of ['2026-03-15', '2026-13', '2026-0', '1800', '26-03', 'mars', '']) {
      expect(dateBoundFromShorthand(text, 'from'), text).toBeNull()
      expect(dateBoundFromShorthand(text, 'to'), text).toBeNull()
    }
  })
})
