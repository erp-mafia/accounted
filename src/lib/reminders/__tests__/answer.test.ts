import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { loadReminderAnswer, recordReminderAnswer } from '../answer'

function reminderRow(overrides: Record<string, unknown> = {}, invoiceOverrides: Record<string, unknown> = {}) {
  return {
    id: 'rem-1',
    company_id: 'company-1',
    reminder_level: 1,
    response_type: null,
    action_token_used: false,
    interest_amount: 0,
    interest_rate: null,
    interest_days: null,
    reminder_fee: 0,
    invoice: {
      status: 'sent',
      invoice_number: 'F-1042',
      invoice_date: '2026-11-02',
      due_date: '2026-12-02',
      total: 12500,
      vat_amount: 2500,
      currency: 'SEK',
      paid_amount: null,
      deduction_total: null,
      deduction_reclaimed_total: 0,
      remaining_amount: 12500,
      credited_invoice_id: null,
      ore_rounding: false,
      customer: { name: 'Kund AB', language: 'sv' },
      ...invoiceOverrides,
    },
    ...overrides,
  }
}

function db(reminder: unknown, settings: unknown = { company_name: 'Säljaren AB', ore_rounding: false }) {
  const mock = createTableMockSupabase({ invoice_reminders: { data: reminder }, company_settings: { data: settings } })
  return { ...mock, client: mock.supabase as unknown as SupabaseClient }
}

describe('loadReminderAnswer', () => {
  it('shows what is left to pay, in the customer language, for a sent reminder only', async () => {
    const { client, findCalls } = db(reminderRow({}, { paid_amount: 10000, remaining_amount: 2500, customer: { name: 'Kund AB', language: 'en' } }))

    const answer = await loadReminderAnswer(client, 'tok-1')

    expect(answer?.companyId).toBe('company-1')
    expect(answer?.view).toMatchObject({
      language: 'en',
      companyName: 'Säljaren AB',
      invoiceNumber: 'F-1042',
      amount: 12500,
      paid: 10000,
      remaining: 2500,
      totalDue: 2500,
      feeDueSeparately: 0,
      alreadyResponded: false,
    })
    expect(findCalls('invoice_reminders', 'eq')).toEqual([['action_token', 'tok-1']])
  })

  it('opens the link of a mail the provider took, even when the row never reached sent', async () => {
    const { client, findCalls } = db(reminderRow())
    await loadReminderAnswer(client, 'tok-1')
    // Sent, or reserved/failed with the provider's message id: the mail most likely
    // went out. A reservation the provider never took leads nowhere.
    expect(findCalls('invoice_reminders', 'or')).toEqual([['status.eq.sent,and(status.in.(reserved,failed),provider_message_id.not.is.null)']])
  })

  it("keeps the old sender's fee and interest on its reminders, the fee apart on a foreign invoice", async () => {
    const sek = await loadReminderAnswer(db(reminderRow({ interest_amount: 10, interest_rate: 0.105, interest_days: 30, reminder_fee: 60 })).client, 'tok')
    expect(sek?.view).toMatchObject({ remaining: 12500, totalDue: 12570, feeDueSeparately: 0 })

    const eur = await loadReminderAnswer(db(reminderRow({ reminder_fee: 60 }, { currency: 'EUR', total: 1000, vat_amount: 200, remaining_amount: 1000 })).client, 'tok')
    expect(eur?.view).toMatchObject({ currency: 'EUR', totalDue: 1000, feeDueSeparately: 60, reminderFeeCurrency: 'SEK' })
  })

  it('owes nothing once the books say the invoice is paid', async () => {
    const answer = await loadReminderAnswer(db(reminderRow({}, { remaining_amount: 0, paid_amount: 12500 })).client, 'tok')
    expect(answer?.view).toMatchObject({ remaining: 0, paid: 12500, closedAs: null })
  })

  it('owes nothing on a credited, cancelled or written-off invoice, without calling it paid', async () => {
    for (const status of ['credited', 'cancelled', 'written_off'] as const) {
      // Crediting changes the status, not remaining_amount.
      const answer = await loadReminderAnswer(
        db(reminderRow({ reminder_fee: 60, interest_amount: 10 }, { status, remaining_amount: 12500 })).client,
        'tok',
      )
      expect(answer?.view).toMatchObject({ closedAs: status, remaining: 0, paid: 0, totalDue: 0, feeDueSeparately: 0 })
    }
    const open = await loadReminderAnswer(db(reminderRow({}, { status: 'overdue' })).client, 'tok')
    expect(open?.view).toMatchObject({ closedAs: null, remaining: 12500 })
  })

  it('asks for nothing, and does not call the invoice paid, once all that is left is a deduction Skatteverket refused', async () => {
    const refused = { deduction_total: 600, deduction_reclaimed_total: 600, ore_rounding: true, status: 'partially_paid' }
    const view = async (amounts: Record<string, unknown>) => (await loadReminderAnswer(db(reminderRow({}, { ...refused, ...amounts })).client, 'tok'))?.view
    // Öre in the total: the customer paid the 1 400 kr the invoice asked for, and the books took 1 399,75 of them.
    expect(await view({ total: 1999.75, paid_amount: 1399.75, remaining_amount: 600 })).toMatchObject({ remaining: 0, totalDue: 0, onlyRefusedLeft: true })
    expect(await view({ total: 2000, paid_amount: 1400, remaining_amount: 600 })).toMatchObject({ remaining: 0, totalDue: 0, onlyRefusedLeft: true })
    // Paid without a stored amount, as older settlements are (apply_rot_rut_reclaim_invoice).
    expect(await view({ total: 2000, paid_amount: null, remaining_amount: 600 })).toMatchObject({ remaining: 0, totalDue: 0, onlyRefusedLeft: true })
    // A part of the refused 600 kr is paid too.
    expect(await view({ total: 2000, paid_amount: 1700, remaining_amount: 300 })).toMatchObject({ remaining: 0, totalDue: 0, onlyRefusedLeft: true })
    // The customer's own share is still open: the reminder's amount stands.
    expect(await view({ total: 2000, paid_amount: 400, remaining_amount: 1600 })).toMatchObject({ remaining: 1000, totalDue: 1000, onlyRefusedLeft: false })
    // The refused part is paid too: the invoice is paid.
    expect(await view({ status: 'paid', total: 2000, paid_amount: 2000, remaining_amount: 0 })).toMatchObject({ remaining: 0, onlyRefusedLeft: false })
    expect((await loadReminderAnswer(db(reminderRow()).client, 'tok'))?.view).toMatchObject({ remaining: 12500, onlyRefusedLeft: false })
  })

  it('says which day the customer answered', async () => {
    const { client } = db(reminderRow({ response_type: 'will_pay', promised_on: '2027-01-08', action_token_used: true }))
    const answer = await loadReminderAnswer(client, 'tok-1')
    expect(answer?.view).toMatchObject({ alreadyResponded: true, previousResponse: 'will_pay', promisedOn: '2027-01-08' })
  })

  it('knows no other token', async () => {
    expect(await loadReminderAnswer(db(null).client, 'nope')).toBeNull()
  })
})

