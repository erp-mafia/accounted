import { describe, it, expect, vi, beforeEach } from 'vitest'

// Every email claims its place in the month's free emails; the rule has its own tests (lib/usage).
vi.mock('@/lib/usage/free-email', () => import('@/tests/free-email-fake'))
import type { SupabaseClient } from '@supabase/supabase-js'
import { makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import type { BankCheckResult } from '@/lib/collections/bank-check'
import { ReminderChannelError } from '../channel'
import { createFakeReminderChannel } from '../channels/fake'
import { claimFreeEmails, releaseFreeEmails } from '@/lib/usage/free-email'
import type { ReminderContext } from '../facts'
import type { ReminderInvoiceFacts } from '../policy'

vi.mock('../facts', () => ({ loadReminderContext: vi.fn() }))
vi.mock('@/lib/collections/bank-check', () => ({ runBankCheck: vi.fn() }))
vi.mock('@/lib/invoices/archived-invoice-pdf', () => ({ loadArchivedInvoicePdf: vi.fn() }))

const { loadReminderContext } = await import('../facts')
const { runBankCheck } = await import('@/lib/collections/bank-check')
const { loadArchivedInvoicePdf } = await import('@/lib/invoices/archived-invoice-pdf')
const { dispatchReminder } = await import('../dispatch')

// 2026-12-17 at noon in Stockholm: level 1 of an invoice due 2026-12-02 is due today.
const NOW = new Date('2026-12-17T11:00:00Z')

function facts(overrides: Partial<ReminderInvoiceFacts> = {}): ReminderInvoiceFacts {
  return {
    kind: 'invoice',
    status: 'sent',
    invoiceDate: '2026-11-02',
    dueDate: '2026-12-02',
    remaining: 2500,
    credited: false,
    delivery: 'delivered',
    imported: false,
    autogiro: false,
    recipient: 'kund@example.se',
    customerExcluded: false,
    withCollections: false,
    ...overrides,
  }
}

function context(overrides: Partial<ReminderContext> = {}, factOverrides: Partial<ReminderInvoiceFacts> = {}): ReminderContext {
  return {
    invoice: makeInvoice({ id: 'inv-1', invoice_number: 'F-1042', invoice_date: '2026-11-02', due_date: '2026-12-02', status: 'sent' }),
    customer: makeCustomer({ email: 'kund@example.se', invoice_email_cc_addresses: ['ekonomi@kund.se'] }),
    company: makeCompanySettings({
      company_name: 'Säljaren AB',
      email: 'faktura@saljaren.se',
      send_invoice_reminders: true,
      reminders_enabled_at: '2026-11-01T09:00:00Z',
      reminder_days_level_1: 15,
      reminder_days_level_2: 30,
      reminder_days_level_3: 45,
    }),
    companyInactive: false,
    amount: 2500,
    facts: facts(factOverrides),
    history: [],
    ...overrides,
  }
}

/** Automatic sending on, up to this level. */
function automaticCompany(maxLevel: 1 | 3) {
  return makeCompanySettings({
    send_invoice_reminders: true,
    reminders_enabled_at: '2026-11-01T09:00:00Z',
    reminders_automatic_at: '2026-11-10T09:00:00Z',
    reminders_automatic_max_level: maxLevel,
    reminder_days_level_1: 15,
    reminder_days_level_2: 30,
    reminder_days_level_3: 45,
  })
}

function bank(outcome: BankCheckResult['outcome']): BankCheckResult {
  return { outcome, freshness: outcome === 'pass' || outcome === 'candidates' ? 'fresh' : outcome, checkedAt: NOW.toISOString(), payeeAccounts: [], candidates: [], lastSyncedAt: null }
}

/**
 * invoice_reminders only: the reservation insert, the status updates, and
 * the take-back of a refused row after a duplicate (retaken: the row the
 * compare-and-set matched, null when none did). filters: each update's eq().
 */
function fakeDb(
  options: {
    reserveError?: { code: string; message: string }
    updateError?: { message: string }
    retaken?: { id: string; action_token: string } | null
  } = {},
) {
  const inserts: Record<string, unknown>[] = []
  const updates: Record<string, unknown>[] = []
  const filters: Array<Record<string, unknown>> = []
  const db = {
    from(table: string) {
      if (table !== 'invoice_reminders') throw new Error(`unexpected table ${table}`)
      return {
        insert(row: Record<string, unknown>) {
          inserts.push(row)
          return {
            select: () => ({
              single: async () =>
                options.reserveError ? { data: null, error: options.reserveError } : { data: { id: 'rem-1', action_token: 'tok-1' }, error: null },
            }),
          }
        },
        update(patch: Record<string, unknown>) {
          updates.push(patch)
          const where: Record<string, unknown> = {}
          filters.push(where)
          const chain = {
            eq: (column: string, value: unknown) => {
              where[column] = value
              return chain
            },
            select: () => ({ maybeSingle: async () => ({ data: options.retaken ?? null, error: null }) }),
            then: (resolve: (value: { error: unknown }) => void) => resolve({ error: options.updateError ?? null }),
          }
          return chain
        },
      }
    },
  }
  return { db: db as unknown as SupabaseClient, inserts, updates, filters }
}

const PDF = { filename: 'Faktura F-1042.pdf', content: Buffer.from('%PDF-1.7') }

function deps(db: SupabaseClient, channel = createFakeReminderChannel(), sendingEnabled = true) {
  return {
    db,
    channel,
    now: () => NOW,
    sendingEnabled,
    baseUrl: async () => 'https://app.accounted.se',
    sender: async () => ({}),
    invoicePdf: async (): Promise<typeof PDF | null> => PDF,
  }
}

const INPUT = { companyId: 'company-1', invoiceId: 'inv-1', level: 1 as const, actorUserId: 'user-1', mode: 'approved' as const }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(loadReminderContext).mockResolvedValue(context())
  vi.mocked(runBankCheck).mockResolvedValue(bank('pass'))
})

