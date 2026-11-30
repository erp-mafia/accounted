import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  SUPPORT_ATTACHMENT_ACCEPT,
  SUPPORT_MAX_ATTACHMENTS,
  SUPPORT_MAX_ATTACHMENT_TOTAL_BYTES,
  SUPPORT_MAX_ATTACHMENT_TOTAL_MB,
  isSupportedAttachmentType,
  pastedImageFiles,
  sanitizeAttachmentFilename,
  supportAttachmentFilename,
} from '@/lib/support/attachments'
import { HOSTED_REQUEST_BODY_LIMIT_BYTES } from '@/lib/documents/upload-size'

describe('support attachments', () => {
  it('accepts the types a support reader can open', () => {
    expect(isSupportedAttachmentType('image/png')).toBe(true)
    expect(isSupportedAttachmentType('IMAGE/JPEG')).toBe(true)
    expect(isSupportedAttachmentType('application/pdf')).toBe(true)
  })

  it('rejects everything else, including a missing type', () => {
    expect(isSupportedAttachmentType('application/x-sh')).toBe(false)
    expect(isSupportedAttachmentType('image/heic')).toBe(false)
    expect(isSupportedAttachmentType(undefined)).toBe(false)
    expect(isSupportedAttachmentType('')).toBe(false)
  })

  it('offers the same list to the file picker', () => {
    expect(SUPPORT_ATTACHMENT_ACCEPT).toBe('image/jpeg,image/png,image/webp,application/pdf')
  })

  it('allows five files with a four megabyte combined budget', () => {
    expect(SUPPORT_MAX_ATTACHMENTS).toBe(5)
    expect(SUPPORT_MAX_ATTACHMENT_TOTAL_MB).toBe(4)
    expect(SUPPORT_MAX_ATTACHMENT_TOTAL_BYTES).toBe(4 * 1024 * 1024)
  })

  // Vercel kills the request before the route runs if the body is over its own
  // ceiling, so the budget has to leave room for the multipart envelope.
  it('stays under the platform request-body ceiling', () => {
    expect(SUPPORT_MAX_ATTACHMENT_TOTAL_BYTES).toBeLessThan(HOSTED_REQUEST_BODY_LIMIT_BYTES)
  })

  describe('sanitizeAttachmentFilename', () => {
    it('keeps an ordinary name', () => {
      expect(sanitizeAttachmentFilename('skarmbild.png')).toBe('skarmbild.png')
    })

    it('drops path segments from both separators', () => {
      expect(sanitizeAttachmentFilename('../../etc/passwd.png')).toBe('passwd.png')
      expect(sanitizeAttachmentFilename('C:\\Users\\emil\\bild.png')).toBe('bild.png')
    })

    it('strips control characters that would break a mail header', () => {
      const withNewline = `bild${String.fromCharCode(13)}${String.fromCharCode(10)}.png`
      expect(sanitizeAttachmentFilename(withNewline)).toBe('bild.png')
    })

    it('falls back when nothing usable is left', () => {
      expect(sanitizeAttachmentFilename('')).toBe('bilaga')
      expect(sanitizeAttachmentFilename(null)).toBe('bilaga')
      expect(sanitizeAttachmentFilename(String.fromCharCode(0))).toBe('bilaga')
    })

    it('bounds a very long name but keeps the extension', () => {
      const long = `${'a'.repeat(300)}.png`
      const result = sanitizeAttachmentFilename(long)
      expect(result.length).toBeLessThanOrEqual(100)
      expect(result.endsWith('.png')).toBe(true)
    })
  })

  describe('supportAttachmentFilename', () => {
    it('forces the extension to agree with the verified MIME type', () => {
      expect(supportAttachmentFilename('update.exe', 'application/pdf')).toBe('update.pdf')
      expect(supportAttachmentFilename('photo.png', 'image/jpeg')).toBe('photo.jpg')
    })

    it('keeps the final filename within the mail-header bound', () => {
      const filename = supportAttachmentFilename('a'.repeat(150), 'application/pdf')
      expect(filename.length).toBeLessThanOrEqual(100)
    })
  })

  describe('pastedImageFiles', () => {
    // 15:05:12 in Stockholm (UTC+1 in November).
    const now = new Date('2026-11-29T14:05:12Z')
    const paste = (files: File[], text = '') => ({
      files,
      getData: (format: string) => (format === 'text/plain' ? text : ''),
    })
    const png = () => new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' })

    it('names a pasted screenshot by the Stockholm date and time, keeping its type and bytes', () => {
      const [file, ...rest] = pastedImageFiles(paste([png()]), now)
      expect(rest).toEqual([])
      expect(file.name).toBe('skarmbild-2026-11-29-150512.png')
      expect(file.type).toBe('image/png')
      expect(file.size).toBe(3)
    })

    it('numbers several images from one paste so their names differ', () => {
      const jpeg = new File([new Uint8Array([1])], '', { type: 'image/jpeg' })
      const names = pastedImageFiles(paste([png(), jpeg]), now).map((f) => f.name)
      expect(names).toEqual(['skarmbild-2026-11-29-150512-1.png', 'skarmbild-2026-11-29-150512-2.jpg'])
    })

    it('leaves a paste that carries text to the text box', () => {
      expect(pastedImageFiles(paste([png()], 'Konto 1930'), now)).toEqual([])
      expect(pastedImageFiles(paste([], 'Konto 1930'), now)).toEqual([])
    })

    it('takes only images, and leaves type and size to the picker\'s checks', () => {
      const pdf = new File([new Uint8Array([1])], 'faktura.pdf', { type: 'application/pdf' })
      const gif = new File([new Uint8Array([1])], 'anim.gif', { type: 'image/gif' })
      const out = pastedImageFiles(paste([pdf, gif]), now)
      expect(out).toHaveLength(1)
      expect(out[0].type).toBe('image/gif')
      expect(isSupportedAttachmentType(out[0].type)).toBe(false)
    })

    it('runs pasted images through the same addFiles as the file picker', () => {
      const source = readFileSync(join(process.cwd(), 'src', 'components', 'ui', 'support-link.tsx'), 'utf8')
      expect(source).toMatch(/const images = pastedImageFiles\(event\.clipboardData\)[\s\S]{0,120}void addFiles\(images\)/)
      expect(source).toContain('onPaste={handlePaste}')
    })
  })

  it('does not expose attachment names in session-replay attributes', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'components', 'ui', 'support-link.tsx'),
      'utf8'
    )
    expect(source).toContain('ph-no-capture')
    expect(source).not.toContain('title={file.name}')
  })
})
