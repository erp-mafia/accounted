/**
 * "Avstängda bankkonton" is the way back the archive dialog promises
 * ("Kontot kan slås på igen under Pengar → Konton och saldo"). It lists every
 * account no bank connection holds, also one left on a revoked connection,
 * under the list of Konton och saldo, the bank accounts' one home.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import sv from '@/messages/sv.json'
import type { CashAccountWithBank } from '@/lib/cash-accounts/labels'

const state = vi.hoisted(() => ({ accounts: [] as unknown[], role: 'owner' }))

vi.mock('@/lib/reference-data/hooks', () => ({
  useCashAccounts: ({ enabledOnly = false } = {}) => ({
    cashAccounts: (state.accounts as CashAccountWithBank[]).filter((a) => !enabledOnly || a.enabled),
    isLoading: false,
    refresh: async () => {},
  }),
}))
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ role: state.role }) }))

import { SwitchedOffBankAccounts } from '../SwitchedOffBankAccounts'

const HEADING = sv.settings_voucher_series.per_account_disabled_heading

const account = (name: string, enabled: boolean, status: string | null) => ({
  id: name,
  name,
  enabled,
  currency: 'SEK',
  ledger_account: '1940',
  is_primary: false,
  bank_connection_id: status && `conn-${name}`,
  bank_connection: status && { bank_name: 'Banken', status },
})

/** The names listed under the heading, in order; null when the group is not there. */
function switchedOff(...accounts: ReturnType<typeof account>[]): string[] | null {
  state.accounts = accounts
  const text = visibleText(renderInLocale(createElement(SwitchedOffBankAccounts, {}), 'sv'))
  const at = text.indexOf(HEADING)
  if (at < 0) return null
  const below = text.slice(at).join(' ')
  return accounts.map((a) => a.name).filter((name) => below.includes(name))
}

beforeEach(() => {
  state.role = 'owner'
})

describe('Avstängda bankkonton', () => {
  it('lists an account left on a revoked connection, and one that never had a bank', () => {
    expect(switchedOff(account('Sparkonto', false, 'revoked'), account('Handkassa', false, null))).toEqual(['Sparkonto', 'Handkassa'])
  })

  it('leaves out an account a bank connection still holds: it is turned on from there', () => {
    expect(switchedOff(account('Skattesparande', false, 'active'), account('Buffert', false, 'expired'))).toBeNull()
  })

  it('leaves out the accounts that are on', () => {
    expect(switchedOff(account('Företagskonto', true, null))).toBeNull()
  })

  it('is shown to an owner or admin only, the same gate as the server', () => {
    state.role = 'member'
    expect(switchedOff(account('Handkassa', false, null))).toBeNull()
    state.role = 'admin'
    expect(switchedOff(account('Handkassa', false, null))).toEqual(['Handkassa'])
  })
})
