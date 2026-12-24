/**
 * An agent's staged salary bank payments (prepare_salary_payment_orders) as
 * the person reviews and confirms them, rendered under both catalogues.
 *
 * Before: the review stated only the total and the currency, so the person
 * approved payments to employees they never saw; under the English catalogue
 * the attention line was the server's Swedish note, and the confirmation
 * dialog of a paid or booked run kept Swedish words of its own ("Granska
 * uppgifterna innan du bekräftar", "Tillbaka") under the proposal's Swedish
 * title. Now the review lists each payment as the run page's Betala via
 * banken does (name, masked account, amount, total), and the note and the
 * dialog's own words come from the catalogue.
 *
 * The dialog primitives are stubbed to pass their children through (a Radix
 * portal renders nothing on the server), so the text judged is the
 * confirmation dialog's own and what the page puts in it.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { looksSwedish } from '@/scripts/checks/swedish-ui-literal.mjs'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { formatCurrency } from '@/lib/utils'

type Children = { children?: ReactNode }

vi.mock('@/components/ui/dialog', () => {
  const pass = ({ children }: Children) => createElement('div', null, children)
  return {
    Dialog: ({ open, children }: Children & { open: boolean }) => (open ? createElement('div', null, children) : null),
    DialogContent: pass,
    DialogHeader: pass,
    DialogTitle: pass,
    DialogDescription: pass,
    DialogFooter: pass,
  }
})

const { OperationPreview } = await import('../OperationPreview')
const { ConfirmationDialog } = await import('@/components/ui/confirmation-dialog')
const { SalaryPayeeList, stagedSalaryPayees } = await import('@/components/salary/SalaryPayeeList')

type DialogProps = ComponentProps<typeof ConfirmationDialog>
/** The dialog's props without children, which createElement takes as its further arguments. */
const dialogProps = (props: Omit<DialogProps, 'children'>) => props as DialogProps

/** The server's note on a paid or booked run, as staging stores it (lib/operations/salary-run-bank-payment.ts). */
const SERVER_NOTE =
  'Lönekörningen är betald eller bokförd, har en betalfil eller en betalning som inte gick igenom: den som godkänner förslaget i Accounted bekräftar att lönen inte redan har betalats ut på annat sätt. Ingen API-nyckel kan godkänna det.'

// English-neutral names, so whatever reads as Swedish is the UI's.
const PREVIEW = {
  salary_run_id: '11111111-1111-4111-8111-111111111111',
  period: '2026-07',
  payment_date: '2026-07-25',
  cash_account_id: '22222222-2222-4222-8222-222222222222',
  debtor: { bank_name: 'SEB', bic: 'ESSESESS' },
  currency: 'SEK',
  requested_execution_date: '2026-07-24',
  date_moved_from: null,
  reference: 'Lön 2026-07',
  payees: [
    { employee_id: '33333333-3333-4333-8333-333333333331', name: 'Anna Berg', masked_account: '5000-****4567', amount: 28120.5, known_account: true },
    { employee_id: '33333333-3333-4333-8333-333333333332', name: 'John Lind', masked_account: '83279-****4321', amount: 31840, known_account: false },
  ],
  total: 59960.5,
  zero_payouts: 0,
  in_payment: 0,
  replaces_drafts: 0,
  confirmation_required: { status: 'booked', payment_file_generated_at: null },
  correction: null,
  warnings: [],
  compliance_warning: SERVER_NOTE,
}

/** An amount as visibleText reads it: its spaces normalised. */
const money = (amount: number) => formatCurrency(amount).replace(/\s+/g, ' ')

const review = (locale: 'sv' | 'en', template: boolean, preview: Record<string, unknown> = PREVIEW) =>
  visibleText(
    renderInLocale(
      createElement(OperationPreview, { op: { operation_type: 'prepare_salary_payment_orders', preview_data: preview }, detail: true, template }),
      locale,
    ),
  )

/** The /pending confirmation of a paid or booked run, composed as the page composes it. */
function confirmation(locale: 'sv' | 'en'): string[] {
  const messages = locale === 'sv' ? sv : en
  const payees = stagedSalaryPayees(PREVIEW)
  const dialog: ReactElement = createElement(
    ConfirmationDialog,
    dialogProps({
      open: true,
      onOpenChange: () => {},
      onConfirm: () => {},
      isSubmitting: false,
      title: messages.pending.salary_unpaid_title,
      warningText: messages.pending.salary_unpaid_body,
      confirmLabel: messages.pending.approve,
      confirmDisabled: true,
    }),
    payees ? createElement(SalaryPayeeList, payees) : null,
    createElement('span', null, messages.pending.salary_unpaid_label),
  )
  return visibleText(renderInLocale(dialog, locale))
}

