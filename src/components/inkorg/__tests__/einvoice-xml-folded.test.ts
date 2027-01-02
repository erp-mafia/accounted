/**
 * A received e-invoice is read as the invoice drawn from it. Its raw XML is
 * for checking only, so it sits in a closed panel that reads the file when
 * first opened and shows it as text, never framed: in both inboxes, the new
 * Inkorg (FocusDocumentPreview) and the Underlag workspace
 * (InvoiceInboxWorkspace), which framed the XML raw before. Components are not
 * rendered in this suite (vitest runs in `node`), so the wiring is pinned on
 * the component source.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, file), 'utf8')
const preview = read('../EInvoicePreview.tsx')
const focus = read('../FocusDocumentPreview.tsx')
const workspace = read('../../extensions/general/InvoiceInboxWorkspace.tsx')
const sv = JSON.parse(read('../../../messages/sv.json')) as { inkorg: Record<string, string> }
const en = JSON.parse(read('../../../messages/en.json')) as { inkorg: Record<string, string> }

const between = (source: string, from: string, to: string) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('the e-invoice XML is folded away', () => {
  const panel = between(preview, 'export function EInvoiceXmlPanel', 'export function EInvoiceXmlOnly')

  it('the drawn invoice ends in the closed panel, not a bare link', () => {
    const sheet = between(preview, 'function EInvoiceSheet', 'export function EInvoiceXmlPanel')
    expect(sheet).toContain('<EInvoiceXmlPanel fileUrl={fileUrl} />')
    expect(sheet).not.toContain("t('einvoice_open_xml')")
  })

  it('the panel starts closed and reads the file only once opened', () => {
    expect(panel).toMatch(/<details(?![^>]*\bopen\b)/)
    expect(panel).toContain('useState(false)')
    expect(panel).toMatch(/if \(!opened\) return/)
    expect(panel).toMatch(/\{opened && \(/)
  })

  it('the XML is shown as text, never framed', () => {
    expect(panel).toContain('<pre')
    expect(panel).toContain('{read.text}')
    expect(panel).not.toMatch(/<iframe|<object|<embed|dangerouslySetInnerHTML/)
  })

  it('an XML no invoice is drawn from says so and keeps the file folded', () => {
    const only = preview.slice(preview.indexOf('export function EInvoiceXmlOnly'))
    expect(only).toContain("t('einvoice_xml_not_drawn')")
    expect(only).toContain('<EInvoiceXmlPanel fileUrl={fileUrl} />')
  })

  it('the new Inkorg falls back to the folded XML, not the framed file', () => {
    const branch = between(focus, "meta.mime === 'application/xml'", 'return kind ===')
    expect(branch).toMatch(/fallback=\{<EInvoiceXmlOnly fileUrl=\{meta\.url\}/)
    expect(branch).not.toContain('fallback={file}')
  })

  it('the new Inkorg sizes and scrolls the XML-only fallback as the sheet', () => {
    const branch = between(focus, "meta.mime === 'application/xml'", 'return kind ===')
    const sheet = branch.match(/const (\w+) = cn\(frame, 'block overflow-y-auto'/)
    expect(sheet, 'the sheet class is held once').not.toBeNull()
    const name = sheet![1]
    expect(branch).toContain(`className={${name}}`)
    expect(branch).toMatch(new RegExp(`<EInvoiceXmlOnly fileUrl=\\{meta\\.url\\} className=\\{cn\\(${name}, 'bg-card'\\)\\} />`))
  })

  it('the XML-only fallback takes the caller\'s classes', () => {
    const only = preview.slice(preview.indexOf('export function EInvoiceXmlOnly'))
    expect(only).toMatch(/className=\{cn\([^)]*, className\)\}/)
  })

  it('the Underlag workspace draws a received e-invoice instead of framing it', () => {
    const pane = between(workspace, 'export function DocumentPreview(', '// ── Purchases with no underlag')
    const rendered = pane.slice(pane.indexOf('  return (\n    <div'))
    const xml = rendered.indexOf("docMime === 'application/xml'")
    expect(xml).toBeGreaterThan(-1)
    // The e-invoice branch is taken before the framed file is.
    expect(xml).toBeLessThan(rendered.lastIndexOf('file\n'))
    const branch = between(rendered, "docMime === 'application/xml'", ') : (')
    expect(branch).toContain('<EInvoicePreview')
    expect(branch).toContain('fallback={<EInvoiceXmlOnly')
    expect(branch).not.toContain('fallback={file}')
    expect(branch).not.toMatch(/<iframe|<DocumentPreviewBody/)
    expect(workspace).toMatch(/<DocumentPreview\s+docUrl=\{docUrl\}\s+docMime=\{docMime\}\s+documentId=\{selected\.document_id\}/)
  })

  it('every new text exists in Swedish and English', () => {
    for (const key of ['einvoice_show_xml', 'einvoice_xml_failed', 'einvoice_xml_not_drawn', 'einvoice_open_xml']) {
      expect(sv.inkorg[key], `sv ${key}`).toBeTruthy()
      expect(en.inkorg[key], `en ${key}`).toBeTruthy()
    }
  })
})
