import { describe, it, expect, vi } from 'vitest'
import { readFormOr400 } from '../read-form'

function log() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}

function post(body: BodyInit, contentType?: string): Request {
  return new Request('http://localhost:3000/api/upload', {
    method: 'POST',
    ...(contentType ? { headers: { 'content-type': contentType } } : {}),
    body,
  })
}

const BOUNDARY = '----accountedboundary'
/** A multipart body that stops inside its only part: an upload cut off on the way. */
const CUT_OFF = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4 half a fi`

describe('readFormOr400', () => {
  it('returns the form of a readable multipart body', async () => {
    const form = new FormData()
    form.append('file', new File(['x'], 'a.pdf', { type: 'application/pdf' }))
    form.append('note', 'hello')
    const read = await readFormOr400(post(form), log(), 'req-1')
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.form.get('note')).toBe('hello')
    expect(read.form.get('file')).toBeInstanceOf(File)
  })

  it.each([
    ['a multipart body with no boundary', post('not a form', 'multipart/form-data')],
    ['a multipart body cut off before its end', post(CUT_OFF, `multipart/form-data; boundary=${BOUNDARY}`)],
    ['a body that is not a form at all', post('{"file":null}', 'application/json')],
  ])('answers 400 REQUEST_FORM_UNREADABLE for %s', async (_name, request) => {
    const logger = log()
    const read = await readFormOr400(request, logger, 'req-1')
    expect(read.ok).toBe(false)
    if (read.ok) return
    expect(read.response.status).toBe(400)
    const body = await read.response.json()
    expect(body.error.code).toBe('REQUEST_FORM_UNREADABLE')
    expect(body.error.requestId).toBe('req-1')
    expect(body.error.message).toMatch(/kunde inte läsas/)
    expect(body.error.message_en).toMatch(/could not be read as a form/)
    // The request's own fault: a warning, not an error.
    expect(logger.warn).toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })
})
