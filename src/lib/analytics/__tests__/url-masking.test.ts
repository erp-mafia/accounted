/**
 * The search text a list keeps in its address (?q=, lib/navigation/list-view-query.ts)
 * and the org numbers in the addresses analytics would send: the pure masks
 * in client.ts. What the real posthog-js sends for a page and a referrer that
 * carry a search is followed in exception-redaction.test.ts, the one file
 * here that loads the SDK (it keeps the first window it finds).
 */
import { describe, it, expect } from 'vitest'
import { bookingScreenHref } from '@/lib/bookkeeping/booking-screen'
import { toBookListHref, TO_BOOK_RETURN_PARAM } from '@/lib/bookkeeping/to-book'
import { LIST_SEARCH_KEY } from '@/lib/navigation/list-view-query'
import { maskPersonalQueryParameters, maskPersonalUrls, PERSONAL_QUERY_PARAMETERS } from '../client'

describe('PERSONAL_QUERY_PARAMETERS', () => {
  it('holds the list search parameter beside the org numbers', () => {
    expect(PERSONAL_QUERY_PARAMETERS).toContain(LIST_SEARCH_KEY)
    expect(PERSONAL_QUERY_PARAMETERS).toEqual(expect.arrayContaining(['org_number', 'personnummer', 'personal_number']))
  })
})

describe('maskPersonalUrls', () => {
  it('masks the addresses and the referrer of an event and its person properties', () => {
    const result = maskPersonalUrls({
      uuid: 'u1',
      event: '$identify',
      properties: {
        $current_url: 'https://app.example.test/invoices?status=draft&q=Kalle',
        $referrer: 'https://app.example.test/bookkeeping?q=Anna&page=2',
        report: 'customers',
      },
      $set_once: { $initial_referrer: 'https://app.example.test/invoices?q=Kalle' },
    } as never)!

    expect(result.properties.$current_url).toBe('https://app.example.test/invoices?status=draft&q=<masked>')
    expect(result.properties.$referrer).toBe('https://app.example.test/bookkeeping?q=<masked>&page=2')
    expect(result.properties.report).toBe('customers')
    expect(result.$set_once?.$initial_referrer).toBe('https://app.example.test/invoices?q=<masked>')
  })

  it('masks the link a recorded click went to', () => {
    const result = maskPersonalUrls({
      uuid: 'u1',
      event: '$autocapture',
      properties: {
        $elements_chain: 'a:attr__href="/invoices?status=draft&q=Kalle"nth-child="1";nav:nth-child="2"',
        $elements: [{ tag_name: 'a', attr__href: '/articles?q=Anna' }],
      },
    } as never)!

    expect(result.properties.$elements_chain).toBe('a:attr__href="/invoices?status=draft&q=<masked>"nth-child="1";nav:nth-child="2"')
    expect(result.properties.$elements).toEqual([{ tag_name: 'a', attr__href: '/articles?q=<masked>' }])
  })

  it('leaves a replay snapshot to the SDK and passes a missing event through', () => {
    const snapshot = { uuid: 'u1', event: '$snapshot', properties: { $snapshot_data: [{ href: 'kept' }] } }
    expect(maskPersonalUrls(snapshot as never)).toBe(snapshot)
    expect(maskPersonalUrls(null)).toBeNull()
  })
})

describe('maskPersonalQueryParameters', () => {
  it('masks the search inside the address the booking screen returns to', () => {
    expect(PERSONAL_QUERY_PARAMETERS).toContain(TO_BOOK_RETURN_PARAM)
    const href = bookingScreenHref({ kind: 'transaction', transactionId: 'tx-1', account: null }, toBookListHref('all', { search: 'Kalle' }))
    expect(href).toContain('Kalle')
    expect(maskPersonalQueryParameters(href)).toBe('/bokfor?transaktion=tx-1&tillbaka=<masked>')
  })

  it('masks the org numbers as the SDK does, and leaves other parameters and texts alone', () => {
    expect(maskPersonalQueryParameters('/customers/new?org_number=x&personnummer=y&personal_number=z'))
      .toBe('/customers/new?org_number=<masked>&personnummer=<masked>&personal_number=<masked>')
    expect(maskPersonalQueryParameters('/bookkeeping?series=A&page=2')).toBe('/bookkeeping?series=A&page=2')
    // Only a query parameter: a word "q=" in running text or a parameter ending in q is not one.
    expect(maskPersonalQueryParameters('faq=1 and q=2')).toBe('faq=1 and q=2')
    expect(maskPersonalQueryParameters('/x?faq=1')).toBe('/x?faq=1')
  })
})
