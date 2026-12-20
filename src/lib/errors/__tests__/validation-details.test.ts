import { describe, expect, it, vi } from 'vitest'
import { SIEJobMappingsSchema } from '@/lib/api/schemas'
import { ACCOUNT_NUMBER_MESSAGE } from '@/lib/invariants/account-number'
import { peppolIssueDetails } from '@/lib/invoices/peppol-document'
import { errorResponse, errorResponseFromCode } from '../get-structured-error'
import { getErrorMessage } from '../get-error-message'

const envelope = (issues: unknown) => ({ error: { code: 'VALIDATION_ERROR',
  message: 'Förfrågan innehåller ogiltiga uppgifter.', details: { issues } } })

describe('canonical validation details in the UI', () => {
  it.each(['sv', 'en'] as const)('shows the actual rejected source account in %s', locale => {
    const message = getErrorMessage(envelope([{ field: '0.targetAccount', message: ACCOUNT_NUMBER_MESSAGE, sourceAccount: '193000' }]), { locale })
    expect(message).toContain('193000')
    expect(message).toContain(locale === 'sv' ? 'fyra siffror' : 'four digits')
    expect(message).not.toContain('ogiltiga uppgifter')
  })

  it('renders the real JSON response without corrupting Swedish characters', async () => {
    const checked = SIEJobMappingsSchema.safeParse([{ sourceAccount: '999', targetAccount: '999',
      sourceName: 'Källkonto', targetName: 'Målkonto', confidence: 1, matchType: 'manual' }])
    expect(checked.success).toBe(false)
    if (checked.success) return
    const response = errorResponse(checked.error, { warn: vi.fn(), error: vi.fn() } as never, { requestId: 'test-request' })
    const body = await response.json()
    expect(body.error.details.issues[0].message).toBe('Kontonummer måste vara 4 siffror')
    expect(getErrorMessage(body)).toContain('Målkontot måste ha exakt fyra siffror')
  })

  it('shows all three useful issues and summarizes the remaining count', () => {
    const message = getErrorMessage(envelope(Array.from({ length: 5 }, (_, i) => ({ field: `rows.${i}.name`, message: 'Namnet saknas.' }))))
    expect(message).toContain('rows.0.name')
    expect(message).toContain('rows.2.name')
    expect(message).not.toContain('rows.3.name')
    expect(message).toContain('(+2 till)')
  })

  it.each([undefined, null, [], [null, {}, { message: 42 }], [{ message: 'TypeError at secret.ts:12' }]])('falls back safely for malformed or technical details: %j', issues => {
    expect(getErrorMessage(envelope(issues))).toBe('Förfrågan innehåller ogiltiga uppgifter.')
  })
})

/**
 * A refused Peppol send lists every rule the invoice breaks, each with its own
 * sentence in both languages. An English reader met "Validation error." and a
 * Swedish one the first of them, so the next one came at the next press.
 */
describe('a refusal whose issues carry their own sentence in both languages', () => {
  const ISSUES = [
    { code: 'BUYER_REFERENCE_REQUIRED', field: 'invoice.your_reference', messageSv: 'Er referens krävs.', messageEn: 'A buyer reference is required.' },
    { code: 'DEDUCTION_UNSUPPORTED', field: 'invoice.deduction_total', messageSv: 'Skattereduktion stöds inte.', messageEn: 'Tax reductions are not supported.' },
  ]
  const refused = async (issues: typeof ISSUES) => {
    const response = errorResponseFromCode('VALIDATION_ERROR', { warn: vi.fn(), error: vi.fn() } as never, {
      requestId: 'test-request',
      details: { issues: peppolIssueDetails(issues as never) },
      messageSv: issues[0].messageSv,
      messageEn: issues[0].messageEn,
    })
    return response.json()
  }

  // The bulk send, the editor and the download hand over the whole body, the invoice page its inner error.
  it.each(['the whole body', 'the inner error'] as const)('says every reason in the reader\'s language from %s', async (shape) => {
    const body = await refused(ISSUES)
    const error = shape === 'the whole body' ? body : body.error
    expect(getErrorMessage(error, { locale: 'sv', context: 'invoice', statusCode: 400 })).toBe('Er referens krävs. Skattereduktion stöds inte.')
    expect(getErrorMessage(error, { locale: 'en', context: 'invoice', statusCode: 400 })).toBe('A buyer reference is required. Tax reductions are not supported.')
  })

  it('names three and counts the rest', async () => {
    const body = await refused(Array.from({ length: 5 }, (_, i) => ({ code: 'UNIT_UNSUPPORTED', field: `invoice.items[${i}].unit`, messageSv: `Enheten på rad ${i + 1} stöds inte.`, messageEn: `The unit on line ${i + 1} is not supported.` })))
    expect(getErrorMessage(body.error, { locale: 'sv' })).toBe('Enheten på rad 1 stöds inte. Enheten på rad 2 stöds inte. Enheten på rad 3 stöds inte. (+2 till)')
    expect(getErrorMessage(body, { locale: 'en' })).toBe('The unit on line 1 is not supported. The unit on line 2 is not supported. The unit on line 3 is not supported. (+2 more)')
  })

  it('keeps the refusal\'s own sentence when no issue has one in both languages', () => {
    const issues = [{ message_sv: 'Bara på svenska.' }, { message_sv: ' ', message_en: ' ' }, null, 'x']
    const error = { code: 'VALIDATION_ERROR', message: 'Uppgiften är ogiltig.', message_en: 'The value is invalid.', details: { issues } }
    expect(getErrorMessage(error, { locale: 'sv' })).toBe('Uppgiften är ogiltig.')
    expect(getErrorMessage(error, { locale: 'en' })).toBe('The value is invalid.')
  })

  it('reads an issue with a field and a message as before, its field first', () => {
    // POST /api/v1/.../journal-entries: the field says which line it is about.
    const issue = { field: 'lines.1.vat_code', message: 'Momskoden passar inte kontot.', message_en: 'The VAT code does not fit the account.' }
    for (const locale of ['sv', 'en'] as const) expect(getErrorMessage(envelope([issue]), { locale })).toMatch(/^lines\.1\.vat_code: /)
  })

  it('reads them for a validation refusal only: any other code has its own sentence', () => {
    const details = { issues: peppolIssueDetails(ISSUES as never) }
    const error = { code: 'PEPPOL_TRANSPORT_FAILED', message: 'Fakturan kunde inte lämnas över.', message_en: 'The invoice could not be handed over.', details }
    expect(getErrorMessage(error, { locale: 'sv' })).toBe('Fakturan kunde inte lämnas över.')
    expect(getErrorMessage(error, { locale: 'en' })).toBe('The invoice could not be handed over.')
  })
})
