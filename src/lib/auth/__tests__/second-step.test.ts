import { afterEach, describe, expect, it, vi } from 'vitest'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { createLogger } from '@/lib/logger'
import { safeReturnTo } from '../safe-return-to'
import { SECOND_STEP_REQUIRED, needsSecondStep, secondStepUrl } from '../second-step'

const AUTH_SERVER_SENTENCE = 'AAL2 session is required to update email or password when MFA is enabled.'

describe('needsSecondStep', () => {
  it("reads the auth server's refusal, by its code and, from one that sends none, by its words", () => {
    const refusal = Object.assign(new Error(AUTH_SERVER_SENTENCE), {
      name: 'AuthApiError',
      code: 'insufficient_aal',
      status: 401,
    })
    expect(needsSecondStep(refusal)).toBe(true)
    expect(needsSecondStep({ message: AUTH_SERVER_SENTENCE, status: 422 })).toBe(true)
  })

  it("reads a route's answer and the session client's error", () => {
    // POST /api/account/email and /api/account/password.
    expect(needsSecondStep({ error: { code: SECOND_STEP_REQUIRED, message: 'x', message_en: 'y' } })).toBe(true)
    // /api/auth/mfa/unenroll and the security keys pass the code on.
    expect(needsSecondStep({ code: 'insufficient_aal', message: 'x', status: 403 })).toBe(true)
    expect(needsSecondStep({ message: 'nope', message_en: 'AAL2 required', status: 403 })).toBe(true)
  })

  it('reads the database policy that wants the second step, and no other policy', () => {
    const refusal = (policy: string) => ({
      code: '42501',
      message: `new row violates row-level security policy "${policy}" for table "api_keys"`,
    })
    expect(needsSecondStep(refusal('api_keys_update_requires_mfa'))).toBe(true)
    expect(needsSecondStep(refusal('api_keys_update'))).toBe(false)
    expect(needsSecondStep({ code: '42501', message: 'permission denied for table api_keys' })).toBe(false)
  })

  it('is false for every other answer', () => {
    expect(needsSecondStep({ error: 'Något gick fel. Försök igen.' })).toBe(false)
    expect(needsSecondStep({ error: { code: 'weak_password', message: 'Password is too weak' } })).toBe(false)
    // requireAuth says it in words of its own, which no page acts on: the two
    // account routes answer the code in their place (their own tests).
    expect(needsSecondStep({ error: 'MFA verification required' })).toBe(false)
    expect(needsSecondStep({ data: { ok: true } })).toBe(false)
    // A body that could not be parsed, and no error at all.
    expect(needsSecondStep({})).toBe(false)
    expect(needsSecondStep(null)).toBe(false)
    expect(needsSecondStep(undefined)).toBe(false)
    expect(needsSecondStep('AAL2')).toBe(false)
  })
})

describe('secondStepUrl', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function returnToOf(url: string): string {
    const parsed = new URL(url, 'https://app.example')
    expect(parsed.pathname).toBe('/mfa/verify')
    // What the code page itself makes of it.
    return safeReturnTo(parsed.searchParams.get('returnTo'), '/')
  }

  it('brings the person back to the page they are on, with its query', () => {
    vi.stubGlobal('window', { location: { pathname: '/settings/account', search: '?ctx=byra' } })
    expect(returnToOf(secondStepUrl())).toBe('/settings/account?ctx=byra')
  })

  it('brings the person back to the page the caller names', () => {
    expect(returnToOf(secondStepUrl('/reset-password'))).toBe('/reset-password')
  })
})

describe('AUTH_SECOND_STEP_REQUIRED', () => {
  it('is a refusal that the same request never gets past on its own', () => {
    const entry = getErrorEntry(SECOND_STEP_REQUIRED)
    // Never 401: that reads as an ended session, and this one is alive.
    expect(entry?.httpStatus).toBe(403)
    expect(entry?.retryable).toBe(false)
  })

  it('is read by the pages from the answer the routes send, in both languages', async () => {
    const response = errorResponseFromCode(SECOND_STEP_REQUIRED, createLogger('second-step-test'))
    const answer: unknown = await response.json()
    expect(needsSecondStep(answer)).toBe(true)
    // What the toast says: that nothing is changed yet and what to do, never
    // the sentence of a missing permission that a bare 403 gets.
    const read = (locale: 'sv' | 'en') => getErrorMessage(answer, { statusCode: response.status, locale })
    expect(read('sv')).toBe(
      'Inget är ändrat ännu. Skriv koden från din autentiseringsapp och gör sedan ändringen igen.',
    )
    expect(read('en')).toBe(
      'Nothing has been changed yet. Enter the code from your authenticator app, then make the change again.',
    )
  })
})
