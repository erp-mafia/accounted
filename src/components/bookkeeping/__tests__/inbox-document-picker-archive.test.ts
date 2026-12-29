/**
 * The underlag picker's "Arkiv" tab: an archived document on no verifikat is
 * found and linked itself. It was in neither tab: "Inkorg" holds what is open
 * in the inbox, and "Andra verifikat" what another verifikat holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, json, press, textOf, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

const toast = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/use-toast', () => ({ toast, useToast: () => ({ toast }) }))
vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})

import InboxDocumentPicker from '@/components/bookkeeping/InboxDocumentPicker'
import { LoadError } from '@/components/ui/empty-state'
import { SegmentedControl } from '@/components/ui/segmented-control'

const nothing = () => {}
const ARCHIVED = {
  document_id: 'loose', created_at: '2026-12-16T08:00:00Z', file_name: 'faktura-1.pdf', mime_type: 'application/pdf', title: 'Leverantörsfaktura',
  document_date: '2026-12-15', counterparty: 'Leverantören AB', amount: 125, currency: 'SEK', linked: { journal_entry_id: null, voucher: null },
}

let arkivAnswer: () => Response
let reads: string[]
let links: Array<{ url: string; body: Record<string, unknown> }>

beforeEach(() => {
  toast.mockClear()
  reads = []
  links = []
  arkivAnswer = () => json(200, { data: [ARCHIVED] })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method) {
      links.push({ url, body: JSON.parse(String(init.body)) })
      return json(200, { data: {} })
    }
    reads.push(url)
    return url.includes('/api/arkiv/documents') ? arkivAnswer() : json(200, { data: [] })
  })
})
afterEach(() => vi.unstubAllGlobals())

const settle = (page: Page) => page.act(() => new Promise((resolve) => setTimeout(resolve, 0)))
const tabs = (page: Page) => drawn(page.current).find((el) => el.type === SegmentedControl)
async function openArchive(page: Page) {
  await page.act(() => tabs(page)!.props.onChange('archive'))
  await settle(page)
}
const pressRow = (page: Page, text: string) =>
  page.act(() => drawn(page.current).find((el) => el.type === 'button' && textOf(el).includes(text))!.props.onClick())

describe('InboxDocumentPicker: Arkiv', () => {
  it('links the archived document itself to the verifikat, not a copy', async () => {
    const onLinked = vi.fn()
    const page = await renderHook(() => InboxDocumentPicker({ open: true, onClose: nothing, journalEntryId: 'v', onLinked }), undefined)
    await openArchive(page)
    expect(reads.at(-1)).toBe('/api/arkiv/documents?limit=100&loose=true')
    await pressRow(page, 'faktura-1.pdf')
    expect(links).toEqual([{ url: '/api/documents/loose/link', body: { journal_entry_id: 'v' } }])
    expect(onLinked).toHaveBeenCalledExactlyOnceWith(['v'])
    await page.unmount()
  })

  it('searches the whole archive on the server', async () => {
    const page = await renderHook(() => InboxDocumentPicker({ open: true, onClose: nothing, journalEntryId: 'v' }), undefined)
    await openArchive(page)
    await type(page, 'picker_linked_search_placeholder', 'text på sidan')
    await page.act(() => new Promise((resolve) => setTimeout(resolve, 350)))
    expect(new URLSearchParams(reads.at(-1)!.split('?')[1]).get('q')).toBe('text på sidan')
    // Matched on page text by the server: not filtered away again on its name.
    expect(drawn(page.current).some((el) => el.type === 'button' && textOf(el).includes('faktura-1.pdf'))).toBe(true)
    await page.unmount()
  })

  it('gives the first of several verifikat the document and the rest a copy', async () => {
    const page = await renderHook(() => InboxDocumentPicker({ open: true, onClose: nothing, journalEntryIds: ['v1', 'v2'] }), undefined)
    await openArchive(page)
    await pressRow(page, 'faktura-1.pdf')
    expect(links).toEqual([])
    await press(page, 'picker_sweep_attach')
    await settle(page)
    expect(links.map((l) => l.body)).toEqual([
      { journal_entry_id: 'v1', copy: false },
      { journal_entry_id: 'v2', copy: true },
    ])
    await page.unmount()
  })

  it('says that the archive could not be read, never that it is empty', async () => {
    arkivAnswer = () => json(500, { error: 'boom' })
    const page = await renderHook(() => InboxDocumentPicker({ open: true, onClose: nothing, journalEntryId: 'v' }), undefined)
    await openArchive(page)
    const error = drawn(page.current).find((el) => el.type === LoadError)!
    arkivAnswer = () => json(200, { data: [ARCHIVED] })
    await page.act(() => error.props.onRetry())
    await settle(page)
    expect(drawn(page.current).some((el) => el.type === LoadError)).toBe(false)
    expect(drawn(page.current).some((el) => el.type === 'button' && textOf(el).includes('faktura-1.pdf'))).toBe(true)
    await page.unmount()
  })

  it('keeps "Andra verifikat" to what another verifikat holds, and says when it could not be read', async () => {
    const onVerifikat = (id: string, file_name: string) => ({ ...ARCHIVED, document_id: id, file_name, linked: { journal_entry_id: id, voucher: 'A1' } })
    arkivAnswer = () => json(200, { data: [ARCHIVED, onVerifikat('v', 'egen.pdf'), onVerifikat('other', 'annan.pdf')] })
    const page = await renderHook(() => InboxDocumentPicker({ open: true, onClose: nothing, journalEntryId: 'v' }), undefined)
    await page.act(() => tabs(page)!.props.onChange('linked'))
    await settle(page)
    expect(reads.at(-1)).toBe('/api/arkiv/documents?limit=100')
    const shown = (name: string) => drawn(page.current).some((el) => el.type === 'button' && textOf(el).includes(name))
    expect([shown('faktura-1.pdf'), shown('egen.pdf'), shown('annan.pdf')]).toEqual([false, false, true])
    arkivAnswer = () => json(500, { error: 'boom' })
    await openArchive(page)
    await page.act(() => tabs(page)!.props.onChange('linked'))
    await settle(page)
    expect(drawn(page.current).some((el) => el.type === LoadError)).toBe(true)
    await page.unmount()
  })

  it('offers only the Inkorg where the verifikat does not exist yet', async () => {
    const page = await renderHook(() => InboxDocumentPicker({ open: true, onClose: nothing, onSelect: nothing }), undefined)
    expect(tabs(page)).toBeUndefined()
    await page.unmount()
  })
})
