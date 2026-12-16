import { describe, expect, it } from 'vitest'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { unusableAccountsError } from '../unusable-accounts'

const CODE = 'TX_CATEGORIZE_INVALID_ACCOUNT'

describe('unusableAccountsError', () => {
  it('a BAS number the chart lacks: activate it and keep it, never another account', () => {
    const error = getStructuredError(unusableAccountsError(CODE, { missing: ['6990'] }))
    expect(error).toMatchObject({
      code: CODE,
      retryable: false,
      remediation: { tool: 'gnubok_activate_accounts', args: { account_numbers: ['6990'] } },
    })
    expect(error.message_en).toBe(
      'Account 6990 is not in the chart of accounts yet, but is a standard BAS 2026 account. Keep it: activate it with gnubok_activate_accounts (account_numbers ["6990"]), then book on the same account. Do not pick another account because this one is missing.',
    )
    expect(error.message_sv).toBe(
      'Konto 6990 finns inte i kontoplanen än, men i BAS 2026. Behåll kontot: aktivera det (gnubok_activate_accounts) och bokför på samma konto. Byt inte konto för att det saknas.',
    )
    expect(error.message_en).not.toContain('gnubok_create_account')
  })

  it('a number outside the chart and BAS still names gnubok_create_account', () => {
    const error = getStructuredError(unusableAccountsError(CODE, { missing: ['4020'] }))
    expect(error.remediation).toMatchObject({ tool: 'gnubok_create_account', args: { account_number: '4020' } })
    expect(error.message_en).toContain('gnubok_create_account')
    expect(error.message_en).not.toContain('gnubok_activate_accounts')
    expect(error.message_sv).toContain('finns inte i kontoplanen och inte i BAS 2026')
  })

  it('a deactivated account is the user\'s to bring back', () => {
    const error = getStructuredError(unusableAccountsError(CODE, { inactive: ['4020'] }))
    expect(error.remediation).toMatchObject({ tool: 'gnubok_activate_accounts', args: { account_numbers: ['4020'] } })
    expect(error.message_en).toContain('Ask the user')
    expect(error.message_sv).toContain('är inaktivt i kontoplanen')
  })

  it('several at once: each kind by name, one activation for all it can take', () => {
    const error = getStructuredError(unusableAccountsError('BULK_BOOK_INVALID_ACCOUNT', { missing: ['2645', '4020', '2645'], inactive: ['6570'] }))
    expect(error.message_en).toContain('Account 2645 is not in the chart of accounts yet')
    expect(error.message_en).toContain('Account 6570 is deactivated')
    expect(error.message_en).toContain('Account 4020 is in neither the chart of accounts nor BAS 2026')
    expect(error.remediation).toMatchObject({ tool: 'gnubok_activate_accounts', args: { account_numbers: ['2645', '6570'] } })
  })
})
