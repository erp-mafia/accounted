/**
 * Fetching the invoice a mail links to (fetch-linked-document.ts): a PDF by
 * its bytes, through the address check, redirected only within the services,
 * a page read one level deep, and null for anything else, never throwing and
 * never logging the link.
 */
import { describe, expect, it, vi } from 'vitest'
import type { validateWebhookUrl } from '@/lib/webhooks/url-guard'
import { fetchLinkedDocument } from '../lib/fetch-linked-document'

type Validator = typeof validateWebhookUrl
const okValidator = vi.fn(async (rawUrl: string) => ({ ok: true as const, hostname: new URL(rawUrl).hostname, resolvedAddresses: ['203.0.113.10'] })) as unknown as Validator

const PDF = '%PDF-1.7\n1 0 obj\n<<>>\nendobj\n'
const pdfResponse = (name = 'Invoice-1234.pdf') =>
  new Response(PDF, { status: 200, headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${name}"` } })
const redirectTo = (location: string) =>
  ({ status: 302, type: 'basic', ok: false, headers: new Headers({ location }), body: { cancel: vi.fn(async () => undefined) } }) as unknown as Response
const log = () => ({ info: vi.fn(), warn: vi.fn() })

const STRIPE_LINK = '<a href="https://pay.stripe.com/invoice/acct_1/live_a/pdf?s=em">Download invoice</a>'

describe('fetchLinkedDocument', () => {
  it("fetches Stripe's PDF through its redirect to Stripe's upload bucket, named as Stripe names it", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(redirectTo('https://stripe-upload-api.s3.us-west-1.amazonaws.com/uploads/abc')).mockResolvedValueOnce(pdfResponse())
    const out = await fetchLinkedDocument(STRIPE_LINK, null, { fetchImpl, validateUrl: okValidator }, log())
    expect(out?.name).toBe('Invoice-1234.pdf')
    expect(out?.type).toBe('application/pdf')
    expect(out?.host).toBe('pay.stripe.com')
    expect(new TextDecoder().decode(out!.buffer).startsWith('%PDF-')).toBe(true)
  })

  it('gives null for an answer that is no PDF by its bytes, whatever its header says', async () => {
    const fake = new Response('<html>Logga in</html>', { status: 200, headers: { 'content-type': 'application/pdf' } })
    const out = await fetchLinkedDocument(STRIPE_LINK, null, { fetchImpl: vi.fn(async () => fake), validateUrl: okValidator }, log())
    expect(out).toBeNull()
  })

  it('refuses a redirect away from the services and gives null', async () => {
    const fetchImpl = vi.fn(async () => redirectTo('https://evil.example.org/x.pdf'))
    const l = log()
    expect(await fetchLinkedDocument(STRIPE_LINK, null, { fetchImpl, validateUrl: okValidator }, l)).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    // Only the service's host is logged, never the link with its token.
    expect(JSON.stringify(l.warn.mock.calls)).not.toContain('live_a')
  })

  it("reads a service's invoice page for its PDF link, one level deep", async () => {
    const page = new Response('<a href="/recipient/latest-pdf/abc/X/Y/1.pdf?uid=q">PDF</a>', { status: 200, headers: { 'content-type': 'text/html' } })
    const fetchImpl = vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(pdfResponse('Faktura 11.pdf'))
    const out = await fetchLinkedDocument(null, 'Visa fakturan: https://billogram.com/l/AbC', { fetchImpl, validateUrl: okValidator }, log())
    expect(out?.name).toBe('Faktura_11.pdf')
    expect(fetchImpl).toHaveBeenLastCalledWith('https://billogram.com/recipient/latest-pdf/abc/X/Y/1.pdf?uid=q', expect.anything())
  })

  it('gives null for a page without a PDF link, a failed answer, or a mail with no invoice link', async () => {
    const script = new Response('<div id="app"></div>', { status: 200, headers: { 'content-type': 'text/html' } })
    expect(await fetchLinkedDocument(null, 'https://www.fakturan.nu/webview/W1', { fetchImpl: vi.fn(async () => script), validateUrl: okValidator }, log())).toBeNull()
    const gone = new Response('nope', { status: 404 })
    expect(await fetchLinkedDocument(STRIPE_LINK, null, { fetchImpl: vi.fn(async () => gone), validateUrl: okValidator }, log())).toBeNull()
    const never = vi.fn()
    expect(await fetchLinkedDocument('<a href="https://example.com/x.pdf">x</a>', 'Hej!', { fetchImpl: never, validateUrl: okValidator }, log())).toBeNull()
    expect(never).not.toHaveBeenCalled()
  })

  it('never throws: a transport error gives null', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    expect(await fetchLinkedDocument(STRIPE_LINK, null, { fetchImpl, validateUrl: okValidator }, log())).toBeNull()
  })
})
