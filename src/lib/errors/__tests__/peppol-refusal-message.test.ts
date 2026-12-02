import { describe, expect, it } from 'vitest'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { peppolRefusalCode } from '@/lib/invoices/peppol-refusal-code'

const quiet = { error: () => {}, warn: () => {} }

// The envelope POST /api/settings/peppol answers when the access point
// refuses the registration, as the settings page hands it to getErrorMessage
// (the inner `error` object, PeppolReceiveSettings' toast).
async function refusal(code: string, details: { reason: string | null; code: string | null }) {
  const res = errorResponseFromCode(code, quiet, { details })
  const body = (await res.json()) as { error: Record<string, unknown> }
  return { status: res.status, error: body.error }
}

describe('a refused Peppol registration says what was refused', () => {
  it('names an id published with another operator and what to do, not "contact support"', async () => {
    const { status, error } = await refusal('PEPPOL_REGISTRATION_REJECTED', {
      reason: 'Connector: That Peppol participant is already published by another access point.',
      code: 'CONNECTOR_PEPPOL_PARTICIPANT_PUBLISHED_ELSEWHERE',
    })
    const elsewhere = getErrorEntry('CONNECTOR_PEPPOL_PARTICIPANT_PUBLISHED_ELSEWHERE')!

    // The code and status are the contract and stay the verdict's.
    expect(error.code).toBe('PEPPOL_REGISTRATION_REJECTED')
    expect(status).toBe(422)
    expect(error.details).toEqual({
      reason: 'Connector: That Peppol participant is already published by another access point.',
      code: 'CONNECTOR_PEPPOL_PARTICIPANT_PUBLISHED_ELSEWHERE',
    })

    const sv = getErrorMessage(error)
    const en = getErrorMessage(error, { locale: 'en' })
    expect(sv).toBe(elsewhere.message_sv)
    expect(sv).toContain('Avregistrera det där först')
    expect(sv).not.toBe(getErrorEntry('PEPPOL_REGISTRATION_REJECTED')!.message_sv)
    expect(en).toBe(elsewhere.message_en)
  })

  it('says the same as the status line the registration row keeps', () => {
    // last_error_code is peppolRefusalCode(transport code, verdict); the
    // settings page shows that code's registry text under the switch.
    expect(peppolRefusalCode('CONNECTOR_PEPPOL_PARTICIPANT_PUBLISHED_ELSEWHERE', 'PEPPOL_REGISTRATION_REJECTED'))
      .toBe('CONNECTOR_PEPPOL_PARTICIPANT_PUBLISHED_ELSEWHERE')
  })

  it('names a failed attempt by its own code too', async () => {
    const { status, error } = await refusal('PEPPOL_REGISTRATION_FAILED', {
      reason: null,
      code: 'CONNECTOR_RATE_LIMITED',
    })
    expect(status).toBe(502)
    expect(getErrorMessage(error)).toBe(getErrorEntry('CONNECTOR_RATE_LIMITED')!.message_sv)
  })

  it('keeps the verdict text for a wrapper code, which would give retry advice for a refusal', async () => {
    for (const wrapper of ['CONNECTOR_UPSTREAM_ERROR', 'HTTP_403']) {
      const { error } = await refusal('PEPPOL_REGISTRATION_REJECTED', { reason: 'Forbidden', code: wrapper })
      expect(getErrorMessage(error)).toBe(getErrorEntry('PEPPOL_REGISTRATION_REJECTED')!.message_sv)
    }
  })

  it('keeps the verdict text for a code the registry has no sentence for, or none at all', async () => {
    const unknown = await refusal('PEPPOL_REGISTRATION_REJECTED', { reason: 'nope', code: 'SOME_PROVIDER_CODE' })
    expect(getErrorMessage(unknown.error)).toBe(getErrorEntry('PEPPOL_REGISTRATION_REJECTED')!.message_sv)
    const none = await refusal('PEPPOL_REGISTRATION_FAILED', { reason: null, code: null })
    expect(getErrorMessage(none.error)).toBe(getErrorEntry('PEPPOL_REGISTRATION_FAILED')!.message_sv)
  })

  it('keeps the verdict text for a code that only names an inherited property', async () => {
    const { error } = await refusal('PEPPOL_REGISTRATION_REJECTED', { reason: null, code: 'constructor' })
    expect(getErrorMessage(error)).toBe(getErrorEntry('PEPPOL_REGISTRATION_REJECTED')!.message_sv)
  })

  it('leaves any other code alone, whatever its details name', async () => {
    const res = errorResponseFromCode('PEPPOL_TRANSPORT_UNAVAILABLE', quiet, {
      details: { reason: null, code: 'CONNECTOR_PEPPOL_PARTICIPANT_PUBLISHED_ELSEWHERE' },
    })
    const { error } = (await res.json()) as { error: { message: string } }
    expect(error.message).toBe(getErrorEntry('PEPPOL_TRANSPORT_UNAVAILABLE')!.message_sv)
  })
})
