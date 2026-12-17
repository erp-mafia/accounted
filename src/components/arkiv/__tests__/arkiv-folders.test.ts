/**
 * Arkiv as a desktop of folders: the address says which folder is open, its
 * name is then the title under Arkiv, and a plain click opens one without
 * asking the server for a page.
 */
import { createElement, type MouseEvent, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInLocale } from '@/tests/i18n-render'
import { markupText } from '@/tests/markup-text'
import { folderHref } from '@/lib/arkiv/folders'

const state = vi.hoisted(() => ({ search: '' }))

vi.mock('next/link', () => ({
  default: ({ href, children, className }: { href: string; children: ReactNode; className?: string }) => createElement('a', { href, className }, children),
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(state.search),
  usePathname: () => '/arkiv',
  useRouter: () => ({ push: () => {} }),
}))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))

const { ArkivHome } = await import('../ArkivHome')
const { openInPlace } = await import('../ArkivFolders')
const { Folder } = await import('@/components/skills/Folder')
const { useDayHeading } = await import('@/components/dashboard/DoneDays')

/** The top bar's way back and title. */
function bar(search: string, locale: 'sv' | 'en' = 'sv') {
  state.search = search
  const html = renderInLocale(createElement(ArkivHome), locale)
  return {
    title: markupText(html.match(/<h1[^>]*>.*?<\/h1>/)?.[0] ?? ''),
    up: /<a href="\/arkiv"/.test(html),
  }
}

describe('the open folder is the one the address names', () => {
  it('is titled with the folder, under Arkiv', () => {
    expect(bar('folder=agreements')).toEqual({ title: 'Avtal', up: true })
    expect(bar('folder=agreements', 'en')).toEqual({ title: 'Agreements', up: true })
  })

  it('is the desktop with no folder, or one that does not exist', () => {
    expect(bar('')).toEqual({ title: 'Arkiv', up: false })
    expect(bar('folder=nope')).toEqual({ title: 'Arkiv', up: false })
  })

  it('a search covers the whole archive, so it is never titled with the folder it started in', () => {
    expect(bar('folder=agreements&q=hyra')).toEqual({ title: 'Arkiv', up: false })
  })
})

describe('openInPlace', () => {
  const pushState = vi.fn()
  const scrollTo = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('window', { history: { pushState }, scrollTo })
    vi.stubGlobal('document', { getElementById: () => ({ scrollTo }) })
  })
  afterEach(() => vi.unstubAllGlobals())

  const click = (over: Partial<MouseEvent<HTMLAnchorElement>> = {}) => {
    const preventDefault = vi.fn()
    openInPlace({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, currentTarget: { href: folderHref('agreements') }, preventDefault, ...over } as unknown as MouseEvent<HTMLAnchorElement>)
    return preventDefault
  }

  it('a plain click moves the address and takes the page to its top', () => {
    expect(click()).toHaveBeenCalledOnce()
    expect(pushState).toHaveBeenCalledWith(null, '', '/arkiv?folder=agreements')
    expect(scrollTo).toHaveBeenCalledTimes(2)
  })

  it('a click for a new tab or window is left to the browser', () => {
    for (const over of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      expect(click(over)).not.toHaveBeenCalled()
    }
    expect(pushState).not.toHaveBeenCalled()
  })
})

describe('Folder', () => {
  it('holds as many papers as it is given, three unless told', () => {
    const spans = (papers?: 1 | 2 | 3) => renderInLocale(createElement(Folder, { hue: 34, papers }), 'sv').split('<span').length - 1
    // The folder itself, its back and its front, then the papers.
    expect([spans(1), spans(2), spans(3), spans()]).toEqual([4, 5, 6, 6])
  })
})

describe('an open folder heads the days its documents were added as Gjort heads its days', () => {
  const heading = (day: string, locale: 'sv' | 'en' = 'sv') => {
    function Heading() {
      return createElement('span', null, useDayHeading('2026-12-17')(day))
    }
    return markupText(renderInLocale(createElement(Heading), locale))
  }

  it('says today and yesterday in words, a day of this year by its weekday, an older one by its date', () => {
    expect(heading('2026-12-17')).toBe('I dag, torsdag 17 december')
    expect(heading('2026-12-16')).toBe('I går, onsdag 16 december')
    expect(heading('2026-12-14')).toBe('Måndag 14 december')
    expect(heading('2025-10-03')).toBe('2025-10-03')
    expect(heading('2026-12-14', 'en')).toBe('Monday 14 December')
  })
})
