import { afterEach, describe, expect, it, vi } from 'vitest'
import { NO_SKATTEKONTO, readSkattekonto } from '../to-book-skattekonto'

const answer = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })))

afterEach(() => vi.unstubAllGlobals())

describe('the skattekonto events of the list to book', () => {
  it.each([402, 403, 404])('are none for a company without the connection (%i)', async (status) => {
    answer(status, { error: 'nej' })
    expect(await readSkattekonto()).toEqual(NO_SKATTEKONTO)
  })

  it('are none on an installation with Skatteverket switched off, so the bank rows and documents are still listed', async () => {
    answer(503, { error: 'Kopplingen till Skatteverket är inte aktiverad.', code: 'EXTENSION_DISABLED' })
    expect(await readSkattekonto()).toEqual(NO_SKATTEKONTO)
  })

  it.each([
    [503, { error: 'Skatteverket svarar inte', code: 'SKV_UNAVAILABLE' }],
    [503, 'upstream timeout'],
    [500, { error: 'fel' }],
  ])('are an error when the read failed (%i): a part is never shown as the whole', async (status, body) => {
    answer(status, body)
    await expect(readSkattekonto()).rejects.toThrow(`HTTP ${status}`)
  })
})
