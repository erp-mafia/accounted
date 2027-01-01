/**
 * What a person reads of a salary that never left the bank, from the rows of
 * its payment to the words: on the run page (GET /api/payments/orders and the
 * section it fills), in the list of runs (GET /api/salary/runs) and in the
 * checklist above it (GET /api/salary/cycle). By their status alone both runs
 * read as if all was well: one is booked, and the payments of the other have
 * been sent to the bank.
 */
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTranslator, NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createRowsMockSupabase, parseJsonResponse } from '@/tests/helpers'
import sv from '@/messages/sv.json'

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))

import { requireAuth } from '@/lib/auth/require-auth'
import { GET as listPayments } from '@/app/api/payments/orders/route'
import { GET as readCycle } from '@/app/api/salary/cycle/route'
import { GET as listRuns } from '@/app/api/salary/runs/route'
import type { PaymentOrder } from '@/components/payments/payments-client'
import type { PayrollCycle } from '@/lib/salary/payroll-cycle'
import { PayrollCycleChecklist } from '../PayrollCycleSection'
import { salariesNotPaidOut, SalaryBankPaymentSection } from '../SalaryBankPaymentSection'

type Row = Record<string, unknown>
const COMPANY = 'company-1'
const RUN = '77777777-7777-4777-8777-777777777777'

const payment = (id: string, name: string, overrides: Row): Row => ({
  id, company_id: COMPANY, purpose: 'salary', salary_run_id: RUN, employee_id: `emp-${id}`, payee_name: name, amount: 28291, currency: 'SEK', cash_account_id: 'acct-1',
  provider_payment_id: null, provider_status: null, provider_status_at: null, outcome_unknown_at: null, matched_transaction_id: null, signed_at: null, approved_at: null, cancelled_by: null, ...overrides,
})
const event = (order: string | null, signing: string | null, type: string, at: string, overrides: Row = {}): Row => ({
  id: `${type}-${order}-${at}`, company_id: COMPANY, payment_order_id: order, batch_id: signing, event_type: type, to_status: null, detail: {}, occurred_at: at, ...overrides,
})

/** In Swedish, with | for what stands between two texts. */
const words = (element: ReactElement) =>
  renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' } as never, element)).replace(/(<[^>]*>)+/g, '|')

