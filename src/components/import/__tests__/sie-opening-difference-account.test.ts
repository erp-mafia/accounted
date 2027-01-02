/**
 * An SIE file whose opening balance does not add up: the import books the
 * difference on the account the company's legal form closes its year to, and
 * the two steps that say so name that account. An enskild firma was asked to
 * accept a booking on 2099 and got one on 2010.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentProps, type ReactNode } from 'react'
import sv from '@/messages/sv.json'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import type { ImportPreview } from '@/lib/import/types'

const active = vi.hoisted(() => ({ company: null as { id: string; entity_type: string } | null }))

// A closed popover keeps its text out of a server render.
vi.mock('@/components/ui/help-popover', () => ({
  HelpPopover: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}))
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => active, useCompanyOptional: () => active }))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/lib/hooks/use-unsaved-changes', () => ({ useUnsavedChanges: () => {} }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/lib/reference-data/hooks', () => ({ useCompanySettings: () => ({ settings: null }) }))

import SIEPreviewStep from '../SIEPreviewStep'
import ImportReviewStep from '../ImportReviewStep'

const preview: ImportPreview = {
  companyName: 'Exempel', orgNumber: null, fiscalYearStart: '2026-01-01', fiscalYearEnd: '2026-12-31',
  accountCount: 40, voucherCount: 12, transactionLineCount: 40, openingBalanceTotal: 50000,
  trialBalance: { totalDebit: 50000, totalCredit: 48800, isBalanced: false },
  mappingStatus: { total: 40, mapped: 40, unmapped: 0, lowConfidence: 0 },
  excludedSystemAccounts: [], issues: [],
}
const noop = () => {}
const steps = {
  preview: () => createElement(SIEPreviewStep, {
    preview, issues: [], missingAccounts: [], onCreateAccounts: async () => {}, isCreatingAccounts: false, onContinue: noop, onBack: noop,
  }),
  review: () => review(),
}
function review(props: Partial<ComponentProps<typeof ImportReviewStep>> = {}) {
  return createElement(ImportReviewStep, { preview, mappings: [], onExecute: async () => {}, onBack: noop, isLoading: false, ...props })
}
/** The sentences of a step that name an account of group 20. */
const naming = (step: keyof typeof steps, locale: 'sv' | 'en') =>
  visibleText(renderInLocale(steps[step](), locale)).filter((text) => /\b20\d\d\b(?!-)/.test(text.replace(/\b2026\b/g, '')))

describe.each(['sv', 'en'] as const)('the account of an opening balance difference (%s)', (locale) => {
  const word = locale === 'sv' ? 'konto' : 'account'

  it.each([
    ['enskild_firma', '2010 (Eget kapital)'],
    ['ideell_forening', '2069 (Årets resultat)'],
    ['aktiebolag', '2099 (Årets resultat)'],
  ])('%s: every sentence names %s', (entity_type, account) => {
    active.company = { id: 'company-1', entity_type }
    // The help behind the "?" and the box to tick; then the note in the last step.
    for (const [step, sentences] of [['preview', 2], ['review', 1]] as const) {
      const said = naming(step, locale)
      expect(said).toHaveLength(sentences)
      for (const sentence of said) expect(sentence).toContain(`${word} ${account}`)
    }
  })

  it('names no account when the legal form is not known', () => {
    active.company = null
    expect(naming('preview', locale)).toEqual([])
    expect(naming('review', locale)).toEqual([])
  })
})

// The import books the difference with the file's opening balance, so a year
// that opens on other figures gets no such booking and is promised none.
it.each([
  ['a year that opens on last year', { preview: { ...preview, openingBalanceContinuity: { carriedForward: true, differences: [], sourceEdits: [], missingYears: [], noVouchers: false } } }],
  ['a file that is added to an imported year', { appending: true }],
  ['a file without an opening balance', { preview: { ...preview, openingBalanceTotal: 0 } }],
])('the last step promises no booking of the difference: %s', (_name, props) => {
  active.company = { id: 'company-1', entity_type: 'aktiebolag' }
  const note = (over: Partial<ComponentProps<typeof ImportReviewStep>>) => visibleText(renderInLocale(review(over), 'sv')).join(' ')
  const promise = sv.import.sie_review.imbalance_note.split('{')[0].trim()
  expect(note({})).toContain(promise)
  expect(note(props)).not.toContain(promise)
})
