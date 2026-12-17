import { afterEach, describe, expect, it, vi } from 'vitest'
import { knownUnderlagCount, readReferencedDocuments } from '../referenced-underlag'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const references = (...ids: (string | undefined)[]) =>
  json({ data: { references: ids.map((document_id, i) => ({ type: 'supplier_invoice', id: `invoice-${i}`, document_id })) } })

/** Each document id answers with its status; a status of 0 is a request that never came back. */
function answerDocuments(statuses: Record<string, number>) {
  const fetchMock = vi.fn(async (url: string) => {
    const id = url.split('/').pop()!
    if (!statuses[id]) throw new TypeError('Failed to fetch')
    return statuses[id] === 200 ? json({ data: { id, file_name: `${id}.pdf` } }) : json({ error: 'x' }, statuses[id])
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => vi.unstubAllGlobals())

describe('how many underlag a verifikat is known to hold', () => {
  it('is what was found, none included, when everything was read', () => {
    expect(knownUnderlagCount(0, true)).toBe(0)
    expect(knownUnderlagCount(2, true)).toBe(2)
  })

  // A receipt just uploaded counts although an invoice's file could not be read.
  it('is what was found when a read failed, and not known when nothing was', () => {
    expect(knownUnderlagCount(1, false)).toBe(1)
    expect(knownUnderlagCount(0, false)).toBeNull()
  })
})

// A supplier payment holds its underlag through the invoice. When that read
// failed, the verifikat page said "Inga underlag bifogade".
describe('the documents a verifikat holds through its invoices', () => {
  it('are read once each, marked as referenced, and never twice with the verifikat own ones', async () => {
    const fetchMock = answerDocuments({ a: 200, b: 200 })
    const read = await readReferencedDocuments(references('a', 'b', 'a', 'own', undefined), new Set(['own']))
    expect(read).toEqual({
      documents: [{ id: 'a', file_name: 'a.pdf', referenced: true }, { id: 'b', file_name: 'b.pdf', referenced: true }],
      complete: true,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('are none, and known to be none, on a verifikat that points at no document', async () => {
    answerDocuments({})
    expect(await readReferencedDocuments(references(undefined), new Set())).toEqual({ documents: [], complete: true })
    expect(await readReferencedDocuments(json({ data: null }), new Set())).toEqual({ documents: [], complete: true })
  })

  it('are not known to be none when the references could not be read', async () => {
    const fetchMock = answerDocuments({})
    expect(await readReferencedDocuments(json({ error: 'x' }, 500), new Set())).toEqual({ documents: [], complete: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([['a server error', 500], ['a request that never came back', 0]])('are a short list after %s on one of them', async (_, status) => {
    answerDocuments({ a: 200, b: status })
    const read = await readReferencedDocuments<{ id: string }>(references('a', 'b'), new Set())
    expect(read.documents.map((document) => document.id)).toEqual(['a'])
    expect(read.complete).toBe(false)
  })

  it('leave out a document that is gone, which is no failed read', async () => {
    answerDocuments({ a: 404 })
    expect(await readReferencedDocuments(references('a'), new Set())).toEqual({ documents: [], complete: true })
  })
})
