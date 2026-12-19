/**
 * Kundkortet, Peppol-id "Sök" (POST /api/customers/peppol-lookup). The
 * organisation number and the Peppol-id stay editable while the lookup runs:
 * an answer for a number the form no longer holds, or for an earlier click,
 * is dropped (it would store the previous customer's routing id), and a
 * Peppol-id typed meanwhile is kept. A participant that exists but does not
 * receive invoices is told apart from one that is not in Peppol.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { serverErrorMessage } from '@/lib/browser/panel-request'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { SANDBOX_BLOCKED_MESSAGE_SV, sandboxBlockedResponse } from '@/lib/sandbox/guard'

const root = process.cwd()
const form = readFileSync(join(root, 'src/components/customers/CustomerForm.tsx'), 'utf8')
const sv = JSON.parse(readFileSync(join(root, 'src/messages/sv.json'), 'utf8')) as { form_customer: Record<string, string> }
const en = JSON.parse(readFileSync(join(root, 'src/messages/en.json'), 'utf8')) as { form_customer: Record<string, string> }

const start = form.indexOf('const handleLookupPeppol = async () => {')
const handler = form.slice(start, form.indexOf('const handleValidateVat', start))

describe('Peppol-id lookup in the customer form', () => {
  it('drops an answer to an earlier click or for an org number edited since', () => {
    expect(start).toBeGreaterThan(-1)
    expect(handler).toContain('const requestId = ++peppolLookupRequest.current')
    expect(handler).toMatch(/requestId === peppolLookupRequest\.current && getValues\('org_number'\) === requestedOrgNumber/)
    expect(handler).toContain("body: JSON.stringify({ org_number: requestedOrgNumber })")
    // Checked before anything is written: the result line, the field, the toast.
    const guard = handler.indexOf('if (!isCurrent()) return')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(handler.indexOf('setPeppolLookup({'))
    expect(guard).toBeLessThan(handler.indexOf("setValue('peppol_id'"))
  })

  it('keeps a Peppol-id typed while the lookup ran', () => {
    expect(handler).toContain("const peppolIdAtClick = getValues('peppol_id') ?? ''")
    expect(handler).toMatch(/result\.data\.reachable && \(getValues\('peppol_id'\) \?\? ''\) === peppolIdAtClick\)/)
  })

  it('tells a participant that does not receive invoices from one not in Peppol', () => {
    expect(form).toContain("peppolLookup.reasonCode === 'document_type_not_supported'")
    expect(form).toContain("t('peppol_lookup_no_invoices', { peppolId: peppolLookup.peppolId })")
    for (const messages of [sv, en]) {
      expect(messages.form_customer.peppol_lookup_no_invoices).toContain('{peppolId}')
      expect(messages.form_customer.peppol_lookup_no_invoices).not.toBe(messages.form_customer.peppol_lookup_not_found)
    }
  })

  it('reports a failed lookup in the language the form reads', () => {
    // A sandbox 403 says it in error_en, a structured error in message_en.
    expect(handler).toContain('serverErrorMessage(result, response.status, locale)')
    expect(handler).toContain('getErrorMessage(error, { locale })')
    expect(handler).not.toMatch(/getErrorMessage\(result/)
    expect(handler).not.toMatch(/getErrorMessage\(error\)/)
  })

  it('words the route refusals in English for an English form and in Swedish otherwise', async () => {
    const sandbox = sandboxBlockedResponse()
    const sandboxBody = await sandbox.json() as { error: string; error_en: string }
    expect(serverErrorMessage(sandboxBody, sandbox.status, 'en')).toBe(sandboxBody.error_en)
    expect(serverErrorMessage(sandboxBody, sandbox.status, 'sv')).toBe(SANDBOX_BLOCKED_MESSAGE_SV)

    const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
    const transient = errorResponseFromCode('TRANSIENT_ERROR', log as never, { reason: 'sandbox flag unreadable' })
    const transientBody = await transient.json() as { error: { message: string; message_en: string } }
    const en = serverErrorMessage(transientBody, transient.status, 'en')
    const sv = serverErrorMessage(transientBody, transient.status, 'sv')
    expect(en).toBe(transientBody.error.message_en)
    expect(sv).toBe(transientBody.error.message)
    expect(en).not.toBe(sv)
  })
})
