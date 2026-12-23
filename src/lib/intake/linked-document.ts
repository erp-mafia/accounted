/**
 * The document a mail links to instead of attaching it: a Stripe invoice
 * ("Download invoice", or the hosted invoice page), a Billogram invoice, a
 * fakturan.nu invoice. The mail's text was the only thing filed, so the
 * underlag was a page of mail text while the real invoice was one click
 * away.
 *
 * Only these invoice services, and only https: the link is read out of a mail
 * anyone can send, so the list of places a fetch may go is fixed here, not
 * read from the mail. What the fetch does with a candidate (the PDF itself,
 * or a page that links to it) is the caller's (invoice-inbox
 * fetch-linked-document.ts); this module only reads links.
 *
 * Pure: no client, no I/O.
 */

/** The services whose invoice links are fetched, by host. */
export const LINKED_DOCUMENT_HOSTS: ReadonlySet<string> = new Set([
  'invoice.stripe.com',
  'pay.stripe.com',
  'files.stripe.com',
  'billogram.com',
  'www.billogram.com',
  'fakturan.nu',
  'www.fakturan.nu',
])

/** Whether a link names one of the services, over https: the only links read out of a mail or a service's page. */
export function isLinkedDocumentHost(url: URL): boolean {
  return url.protocol === 'https:' && LINKED_DOCUMENT_HOSTS.has(url.hostname.toLowerCase())
}

/**
 * Where a service sends its PDF from when its link redirects: Stripe's
 * pay.stripe.com answers a PDF link with a 302 to a signed URL in its upload
 * bucket on S3. A redirect target only, never a link read out of a mail.
 */
const LINKED_DOCUMENT_REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  'stripe-upload-api.s3.us-west-1.amazonaws.com',
  'stripe-upload-api.s3.amazonaws.com',
])

/** Where a fetch of a linked document may be redirected: the services, and the storage they send their PDFs from. */
export function isLinkedDocumentRedirect(url: URL): boolean {
  return isLinkedDocumentHost(url) || (url.protocol === 'https:' && LINKED_DOCUMENT_REDIRECT_HOSTS.has(url.hostname.toLowerCase()))
}

/**
 * A candidate: `pdf` is fetched as the document; `page` is a page of the
 * service that links to it, read one level deep.
 */
export interface LinkedDocumentCandidate {
  url: string
  kind: 'pdf' | 'page'
}

/** The most candidates one mail yields: a mail that links to more is a newsletter, not an invoice. */
export const MAX_LINKED_CANDIDATES = 3

/**
 * A click-tracking link that carries its target in its path (Amazon SES's
 * `/CL0/<encoded target>/1/...`, which Stripe's and Square's mails use), as
 * the target. Any other link as it is.
 */
export function unwrapTrackedLink(raw: string): string {
  // The target is one path segment (its slashes encoded), so every part is a run of one kind: no backtracking.
  const match = /^https?:\/\/[^/]{1,253}\/CL0\/(https?(?::|%3A)[^/]{1,4000})\/\d{1,4}\/[0-9a-f-]{20,200}/i.exec(raw)
  if (!match) return raw
  try {
    return decodeURIComponent(match[1])
  } catch {
    // A target that does not decode is no link to follow: the tracked link is read as it is, and lists no service.
    return raw
  }
}

const STRIPE_INVOICE_PAGE = /^\/i\/(acct_[A-Za-z0-9]+)\/((?:live|test)_[A-Za-z0-9_-]+)\/?$/
const STRIPE_INVOICE_PDF = /^\/invoice\/acct_[A-Za-z0-9]+\/(?:live|test)_[A-Za-z0-9_-]+\/pdf\/?$/
const BILLOGRAM_PDF = /\.pdf$/i
const BILLOGRAM_PAGE = /^\/l\/[A-Za-z0-9_-]+\/?$/
const FAKTURAN_PAGE = /^\/webview\/[A-Za-z0-9_-]+\/?$/

