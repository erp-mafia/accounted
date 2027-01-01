import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isUnderlag, panelDocument } from '../underlag-panel'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')

const DETAIL = read('../../../app/(dashboard)/bookkeeping/[id]/page.tsx')
const ATTACHMENTS = read('../JournalEntryAttachments.tsx')
const SPLIT = read('../DocumentSplit.tsx')

/**
 * The underlag of a verifikat in a fixed panel. It sat under the lines,
 * folded, and whether a verifikat had one was hard to see; a person checking
 * an agent's bookings scrolled and clicked for every verifikat. Now it stands
 * beside the verifikat on a wide page, shown at once, and stacks under the
 * lines on a narrow one. The repo does not render pages in tests, so the
 * page's shape is pinned, as for the note (voucher-note-visible.test.ts).
 */
describe('panelDocument: which underlag the panel shows', () => {
  const doc = (id: string, struck = false) => ({ id, link_struck_at: struck ? '2026-11-30T10:00:00Z' : null })

  it('shows the first underlag of the verifikat unasked', () => {
    expect(panelDocument([doc('a'), doc('b')], null)?.id).toBe('a')
  })

  it('never shows a struck link unasked: it is not this verifikat underlag', () => {
    expect(panelDocument([doc('a', true), doc('b')], null)?.id).toBe('b')
    expect(panelDocument([doc('a', true)], null)).toBeNull()
  })

  it('never shows an empty file unasked, but does when picked', () => {
    const empty = { ...doc('a'), file_size_bytes: 0 }
    expect(panelDocument([empty, doc('b')], null)?.id).toBe('b')
    expect(panelDocument([empty], null)).toBeNull()
    expect(panelDocument([empty], 'a')?.id).toBe('a')
  })

  it('shows the one the person picked, a struck one too', () => {
    expect(panelDocument([doc('a'), doc('b')], 'b')?.id).toBe('b')
    expect(panelDocument([doc('a', true), doc('b')], 'a')?.id).toBe('a')
  })

  it('falls back when the picked one is no longer listed (replaced, detached)', () => {
    expect(panelDocument([doc('a'), doc('c')], 'b')?.id).toBe('a')
  })

  it('shows nothing for a verifikat with no underlag', () => {
    expect(panelDocument([], null)).toBeNull()
    expect(panelDocument([], 'a')).toBeNull()
  })
})

describe('isUnderlag: what the heading counts', () => {
  it('counts neither a struck link nor an empty file, and a file whose size is not known', () => {
    expect(isUnderlag({ file_size_bytes: 1024 })).toBe(true)
    expect(isUnderlag({ file_size_bytes: null })).toBe(true)
    expect(isUnderlag({ file_size_bytes: 0 })).toBe(false)
    expect(isUnderlag({ file_size_bytes: 1024, link_struck_at: '2026-11-30T10:00:00Z' })).toBe(false)
  })

  it('says on the row that the file is empty', () => {
    expect(ATTACHMENTS).toContain("t('empty_file_badge')")
    expect(ATTACHMENTS).toContain("t('empty_file_note')")
  })
})

