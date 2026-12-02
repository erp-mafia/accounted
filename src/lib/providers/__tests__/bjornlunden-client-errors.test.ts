import { describe, expect, it } from 'vitest'
import { BjornLundenApiError, bjornLundenErrorSummary, isBjornLundenScopeError } from '@/lib/providers/bjornlunden/client'

// Verbatim body captured from apigateway.blinfo.se on 2026-09-05 for a real
// customer User-Key whose company never activated the integration. The helper
// must keep matching this exact shape.
const SCOPE_BODY =
  '{"headers":{},"body":{"status":"FORBIDDEN","timestamp":"2026-09-05 03:48:38","message":"Calls to details:READ is out of allowed scope for service provider Arcim ","debugMessage":"Calls to details:READ is out of allowed scope for service provider Arcim ","causeChain":[{"name":"ChainBreakingAuthException","message":"Calls to details:READ is out of allowed scope for service provider Arcim "}]},"statusCode":"FORBIDDEN","statusCodeValue":403}'

describe('isBjornLundenScopeError', () => {
  it('recognises the live 403 "out of allowed scope" body', () => {
    const err = new BjornLundenApiError('Björn Lunden API error: 403 Forbidden', 403, SCOPE_BODY)
    expect(isBjornLundenScopeError(err)).toBe(true)
  })

  it('is false for a 403 without the scope wording, for other statuses, and for foreign errors', () => {
    expect(isBjornLundenScopeError(new BjornLundenApiError('403', 403, '{"message":"Forbidden"}'))).toBe(false)
    expect(isBjornLundenScopeError(new BjornLundenApiError('403', 403))).toBe(false)
    expect(isBjornLundenScopeError(new BjornLundenApiError('500', 500, SCOPE_BODY))).toBe(false)
    expect(isBjornLundenScopeError(new Error('out of allowed scope'))).toBe(false)
  })
})

describe('bjornLundenErrorSummary', () => {
  it('reads the status word and message from the live 403 body, never its headers or debug fields', () => {
    expect(bjornLundenErrorSummary(SCOPE_BODY)).toEqual({
      blStatus: 'FORBIDDEN',
      blMessage: 'Calls to details:READ is out of allowed scope for service provider Arcim',
    })
  })

  it('reads a Spring error at the top level and keeps an exception name readable', () => {
    const body = JSON.stringify({
      status: 500,
      error: 'Internal Server Error',
      message: 'Error creating bean with name databaseConnector: BeanCreationException',
    })
    expect(bjornLundenErrorSummary(body)).toEqual({
      blStatus: 'Internal Server Error',
      blMessage: 'Error creating bean with name databaseConnector: BeanCreationException',
    })
  })

  it('masks the secrets it is given, any GUID and any token-like run, and cuts the message to 160 characters', () => {
    const key = 'lundify-public-key-1234'
    const body = JSON.stringify({
      body: {
        status: 'INTERNAL_SERVER_ERROR',
        message: `Key ${key} / 1f0e2d3c-4b5a-4c3d-8e2f-0123456789ab / Bearer eyJhbGciOiJIUzI1NiJ9abcdef0123 ${'x'.repeat(300)}`,
      },
    })
    const summary = bjornLundenErrorSummary(body, [key, null, undefined])
    expect(summary.blStatus).toBe('INTERNAL_SERVER_ERROR')
    expect(summary.blMessage).toMatch(/^Key \[key\] \/ \[guid\] \/ Bearer \[token\] x+$/)
    expect(summary.blMessage).toHaveLength(160)
  })

  it('takes a body that is not JSON as the message, and gives nothing for an empty body', () => {
    expect(bjornLundenErrorSummary('<html><title>500 Internal Server Error</title></html>')).toEqual({
      blStatus: null,
      blMessage: '<html><title>500 Internal Server Error</title></html>',
    })
    expect(bjornLundenErrorSummary(undefined)).toEqual({ blStatus: null, blMessage: null })
    expect(bjornLundenErrorSummary('  ')).toEqual({ blStatus: null, blMessage: null })
  })
})
