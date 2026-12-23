/**
 * Fetch the invoice a mail links to (lib/intake/linked-document.ts), so a
 * mail that carries no file is filed by the invoice itself instead of by its
 * text: a Stripe "Download invoice", a Billogram or fakturan.nu invoice.
 *
 * Every request goes through safeFetch: https only, a public address only,
 * and a redirect followed only to the same services or the storage they send
 * their PDFs from (Stripe's: a signed URL in its upload bucket on S3). A page is read one level deep for its PDF link and
 * no further. The answer must be a PDF by its bytes, not only by its header,
 * and no larger than an upload may be. Anything else, a timeout or a refusal
 * included, gives null: the mail is filed by its text as before.
 *
 * The link carries the invoice's own access token, so nothing of it is
 * logged: only the service's host and why it gave nothing.
 */
import { safeFetch, readBodyWithCap, type SafeFetchDeps } from '@/lib/http/safe-fetch'
import { isLinkedDocumentRedirect, linkedDocumentCandidates, pdfLinkOnPage, type LinkedDocumentCandidate } from '@/lib/intake/linked-document'
import { createLogger, type Logger } from '@/lib/logger'
import { MAX_FILE_SIZE, sanitiseFilename } from './upload-and-extract'

const defaultLog = createLogger('inbox.linked-document')

/** The longest one request may take; a mail is never held up longer than its candidates times this. */
export const LINKED_FETCH_TIMEOUT_MS = 8_000

/** The most of a service's page read to find its PDF link. */
const PAGE_MAX_BYTES = 2 * 1024 * 1024

export interface LinkedDocument {
  name: string
  buffer: ArrayBuffer
  type: 'application/pdf'
  /** The service the document came from, for the history. */
  host: string
}

export type FetchLinkedDeps = SafeFetchDeps

/** The PDF's own name from its Content-Disposition, else one made from the service. */
function nameOf(response: Response, host: string): string {
  const disposition = response.headers.get('content-disposition') ?? ''
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)
  let name = ''
  try {
    name = star ? decodeURIComponent(star[1]) : (plain?.[1] ?? '')
  } catch {
    name = plain?.[1] ?? ''
  }
  const fallback = `faktura-${host.replace(/^www\./, '').split('.')[0]}.pdf`
  const safe = sanitiseFilename(name, fallback)
  return /\.pdf$/i.test(safe) ? safe : `${safe}.pdf`
}

async function get(url: string, accept: string, deps: FetchLinkedDeps): Promise<Response> {
  return safeFetch(
    url,
    { headers: { Accept: accept }, signal: AbortSignal.timeout(LINKED_FETCH_TIMEOUT_MS) },
    { followRedirect: isLinkedDocumentRedirect, maxRedirects: 3 },
    { fetchImpl: deps.fetchImpl, validateUrl: deps.validateUrl },
  )
}

/** The PDF at `url`, or a reason it is none. */
async function fetchPdf(url: string, deps: FetchLinkedDeps): Promise<LinkedDocument | string> {
  const response = await get(url, 'application/pdf', deps)
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined) // freeing the socket only: the answer is refused anyway
    return `status_${response.status}`
  }
  const bytes = await readBodyWithCap(response, MAX_FILE_SIZE)
  if (!bytes) return 'too_large'
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') return 'not_a_pdf'
  const host = new URL(url).hostname
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return { name: nameOf(response, host), buffer, type: 'application/pdf', host }
}

/** A service's invoice page, read for the link to its PDF. */
async function pdfFromPage(url: string, deps: FetchLinkedDeps): Promise<LinkedDocument | string> {
  const response = await get(url, 'text/html', deps)
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined) // freeing the socket only: the answer is refused anyway
    return `status_${response.status}`
  }
  const type = response.headers.get('content-type') ?? ''
  // A page that is the PDF itself.
  if (/application\/pdf/i.test(type)) {
    const bytes = await readBodyWithCap(response, MAX_FILE_SIZE)
    if (!bytes || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') return 'not_a_pdf'
    const buffer = new ArrayBuffer(bytes.byteLength)
    new Uint8Array(buffer).set(bytes)
    const host = new URL(url).hostname
    return { name: nameOf(response, host), buffer, type: 'application/pdf', host }
  }
  const page = await readBodyWithCap(response, PAGE_MAX_BYTES)
  if (!page) return 'page_too_large'
  const pdf = pdfLinkOnPage(page.toString('utf8'), response.url || url)
  return pdf ? fetchPdf(pdf, deps) : 'no_pdf_link'
}

/**
 * The invoice the mail links to, or null. Tries the mail's candidates in
 * order (the PDFs first) and gives the first PDF one yields. Never throws.
 */
export async function fetchLinkedDocument(
  html: string | null | undefined,
  text: string | null | undefined,
  deps: FetchLinkedDeps = {},
  log: Pick<Logger, 'info' | 'warn'> = defaultLog,
): Promise<LinkedDocument | null> {
  const candidates: LinkedDocumentCandidate[] = linkedDocumentCandidates(html, text)
  for (const candidate of candidates) {
    const host = new URL(candidate.url).hostname
    try {
      const found = candidate.kind === 'pdf' ? await fetchPdf(candidate.url, deps) : await pdfFromPage(candidate.url, deps)
      if (typeof found !== 'string') {
        log.info('linked document fetched', { host: found.host })
        return found
      }
      log.info('linked document: none', { host, reason: found })
    } catch (err) {
      log.warn('linked document fetch failed', { host, reason: err instanceof Error ? err.name : 'error' })
    }
  }
  return null
}