describe('recordReminderAnswer', () => {
  const NOW = new Date('2026-12-20T09:00:00Z')

  it('records the answer and the note once', async () => {
    const mock = createTableMockSupabase({
      invoice_reminders: [{ data: reminderRow() }, { data: [{ id: 'rem-1' }] }],
    })
    const result = await recordReminderAnswer(mock.supabase as unknown as SupabaseClient, {
      token: 'tok-1',
      action: 'disputed',
      note: 'Fel antal timmar',
      now: NOW,
    })
    expect(result).toBe('recorded')
    expect(mock.payloads('invoice_reminders', 'update')).toEqual([
      { response_type: 'disputed', response_at: NOW.toISOString(), action_token_used: true, response_note: 'Fel antal timmar' },
    ])
    // Only an unused link is written.
    expect(mock.findCalls('invoice_reminders', 'eq')).toContainEqual(['action_token_used', false])
  })

  it('records the day the customer pays by, on an unused link only', async () => {
    const mock = createTableMockSupabase({
      invoice_reminders: [{ data: reminderRow() }, { data: [{ id: 'rem-1' }] }],
    })
    const input = { token: 'tok-1', action: 'will_pay' as const, note: null, promisedOn: '2027-01-08', now: NOW }
    expect(await recordReminderAnswer(mock.supabase as unknown as SupabaseClient, input)).toBe('recorded')
    expect(mock.payloads('invoice_reminders', 'update')).toEqual([
      { response_type: 'will_pay', promised_on: '2027-01-08', response_at: NOW.toISOString(), action_token_used: true },
    ])
    expect(mock.findCalls('invoice_reminders', 'eq')).toContainEqual(['action_token_used', false])

    const raced = createTableMockSupabase({ invoice_reminders: [{ data: reminderRow() }, { data: [] }] })
    expect(await recordReminderAnswer(raced.supabase as unknown as SupabaseClient, input)).toBe('already_answered')
  })

  it('refuses an unknown token and a used link', async () => {
    const unknown = createTableMockSupabase({ invoice_reminders: { data: null } })
    expect(await recordReminderAnswer(unknown.supabase as unknown as SupabaseClient, { token: 'x', action: 'marked_paid', note: null, now: NOW })).toBe(
      'not_found',
    )
    const used = createTableMockSupabase({ invoice_reminders: { data: reminderRow({ action_token_used: true }) } })
    expect(await recordReminderAnswer(used.supabase as unknown as SupabaseClient, { token: 'x', action: 'marked_paid', note: null, now: NOW })).toBe(
      'already_answered',
    )
    expect(used.payloads('invoice_reminders', 'update')).toEqual([])
  })

  it('answers already_answered when another answer won the race', async () => {
    const mock = createTableMockSupabase({ invoice_reminders: [{ data: reminderRow() }, { data: [] }] })
    expect(await recordReminderAnswer(mock.supabase as unknown as SupabaseClient, { token: 't', action: 'marked_paid', note: null, now: NOW })).toBe(
      'already_answered',
    )
  })

  it('keeps the answer without the note while the note column is not there yet', async () => {
    let updates = 0
    const answerOrMissingColumn: TableMockResolver = (calls) => {
      if (!calls.some((c) => c.method === 'update')) return { data: reminderRow() }
      updates++
      return updates === 1 ? { data: null, error: { code: 'PGRST204', message: "Could not find the 'response_note' column" } } : { data: [{ id: 'rem-1' }] }
    }
    const mock = createTableMockSupabase({ invoice_reminders: answerOrMissingColumn })
    expect(await recordReminderAnswer(mock.supabase as unknown as SupabaseClient, { token: 't', action: 'marked_paid', note: 'Betalt 3/12', now: NOW })).toBe(
      'recorded',
    )
    expect(mock.payloads('invoice_reminders', 'update')).toEqual([
      expect.objectContaining({ response_note: 'Betalt 3/12' }),
      { response_type: 'marked_paid', response_at: NOW.toISOString(), action_token_used: true },
    ])
  })
})
