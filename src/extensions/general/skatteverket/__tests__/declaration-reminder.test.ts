import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import type { SendEmailOptions, SendEmailResult } from '@/lib/email/service'

const sendEmail = vi.fn<(options: SendEmailOptions) => Promise<SendEmailResult>>()
const isConfigured = vi.fn(() => true)
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => ({ sendEmail, isConfigured }) }))
vi.mock('@/lib/email/brand-sender', () => ({
  getSenderForCompany: async () => ({ fromName: null, fromAddress: null, replyTo: null, brand: null }),
  getBaseUrlForBrand: () => 'https://app.accounted.se',
}))
const hasCapability = vi.fn(async (..._args: unknown[]) => true)
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: (...args: unknown[]) => hasCapability(...args) }))

import { openCompanyDestination } from '@/lib/company/open-link'
import { REMIND_DAYS_BEFORE, deadlineReference, sendSkvDeclarationReminders } from '../lib/declaration-reminder'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const FILER = 'user-filer'
const COLLEAGUE = 'user-colleague'
// 08:15 in Stockholm on 9 January: the moms and AGI of November are due on the 12th.
const NOW = new Date('2027-01-09T07:15:00Z')

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger

function deadline(type: string, overrides: Record<string, unknown> = {}) {
  return { company_id: COMPANY, tax_deadline_type: type, tax_period: '2026-11', due_date: '2027-01-12', ...overrides }
}

/** A connection whose last BankID login was in November: expired, past its refresh window. */
function deadToken(userId = FILER, overrides: Record<string, unknown> = {}) {
  return {
    user_id: userId,
    company_id: COMPANY,
    status: 'active',
    expires_at: '2026-11-09T13:00:00Z',
    refresh_token: 'ciphertext',
    refresh_count: 9,
    ...overrides,
  }
}

type Claim = { user_id: string; reference_id: string; delivery_status: string; days_before?: number }

/**
 * notification_log as the migration makes it: one claim per (user, reference),
 * the second insert a 23505. `readable: false` hides the claims from the
 * run's read of recent claims, as for a claim older than its lookback.
 */
function claimStore(insertError: { code: string; message: string } | null = null, { readable = true } = {}) {
  const rows: Claim[] = []
  const resolver = (calls: Array<{ method: string; args: unknown[] }>) => {
    const insert = calls.find((c) => c.method === 'insert')
    if (insert) {
      if (insertError) return { error: insertError }
      const row = insert.args[0] as Claim
      if (rows.some((r) => r.user_id === row.user_id && r.reference_id === row.reference_id)) {
        return { error: { code: '23505', message: 'duplicate key' } }
      }
      rows.push({ ...row })
      return { data: null }
    }
    // The read of recent claims, by user.
    const userIn = calls.find((c) => c.method === 'in' && c.args[0] === 'user_id')?.args[1] as string[] | undefined
    if (userIn && calls.some((c) => c.method === 'select')) {
      const seen = readable ? rows.filter((r) => userIn.includes(r.user_id)) : []
      return { data: seen.map(({ user_id, reference_id }) => ({ user_id, reference_id })) }
    }
    const userEq = calls.find((c) => c.method === 'eq' && c.args[0] === 'user_id')?.args[1]
    const refIn = (calls.find((c) => c.method === 'in' && c.args[0] === 'reference_id')?.args[1] ?? []) as string[]
    const scoped = (r: Claim) => r.user_id === userEq && refIn.includes(r.reference_id)
    if (calls.some((c) => c.method === 'delete')) {
      for (let i = rows.length - 1; i >= 0; i -= 1) if (scoped(rows[i]!)) rows.splice(i, 1)
      return { data: null }
    }
    const update = calls.find((c) => c.method === 'update')
    if (update) for (const r of rows) if (scoped(r)) Object.assign(r, update.args[0])
    return { data: null }
  }
  return { rows, resolver }
}

