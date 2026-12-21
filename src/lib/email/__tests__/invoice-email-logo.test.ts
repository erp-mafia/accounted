import { describe, it, expect, vi, beforeEach } from 'vitest'

const embeddableLogoUrl = vi.fn()
vi.mock('@/lib/pdf/logo', () => ({ embeddableLogoUrl: (url: string) => embeddableLogoUrl(url) }))

import { resolveInvoiceEmailLogo } from '../invoice-email-logo'

// The first bytes of a PNG: signature, then the IHDR chunk with its size.
function pngDataUrl(width: number, height: number): string {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return `data:image/png;base64,${bytes.toString('base64')}`
}

const PNG = 'https://storage.example.com/storage/v1/object/public/logos/c1/logo-1.png'

describe('resolveInvoiceEmailLogo', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    embeddableLogoUrl.mockResolvedValue(pngDataUrl(600, 150))
  })

  it('links the stored logo at its own aspect ratio, inside the sign-off box', async () => {
    await expect(resolveInvoiceEmailLogo({ logo_url: PNG, invoice_email_show_logo: true })).resolves.toEqual({
      src: PNG,
      width: 160,
      height: 40,
    })
    embeddableLogoUrl.mockResolvedValue(pngDataUrl(300, 300))
    await expect(resolveInvoiceEmailLogo({ logo_url: PNG, invoice_email_show_logo: true })).resolves.toMatchObject({ width: 48, height: 48 })
  })

  it('reads nothing while the setting is off or not read yet, or without a logo', async () => {
    for (const company of [
      { logo_url: PNG, invoice_email_show_logo: false },
      { logo_url: PNG, invoice_email_show_logo: undefined },
      { logo_url: null, invoice_email_show_logo: true },
    ]) {
      await expect(resolveInvoiceEmailLogo(company)).resolves.toBeNull()
    }
    expect(embeddableLogoUrl).not.toHaveBeenCalled()
  })

  it('gives no logo, and reads nothing, for a format mail clients drop or an address that is not https', async () => {
    for (const logo_url of [PNG.replace('.png', '.webp'), PNG.replace('https:', 'http:'), 'not a url']) {
      await expect(resolveInvoiceEmailLogo({ logo_url, invoice_email_show_logo: true })).resolves.toBeNull()
    }
    expect(embeddableLogoUrl).not.toHaveBeenCalled()
  })

  it('gives up on a read that outlasts its budget, so the send goes out without the logo', async () => {
    vi.useFakeTimers()
    try {
      embeddableLogoUrl.mockReturnValue(new Promise(() => {}))
      const pending = resolveInvoiceEmailLogo({ logo_url: PNG, invoice_email_show_logo: true })
      await vi.advanceTimersByTimeAsync(6_000)
      await expect(pending).resolves.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives no logo, and never throws, when the logo cannot be read', async () => {
    embeddableLogoUrl.mockResolvedValue(null)
    await expect(resolveInvoiceEmailLogo({ logo_url: PNG, invoice_email_show_logo: true })).resolves.toBeNull()
    embeddableLogoUrl.mockRejectedValue(new Error('fetch failed'))
    await expect(resolveInvoiceEmailLogo({ logo_url: PNG, invoice_email_show_logo: true })).resolves.toBeNull()
  })
})