describe('dispatchReminder: gates', () => {
  it('sends nothing and reads nothing while the product switch is off', async () => {
    const { db, inserts } = fakeDb()
    expect(await dispatchReminder(deps(db, undefined, false), INPUT)).toEqual({ status: 'skipped', reason: 'sending_off' })
    expect(loadReminderContext).not.toHaveBeenCalled()
    expect(inserts).toHaveLength(0)
  })

  it('never reminds for an archived, reset or sandbox company', async () => {
    vi.mocked(loadReminderContext).mockResolvedValue(context({ companyInactive: true }))
    const { db } = fakeDb()
    for (const mode of ['approved', 'automatic', 'manual'] as const) {
      expect(await dispatchReminder(deps(db), { ...INPUT, mode })).toEqual({ status: 'skipped', reason: 'company_inactive' })
    }
  })

  it('runs the ladder only where the company turned reminders on; a pick needs only the product switch', async () => {
    vi.mocked(loadReminderContext).mockResolvedValue(
      context({ company: makeCompanySettings({ send_invoice_reminders: false, reminders_enabled_at: null }) }),
    )
    const { db } = fakeDb()
    expect(await dispatchReminder(deps(db), INPUT)).toEqual({ status: 'skipped', reason: 'reminders_off' })
    expect(await dispatchReminder(deps(db), { ...INPUT, mode: 'automatic' })).toEqual({ status: 'skipped', reason: 'reminders_off' })
    expect(await dispatchReminder(deps(db), { ...INPUT, mode: 'manual' })).toMatchObject({ status: 'sent' })
  })

  it('re-decides from fresh facts: a policy skip, or another level than approved', async () => {
    vi.mocked(loadReminderContext).mockResolvedValue(context({}, { status: 'paid', remaining: 0 }))
    const { db, inserts } = fakeDb()
    expect(await dispatchReminder(deps(db), INPUT)).toEqual({ status: 'skipped', reason: 'paid' })
    vi.mocked(loadReminderContext).mockResolvedValue(context())
    expect(await dispatchReminder(deps(db), { ...INPUT, level: 2 })).toEqual({ status: 'skipped', reason: 'changed' })
    expect(inserts).toHaveLength(0)
  })

  it('stops on a possible payment in the bank, whoever approved', async () => {
    vi.mocked(runBankCheck).mockResolvedValue(bank('candidates'))
    const { db } = fakeDb()
    expect(await dispatchReminder(deps(db), { ...INPUT, bankAttested: true })).toEqual({ status: 'skipped', reason: 'possible_payment' })
  })

  it('needs a fresh bank, or a person who approved with the stale bank shown, never in automatic mode', async () => {
    vi.mocked(loadReminderContext).mockResolvedValue(context({ company: automaticCompany(3) }))
    for (const outcome of ['stale', 'no_bank'] as const) {
      vi.mocked(runBankCheck).mockResolvedValue(bank(outcome))
      const { db } = fakeDb()
      expect(await dispatchReminder(deps(db), INPUT), outcome).toEqual({ status: 'skipped', reason: 'bank_not_fresh' })
      expect(await dispatchReminder(deps(db), { ...INPUT, mode: 'automatic', bankAttested: true }), outcome).toEqual({
        status: 'skipped',
        reason: 'bank_not_fresh',
      })
      expect(await dispatchReminder(deps(db), { ...INPUT, bankAttested: true }), outcome).toMatchObject({ status: 'sent' })
    }
  })

  it("sends the level the policy decides when a person's pick names none", async () => {
    const { db, inserts } = fakeDb()
    const { level: _level, ...pick } = INPUT
    expect(await dispatchReminder(deps(db), { ...pick, mode: 'manual' })).toMatchObject({ status: 'sent', level: 1 })
    expect(inserts[0]).toMatchObject({ reminder_level: 1, mode: 'manual' })
  })

  it('sends nothing when the level is already on record', async () => {
    const { db, filters } = fakeDb({ reserveError: { code: '23505', message: 'duplicate key value violates unique constraint' } })
    const channel = createFakeReminderChannel()
    expect(await dispatchReminder(deps(db, channel), INPUT)).toEqual({ status: 'skipped', reason: 'already_sent' })
    expect(channel.sent).toHaveLength(0)
    // Only a row the provider refused could have been taken back.
    expect(filters).toEqual([
      { company_id: 'company-1', invoice_id: 'inv-1', reminder_level: 1, status: 'failed', outcome_unknown: false },
    ])
  })

  it('takes back a row whose send the provider refused, and sends under it', async () => {
    const { db, updates } = fakeDb({
      reserveError: { code: '23505', message: 'duplicate key value violates unique constraint' },
      retaken: { id: 'rem-0', action_token: 'tok-0' },
    })
    const channel = createFakeReminderChannel()
    expect(await dispatchReminder(deps(db, channel), INPUT)).toMatchObject({ status: 'sent', reminderId: 'rem-0' })
    expect(updates[0]).toEqual({
      user_id: 'user-1',
      email_to: 'kund@example.se',
      mode: 'approved',
      status: 'reserved',
      reserved_at: NOW.toISOString(),
      failed_at: null,
      error_code: null,
      outcome_unknown: null,
    })
    expect(channel.sent[0]!.html).toContain('/invoice-action/tok-0')
  })

  it('in automatic mode, sends only the levels the company lets go by themselves, as it is set at the send', async () => {
    const levelTwo = [{ level: 1 as const, status: 'sent' as const, sentOn: '2026-11-17', providerStatus: 'delivered' as const, responseType: null, legacy: false }]
    const first = (overrides: Partial<ReminderContext> = {}, facts: Partial<ReminderInvoiceFacts> = {}) =>
      vi.mocked(loadReminderContext).mockResolvedValue(context({ company: automaticCompany(1), ...overrides }, facts))

    first()
    const one = fakeDb()
    expect(await dispatchReminder(deps(one.db), { ...INPUT, mode: 'automatic' })).toMatchObject({ status: 'sent', level: 1 })

    first({ history: levelTwo }, { dueDate: '2026-11-02' })
    const two = fakeDb()
    expect(await dispatchReminder(deps(two.db), { ...INPUT, level: 2, mode: 'automatic' })).toEqual({ status: 'skipped', reason: 'needs_person' })
    expect(two.inserts).toHaveLength(0)

    // Turned off after the run read it: nothing goes without a person.
    first({ company: makeCompanySettings({ send_invoice_reminders: true, reminders_enabled_at: '2026-11-01T09:00:00Z' }) })
    const off = fakeDb()
    expect(await dispatchReminder(deps(off.db), { ...INPUT, mode: 'automatic' })).toEqual({ status: 'skipped', reason: 'needs_person' })
    expect(off.inserts).toHaveLength(0)
  })

  it('in automatic mode, sends only for an invoice issued and delivered from Accounted', async () => {
    // Picked once from the invoice: on the ladder, but the next level waits for a person.
    const picked = [{ level: 1 as const, status: 'sent' as const, sentOn: '2026-11-17', providerStatus: 'delivered' as const, responseType: null, legacy: false }]
    for (const factOverrides of [{ imported: true }, { delivery: 'not_delivered' as const }, { delivery: 'no_history' as const }]) {
      vi.mocked(loadReminderContext).mockResolvedValue(context({ company: automaticCompany(3), history: picked }, { ...factOverrides, dueDate: '2026-11-02' }))
      const { db, inserts } = fakeDb()
      expect(await dispatchReminder(deps(db), { ...INPUT, level: 2, mode: 'automatic' })).toEqual({ status: 'skipped', reason: 'needs_person' })
      expect(inserts).toHaveLength(0)
      // A person's approval sends it.
      expect(await dispatchReminder(deps(db), { ...INPUT, level: 2 })).toMatchObject({ status: 'sent', level: 2 })
    }
  })
})