function database(options: {
  deadlines?: Array<ReturnType<typeof deadline>>
  tokens?: Array<ReturnType<typeof deadToken>>
  members?: string[]
  roles?: Record<string, string>
  archived?: boolean
  vatFilingMethod?: 'electronic' | 'paper' | null
  settings?: Array<{ user_id: string; email_enabled?: boolean | null; tax_deadlines_enabled?: boolean | null }>
  claims?: ReturnType<typeof claimStore>
}) {
  const claims = options.claims ?? claimStore()
  const members = options.members ?? [FILER, COLLEAGUE]
  const db = createTableMockSupabase({
    deadlines: { data: options.deadlines ?? [deadline('moms_monthly')] },
    skatteverket_tokens: { data: options.tokens ?? [deadToken()] },
    notification_log: claims.resolver,
    // The batch read lists members; the live-membership read asks for one row with its company.
    company_members: (calls) => {
      if (calls.some((c) => c.method === 'maybeSingle')) {
        const userId = calls.find((c) => c.method === 'eq' && c.args[0] === 'user_id')?.args[1] as string
        if (options.archived || !members.includes(userId)) return { data: null }
        const role = options.roles?.[userId] ?? 'owner'
        return { data: { company_id: COMPANY, role, companies: { archived_at: null, name: 'Bygg & Co AB', company_settings: null } } }
      }
      const ids = (calls.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
      return { data: ids.filter((id) => members.includes(id)).map((user_id) => ({ user_id })) }
    },
    profiles: (calls) => {
      const ids = (calls.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
      return { data: ids.map((id) => ({ id, email: `${id}@example.se`, deleted_at: null })) }
    },
    notification_settings: { data: options.settings ?? [] },
    company_settings: { data: { vat_filing_method: options.vatFilingMethod ?? 'electronic' } },
  })
  return { db, claims }
}

/**
 * Where a mail's BankID link goes, read the way the app reads it: the company
 * is opened (/oppna, openCompanyDestination), then the login starts, and it
 * comes back to `returnTo`.
 */
function connectLink(text: string | undefined): { company: string; path: string; returnTo: string | null } {
  const address = /^Anslut till Skatteverket med BankID: (\S+)$/m.exec(text ?? '')?.[1]
  const link = new URL(address ?? 'https://no-link.invalid/')
  const destination = openCompanyDestination(link.searchParams.get('next')) ?? ''
  const login = new URL(destination, link.origin)
  return {
    company: link.pathname.replace('/oppna/', ''),
    path: login.pathname,
    returnTo: login.searchParams.get('return_to'),
  }
}

async function run(db: ReturnType<typeof createTableMockSupabase>, now = NOW) {
  return sendSkvDeclarationReminders(db.supabase as unknown as SupabaseClient, log, { now })
}

beforeEach(() => {
  vi.clearAllMocks()
  isConfigured.mockReturnValue(true)
  hasCapability.mockResolvedValue(true)
  sendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
})

describe('sendSkvDeclarationReminders', () => {
  it('reads the open moms and AGI deadlines due from today to three days ahead, Swedish calendar days', async () => {
    const { db } = database({})
    await run(db)

    expect(REMIND_DAYS_BEFORE).toBe(3)
    expect(db.findCall('deadlines', 'gte')).toEqual(['due_date', '2027-01-09'])
    expect(db.findCall('deadlines', 'lte')).toEqual(['due_date', '2027-01-12'])
    expect(db.findCall('deadlines', 'in')).toEqual([
      'tax_deadline_type',
      ['moms_monthly', 'moms_quarterly', 'moms_yearly', 'arbetsgivardeklaration'],
    ])
    // Open only: lib/deadlines/open.ts.
    expect(db.findCalls('deadlines', 'eq')).toContainEqual(['is_completed', false])
    expect(db.findCalls('deadlines', 'is')).toContainEqual(['dismissed_at', null])
  })

  it('mails the person whose connection is dead, with a link that opens the company on the moms page', async () => {
    const { db, claims } = database({})
    const result = await run(db)

    expect(result).toEqual({ deadlines: 1, mailed: 1, claimRefused: 0, failed: 0, deferred: 0 })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const mail = sendEmail.mock.calls[0]![0]
    expect(mail.to).toBe(`${FILER}@example.se`)
    expect(mail.subject).toBe('Momsdeklarationen för Bygg & Co AB ska vara inne 12 januari')
    expect(mail.text).toContain('ska vara inne hos Skatteverket senast 12 januari 2027.')
    expect(mail.text).toContain(
      `Momsdeklarationen skickas från momssidan: https://app.accounted.se/oppna/${COMPANY}?next=%2Freports%2Fvat-declaration`,
    )
    expect(mail.text).not.toContain('lönekörning')
    expect(claims.rows).toEqual([
      {
        user_id: FILER,
        company_id: COMPANY,
        notification_type: 'skv_declaration_reminder',
        reference_id: deadlineReference(COMPANY, deadline('moms_monthly')),
        days_before: 3,
        delivery_status: 'sent',
        sent_at: expect.any(String),
      },
    ])
  })

  it.each([
    ['a month', '2026-11', '/reports/vat-declaration?sign=2026-11'],
    ['a quarter', '2026-Q3', '/reports/vat-declaration?sign=2026-Q3'],
    ['a broken räkenskapsår', '2025/2026', '/reports/vat-declaration?sign=2025%2F2026'],
    ['no period', null, '/reports/vat-declaration'],
  ])('links straight to the BankID login, which comes back to the moms of %s where it is sent', async (_label, taxPeriod, returnTo) => {
    const { db } = database({ deadlines: [deadline('moms_monthly', { tax_period: taxPeriod })] })
    await run(db)

    expect(connectLink(sendEmail.mock.calls[0]![0].text)).toEqual({
      company: COMPANY,
      path: '/api/extensions/ext/skatteverket/authorize',
      returnTo,
    })
  })

  it('comes back from the login to the Skatteverket connection when only the AGI is due: the salary pages show no failed login', async () => {
    const { db } = database({ deadlines: [deadline('arbetsgivardeklaration')] })
    await run(db)

    const { text } = sendEmail.mock.calls[0]![0]
    expect(connectLink(text)).toEqual({
      company: COMPANY,
      path: '/api/extensions/ext/skatteverket/authorize',
      returnTo: '/settings/skatteverket',
    })
    expect(text).toContain(`https://app.accounted.se/oppna/${COMPANY}?next=%2Fsalary`)
  })

  it('tells of moms and AGI due the same day in one mail', async () => {
    const { db, claims } = database({ deadlines: [deadline('moms_monthly'), deadline('arbetsgivardeklaration')] })
    await run(db)

    expect(sendEmail).toHaveBeenCalledTimes(1)
    const mail = sendEmail.mock.calls[0]![0]
    expect(mail.subject).toBe('Momsdeklarationen och arbetsgivardeklarationen för Bygg & Co AB ska vara inne 12 januari')
    expect(mail.text).toContain(`https://app.accounted.se/oppna/${COMPANY}?next=%2Fsalary`)
    // One login for both, back to the moms.
    expect(connectLink(mail.text).returnTo).toBe('/reports/vat-declaration?sign=2026-11')
    expect(claims.rows).toHaveLength(2)
  })

  it('mails one company per mail, each about its own deadline, when a person holds several dead connections', async () => {
    const other = '22222222-2222-4222-8222-222222222222'
    const { db } = database({
      deadlines: [deadline('moms_monthly'), deadline('arbetsgivardeklaration', { company_id: other, due_date: '2027-01-11' })],
      tokens: [deadToken(FILER), deadToken(FILER, { company_id: other })],
    })
    await run(db)

    expect(sendEmail).toHaveBeenCalledTimes(2)
    const texts = sendEmail.mock.calls.map(([m]) => m.text ?? '')
    expect(texts.some((t) => t.includes(`/oppna/${COMPANY}?next=%2Freports%2Fvat-declaration`) && !t.includes(other))).toBe(true)
    expect(texts.some((t) => t.includes(`/oppna/${other}?next=%2Fsalary`) && !t.includes(COMPANY))).toBe(true)
  })

  it('waits for the window: a deadline due later than three days ahead is left for a later run', async () => {
    // The deadlines read is bounded in the query (first test); here the window moves with the day.
    const { db } = database({})
    await run(db, new Date('2027-01-05T07:15:00Z'))

    expect(db.findCall('deadlines', 'lte')).toEqual(['due_date', '2027-01-08'])
  })

  it('does not mail a person whose connection is still live, nor one who holds no connection', async () => {
    const live = deadToken(FILER, { expires_at: '2027-01-09T07:45:00Z', refresh_count: 1 })
    const { db, claims } = database({ tokens: [live] })
    await run(db)

    expect(sendEmail).not.toHaveBeenCalled()
    expect(claims.rows).toEqual([])
    // COLLEAGUE is a member but never connected: no token row, no mail.
  })

  it('mails a connection Skatteverket ended (needs_reconsent) even before its token expired', async () => {
    const ended = deadToken(FILER, { status: 'needs_reconsent', expires_at: '2027-01-09T07:45:00Z' })
    const { db } = database({ tokens: [ended] })
    await run(db)

    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  it('mails each member who holds a dead connection of their own', async () => {
    const { db } = database({ tokens: [deadToken(FILER), deadToken(COLLEAGUE)] })
    await run(db)

    expect(sendEmail.mock.calls.map(([m]) => m.to).sort()).toEqual([`${COLLEAGUE}@example.se`, `${FILER}@example.se`])
  })

  it('never mails the same person twice about the same deadline', async () => {
    const claims = claimStore()
    const { db } = database({ claims })
    await run(db)
    await run(db, new Date('2027-01-10T07:15:00Z'))

    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(claims.rows).toHaveLength(1)
  })

  it('respects a person who switched mail or tax deadline notices off', async () => {
    const { db } = database({
      tokens: [deadToken(FILER), deadToken(COLLEAGUE)],
      settings: [
        { user_id: FILER, email_enabled: false },
        { user_id: COLLEAGUE, tax_deadlines_enabled: false },
      ],
    })
    await run(db)

    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('tells nobody about an archived company or a person who left it', async () => {
    const archived = database({ archived: true })
    await run(archived.db)
    const left = database({ members: [COLLEAGUE] })
    await run(left.db)

    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('removes the claim when the provider refused the mail, so the next run sends it', async () => {
    const claims = claimStore()
    const { db } = database({ claims })
    sendEmail.mockResolvedValueOnce({ success: false, error: 'rejected', outcomeUnknown: false })
    await run(db)
    expect(claims.rows).toEqual([])

    await run(db, new Date('2027-01-10T07:15:00Z'))
    expect(sendEmail).toHaveBeenCalledTimes(2)
    expect(claims.rows.map((r) => r.delivery_status)).toEqual(['sent'])
  })

  it('keeps the claim when nobody can tell whether the mail went out', async () => {
    const claims = claimStore()
    const { db } = database({ claims })
    sendEmail.mockResolvedValueOnce({ success: false, error: 'timeout', outcomeUnknown: true })
    await run(db)
    await run(db, new Date('2027-01-10T07:15:00Z'))

    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(claims.rows.map((r) => r.delivery_status)).toEqual(['failed'])
  })

  it('sends nothing while the database refuses the claim (the migration not applied yet)', async () => {
    const { db } = database({ claims: claimStore({ code: '23514', message: 'violates check constraint' }) })
    const result = await run(db)

    expect(sendEmail).not.toHaveBeenCalled()
    expect(result.claimRefused).toBe(1)
  })

  it('reads nothing more when no deadline is due, and sends nothing without a mail service', async () => {
    const empty = database({ deadlines: [] })
    expect(await run(empty.db)).toEqual({ deadlines: 0, mailed: 0, claimRefused: 0, failed: 0, deferred: 0 })
    expect(empty.db.findCall('skatteverket_tokens', 'select')).toBeUndefined()

    isConfigured.mockReturnValue(false)
    const { db } = database({})
    expect(await run(db)).toEqual({ deadlines: 0, mailed: 0, claimRefused: 0, failed: 0, deferred: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('names a deadline by the generator identity, so a rewritten or re-dated row is the same deadline', () => {
    const a = deadlineReference(COMPANY, deadline('moms_monthly'))
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(deadlineReference(COMPANY, deadline('moms_monthly'))).toBe(a)
    expect(deadlineReference(COMPANY, deadline('moms_monthly', { due_date: '2027-01-13' }))).toBe(a)
    expect(deadlineReference(COMPANY, deadline('arbetsgivardeklaration'))).not.toBe(a)
    expect(deadlineReference(COMPANY, deadline('moms_monthly', { tax_period: '2026-12' }))).not.toBe(a)
  })

  it('says nothing to a company without the Skatteverket capability: the app would refuse the filing', async () => {
    hasCapability.mockResolvedValue(false)
    const { db, claims } = database({})
    await run(db)

    expect(hasCapability).toHaveBeenCalledWith(expect.anything(), COMPANY, 'skatteverket')
    expect(sendEmail).not.toHaveBeenCalled()
    expect(claims.rows).toEqual([])
  })

  it('tells only roles that keep the books: not a viewer, not an invoicer', async () => {
    const { db } = database({
      tokens: [deadToken(FILER), deadToken(COLLEAGUE), deadToken('user-invoicer')],
      members: [FILER, COLLEAGUE, 'user-invoicer'],
      roles: { [FILER]: 'member', [COLLEAGUE]: 'viewer', 'user-invoicer': 'invoicer' },
    })
    await run(db)

    expect(sendEmail.mock.calls.map(([m]) => m.to)).toEqual([`${FILER}@example.se`])
  })

  it('leaves out the moms of a company that files it on paper, and still tells of its AGI', async () => {
    const paper = database({ vatFilingMethod: 'paper' })
    await run(paper.db)
    expect(sendEmail).not.toHaveBeenCalled()

    const both = database({ vatFilingMethod: 'paper', deadlines: [deadline('moms_monthly'), deadline('arbetsgivardeklaration')] })
    await run(both.db)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0]![0].subject).toBe('Arbetsgivardeklarationen för Bygg & Co AB ska vara inne 12 januari')
  })

  it('stops starting companies when the time budget is spent, and says how many are left', async () => {
    const { db, claims } = database({})
    const result = await sendSkvDeclarationReminders(db.supabase as unknown as SupabaseClient, log, { now: NOW, budgetMs: 0 })

    expect(result.deferred).toBe(1)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(claims.rows).toEqual([])
  })

  it('reads every connection in pages, so a slice of companies with many connections is read whole', async () => {
    const { db } = database({})
    await run(db)

    expect(db.findCall('skatteverket_tokens', 'order')).toEqual(['id'])
    expect(db.findCall('skatteverket_tokens', 'range')).toEqual([0, 999])
  })

  it('leaves out a person already told before any read of the company, so a later run is spent on the rest', async () => {
    const claims = claimStore()
    const { db } = database({ claims, tokens: [deadToken(FILER), deadToken(COLLEAGUE)] })
    await run(db)
    expect(sendEmail).toHaveBeenCalledTimes(2)

    hasCapability.mockClear()
    // A spent budget defers nothing: nobody is owed a mail.
    const result = await sendSkvDeclarationReminders(db.supabase as unknown as SupabaseClient, log, {
      now: new Date('2027-01-10T07:15:00Z'),
      budgetMs: 0,
    })
    expect(result.deferred).toBe(0)
    expect(hasCapability).not.toHaveBeenCalled()
    expect(sendEmail).toHaveBeenCalledTimes(2)
    // The read asks for this reminder's claims of the dead connections' owners, a week back.
    const read = db.findCalls('notification_log', 'in').find(([column]) => column === 'user_id')
    expect(read).toEqual(['user_id', [FILER, COLLEAGUE]])
    expect(db.findCalls('notification_log', 'eq')).toContainEqual(['notification_type', 'skv_declaration_reminder'])
    expect(db.findCalls('notification_log', 'gte')).toContainEqual(['sent_at', '2027-01-03T07:15:00.000Z'])
  })

  it('still mails only the person not yet told when a colleague was', async () => {
    const claims = claimStore()
    const { db } = database({ claims })
    await run(db)

    const both = database({ claims, tokens: [deadToken(FILER), deadToken(COLLEAGUE)] })
    await run(both.db, new Date('2027-01-10T07:15:00Z'))
    expect(sendEmail.mock.calls.map(([m]) => m.to)).toEqual([`${FILER}@example.se`, `${COLLEAGUE}@example.se`])
  })

  it('never mails twice when the read of recent claims misses one: the claim insert still decides', async () => {
    const claims = claimStore(null, { readable: false })
    const { db } = database({ claims })
    await run(db)
    await run(db, new Date('2027-01-10T07:15:00Z'))

    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(claims.rows).toHaveLength(1)
  })
})
