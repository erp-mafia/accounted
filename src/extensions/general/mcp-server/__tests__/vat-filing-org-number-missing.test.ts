/**
 * gnubok_vat_declaration_validate and gnubok_vat_declaration_submit for a
 * company without an organisationsnummer, as the agent receives the refusal
 * (toToolError → getStructuredError).
 *
 * Both read the redovisare through resolveRedovisare, whose missing-number
 * case was a bare Error: UNKNOWN_ERROR, "Något gick fel. Försök igen.", for a
 * setting only the person can fill in. Now SKV_ORG_NUMBER_MISSING, not
 * retryable, saying where the number is filled in, as the AGI tools answer
 * the same gap. The real resolver reads both stored copies of the number,
 * and neither holds one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const mockSkvRequest = vi.fn()
vi.mock('@/extensions/general/skatteverket/lib/api-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, skvRequest: (...a: unknown[]) => mockSkvRequest(...a) }
})

const mockCalculateVatDeclaration = vi.fn()
vi.mock('@/lib/reports/vat-declaration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/vat-declaration')>()
  return { ...actual, calculateVatDeclaration: (...a: unknown[]) => mockCalculateVatDeclaration(...a) }
})

import { tools } from '../server'
import { toToolError } from '../tool-result'

const PERIOD = { period_type: 'monthly', year: 2026, period: 6 }

/** Run a tool that must refuse, and return the envelope the agent receives. */
async function refusal(name: string, supabase: unknown) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`missing tool ${name}`)
  let thrown: unknown
  try {
    await tool.execute(PERIOD, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
  } catch (err) {
    thrown = err
  }
  expect(thrown, `${name} should have refused`).toBeDefined()
  return toToolError(thrown, { toolName: name }).error
}

let prevSkv: string | undefined
beforeEach(() => {
  vi.clearAllMocks()
  prevSkv = process.env.SKATTEVERKET_ENABLED
  process.env.SKATTEVERKET_ENABLED = 'true'
})
afterEach(() => {
  if (prevSkv === undefined) delete process.env.SKATTEVERKET_ENABLED
  else process.env.SKATTEVERKET_ENABLED = prevSkv
})

describe('the VAT filing tools, for a company without an organisationsnummer', () => {
  it.each([
    ['gnubok_vat_declaration_validate', []],
    // The submit tool reads the company's moms cadence first.
    ['gnubok_vat_declaration_submit', [{ data: { moms_period: 'monthly' } }]],
  ])('%s refuses with SKV_ORG_NUMBER_MISSING, saying where the number is filled in', async (name, before) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    for (const answer of before) enqueue(answer)
    enqueue({ data: { org_number: null, entity_type: 'aktiebolag' } }) // company_settings
    enqueue({ data: { org_number: null, entity_type: 'aktiebolag' } }) // companies

    const error = await refusal(name, supabase)

    expect(error.code).toBe('SKV_ORG_NUMBER_MISSING')
    expect(error.retryable).toBe(false)
    expect(error.message_sv).toBe('Organisationsnummer saknas. Organisationsnumret fylls i under Inställningar → Företagsuppgifter.')
    expect(error.message_en).toBe('The organisation number is missing. The organisation number is filled in under Settings → Company details.')
    // Nothing computed, nothing sent to Skatteverket.
    expect(mockCalculateVatDeclaration).not.toHaveBeenCalled()
    expect(mockSkvRequest).not.toHaveBeenCalled()
  })
})
