/**
 * The full message catalog reaches every client component below
 * AllMessagesProvider, and not through the page: what a server component
 * passes a client one as a prop is written into the HTML, and again into
 * every router.refresh(). For the rest the provider does what it did when the
 * messages came with the page.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { createElement, lazy, type ComponentProps, type ComponentType, type ReactElement } from 'react'
import { renderToPipeableStream } from 'react-dom/server'
import { useMessages, useTranslations } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { AllMessagesProvider } from '../AllMessagesProvider'
import { MessageCatalog } from '../MessageCatalog'

const request = vi.hoisted(() => ({ locale: 'sv' }))
const dynamicOptions = vi.hoisted(() => [] as unknown[])
vi.mock('next-intl/server', () => ({ getLocale: async () => request.locale }))
// Next.js swaps next/dynamic for its App Router build, which is React.lazy
// around the loader; Vitest would get the Pages Router one.
vi.mock('next/dynamic', () => ({
  default: (load: () => Promise<ComponentType>, options: unknown) => {
    dynamicOptions.push(options)
    return lazy(async () => ({ default: await load() }))
  },
}))

const Catalog = MessageCatalog as (props: Omit<ComponentProps<typeof MessageCatalog>, 'children'>) => ReactElement

/** A client component under the provider: one text, and all it was given. */
function Probe({ given }: { given: (messages: unknown) => void }) {
  given(useMessages())
  return createElement('p', null, useTranslations('common')('save'))
}

/** Renders to the end, lazily loaded parts included. */
function render(element: ReactElement): Promise<string> {
  return new Promise((resolve, reject) => {
    let html = ''
    const out = new PassThrough()
    out.on('data', (chunk) => (html += chunk))
    out.on('end', () => resolve(html))
    const { pipe } = renderToPipeableStream(element, { onAllReady: () => pipe(out), onError: reject })
  })
}

beforeEach(() => {
  request.locale = 'sv'
})

describe('AllMessagesProvider', () => {
  it.each([
    ['sv', 'sv'],
    ['en', 'en'],
    ['de', 'sv'],
  ])('writes the language of a request in %s into the page, and no text', async (asked, given) => {
    request.locale = asked
    const element = (await AllMessagesProvider({ children: 'the page' })) as ReactElement<Record<string, unknown>>

    expect(element.type).toBe(MessageCatalog)
    expect(element.props).toEqual({ locale: given, children: 'the page' })
  })
})

describe('MessageCatalog', () => {
  it.each([
    ['sv', sv],
    ['en', en],
  ] as const)('gives client components every text in %s', async (locale, messages) => {
    const given = vi.fn()

    const html = await render(createElement(Catalog, { locale }, createElement(Probe, { given })))

    expect(html).toContain(`<p>${messages.common.save}</p>`)
    expect(given).toHaveBeenLastCalledWith(messages)
  })

  it('brings new messages with every answer from the server, which some pages read their data again on', async () => {
    const given = vi.fn()

    await render(createElement(Catalog, { locale: 'sv' }, createElement(Probe, { given })))
    await render(createElement(Catalog, { locale: 'sv' }, createElement(Probe, { given })))

    const [first, second] = [given.mock.calls.at(0)![0], given.mock.calls.at(-1)![0]]
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
  })

  it('names the file for preloading from the server, with no boundary of its own', () => {
    // { ssr: false } or a loading fallback would put a Suspense boundary
    // around the page, and leave the server's document without texts.
    expect(dynamicOptions).toEqual([undefined, undefined])
  })
})

describe('the catalog files', () => {
  const SOURCE_ROOT = path.resolve(__dirname, '../../..')
  const sources = (fs.readdirSync(SOURCE_ROOT, { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
    .map((file) => [file.split(path.sep).join('/'), fs.readFileSync(path.join(SOURCE_ROOT, file), 'utf8')] as const)
  const matching = (pattern: RegExp) =>
    sources.filter(([, source]) => pattern.test(source)).map(([file]) => file).sort()
  const importing = (name: string) => matching(new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*['"]next-intl(?:/server)?['"]`))

  it('reach client code through the root layout, which passes on a few namespaces, and MessageCatalog alone', () => {
    expect(importing('getMessages')).toEqual(['app/layout.tsx'])
    // Rendered by a server component, this provider takes every message when it is not told which.
    expect(importing('NextIntlClientProvider')).toEqual(['components/providers/MessageCatalog.tsx', 'components/providers/ReportingIntlProvider.tsx'])
    expect(matching(/<ReportingIntlProvider\b/)).toEqual(['app/layout.tsx'])
  })

  it('are imported on demand everywhere: a static import puts one in the script of the page that makes it', () => {
    expect(matching(/^\s*import\s[^()]*?from\s*['"][^'"]*messages\/(?:sv|en)\.json['"]/m)).toEqual([])
  })
})
