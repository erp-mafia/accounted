import { describe, expect, it } from 'vitest'
import { BjornLundenApiError, bjornLundenErrorSummary, isBjornLundenScopeError } from '@/lib/providers/bjornlunden/client'

// Verbatim body captured from apigateway.blinfo.se on 2026-09-05 for a real
// customer User-Key whose company never activated the integration. The helper
// must keep matching this exact shape.
const SCOPE_BODY =
  '{"headers":{},"body":{"status":"FORBIDDEN","timestamp":"2026-09-05 03:48:38","message":"Calls to details:READ is out of allowed scope for service provider Arcim ","debugMessage":"Calls to details:READ is out of allowed scope for service provider Arcim ","causeChain":[{"name":"ChainBreakingAuthException","message":"Calls to details:READ is out of allowed scope for service provider Arcim "}]},"statusCode":"FORBIDDEN","statusCodeValue":403}'

/** A 500 in the shape above, around one of the messages BL has answered with. */
const serverErrorBody = (message: string) =>
  JSON.stringify({
    headers: {},
    body: { status: 'INTERNAL_SERVER_ERROR', message },
    statusCode: 'INTERNAL_SERVER_ERROR',
    statusCodeValue: 500,
  })

// BL's words for a key Lundify's activation had just handed back (2026-12-12).
const NO_SCOPE_MESSAGE =
  'Cannot invoke "blaapi.local.domain.ServiceScope.getServiceName()" because "scope" is null'

describe('isBjornLundenScopeError', () => {
  it('recognises the live 403 "out of allowed scope" body', () => {
    const err = new BjornLundenApiError('Björn Lunden API error: 403 Forbidden', 403, SCOPE_BODY)
    expect(isBjornLundenScopeError(err)).toBe(true)
  })

  it('recognises the 500 that says BL holds no scope at all', () => {
    const err = new BjornLundenApiError('500', 500, serverErrorBody(NO_SCOPE_MESSAGE))
    expect(isBjornLundenScopeError(err)).toBe(true)
  })

  it('is false for the 500s of a key BL does not know', () => {
    // The two kinds a made-up key got (2026-09-05, see the function's comment).
    for (const message of [
      'Cannot invoke "blaapi.local.domain.ServiceInfo.getCurrentUser()" because "serviceInfo" is null',
      'Error creating bean with name databaseConnector: BeanCreationException',
    ]) {
      expect(isBjornLundenScopeError(new BjornLundenApiError('500', 500, serverErrorBody(message)))).toBe(false)
    }
    expect(isBjornLundenScopeError(new BjornLundenApiError('500', 500, ''))).toBe(false)
    expect(isBjornLundenScopeError(new BjornLundenApiError('502', 502, serverErrorBody(NO_SCOPE_MESSAGE)))).toBe(false)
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

  it('masks the secrets it is given, any GUID and any token-like run', () => {
    const key = 'lundify-public-key-1234'
    const body = JSON.stringify({
      body: {
        status: 'INTERNAL_SERVER_ERROR',
        message: `Key ${key} / 1f0e2d3c-4b5a-4c3d-8e2f-0123456789ab / Bearer eyJhbGciOiJIUzI1NiJ9abcdef0123`,
      },
    })
    expect(bjornLundenErrorSummary(body, [key, null, undefined])).toEqual({
      blStatus: 'INTERNAL_SERVER_ERROR',
      blMessage: 'Key [key] / [guid] / Bearer [token]',
    })
  })

  it('masks a short key as well, and a key inside a longer secret leaves none of the longer one readable', () => {
    const shortKey = JSON.stringify({ message: 'No company for key ab12' })
    expect(bjornLundenErrorSummary(shortKey, ['ab12']).blMessage).toBe('No company for key [key]')

    const nested = JSON.stringify({ message: 'Token abc-defgh refused' })
    expect(bjornLundenErrorSummary(nested, ['abc', 'abc-defgh']).blMessage).toBe('Token [key] refused')
  })

  it('drops a status that is not a plain status word, so no key or GUID rides along in it', () => {
    const key = 'lundify-public-key-1234'
    const guidStatus = JSON.stringify({ status: 500, error: 'Unknown User-Key 1f0e2d3c-4b5a-4c3d-8e2f-0123456789ab' })
    const keyStatus = JSON.stringify({ body: { status: `NO_COMPANY ${key}` } })
    const lettersKey = 'abcdefghijkl'
    const lettersStatus = JSON.stringify({ body: { status: `NO_COMPANY ${lettersKey}` } })

    expect(bjornLundenErrorSummary(guidStatus).blStatus).toBeNull()
    expect(bjornLundenErrorSummary(keyStatus, [key]).blStatus).toBeNull()
    expect(bjornLundenErrorSummary(lettersStatus, [lettersKey]).blStatus).toBeNull()
  })

  it('cuts a long message at a word boundary within 160 characters, so no number is cut in two', () => {
    const sentence = 'Could not bind the company database for the service provider call '.repeat(5)
    const message = bjornLundenErrorSummary(JSON.stringify({ message: sentence })).blMessage!

    expect(message.length).toBeLessThanOrEqual(160)
    expect(message.length).toBeGreaterThan(100)
    expect(sentence.startsWith(message)).toBe(true)
    expect(sentence.charAt(message.length)).toBe(' ')
  })

  it('takes a body that is text as the message, and gives nothing for an empty body', () => {
    expect(bjornLundenErrorSummary('<html><title>500 Internal Server Error</title></html>')).toEqual({
      blStatus: null,
      blMessage: '<html><title>500 Internal Server Error</title></html>',
    })
    expect(bjornLundenErrorSummary(JSON.stringify({ body: 'No such company', statusCodeValue: 500 }))).toEqual({
      blStatus: null,
      blMessage: 'No such company',
    })
    expect(bjornLundenErrorSummary(JSON.stringify('No such company')).blMessage).toBe('No such company')
    expect(bjornLundenErrorSummary(JSON.stringify([1, 2]))).toEqual({ blStatus: null, blMessage: null })
    expect(bjornLundenErrorSummary(undefined)).toEqual({ blStatus: null, blMessage: null })
    expect(bjornLundenErrorSummary('  ')).toEqual({ blStatus: null, blMessage: null })
  })
})
