/**
 * Which runs the ⋯ menu of a salary run offers to correct, and what the dialog
 * says first. Rendered with the real message files; the menu and the dialog
 * are drawn open.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement, Fragment, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import type { RunDetail } from '../run/types'

const { open } = vi.hoisted(() => ({
  open: (names: string[]) =>
    Object.fromEntries(names.map((name) => [name, ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children)])),
}))
vi.mock('@/components/ui/dropdown-menu', () =>
  open(['DropdownMenu', 'DropdownMenuTrigger', 'DropdownMenuContent', 'DropdownMenuItem', 'DropdownMenuSeparator']),
)
vi.mock('@/components/ui/dialog', () =>
  open(['Dialog', 'DialogContent', 'DialogHeader', 'DialogTitle', 'DialogDescription', 'DialogFooter', 'DialogConsequence']),
)
vi.mock('@/components/ui/record-header', () => ({ RecordHeader: ({ actions }: { actions: ReactNode }) => actions }))
vi.mock('@/contexts/CompanyContext', () => ({ useEmailSending: () => true }))

import { RunHeader } from '../run/RunHeader'

const IntlProvider = NextIntlClientProvider as (props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>) => ReturnType<typeof NextIntlClientProvider>

const nothing = () => {}
function render(run: Pick<RunDetail, 'status' | 'corrected_by_run_id'>, { canWrite = true, locale = 'sv' as 'sv' | 'en' } = {}): string {
  const props: ComponentProps<typeof RunHeader> = {
    run: { id: 'run-1', period_year: 2026, period_month: 12, payment_date: '2026-12-22', ...run } as RunDetail,
    canWrite,
    actionLoading: null,
    employeeCount: 1,
    isCalculated: true,
    onPreview: nothing,
    onRevert: nothing,
    onUnapprove: nothing,
    payslipChannels: ['email'],
    onSendPayslips: nothing,
    onStartPayslipSend: nothing,
    payslipDialogOpen: false,
    onPayslipDialogOpenChange: nothing,
    onDownloadPayslips: nothing,
    onDownloadAgi: nothing,
    onOpenForaReport: null,
    onDelete: nothing,
    onCorrect: nothing,
    onUpdatePaymentDate: async () => true,
  }
  return renderToStaticMarkup(createElement(IntlProvider, { locale, messages: locale === 'sv' ? sv : en }, createElement(RunHeader, props)))
}
const offersToCorrect = (html: string) => html.includes(sv.salary_run.action_correct)

describe('Korrigera on a salary run', () => {
  it('is there again once the draft that corrected the run has been deleted', () => {
    expect(offersToCorrect(render({ status: 'booked', corrected_by_run_id: null }))).toBe(true)
    expect(offersToCorrect(render({ status: 'corrected', corrected_by_run_id: null }))).toBe(true)
  })

  it('is not there while the run has its correction, nor when it is not known whether it has', () => {
    expect(offersToCorrect(render({ status: 'corrected', corrected_by_run_id: 'run-2' }))).toBe(false)
    expect(offersToCorrect(render({ status: 'corrected' }))).toBe(false)
  })

  it('is not there for a run that is not booked, nor for one who only reads', () => {
    for (const status of ['draft', 'review', 'approved', 'paid'] as const) expect(offersToCorrect(render({ status, corrected_by_run_id: null }))).toBe(false)
    expect(offersToCorrect(render({ status: 'corrected', corrected_by_run_id: null }, { canWrite: false }))).toBe(false)
  })

  it('says that the vouchers are reversed, or that they already are', () => {
    const reverses = { sv: 'Originalets verifikat vänds (storno)', en: 'The original vouchers are reversed (storno)' }
    const reversed = { sv: 'Originalets verifikat är redan vända (storno)', en: 'The original vouchers are already reversed (storno)' }
    for (const locale of ['sv', 'en'] as const) {
      const first = render({ status: 'booked', corrected_by_run_id: null }, { locale })
      expect(first).toContain(reverses[locale])
      expect(first).not.toContain(reversed[locale])
      const again = render({ status: 'corrected', corrected_by_run_id: null }, { locale })
      expect(again).toContain(reversed[locale])
      expect(again).not.toContain(reverses[locale])
    }
  })
})