describe("an agent's staged salary bank payments, as the person reviews them", () => {
  it.each([false, true])('lists each payment: the name, the masked account, the amount, and the total (template %s)', (template) => {
    for (const locale of ['sv', 'en'] as const) {
      const text = review(locale, template).join(' | ')
      expect(text).toContain('Anna Berg')
      expect(text).toContain('5000-****4567')
      expect(text).toContain(money(28120.5))
      expect(text).toContain('John Lind')
      expect(text).toContain('83279-****4321')
      expect(text).toContain(money(31840))
      expect(text).toContain(money(59960.5))
      expect(text).toContain(locale === 'sv' ? 'Totalt' : 'Total')
      // An account the bank has not paid salary to before is marked.
      expect(text).toContain(locale === 'sv' ? 'Nytt konto' : 'New account')
    }
  })

  it('names a salary whose amount has left the account already, before the person confirms that it has not', () => {
    const [anna, john] = PREVIEW.payees
    const left = { ...PREVIEW, payees: [{ ...anna, left_account_on: null }, { ...john, left_account_on: '2026-07-22' }] }
    for (const [locale, words] of [['sv', 'samma belopp lämnade kontot'], ['en', 'the same amount left the account']] as const) {
      const text = review(locale, false, left).join(' | ')
      expect(text).toContain(words)
      expect(text).toContain('2026-07-22')
      // A proposal staged before the day was read says nothing of it.
      expect(review(locale, false).join(' | ')).not.toContain(words)
    }
  })

  it('reads nothing Swedish under the English catalogue but the data it pays', () => {
    const text = review('en', false)
    expect(text.filter((line) => looksSwedish(line))).toEqual([])
    expect(text.join(' ')).toContain('whoever approves the proposal in Accounted confirms the salaries have not already been paid another way')
  })

  it('keeps the Swedish note under the Swedish catalogue', () => {
    expect(review('sv', false).join(' ')).toContain(SERVER_NOTE)
  })

  it('keeps the plain review for a preview that states no payments whole', () => {
    const withoutPayees = Object.fromEntries(Object.entries(PREVIEW).filter(([key]) => key !== 'payees'))
    const text = review('en', false, withoutPayees).join(' | ')
    expect(text).toContain(money(59960.5))
    expect(text).not.toContain('Anna Berg')
    const broken = { ...PREVIEW, payees: [{ ...PREVIEW.payees[0], amount: '28120.50' }] }
    expect(stagedSalaryPayees(broken)).toBeNull()
    expect(stagedSalaryPayees({ ...PREVIEW, payees: [] })).toBeNull()
    expect(stagedSalaryPayees(null)).toBeNull()
  })
})

describe('the confirmation of a paid or booked run', () => {
  it('reads nothing Swedish under the English catalogue', () => {
    const text = confirmation('en')
    expect(text.filter((line) => looksSwedish(line))).toEqual([])
    for (const words of ['Confirm the salaries have not been paid', 'Review the details before you confirm', 'Back', 'Approve']) {
      expect(text).toContain(words)
    }
    // The payments it confirms are listed above the box.
    expect(text.join(' ')).toContain('John Lind')
  })

  it('says the Swedish it said before under the Swedish catalogue', () => {
    const text = confirmation('sv')
    for (const words of ['Granska uppgifterna innan du bekräftar', 'Tillbaka', 'Godkänn']) expect(text).toContain(words)
  })

  it('keeps its default labels in both catalogues', () => {
    for (const [locale, confirm, submitting] of [
      ['sv', 'Bekräfta & skapa', 'Skapar…'],
      ['en', 'Confirm and create', 'Creating…'],
    ] as const) {
      const render = (isSubmitting: boolean) =>
        visibleText(
          renderInLocale(
            createElement(
              ConfirmationDialog,
              dialogProps({ open: true, onOpenChange: () => {}, onConfirm: () => {}, isSubmitting, title: 'T' }),
            ),
            locale,
          ),
        )
      expect(render(false)).toContain(confirm)
      expect(render(true)).toContain(submitting)
    }
  })
})
