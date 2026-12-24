import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CompanySwitchState } from '@/lib/bank-feed/switch-campaign'

const switchStateFor = vi.fn()
vi.mock('@/lib/bank-feed/switch-campaign', async (original) => ({
  ...(await original<typeof import('@/lib/bank-feed/switch-campaign')>()),
  switchStateFor: (...args: unknown[]) => switchStateFor(...args),
}))

import { bankSwitchLines, loadBankSwitchLines } from '../bank-switch'
import { BANK_SWITCH_HEADING } from '../prompt'

const state = (over: Partial<CompanySwitchState> = {}): CompanySwitchState => ({
  state: 'pending',
  pending: [{ connection_id: 'conn-1', bank_name: 'Swedbank' }],
  uncovered: [],
  open_payments: 0,
  deadline: '2026-11-30',
  days_left: 1,
  passed: false,
  urgent: true,
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('bankSwitchLines', () => {
  it('says nothing when the campaign does not apply or nothing is left to switch', () => {
    expect(bankSwitchLines(null)).toBeNull()
    expect(bankSwitchLines(state({ state: 'done', pending: [] }))).toBeNull()
  })

  it('names the bank, the deadline and the one connection to switch, before the deadline', () => {
    const lines = bankSwitchLines(state())
    expect(lines).toBe(
      [
        `${BANK_SWITCH_HEADING}:`,
        '- Den gamla bankkopplingen (Enable Banking) upphör efter 2026-11-30. Därefter hämtar den inga transaktioner.',
        '- Byts till ny koppling med BankID under Inställningar → Källor → Bank: Swedbank. Länk: [Byt till ny koppling](/settings/connections?bank_connect_switch=conn-1).',
      ].join('\n'),
    )
  })

  it('says the old connection has stopped once the deadline has passed', () => {
    const lines = bankSwitchLines(state({ days_left: -2, passed: true }))
    expect(lines).toContain('upphörde efter 2026-11-30. Sedan dess hämtar den inga transaktioner, och en synkning genom den nekas.')
    expect(lines).not.toContain('upphör efter')
  })

  it('leads to the page with every connection when several wait, and names each bank once', () => {
    const lines = bankSwitchLines(
      state({
        pending: [
          { connection_id: 'conn-1', bank_name: 'Swedbank' },
          { connection_id: 'conn-2', bank_name: 'Swedbank' },
          { connection_id: 'conn-3', bank_name: 'Handelsbanken' },
        ],
      }),
    )
    expect(lines).toContain('Källor → Bank: Swedbank, Handelsbanken. Länk: [Byt till ny koppling](/settings/connections?bank_connect_switch=all).')
  })

  it('sends a bank the new connection does not reach to the file import', () => {
    const lines = bankSwitchLines(state({ state: 'uncovered', pending: [], uncovered: [{ connection_id: 'conn-9', bank_name: 'Wise' }] }))
    expect(lines).toContain('- Nås inte av den nya kopplingen: Wise. Kontoutdrag därifrån importeras som fil. Länk: [Importera fil](/import?mode=bank).')
    expect(lines).not.toContain('Byt till ny koppling')
  })

  it('names a connection without a bank name in words, not as an empty list', () => {
    expect(bankSwitchLines(state({ pending: [{ connection_id: 'conn-1', bank_name: '  ' }] }))).toContain(
      'Källor → Bank: en bank utan namn.',
    )
  })
})

describe('loadBankSwitchLines', () => {
  const supabase = {} as SupabaseClient

  it('reads the company state through the campaign module', async () => {
    switchStateFor.mockResolvedValue(state())
    expect(await loadBankSwitchLines(supabase, 'company-1')).toContain('Swedbank')
    expect(switchStateFor).toHaveBeenCalledWith({ supabase, companyId: 'company-1' })
  })

  it('answers null when the state cannot be read, so the answer goes on without it', async () => {
    switchStateFor.mockRejectedValue(new Error('connection refused'))
    expect(await loadBankSwitchLines(supabase, 'company-1')).toBeNull()
  })
})
