/**
 * Which type a received file is: one answer for the document archive and for
 * every door in front of it that has a list of its own (the mail doors, Ladda
 * upp, WhatsApp, a digital mailbox, the partner API, the assistant's upload,
 * an expense receipt).
 *
 * The bytes decide when they show a PDF or a picture. What the sender calls
 * the file does not: a mail names a photo application/pdf, or a PDF image/pdf,
 * and the receipt is as good either way. Refusing it sent the person to send
 * the same file again, which was refused again.
 *
 * Nothing else is taken on its bytes' word. A file that shows neither keeps
 * the type it was called, and the archive holds its content against that
 * (validateDocumentMagicBytes), so a web page or a program sent as a PDF or a
 * picture is refused.
 */

// ISO-BMFF ftyp brands for still images. The HEVC-coded variants (single
// image, image sequence, and their extended forms) all read as image/heic;
// the codec-agnostic MIAF brands read as image/heif. iOS labels the same
// capture with either declared type, so validateDocumentMagicBytes accepts
// the two families interchangeably.
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs'])
const HEIF_BRANDS = new Set(['mif1', 'msf1'])

/** Where "%PDF-" starts within the first kilobyte, which is as far as PDF readers look for it, or -1. */
function pdfMarkerAt(bytes: Uint8Array): number {
  const scanEnd = Math.min(bytes.length - 5, 1024)
  for (let i = 0; i <= scanEnd; i++) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2D
    ) return i
  }
  return -1
}

/**
 * Inspect the first bytes of a buffer to identify the actual file format.
 * Defends against callers (typically MCP agents) that base64-encode a text
 * placeholder or summary instead of the real binary file: those uploads
 * succeed at the storage layer but the bytes are unreadable as a PDF/image.
 */
export function detectFileMagic(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null
  // Fixed-position image signatures take precedence over a PDF marker
  // embedded in image metadata. This is format detection, not decoding.
  // PNG: 89 50 4E 47
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return 'image/png'
  // ZIP container: OOXML (docx/xlsx/pptx) and OpenDocument both live here; the
  // declared type is held against the container's own manifest
  // (validateDocumentMagicBytes).
  if (bytes[0] === 0x50 && bytes[1] === 0x4B && bytes[2] === 0x03 && bytes[3] === 0x04) return 'application/zip'
  // OLE compound file: the legacy .doc/.xls/.ppt container.
  if (bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0) return 'application/x-ole-storage'
  // RTF is plain text with a fixed header.
  if (bytes[0] === 0x7B && bytes[1] === 0x5C && bytes[2] === 0x72 && bytes[3] === 0x74 && bytes[4] === 0x66) return 'application/rtf'
  // JPEG: FF D8 FF
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg'
  // WebP: RIFF<4-byte size>WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp'
  // HEIC/HEIF (ISO-BMFF): bytes 4-7 spell 'ftyp'; the brand at bytes 8-11
  // names the container flavor. Brands outside the two image families
  // (mp4, mov, ...) stay undetected on purpose.
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
    if (HEIC_BRANDS.has(brand)) return 'image/heic'
    if (HEIF_BRANDS.has(brand)) return 'image/heif'
  }
  // Preserve PDF preamble tolerance after checking the image signatures.
  // Invoice PDFs can arrive with leading newlines or other preamble bytes.
  return pdfMarkerAt(bytes) >= 0 ? 'application/pdf' : null
}

/** Nothing, the generic type (and as file stores such as S3 spell it), and image/pdf, which no file is. */
const OPEN_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'image/pdf'])

/**
 * True for what a file is called when that does not say which file it is. A
 * door that fetches files itself fetches one called this, and asks its bytes.
 */
export function leavesTypeOpen(called: string): boolean {
  return OPEN_TYPES.has(called)
}

/** PDF's own white space, and the bytes of a byte order mark. */
const PDF_PADDING = new Set([0x00, 0x09, 0x0A, 0x0C, 0x0D, 0x20, 0xEF, 0xBB, 0xBF])

/** True when nothing but padding stands before the PDF marker. */
function startsAsPdf(bytes: Uint8Array): boolean {
  const marker = pdfMarkerAt(bytes)
  return marker >= 0 && bytes.subarray(0, marker).every((byte) => PDF_PADDING.has(byte))
}

/**
 * The type a received file is handled and stored as: the PDF or the picture
 * its bytes show, else the type it was called, in lower case and without
 * parameters ("application/PDF; name=x" is application/pdf).
 *
 * A PDF called something else must start with the PDF marker, so a web page
 * or a program that only mentions "%PDF-" is not taken for one.
 */
export function receivedFileType(bytes: ArrayBuffer | Uint8Array, called: string | null | undefined): string {
  const type = (called ?? '').split(';')[0].trim().toLowerCase()
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const shown = detectFileMagic(view)
  if (shown === 'application/pdf') return type === shown || startsAsPdf(view) ? shown : type
  return shown?.startsWith('image/') ? shown : type
}
