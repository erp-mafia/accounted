import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateIxbrlWithArelle } from '../arelle-client'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('validateIxbrlWithArelle', () => {
  it('returns unavailable when no validator is configured', async () => {
    const result = await validateIxbrlWithArelle('<html />', { url: '' })
    expect(result.status).toBe('unavailable')
    expect(result.issues[0].code).toBe('ARELLE-NOT-CONFIGURED')
  })

  it('sends the exact artifact and accepts a clean validation', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { content_base64: string }
      expect(Buffer.from(body.content_base64, 'base64').toString('utf8')).toBe('<html />')
      return new Response(JSON.stringify({ ok: true, validator_version: '2.37.50', issues: [] }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await validateIxbrlWithArelle('<html />', {
      url: 'https://validator.example/validate',
      token: 'secret',
    })
    expect(result.status).toBe('passed')
    expect(result.validator_version).toBe('2.37.50')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('names the file it validates, the årsredovisning by default', async () => {
    const names: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        names.push((JSON.parse(String(init.body)) as { filename: string }).filename)
        return new Response(JSON.stringify({ ok: true, issues: [] }))
      }),
    )
    await validateIxbrlWithArelle('<html />', { url: 'https://validator.example/validate' })
    await validateIxbrlWithArelle('<html />', { url: 'https://validator.example/validate', filename: 'revisionsberattelse.xhtml' })
    expect(names).toEqual(['arsredovisning.xhtml', 'revisionsberattelse.xhtml'])
  })

  it('normalizes Arelle errors into a blocking result', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: false,
            issues: [{ code: 'xbrl.5.2.5.2', severity: 'error', message: 'Invalid fact' }],
          }),
        ),
      ),
    )
    const result = await validateIxbrlWithArelle('<html />', {
      url: 'https://validator.example/validate',
    })
    expect(result.status).toBe('failed')
    expect(result.issues).toEqual([
      { code: 'xbrl.5.2.5.2', severity: 'error', message: 'Invalid fact' },
    ])
  })

  async function read(answer: unknown) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(answer))))
    return validateIxbrlWithArelle('<html />', { url: 'https://validator.example/validate' })
  }

  const warning = { code: 'w', severity: 'warning', message: 'A remark' }
  const error = { code: 'e', severity: 'error', message: 'A fault' }

  it.each([
    ['ok: true and nothing to remark on', { ok: true, issues: [] }, 'passed'],
    ['ok: true with warnings', { ok: true, issues: [warning] }, 'warnings'],
    ['ok: true with an error among its issues', { ok: true, issues: [warning, error] }, 'failed'],
    ['ok: false without a reason', { ok: false }, 'failed'],
  ])('reads %s as a verdict', async (_case, answer, status) => {
    expect((await read(answer)).status).toBe(status)
  })

  it.each([
    ['an empty object', {}],
    ['another service', { status: 'ok' }],
    ['a list of issues with no ok', { validator_version: 'arelle 2.48.0', issues: [] }],
    ['warnings with no ok', { issues: [warning] }],
    ['ok as text', { ok: 'true', issues: [] }],
    ['ok: null', { ok: null, issues: [] }],
    [
      "the validator's check of itself",
      { status: 'ok', validator_version: 'arelle 2.48.0', issues: [{ ...error, code: 'NOT-A-VERDICT' }] },
    ],
    ['null', null],
    ['a list', []],
    ['a text', 'ok'],
  ])('reads a 200 that is no verdict (%s) as unavailable, never as a pass', async (_case, answer) => {
    expect(await read(answer)).toEqual({
      status: 'unavailable',
      validator_version: null,
      issues: [{ code: 'ARELLE-NO-VERDICT', severity: 'error', message: expect.any(String) }],
    })
  })
})
