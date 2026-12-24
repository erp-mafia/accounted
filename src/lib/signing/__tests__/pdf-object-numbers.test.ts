/**
 * Two versions of an object in one PDF (../pdf-object-numbers.ts): each gets
 * a number of its own, every reference still reaches the version it named,
 * and a PDF without such a pair is left as it is.
 */
import { describe, expect, it } from 'vitest'
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFStream } from 'pdf-lib'
import { giveEachObjectItsOwnNumber } from '../pdf-object-numbers'
import { onePagePdf, pdfWithReplacedCatalog } from './fixtures'

const numbers = (pdf: PDFDocument) => pdf.context.enumerateIndirectObjects().map(([ref]) => ref.objectNumber)

describe('giveEachObjectItsOwnNumber', () => {
  it('moves the later version to an unused number and points the trailer at it', async () => {
    const pdf = await PDFDocument.load(pdfWithReplacedCatalog(), { updateMetadata: false })
    expect(numbers(pdf)).toEqual([1, 2, 3, 4, 5, 5, 6, 7, 8])
    await giveEachObjectItsOwnNumber(pdf)
    expect(numbers(pdf)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(pdf.context.trailerInfo.Root).toBe(PDFRef.of(9))
    expect(pdf.context.lookup(PDFRef.of(9), PDFDict)).toBe(pdf.catalog)
    expect(pdf.catalog.has(PDFName.of('AF'))).toBe(true)
  })

  it('keeps every reference on the version it named, in dictionaries, arrays and streams', async () => {
    const pdf = await PDFDocument.create()
    const { context } = pdf
    const [older, newer] = [PDFRef.of(50, 0), PDFRef.of(50, 1)]
    context.assign(older, PDFNumber.of(1))
    context.assign(newer, PDFNumber.of(2))
    const holder = context.obj({ Direct: newer, Nested: { List: [older, [newer]] } }) as PDFDict
    context.register(holder)
    const stream = context.stream('x', { Newer: newer, Older: older })
    context.register(stream)

    await giveEachObjectItsOwnNumber(pdf)

    expect(new Set(numbers(pdf)).size).toBe(numbers(pdf).length)
    const list = holder.lookup(PDFName.of('Nested'), PDFDict).lookup(PDFName.of('List'), PDFArray)
    expect(holder.lookup(PDFName.of('Direct'), PDFNumber).asNumber()).toBe(2)
    expect(list.lookup(0, PDFNumber).asNumber()).toBe(1)
    expect(list.lookup(1, PDFArray).lookup(0, PDFNumber).asNumber()).toBe(2)
    expect((stream as PDFStream).dict.lookup(PDFName.of('Newer'), PDFNumber).asNumber()).toBe(2)
    expect((stream as PDFStream).dict.lookup(PDFName.of('Older'), PDFNumber).asNumber()).toBe(1)
  })

  it('follows an object that is nothing but a reference', async () => {
    const pdf = await PDFDocument.create()
    const { context } = pdf
    context.assign(PDFRef.of(50, 0), PDFNumber.of(1))
    context.assign(PDFRef.of(50, 1), PDFNumber.of(2))
    const alias = context.register(PDFRef.of(50, 1))

    await giveEachObjectItsOwnNumber(pdf)

    expect(context.lookup(context.lookup(alias, PDFRef), PDFNumber).asNumber()).toBe(2)
  })

  it('leaves a PDF without such a pair byte for byte as pdf-lib writes it', async () => {
    const bytes = await onePagePdf()
    const [touched, untouched] = await Promise.all([1, 2].map(() => PDFDocument.load(bytes, { updateMetadata: false })))
    await giveEachObjectItsOwnNumber(touched!)
    expect(Buffer.from(await touched!.save()).equals(Buffer.from(await untouched!.save()))).toBe(true)
  })
})
