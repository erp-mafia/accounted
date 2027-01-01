/**
 * The mall editor warns when a template's lines leave debit and credit apart,
 * whether it splits the total over several cost lines or has only one.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderInLocale as render } from '@/tests/i18n-render'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import type { BookingTemplateLibraryLine } from '@/types'

vi.mock('@/lib/reference-data/hooks', () => ({
  useCompanySettings: () => ({ settings: { dimensions_enabled: false } }),
  useAccounts: () => ({ accounts: [] }),
  useDimensions: () => ({ dimensions: [] }),
}))
vi.mock('@/components/bookkeeping/VoucherLinesTable', () => ({ VoucherLinesTable: () => null }))
vi.mock('@/components/ui/info-tooltip', () => ({ InfoTooltip: () => null }))

import { TemplateForm } from '../TemplateForm'

const cost = (account: string, side: 'debit' | 'credit', ratio: number): BookingTemplateLibraryLine =>
  ({ account, label: '', side, type: 'business', ratio })
const payment: BookingTemplateLibraryLine = { account: '1930', label: '', side: 'credit', type: 'settlement', ratio: 1 }

const form = (lines: BookingTemplateLibraryLine[], locale: 'sv' | 'en' = 'sv', perLine = false) =>
  render(
    createElement(TemplateForm, {
      mode: 'edit',
      initialTemplate: {
        id: 'tpl-1',
        company_id: 'company-1',
        team_id: null,
        created_by: 'user-1',
        name: 'Pension',
        description: '',
        category: 'other',
        entity_type: 'all',
        lines,
        amount_mode: perLine ? 'per_line' : 'ratio',
        is_system: false,
        is_active: true,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      entityLabels: { all: 'Alla' },
      onSaved: () => {},
    }),
    locale,
  )

const WARNING_SV = sv.settings_booking_templates.lines_unbalanced_warning
const WARNING_EN = en.settings_booking_templates.lines_unbalanced_warning

describe('TemplateForm warning for lines that do not balance', () => {
  it('is quiet on a pension with its särskild löneskatt', () => {
    expect(form([payment, cost('7410', 'debit', 1), cost('7533', 'debit', 0.2426), cost('2514', 'credit', 0.2426)])).not.toContain(WARNING_SV)
  })

  it('shows when several shares book more than the total', () => {
    const lines = [payment, cost('5010', 'debit', 0.6), cost('5020', 'debit', 0.6)]
    expect(form(lines)).toContain(WARNING_SV)
    expect(form(lines, 'en')).toContain(WARNING_EN)
  })

  it('shows on a single cost line with the payment on the same side', () => {
    expect(form([cost('5410', 'debit', 1), { ...payment, side: 'debit' }])).toContain(WARNING_SV)
    expect(form([cost('5410', 'debit', 1), payment])).not.toContain(WARNING_SV)
  })

  it('has nothing to say on a per-line template, which splits no total', () => {
    expect(form([cost('5410', 'debit', 1), { ...payment, side: 'debit' }], 'sv', true)).not.toContain(WARNING_SV)
  })
})
