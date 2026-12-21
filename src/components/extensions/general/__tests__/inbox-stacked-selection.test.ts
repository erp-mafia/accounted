import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const WORKSPACE = read('../InvoiceInboxWorkspace.tsx')
const SV = JSON.parse(read('../../../../messages/sv.json')) as Record<string, Record<string, string>>
const EN = JSON.parse(read('../../../../messages/en.json')) as Record<string, Record<string, string>>

/**
 * The inbox workspace below xl stacks the list, the preview and the fields
 * in one column. Measured at 390x844 with 25 documents: a tap on the first
 * row left the page where it was and opened the document 1,465 px further
 * down, after the last row, so the tap looked like it did nothing. The repo
 * does not render components in tests, so the source shape is pinned.
 */
describe('inbox workspace, stacked below xl', () => {
  const selectBody = WORKSPACE.slice(
    WORKSPACE.indexOf('const handleSelect = useCallback('),
    WORKSPACE.indexOf('// Seed the detail pane synchronously'),
  )

  it('scrolls only while stacked, the exact opposite of xl, and honours reduced motion', () => {
    expect(WORKSPACE).toContain("const STACKED_QUERY = '(width < 80rem)'")
    const helper = WORKSPACE.slice(
      WORKSPACE.indexOf('function scrollIntoViewWhenStacked'),
      WORKSPACE.indexOf('export default function InvoiceInboxWorkspace'),
    )
    expect(helper).toContain('!window.matchMedia(STACKED_QUERY).matches) return')
    expect(helper).toContain("'(prefers-reduced-motion: reduce)'")
  })

  it('brings the preview into view on a tap, never on a re-read', () => {
    // handleSelect also re-reads after a booking or a processing flip: those
    // must not move the page.
    expect(selectBody).not.toContain('scrollIntoView')
    expect(selectBody).not.toContain('revealDetails()')
    expect(WORKSPACE).toContain('void handleSelect(item.id)\n                        revealDetails()')
    expect(WORKSPACE).toContain('setSelectedId(null)\n                        revealDetails()')
    expect(WORKSPACE).toContain('onOpenItem={(id) => { void handleSelect(id); revealDetails() }}')
    expect(WORKSPACE).toContain("scrollIntoViewWhenStacked(previewRef.current, 'start')")
    expect(WORKSPACE).toContain('ref={previewRef}')
  })

  it('leads back from the preview to the row it was opened from, and focuses it', () => {
    expect(WORKSPACE).toContain('<div className="xl:hidden border-b-hairline px-2 py-1.5">')
    expect(WORKSPACE).toContain("{t('back_to_list')}")
    expect(WORKSPACE).toContain('listRef.current?.querySelector<HTMLElement>(\'[aria-current="true"]\')')
    expect(WORKSPACE).toContain('row?.focus({ preventScroll: true })')
    // Both kinds of rows say which one is open.
    expect(WORKSPACE.match(/aria-current=\{selected \? 'true' : undefined\}/g)).toHaveLength(2)
  })

  it('has the way back in both languages', () => {
    expect(SV.inbox_workspace.back_to_list).toBe('Till listan')
    expect(EN.inbox_workspace.back_to_list).toBe('Back to the list')
  })
})
