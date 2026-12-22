import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ATTACHMENTS = fs.readFileSync(
  path.resolve(__dirname, '../JournalEntryAttachments.tsx'),
  'utf8',
)
const UPLOAD_ZONE = fs.readFileSync(
  path.resolve(__dirname, '../DocumentUploadZone.tsx'),
  'utf8',
)

function slice(source: string, from: string, to: string): string {
  const start = source.indexOf(from)
  expect(start).toBeGreaterThan(-1)
  const end = source.indexOf(to, start + from.length)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

/**
 * Rage-click regressions on the verifikat underlag list (/bookkeeping and the
 * verifikat page). The repo does not render components in tests, so the
 * source shape is pinned, as for the JournalEntryList copy affordance.
 */
describe('JournalEntryAttachments: "Lägg till underlag"', () => {
  it('opens the file picker in the same click instead of only toggling the zone', () => {
    const handler = slice(ATTACHMENTS, 'const handleAddClick = () => {', '\n  }\n')
    expect(handler).toContain('setShowUpload(true)')
    expect(handler).toContain('addFileInputRef.current?.click()')
    expect(ATTACHMENTS).toContain('onClick={handleAddClick}')
    // A second click on a toggle closed the zone the first click opened.
    expect(ATTACHMENTS).not.toContain('setShowUpload(!showUpload)')
  })

  it('keeps the upload zone mounted, so its file input exists before the first click', () => {
    expect(ATTACHMENTS).not.toMatch(/\{showUpload && \(\s*<div className="mb-3">\s*<DocumentUploadZone/)
    expect(ATTACHMENTS).toContain("<div className={showUpload ? 'mb-3' : 'hidden'}>")
    expect(ATTACHMENTS).toContain('fileInputRef={addFileInputRef}')
  })

  it('hands the zone its file input through fileInputRef', () => {
    expect(UPLOAD_ZONE).toContain('fileInputRef?: React.RefObject<HTMLInputElement | null>')
    expect(UPLOAD_ZONE).toContain('if (fileInputRef) fileInputRef.current = element')
  })
})

describe('JournalEntryAttachments: underlag preview toggle', () => {
  it('expands at once, with no request before the preview opens', () => {
    const handler = slice(ATTACHMENTS, 'const handlePreviewToggle = ', '\n  }\n')
    expect(handler).not.toContain('async')
    expect(handler).not.toContain('fetch(')
    expect(handler).not.toContain('await')
  })

  it('shows the preview without waiting for a signed download URL', () => {
    expect(ATTACHMENTS).toContain('{isExpanded && previewable && (')
    expect(ATTACHMENTS).not.toContain('doc.download_url')
  })

  it('makes the chevron and the file name one toggle with aria-expanded', () => {
    const toggle = slice(ATTACHMENTS, 'onClick={() => handlePreviewToggle(doc)}', '</button>')
    expect(toggle).toContain('aria-expanded={isExpanded}')
    expect(toggle).toContain('{doc.file_name}')
  })
})

describe('JournalEntryAttachments: overlapping refreshes', () => {
  it('publishes only the latest refresh, so an older read cannot show a struck link as live again', () => {
    const fetchDocuments = slice(ATTACHMENTS, 'const fetchDocuments = useCallback(async (refreshReferences = false) => {', '}, [journalEntryId, references, referencesState, onReferencesRecovered])')
    // Each refresh takes the next number when it starts.
    expect(fetchDocuments).toContain('const seq = ++refreshSeqRef.current')
    expect(fetchDocuments).toContain('const latest = () => mountedRef.current && seq === refreshSeqRef.current')
    // The rows, the strike records and the count reach the page only from the latest refresh.
    const publish = fetchDocuments.indexOf('if (!latest()) return')
    expect(publish).toBeGreaterThan(-1)
    expect(fetchDocuments.indexOf('setStrikes(')).toBeGreaterThan(publish)
    expect(fetchDocuments.indexOf('setDocuments(')).toBeGreaterThan(publish)
    expect(fetchDocuments.indexOf('onCountChangeRef.current?.(')).toBeGreaterThan(publish)
    expect(fetchDocuments).not.toContain('if (!mountedRef.current) return')
    // An older refresh that failed does not mark the newer list as failed.
    expect(fetchDocuments.match(/setLoadFailed\(true\)/g)).toHaveLength(1)
    expect(slice(fetchDocuments, '} catch {\n      if (latest()) {', '\n      }')).toContain('setLoadFailed(true)')
  })

  it('takes back an earlier count when the list cannot be read, so "none" never stands beside the failure', () => {
    const fetchDocuments = slice(ATTACHMENTS, 'const fetchDocuments = useCallback(async (refreshReferences = false) => {', '}, [journalEntryId, references, referencesState, onReferencesRecovered])')
    expect(fetchDocuments).toContain('if (!documentsRes.ok) throw')
    expect(slice(fetchDocuments, '} catch {\n      if (latest()) {', '\n      }')).toContain('onCountChangeRef.current?.(null, false)')
  })
})

it('retry refreshes seeded references and unknown references cannot publish a complete count', () => {
  expect(ATTACHMENTS).toContain('references !== undefined && !refreshReferences ? null : fetch(')
  const partialList = slice(ATTACHMENTS, '{loadFailed && documents.length > 0', '{loadFailed && documents.length === 0')
  expect(partialList).toContain('void fetchDocuments(true)')
  expect(partialList).not.toContain('onReferencesStaleRef')
  expect(ATTACHMENTS).toContain("documentsComplete && (referencesRes ? recovered?.references != null : referencesState === 'ready')")
  expect(ATTACHMENTS).toContain('}, [journalEntryId, references, referencesState, onReferencesRecovered])')
})

it('retries seeded references without starting a competing parent refresh', () => {
  const emptyList = slice(ATTACHMENTS, '{loadFailed && documents.length === 0 ? (', ') : documents.length === 0')
  expect(emptyList).not.toContain('onReferencesStaleRef')
  expect(emptyList).toContain("onRetry={() => { void fetchDocuments(true) }}")
})
