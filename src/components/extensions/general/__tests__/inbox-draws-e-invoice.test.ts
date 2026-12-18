import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'

/**
 * The document pane of the Underlag workspace, the inbox of a company without
 * the newer Inkorg (a self-hosted installation, unless it is switched on). A
 * received e-invoice that came without a PDF is stored as its XML, and the
 * pane handed that to the browser's PDF viewer, which showed the fields run
 * together as raw text. It is drawn as the invoice, as in the newer Inkorg
 * (components/inkorg/FocusDocumentPreview).
 */
vi.mock('@/components/inkorg/EInvoicePreview', () => ({
  EInvoicePreview: ({ documentId, fileUrl, fallback }: { documentId: string; fileUrl: string; fallback: ReactNode }) =>
    createElement('section', { 'data-e-invoice': documentId, 'data-file': fileUrl }, fallback),
}))

import { DocumentPreview } from '@/components/extensions/general/InvoiceInboxWorkspace'

const URL = '/api/documents/doc-1/inline'

function render(docMime: string | null): string {
  const pane = createElement(DocumentPreview, { docUrl: URL, docMime, documentId: 'doc-1', loadState: 'ready' })
  return renderToStaticMarkup(
    createElement(NextIntlClientProvider, { locale: 'sv', messages: { inbox_workspace: sv.inbox_workspace }, timeZone: 'Europe/Stockholm' } as never, pane),
  )
}

describe('the document pane of the Underlag workspace', () => {
  it.each(['application/xml', 'text/xml'])('draws a received e-invoice whose only file is its XML (%s)', (mime) => {
    const html = render(mime)
    expect(html).toContain(`data-e-invoice="doc-1" data-file="${URL}"`)
    // An XML that is no received e-invoice is still shown as the file it is.
    expect(html).toContain(`<object data="${URL}"`)
  })

  it.each(['application/pdf', 'image/png', 'text/html', null])('shows every other file as before (%s)', (mime) => {
    const html = render(mime)
    expect(html).not.toContain('data-e-invoice')
    expect(html).toContain(URL)
  })
})
