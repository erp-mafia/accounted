import { NextResponse } from 'next/server'
import { readFormOr400 } from '@/lib/api/read-form'
import { detectFileMagic } from '@/lib/core/documents/document-service'
import { LOGO_UPLOAD_MAX_BYTES, LOGO_UPLOAD_MAX_MB } from '@/lib/invoices/branding-constants'

/**
 * Raster formats only, decided by the file's magic bytes (detectFileMagic),
 * never by the client-declared Content-Type. The logos bucket is PUBLIC and
 * the object is served under the type stored here: an SVG (or an HTML file
 * declared as an image) would be a script-capable document on a public URL,
 * so SVG is not accepted at all and a declared type that disagrees with the
 * bytes is ignored in favour of the bytes.
 */
const LOGO_TYPE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

type LogoUpload =
  | { ok: true; bytes: Buffer; contentType: string; extension: string }
  | { ok: false; response: NextResponse }

const refused = (error: string): LogoUpload => ({ ok: false, response: NextResponse.json({ error }, { status: 400 }) })

/** The logo in an upload's `file` field, for the company's own logo and a design's. */
export async function readLogoUpload(
  request: Request,
  log: Parameters<typeof readFormOr400>[1],
  requestId: string,
): Promise<LogoUpload> {
  const read = await readFormOr400(request, log, requestId)
  if (!read.ok) return read
  const file = read.form.get('file')
  if (!(file instanceof File)) return refused('Ingen fil angiven')
  if (file.size > LOGO_UPLOAD_MAX_BYTES) return refused(`Filen är för stor (max ${LOGO_UPLOAD_MAX_MB} MB).`)

  const bytes = Buffer.from(await file.arrayBuffer())
  const contentType = detectFileMagic(new Uint8Array(bytes))
  const extension = contentType ? LOGO_TYPE_EXTENSIONS[contentType] : undefined
  if (!contentType || !extension) return refused('Filtypen går inte att använda. Välj PNG, JPG eller WebP.')
  return { ok: true, bytes, contentType, extension }
}