/** What one link is, as a candidate, or null when it is no invoice link. */
export function candidateOf(raw: string): LinkedDocumentCandidate | null {
  let url: URL
  try {
    url = new URL(unwrapTrackedLink(raw.replace(/&amp;/gi, '&')))
  } catch {
    // An address that does not parse is no invoice link: nothing to fetch.
    return null
  }
  if (!isLinkedDocumentHost(url)) return null
  const host = url.hostname.toLowerCase()
  const path = url.pathname
  if (host === 'invoice.stripe.com') {
    // The hosted invoice page's PDF is the same invoice under pay.stripe.com (Stripe's invoice_pdf).
    const page = STRIPE_INVOICE_PAGE.exec(path)
    if (!page) return null
    const s = url.searchParams.get('s')
    return { url: `https://pay.stripe.com/invoice/${page[1]}/${page[2]}/pdf${s ? `?s=${encodeURIComponent(s)}` : ''}`, kind: 'pdf' }
  }
  if (host === 'pay.stripe.com') return STRIPE_INVOICE_PDF.test(path) ? { url: url.toString(), kind: 'pdf' } : null
  if (host === 'files.stripe.com') return /^\/files\/[A-Za-z0-9_-]+/.test(path) ? { url: url.toString(), kind: 'pdf' } : null
  if (host === 'billogram.com' || host === 'www.billogram.com') {
    if (path.startsWith('/recipient/latest-pdf/') && BILLOGRAM_PDF.test(path)) return { url: url.toString(), kind: 'pdf' }
    return BILLOGRAM_PAGE.test(path) ? { url: url.toString(), kind: 'page' } : null
  }
  if (host === 'fakturan.nu' || host === 'www.fakturan.nu') return FAKTURAN_PAGE.test(path) ? { url: url.toString(), kind: 'page' } : null
  return null
}

/** Every http(s) address in the mail: its HTML links, then its text. */
function addressesIn(html: string | null | undefined, text: string | null | undefined): string[] {
  const found: string[] = []
  for (const m of (html ?? '').matchAll(/\bhref\s{0,20}=\s{0,20}(["'])(https?:\/\/[^"'<>]{1,4000})\1/gi)) found.push(m[2])
  for (const m of (text ?? '').matchAll(/https?:\/\/[^\s<>"'\])]{1,4000}/gi)) found.push(m[0])
  return found
}

/**
 * The invoice links a mail holds, the PDFs first, each once, at most
 * MAX_LINKED_CANDIDATES. Empty for a mail that links to none.
 */
export function linkedDocumentCandidates(html: string | null | undefined, text: string | null | undefined): LinkedDocumentCandidate[] {
  const seen = new Set<string>()
  const candidates: LinkedDocumentCandidate[] = []
  for (const raw of addressesIn(html, text)) {
    const candidate = candidateOf(raw)
    if (!candidate || seen.has(candidate.url)) continue
    seen.add(candidate.url)
    candidates.push(candidate)
  }
  candidates.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'pdf' ? -1 : 1))
  return candidates.slice(0, MAX_LINKED_CANDIDATES)
}

/**
 * The link to the PDF on a service's own invoice page, read one level deep:
 * an href on one of the services that ends in .pdf or names a pdf path
 * segment, resolved against the page. Null when the page holds none (a page
 * that draws its link with script).
 */
export function pdfLinkOnPage(html: string, pageUrl: string): string | null {
  for (const m of html.matchAll(/\bhref\s{0,20}=\s{0,20}(["'])([^"'<>]{1,4000})\1/gi)) {
    let url: URL
    try {
      url = new URL(m[2].replace(/&amp;/gi, '&'), pageUrl)
    } catch {
      // A link on the page that does not parse is no PDF link: the next one is read.
      continue
    }
    if (!isLinkedDocumentHost(url)) continue
    if (/\.pdf$/i.test(url.pathname) || /\/pdf(?:\/|$)/i.test(url.pathname)) return url.toString()
  }
  return null
}
