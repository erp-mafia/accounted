/**
 * One number per object in a PDF that pdf-lib will write back.
 *
 * A program that adds to a finished PDF can write the object it changes
 * under the same number with the next generation: "5 1 obj" after "5 0 obj".
 * That is valid, and the file's newest cross-reference section says which one
 * counts. pdf-lib keeps both and writes both under number 5, so its table has
 * one entry too many and every object after it is looked up one step wrong.
 * A reader that searches the file for its objects still opens it (Chrome);
 * one that trusts the table does not (Acrobat, Preview on a Mac).
 *
 * Here the later version moves to an unused number, and everything that
 * refers to it follows. No version is dropped and no reference changes which
 * version it means, so what the pages show is what pdf-lib read.
 */
import type { PDFDocument, PDFObject, PDFRef } from 'pdf-lib'

export async function giveEachObjectItsOwnNumber(pdf: PDFDocument): Promise<void> {
  const { PDFArray, PDFDict, PDFRef: Ref, PDFStream } = await import('pdf-lib')
  const { context } = pdf
  const taken = new Set<number>()
  const moved = new Map<PDFRef, PDFRef>()
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (taken.has(ref.objectNumber)) {
      moved.set(ref, context.register(object))
      context.delete(ref)
    }
    taken.add(ref.objectNumber)
  }
  if (moved.size === 0) return

  const follow = (value: PDFObject): PDFObject => {
    if (value instanceof Ref) return moved.get(value) ?? value
    if (value instanceof PDFStream) follow(value.dict)
    else if (value instanceof PDFDict) for (const [key, entry] of value.entries()) value.set(key, follow(entry))
    else if (value instanceof PDFArray) for (let i = 0; i < value.size(); i++) value.set(i, follow(value.get(i)))
    return value
  }
  for (const [ref, object] of context.enumerateIndirectObjects()) context.assign(ref, follow(object))
  const trailer = context.trailerInfo
  for (const key of ['Root', 'Info', 'ID', 'Encrypt'] as const) {
    const value = trailer[key]
    if (value) trailer[key] = follow(value)
  }
}