/** What the run page says under Betala via banken, what the list says beside the run's status, and what the checklist says. */
async function read(run: Row, payments: Row[], signing: Row, events: Row[]) {
  const roster = payments.map(({ id, employee_id }) => ({ id: `row-${id}`, company_id: COMPANY, salary_run_id: RUN, employee_id: String(employee_id), net_salary: 28291, tax_withheld: 9000, tax_withheld_override: null }))
  const { supabase } = createRowsMockSupabase({
    salary_runs: [{ id: RUN, company_id: COMPANY, period_year: 2026, period_month: 11, payment_file_generated_at: null, salary_entry_id: null, ...run }],
    salary_run_employees: roster,
    payment_orders: payments.map((row) => ({ ...row, batch_id: signing.id, signing: { status: signing.status } })),
    payment_order_batches: [{ company_id: COMPANY, ...signing }],
    payment_order_events: events,
    transactions: [],
  })
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null } as never)
  const get = async <T,>(route: typeof listPayments, url: string) =>
    (await parseJsonResponse<{ data: T }>(await route(createMockRequest(url), { params: Promise.resolve({}) }))).body.data

  const orders = await get<PaymentOrder[]>(listPayments, `/api/payments/orders?salary_run_id=${RUN}`)
  const bank = { available: true, orders, live: orders.filter((order) => !order.ended_at_bank), earlierToPay: [], earlierSettled: [], earlierUnsettled: false, reload: () => undefined }
  const section = createElement(SalaryBankPaymentSection, { payments: bank, notPaidOut: salariesNotPaidOut(bank, roster), canPay: true, payButton: run.status !== 'approved', onPay: () => undefined })

  const [listed] = await get<Array<{ salaries_not_paid_out?: number }>>(listRuns, '/api/salary/runs')
  const t = createTranslator({ locale: 'sv', messages: sv, namespace: 'salary' })
  const cycle = await get<PayrollCycle>(readCycle, '/api/salary/cycle')
  return {
    page: words(section),
    list: listed.salaries_not_paid_out ? t('run_payments_stopped', { count: listed.salaries_not_paid_out }) : null,
    checklist: words(createElement(PayrollCycleChecklist, { cycle, onStartRun: () => undefined, canWrite: true })),
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('a salary that never left the bank', () => {
  it('is told on a booked run whose payment the bank refused, with the reason and Betala igen', async () => {
    vi.setSystemTime(new Date('2026-11-25T12:00:00Z'))
    const refused = payment('anna', 'Anna Exempel', {
      status: 'failed', provider_error_code: 'SWEDBANK_CLEARING_FIVE_DIGITS', requested_execution_date: '2026-11-26', created_at: '2026-11-25T09:00:00Z', updated_at: '2026-11-25T09:05:00Z',
    })
    const { page, list, checklist } = await read({ status: 'booked', payment_date: '2026-11-25', paid_at: '2026-11-25T08:00:00Z' }, [refused], { id: 'signing-1', status: 'failed' }, [
      event('anna', 'signing-1', 'submitted', '2026-11-25T09:04:00Z', { to_status: 'submitted' }),
      event('anna', null, 'error', '2026-11-25T09:05:00Z', { to_status: 'failed', detail: { code: 'SWEDBANK_CLEARING_FIVE_DIGITS' } }),
    ])
    for (const said of ['En lön har inte betalats ut via banken.', 'Swedbanks clearingnummer som börjar med 8 har fem siffror', 'Misslyckad', 'Betala igen']) expect(page).toContain(said)
    expect(list).toBe('1 betalning stoppad')
    expect(checklist).toContain('|Betala ut| · |1 betalning stoppad|Du|Öppna lönekörningen|')
  })

  it('is told on a run whose payments the bank would not let anybody sign, and none of them reads I betalning', async () => {
    vi.setSystemTime(new Date('2026-11-27T10:00:00Z'))
    const reason = 'PSU_OPEN_BANKING_RIGHTS_MISSING'
    const payments = ['Anna', 'Bo'].map((name) =>
      payment(name, `${name} Exempel`, {
        status: 'submitted', provider_payment_id: `bank-${name}`, provider_status: 'RCVD', provider_status_at: '2026-11-27T09:00:00Z', provider_error_code: reason,
        requested_execution_date: '2026-11-24', approved_at: '2026-11-20T09:00:00Z', created_at: '2026-11-20T08:55:00Z', updated_at: '2026-11-27T09:00:00Z',
      }),
    )
    const { page, list, checklist } = await read({ status: 'approved', payment_date: '2026-11-25' }, payments, { id: 'signing-1', status: 'failed' }, [
      event(null, 'signing-1', 'signing_started', '2026-11-20T09:02:00Z'),
      event(null, 'signing-1', 'error', '2026-11-20T09:03:00Z', { detail: { code: reason, stage: 'signing' } }),
      ...payments.flatMap(({ id, provider_payment_id }) => [
        event(String(id), 'signing-1', 'submitted', '2026-11-20T09:01:00Z', { to_status: 'submitted' }),
        event(String(id), null, 'error', '2026-11-20T09:04:00Z', { detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'no_answer', reason, provider_payment_id } }),
      ]),
    ])
    for (const said of ['Signeringen av 2 lönebetalningar avbröts', 'tillbaka till Att signera under Betalningar. Annars avbryter du dem under Pågår.', 'Inte signerad 2026-11-20: Behörighet saknas för Open Banking.', 'Signeringen avbröts']) expect(page).toContain(said)
    expect(page).not.toContain('I betalning')
    expect(list).toBe('2 betalningar stoppade')
    expect(checklist).toContain('|Betala ut| · |2 betalningar stoppade|Du|Öppna lönekörningen|')
  })
})
