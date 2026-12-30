/**
 * In the browser the registry's sentences arrive a moment after the page
 * (loadErrorTexts). Until then an answer is worded from what the server sent.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/errors/structured-errors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/errors/structured-errors')>()
  return {
    ...actual,
    getErrorEntry: (code: string) => (code === 'VOUCHER_POSTED_THEN_FAILED' ? undefined : actual.getErrorEntry(code)),
  }
})

import { getErrorMessage } from '@/lib/errors/get-error-message'

describe('getErrorMessage before the registry has arrived', () => {
  it('still names the verifikat that was posted before something after it failed', () => {
    const body = {
      error: {
        code: 'VOUCHER_POSTED_THEN_FAILED',
        message: 'En verifikation bokfördes, men sedan gick något fel.',
        message_en: 'A voucher was booked, but then something went wrong.',
        details: { journal_entry_id: 'je-1', voucher: 'A7' },
      },
    }

    expect(getErrorMessage(body, { locale: 'sv' })).toBe('En verifikation bokfördes, men sedan gick något fel. Verifikationen är A7.')
    expect(getErrorMessage(body, { locale: 'en' })).toBe('A voucher was booked, but then something went wrong. The voucher is A7.')
  })
})
