import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { ListPageSkeleton } from '../ListPageSkeleton'

const nav = vi.hoisted(() => ({ pathname: '/invoices' }))
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

const render = (props: Parameters<typeof ListPageSkeleton>[0]) => renderToStaticMarkup(createElement(ListPageSkeleton, props))

describe('ListPageSkeleton', () => {
  beforeEach(() => {
    nav.pathname = '/invoices'
  })

  it("draws the list in the lists' own cells, so a row is as tall as the row it stands in for", () => {
    const html = render({ rows: 3 })
    expect(html.match(/<tr/g)).toHaveLength(4)
    expect(html).toContain(TH_CLASS.split(' ')[0])
    expect(html).toContain(TD_CLASS.split(' ')[0])
  })

  it('draws the list on its own route', () => {
    expect(render({ route: '/invoices' })).toContain('<table')
    expect(render({ route: ['/quotes', '/invoices'] })).toContain('<table')
  })

  it('draws only the top bar on a page below the list: a record is not a list', () => {
    nav.pathname = '/invoices/recurring'
    const html = render({ route: '/invoices' })
    expect(html).not.toContain('<table')
    expect(html).toContain('page-header')
  })
})
