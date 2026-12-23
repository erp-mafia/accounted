/**
 * The invoice links a mail holds (lib/intake/linked-document.ts): only the
 * listed services, only https, a Stripe invoice page as its PDF, a tracked
 * link as its target, and a service's page read for its PDF link.
 */
import { describe, expect, it } from 'vitest'
import { candidateOf, isLinkedDocumentHost, isLinkedDocumentRedirect, linkedDocumentCandidates, MAX_LINKED_CANDIDATES, pdfLinkOnPage, unwrapTrackedLink } from '../linked-document'

describe('candidateOf', () => {
  it('reads a Stripe invoice page as its PDF, keeping the s parameter', () => {
    expect(candidateOf('https://invoice.stripe.com/i/acct_1AbC/live_YWNjdF8xQWJD0200?s=ap')).toEqual({
      url: 'https://pay.stripe.com/invoice/acct_1AbC/live_YWNjdF8xQWJD0200/pdf?s=ap',
      kind: 'pdf',
    })
  })

  it("takes Stripe's and Billogram's own PDF links as they are", () => {
    expect(candidateOf('https://pay.stripe.com/invoice/acct_1AbC/live_xyz/pdf?s=em')).toEqual({ url: 'https://pay.stripe.com/invoice/acct_1AbC/live_xyz/pdf?s=em', kind: 'pdf' })
    expect(candidateOf('https://billogram.com/recipient/latest-pdf/abc/M7/WA/113.pdf?uid=z')?.kind).toBe('pdf')
  })

  it('reads a Billogram or fakturan.nu invoice page as a page to look into', () => {
    expect(candidateOf('https://billogram.com/l/AbCdEf123')).toEqual({ url: 'https://billogram.com/l/AbCdEf123', kind: 'page' })
    expect(candidateOf('https://www.fakturan.nu/webview/4UVjcfMIZv0?email=%3Canna%40example.se%3E')?.kind).toBe('page')
  })

  it('is no candidate on another host, over plain http, or on another path of a listed service', () => {
    expect(candidateOf('https://example.com/invoice.pdf')).toBeNull()
    expect(candidateOf('http://pay.stripe.com/invoice/acct_1/live_x/pdf')).toBeNull()
    expect(candidateOf('https://pay.stripe.com/receipts/settings')).toBeNull()
    expect(candidateOf('https://billogram.com/recipient/settings/a/b')).toBeNull()
    expect(candidateOf('https://www.fakturan.nu')).toBeNull()
    expect(candidateOf('not a url')).toBeNull()
  })

  it('reads a tracked link by the invoice link it carries', () => {
    const tracked =
      'https://59.email.stripe.com/CL0/https:%2F%2Finvoice.stripe.com%2Fi%2Facct_1AbC%2Flive_xyz%3Fs%3Dem/1/0101018d4c5e6f70-a1b2c3d4-e5f6-4a7b-8c9d-000000/AbCdEf=123'
    expect(unwrapTrackedLink(tracked)).toBe('https://invoice.stripe.com/i/acct_1AbC/live_xyz?s=em')
    expect(candidateOf(tracked)?.url).toBe('https://pay.stripe.com/invoice/acct_1AbC/live_xyz/pdf?s=em')
    expect(unwrapTrackedLink('https://example.com/a/b')).toBe('https://example.com/a/b')
  })
})

describe('linkedDocumentCandidates', () => {
  it("reads the mail's HTML links and its text, the PDFs first, each once, at most a few", () => {
    const html =
      '<a href="https://billogram.com/l/PAGE1">Visa fakturan</a>' +
      '<a href="https://pay.stripe.com/invoice/acct_1/live_a/pdf?s=em&amp;x=1">Download invoice</a>' +
      '<a href="https://example.com/unsubscribe">Avregistrera</a>'
    const text = 'Ladda ner: https://pay.stripe.com/invoice/acct_1/live_a/pdf?s=em&x=1 och https://www.fakturan.nu/webview/W1'
    const found = linkedDocumentCandidates(html, text)
    expect(found.map((c) => c.kind)).toEqual(['pdf', 'page', 'page'])
    expect(found[0].url).toBe('https://pay.stripe.com/invoice/acct_1/live_a/pdf?s=em&x=1')
    const many = Array.from({ length: 6 }, (_, i) => `https://billogram.com/l/P${i}`).join(' ')
    expect(linkedDocumentCandidates(null, many)).toHaveLength(MAX_LINKED_CANDIDATES)
    expect(linkedDocumentCandidates(null, null)).toEqual([])
  })
})

describe('reading a hostile mail', () => {
  it('reads links in time that grows with the mail, not faster', () => {
    const started = performance.now()
    unwrapTrackedLink(`https://t.example/CL0/https:${'%2F'.repeat(20_000)}`)
    linkedDocumentCandidates(`${'<a href="'.repeat(20_000)}`, `https://${'a/'.repeat(50_000)}`)
    pdfLinkOnPage(`${'href="x'.repeat(30_000)}`, 'https://billogram.com/l/A')
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

describe('pdfLinkOnPage', () => {
  it("finds the service's own PDF link on its page, resolved against the page", () => {
    const page = '<a href="/recipient/latest-pdf/abc/X/Y/1.pdf?uid=q">Ladda ner PDF</a><a href="https://example.com/x.pdf">annat</a>'
    expect(pdfLinkOnPage(page, 'https://billogram.com/l/AbC')).toBe('https://billogram.com/recipient/latest-pdf/abc/X/Y/1.pdf?uid=q')
  })

  it('is none when the PDF link is on another host or the page draws it with script', () => {
    expect(pdfLinkOnPage('<a href="https://example.com/x.pdf">x</a>', 'https://billogram.com/l/AbC')).toBeNull()
    expect(pdfLinkOnPage('<div id="app"></div><script>load()</script>', 'https://www.fakturan.nu/webview/W1')).toBeNull()
  })
})

describe('isLinkedDocumentHost', () => {
  it('lets a fetch be redirected only to the same services over https', () => {
    expect(isLinkedDocumentHost(new URL('https://files.stripe.com/files/abc'))).toBe(true)
    expect(isLinkedDocumentHost(new URL('http://files.stripe.com/files/abc'))).toBe(false)
    expect(isLinkedDocumentHost(new URL('https://stripe.com.example.org/'))).toBe(false)
  })

  it("follows Stripe's redirect to its upload bucket, which is never a link read out of a mail", () => {
    const bucket = new URL('https://stripe-upload-api.s3.us-west-1.amazonaws.com/uploads/abc')
    expect(isLinkedDocumentRedirect(bucket)).toBe(true)
    expect(isLinkedDocumentHost(bucket)).toBe(false)
    expect(candidateOf(bucket.toString())).toBeNull()
    expect(isLinkedDocumentRedirect(new URL('https://another-bucket.s3.us-west-1.amazonaws.com/x'))).toBe(false)
    expect(isLinkedDocumentRedirect(new URL('http://stripe-upload-api.s3.us-west-1.amazonaws.com/x'))).toBe(false)
  })
})