describe('dispatchReminder: the send', () => {
  it('reserves the row, sends to the customer with the copies, and records it as sent', async () => {
    const { db, inserts, updates } = fakeDb()
    const channel = createFakeReminderChannel()

    const outcome = await dispatchReminder(deps(db, channel), INPUT)

    expect(outcome).toEqual({ status: 'sent', reminderId: 'rem-1', level: 1, providerMessageId: 'fake-1', recorded: true })
    expect(inserts).toEqual([
      expect.objectContaining({
        invoice_id: 'inv-1',
        company_id: 'company-1',
        user_id: 'user-1',
        reminder_level: 1,
        mode: 'approved',
        status: 'reserved',
        email_to: 'kund@example.se',
      }),
    ])
    const [message] = channel.sent
    expect(message).toMatchObject({ to: ['kund@example.se'], cc: ['ekonomi@kund.se'], replyTo: 'faktura@saljaren.se', fromName: 'Säljaren AB' })
    expect(message.subject).toMatch(/^Vänlig påminnelse: Faktura F-1042/)
    expect(message.html).toContain('https://app.accounted.se/invoice-action/tok-1')
    expect(message.attachments).toEqual([{ filename: 'Faktura F-1042.pdf', content: PDF.content, contentType: 'application/pdf' }])
    expect(updates).toEqual([
      expect.objectContaining({ status: 'sent', sent_at: NOW.toISOString(), provider: 'fake', provider_message_id: 'fake-1' }),
    ])
  })

  it('reads the archived invoice PDF as the service role for the actor', async () => {
    vi.mocked(loadArchivedInvoicePdf).mockResolvedValue({
      ok: true,
      value: { filename: 'Faktura F-1042.pdf', bytes: new Uint8Array([37, 80, 68, 70]) } as never,
    })
    const { db } = fakeDb()
    const channel = createFakeReminderChannel()
    const { invoicePdf: _default, ...withoutPdf } = deps(db, channel)
    expect(await dispatchReminder(withoutPdf, INPUT)).toMatchObject({ status: 'sent' })
    expect(loadArchivedInvoicePdf).toHaveBeenCalledWith(db, 'company-1', 'inv-1', expect.anything(), { serviceActorUserId: 'user-1' })
    expect(channel.sent[0]!.attachments).toEqual([
      { filename: 'Faktura F-1042.pdf', content: Buffer.from([37, 80, 68, 70]), contentType: 'application/pdf' },
    ])
  })

  it('gives each send attempt its own idempotency key', async () => {
    const { db } = fakeDb()
    const channel = createFakeReminderChannel()
    await dispatchReminder(deps(db, channel), INPUT)
    expect(channel.sent[0]!.idempotencyKey).toBe(`reminder-rem-1-${NOW.getTime()}`)
  })

  it('sends without the invoice PDF when the archive has none or cannot give it', async () => {
    for (const invoicePdf of [async () => null, async () => Promise.reject(new Error('storage down'))]) {
      const { db } = fakeDb()
      const channel = createFakeReminderChannel()
      expect(await dispatchReminder({ ...deps(db, channel), invoicePdf }, INPUT)).toMatchObject({ status: 'sent' })
      expect(channel.sent[0]!.attachments).toBeUndefined()
    }
  })

  it('asks for payment by its send date plus eight days in the final reminder', async () => {
    vi.mocked(loadReminderContext).mockResolvedValue(
      context({
        history: [
          { level: 1, status: 'sent', sentOn: '2026-11-17', providerStatus: 'delivered', responseType: null, legacy: false },
          { level: 2, status: 'sent', sentOn: '2026-12-02', providerStatus: 'delivered', responseType: null, legacy: false },
        ],
      }, { dueDate: '2026-11-02', invoiceDate: '2026-11-02' }),
    )
    const { db } = fakeDb()
    const channel = createFakeReminderChannel()
    expect(await dispatchReminder(deps(db, channel), { ...INPUT, level: 3 })).toMatchObject({ status: 'sent' })
    expect(channel.sent[0]!.text).toContain('senast den 2026-12-25')
  })

  it('records a failed send, and says when the outcome is unknown', async () => {
    const { db, updates } = fakeDb()
    const channel = createFakeReminderChannel()
    channel.fail(new ReminderChannelError('EMAIL_SEND_THREW', { outcomeUnknown: true }))

    expect(await dispatchReminder(deps(db, channel), INPUT)).toEqual({
      status: 'failed',
      reminderId: 'rem-1',
      code: 'EMAIL_SEND_THREW',
      outcomeUnknown: true,
    })
    expect(updates).toEqual([
      expect.objectContaining({ status: 'failed', failed_at: NOW.toISOString(), error_code: 'EMAIL_SEND_THREW', outcome_unknown: true }),
    ])
  })

  it('keeps the provider id on a failed row the provider took for some recipients, so the answer link in it opens', async () => {
    const { db, updates } = fakeDb()
    const channel = createFakeReminderChannel()
    channel.fail(new ReminderChannelError('EMAIL_SEND_FAILED', { outcomeUnknown: true, provider: 'smtp', providerMessageId: '<abc@relay>' }))
    expect(await dispatchReminder(deps(db, channel), INPUT)).toMatchObject({ status: 'failed', outcomeUnknown: true })
    expect(updates).toEqual([
      expect.objectContaining({ status: 'failed', outcome_unknown: true, provider: 'smtp', provider_message_id: '<abc@relay>' }),
    ])
  })

  it('records a refusal as a known outcome, so the next decision may try again', async () => {
    const { db, updates } = fakeDb()
    const channel = createFakeReminderChannel()
    channel.fail(new ReminderChannelError('EMAIL_SEND_FAILED', { outcomeUnknown: false }))
    expect(await dispatchReminder(deps(db, channel), INPUT)).toMatchObject({ status: 'failed', outcomeUnknown: false })
    expect(updates).toEqual([expect.objectContaining({ status: 'failed', error_code: 'EMAIL_SEND_FAILED', outcome_unknown: false })])
  })

  it('gives the email\'s place in the month\'s free emails back after a refusal, and keeps it when the outcome is unknown', async () => {
    const refused = createFakeReminderChannel()
    refused.fail(new ReminderChannelError('EMAIL_SEND_FAILED', { outcomeUnknown: false }))
    await dispatchReminder(deps(fakeDb().db, refused), INPUT)
    expect(releaseFreeEmails).toHaveBeenCalledWith({ companyId: INPUT.companyId, period: '2026-12', count: 1 }, expect.anything())

    vi.mocked(releaseFreeEmails).mockClear()
    const unknown = createFakeReminderChannel()
    unknown.fail(new ReminderChannelError('EMAIL_SEND_THREW', { outcomeUnknown: true }))
    await dispatchReminder(deps(fakeDb().db, unknown), INPUT)
    expect(releaseFreeEmails).not.toHaveBeenCalled()
  })

  it('sends nothing past the month\'s free emails and records it as a known refusal', async () => {
    const { db, updates } = fakeDb()
    const channel = createFakeReminderChannel()
    vi.mocked(claimFreeEmails).mockResolvedValueOnce({ ok: false, code: 'EMAIL_FREE_LIMIT_REACHED', messageSv: 'Månadens 25 mejl är skickade.' })

    expect(await dispatchReminder(deps(db, channel), INPUT)).toEqual({
      status: 'failed',
      reminderId: 'rem-1',
      code: 'EMAIL_FREE_LIMIT_REACHED',
      outcomeUnknown: false,
    })
    expect(channel.sent).toEqual([])
    expect(updates).toEqual([expect.objectContaining({ status: 'failed', error_code: 'EMAIL_FREE_LIMIT_REACHED', outcome_unknown: false })])
  })

  it('says so when a sent reminder could not be recorded as sent, and keeps trying for the provider id', async () => {
    const { db, updates } = fakeDb({ updateError: { message: 'connection reset' } })
    expect(await dispatchReminder(deps(db), INPUT)).toMatchObject({ status: 'sent', recorded: false })
    // The answer link in the mail opens on the provider id alone (answer.ts).
    expect(updates[1]).toEqual({ provider: 'fake', provider_message_id: 'fake-1' })
  })

  it('reserves nothing when a read the mail needs fails, so no row stops the ladder', async () => {
    const { db, inserts } = fakeDb()
    const failing = { ...deps(db), sender: async () => Promise.reject(new Error('statement timeout')) }
    await expect(dispatchReminder(failing, INPUT)).rejects.toThrow(/statement timeout/)
    expect(inserts).toHaveLength(0)
  })
})