describe('the verifikat page: the underlag panel', () => {
  it('lays the page out as the booking screen does: the underlag left, the person\'s split, from a 960px wide page', () => {
    expect(DETAIL).toContain('const documentSplit = useDocumentSplit()')
    expect(DETAIL).toContain("className={cn('grid grid-cols-1 gap-8', DOCUMENT_SPLIT_GRID.container, '@min-[960px]:grid-rows-[auto_1fr]')}")
    expect(DETAIL).toContain('<DocumentSplitDivider split={documentSplit} from="container" gap={8} />')
    expect(SPLIT).toContain("container: 'hidden @min-[960px]:pointer-fine:block'")
    expect(SPLIT).toMatch(/container:\s*'@min-\[960px\]:grid-cols-\[minmax\(0,1fr\)_minmax\(0,clamp\(560px,45%,680px\)\)\]/)
  })

  it('keeps the panel in view, the full height beside the facts and the lines', () => {
    const start = DETAIL.indexOf('{/* Underlag: linked invoices')
    expect(start).toBeGreaterThan(-1)
    const panel = DETAIL.slice(start, DETAIL.indexOf('<DetailSection', start))
    for (const part of ['@min-[960px]:sticky', '@min-[960px]:col-start-1', '@min-[960px]:row-span-2', '@min-[960px]:h-[calc(100dvh-11rem)]', '@min-[960px]:self-start']) {
      expect(panel).toContain(part)
    }
    // What stands under it on a narrow page waits for the list, as before.
    expect(panel).toContain("attachmentsRead ? undefined : '[&~*]:invisible'")
  })

  it('stacks in reading order: the facts and the lines, the underlag, then the rest', () => {
    const facts = DETAIL.indexOf("<DetailSection kicker={t('details_title')}>")
    const lines = DETAIL.indexOf("kicker={t('lines_title')}")
    const underlag = DETAIL.indexOf("kicker={t('attachments_title')}")
    const why = DETAIL.indexOf('<BookingWhy journalEntryId={entry.id} />')
    expect(facts).toBeGreaterThan(-1)
    expect(facts).toBeLessThan(lines)
    expect(lines).toBeLessThan(underlag)
    expect(underlag).toBeLessThan(why)
  })

  it('shows the underlag through the panel variant, never folded', () => {
    expect(DETAIL).toMatch(/<JournalEntryAttachments[\s\S]{0,200}variant="panel"/)
    expect(DETAIL).not.toMatch(/<JournalEntryAttachments[\s\S]{0,200}variant="section"/)
  })

  it('sets the facts and the note side by side only where the column has room', () => {
    expect(DETAIL).toContain('<div className="grid gap-x-12 gap-y-8 @min-[720px]:grid-cols-2">')
    expect(DETAIL).not.toContain('<div className="grid gap-x-12 gap-y-8 lg:grid-cols-2">')
  })
})

describe('JournalEntryAttachments: the panel variant', () => {
  it('loads the viewer when the panel shows a document, not with every page that lists verifikat', () => {
    expect(ATTACHMENTS).toMatch(/const DocumentViewerPane = dynamic\(\(\) => import\('@\/components\/bookkeeping\/DocumentViewerPane'\)/)
    expect(ATTACHMENTS).not.toContain("import DocumentViewerPane from '@/components/bookkeeping/DocumentViewerPane'")
  })

  it('shows the picked underlag in the viewer, and a row picks it', () => {
    expect(ATTACHMENTS).toContain('const inViewer = panel ? panelDocument(documents, pickedDoc) : null')
    const start = ATTACHMENTS.indexOf('{panel ? (')
    expect(start).toBeGreaterThan(-1)
    const row = ATTACHMENTS.slice(start, ATTACHMENTS.indexOf('</button>', start))
    expect(row).toContain('onClick={() => setPickedDoc(doc.id)}')
    expect(row).toContain('aria-pressed={shownInPanel}')
    expect(row).not.toContain('handlePreviewToggle')
    const viewer = ATTACHMENTS.slice(ATTACHMENTS.indexOf('{panel && !(loadFailed && documents.length === 0) && ('))
    expect(viewer).toContain('<DocumentViewerPane')
    expect(viewer).toContain('documentId={inViewer.id}')
  })

  it('keeps the viewer place beside the verifikat, also while loading and with no underlag', () => {
    expect(ATTACHMENTS).toContain("const PANEL_VIEWER_EMPTY_CLASS = 'hidden @min-[960px]:block @min-[960px]:min-h-64 @min-[960px]:flex-1'")
    expect(ATTACHMENTS).toContain("{panel && <Skeleton className={cn('mt-3 w-full rounded-lg', PANEL_VIEWER_EMPTY_CLASS)} />}")
    expect(ATTACHMENTS).toContain("className={cn('mt-3 min-w-0', inViewer ? PANEL_VIEWER_CLASS : PANEL_VIEWER_EMPTY_CLASS)}")
  })
})
