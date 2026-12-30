/**
 * An aktieägartillskott and a step of a kapitaländring are booked once, also
 * when an answer is lost on the way back. Both used to write the id of the
 * verifikat after posting it, and read an error as "nothing was posted": a
 * lost answer either blocked the step for ever or let it be booked twice
 * (dividends had the same fault, dividend-booked-once-with-split).
 *
 * Over a real PostgREST and Postgres. Nothing in the books is faked.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// The register's parties are read with the service client, here the harness's own.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => createToolPgClient(),
}))

import { bookCapitalChange, loadCapitalChanges } from '@/lib/bolaget/capital/capital-changes'
import { createShareholderContribution, loadContributions, type ContributionInput } from '@/lib/bolaget/capital/contributions'
import { reverseCapitalEntry } from '@/lib/bolaget/capital/postings'
import { loadRegisteredRepayments } from '@/lib/bolaget/capital/repayment-reporting'
import { whenInitialized } from '@/lib/initialized'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientDyingAfter, clientHeldAt, clientLosing, contextOf, standing, withTriggersOff } from './lost-answer'

type Company = Awaited<ReturnType<typeof seedCompany>>

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

const committing = (_: string, url: string) => url.includes('/rpc/commit_journal_entry')

/** A decided nyemission: 25 000 kr aktiekapital and 75 000 kr överkurs. */
async function decidedNyemission(over: { paid?: boolean } = {}) {
  const company = await seedCompany()
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, price_per_share, premium_amount, created_by)
     VALUES ($1, 'nyemission', '2026-05-01', 'extra_stamma', 250, 25000, 400, 75000, $2) RETURNING id`,
    [company.companyId, company.userId],
  )
  const changeId = rows[0]!.id
  if (over.paid) {
    const paid = await bookCapitalChange(contextOf(company, createToolPgClient()), { capital_change_id: changeId, step: 'payment', date: '2026-05-04' }, { dryRun: false })
    if (!paid.ok) throw new Error(paid.code)
  }
  return { ...company, changeId }
}

/** How many verifikat of the company with such a text stand in each state. */
async function entriesLike(company: Company, text: string): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM public.journal_entries WHERE company_id = $1 AND description LIKE $2 GROUP BY status`,
    [company.companyId, `${text}%`],
  )
  return Object.fromEntries(rows.map((r) => [r.status, r.n]))
}

const ageChange = (id: string) => withTriggersOff(`UPDATE public.capital_changes SET updated_at = now() - interval '1 hour' WHERE id = $1`, [id])

async function shareholder(company: Company): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.parties (id, company_id, user_id, display_name, kind, origin) VALUES ($1, $2, $3, 'Anna Ek', 'person', 'bolaget')`, [id, company.companyId, company.userId])
  return id
}

describe.each([
  { step: 'payment' as const, date: '2026-05-04', text: 'Nyemission: inbetalning' },
  { step: 'registration' as const, date: '2026-05-11', text: 'Nyemission: registrerad' },
])('the $step of a nyemission', ({ step, date, text }) => {
  const prepared = () => decidedNyemission({ paid: step === 'registration' })

  it('whose claim lost its answer can be booked again, once', async () => {
    const company = await prepared()
    const input = { capital_change_id: company.changeId, step, date }
    await expect(bookCapitalChange(contextOf(company, clientLosing((method, url) => method === 'PATCH' && url.includes('/capital_changes?'))), input, { dryRun: false })).rejects.toThrow()
    expect(await standing(company, text)).toBe(0)
    await ageChange(company.changeId)
    expect(await bookCapitalChange(contextOf(company, createToolPgClient()), input, { dryRun: false })).toMatchObject({ ok: true })
    expect(await standing(company, text)).toBe(1)
  })

  it('whose posting lost its answer is never booked twice', async () => {
    const company = await prepared()
    const input = { capital_change_id: company.changeId, step, date }
    await bookCapitalChange(contextOf(company, clientLosing(committing)), input, { dryRun: false }).catch(() => null)
    expect(await standing(company, text)).toBe(1)
    await bookCapitalChange(contextOf(company, createToolPgClient()), input, { dryRun: false }).catch(() => null)
    expect(await standing(company, text)).toBe(1)
  })

  /** The change with its step named and never posted: the process died in between. */
  async function diedBeforePosting() {
    const company = await prepared()
    const input = { capital_change_id: company.changeId, step, date }
    let writes = 0
    const dying = clientDyingAfter((method, url) => method === 'PATCH' && url.includes('/capital_changes?') && (writes += 1) === 2)
    await expect(bookCapitalChange(contextOf(company, dying), input, { dryRun: false })).rejects.toThrow()
    expect(await entriesLike(company, text)).toEqual({ draft: 1 })
    return { company, input, whole: contextOf(company, createToolPgClient()) }
  }

  it('whose draft was named and the answer lost is taken back, and can be booked at once', async () => {
    const company = await prepared()
    const input = { capital_change_id: company.changeId, step, date }
    let writes = 0
    const lost = clientLosing((method, url) => method === 'PATCH' && url.includes('/capital_changes?') && (writes += 1) === 2)
    await expect(bookCapitalChange(contextOf(company, lost), input, { dryRun: false })).rejects.toThrow()
    expect(await entriesLike(company, text)).toEqual({ cancelled: 1 })
    expect(await bookCapitalChange(contextOf(company, createToolPgClient()), input, { dryRun: false })).toMatchObject({ ok: true })
    expect(await standing(company, text)).toBe(1)
  })

  it('that stopped before it was posted is not shown as done, and is booked once when nobody can be working on it', async () => {
    const { company, input, whole } = await diedBeforePosting()
    expect(await loadCapitalChanges(whole)).toMatchObject([{ status: 'decided', registered_on: null, registration_entry_id: null, ...(step === 'payment' ? { payment_entry_id: null } : {}) }])
    for (const dryRun of [true, false]) expect(await bookCapitalChange(whole, input, { dryRun })).toEqual({ ok: false, code: 'CAPITAL_STEP_IN_PROGRESS' })
    await ageChange(company.changeId)
    expect(await bookCapitalChange(whole, input, { dryRun: true })).toMatchObject({ ok: true, dryRun: true })
    expect(await entriesLike(company, text)).toEqual({ draft: 1 })
    expect(await bookCapitalChange(whole, input, { dryRun: false })).toMatchObject({ ok: true })
    expect(await entriesLike(company, text)).toEqual({ cancelled: 1, posted: 1 })
    expect(await loadCapitalChanges(whole)).toMatchObject([step === 'payment' ? { status: 'decided', payment_entry_id: expect.any(String) } : { status: 'registered', registered_on: date }])
  })

  it('that stopped in a year locked since waits for the year to be unlocked', async () => {
    const { company, input, whole } = await diedBeforePosting()
    await ageChange(company.changeId)
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE company_id = $1`, [company.companyId])
    for (const dryRun of [true, false]) expect(await bookCapitalChange(whole, input, { dryRun })).toEqual({ ok: false, code: 'CAPITAL_STEP_PERIOD_LOCKED' })
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = NULL WHERE company_id = $1`, [company.companyId])
    expect(await bookCapitalChange(whole, input, { dryRun: false })).toMatchObject({ ok: true })
    expect(await standing(company, text)).toBe(1)
  })

  it.each([
    { where: 'before it names its draft', nth: 2, held: (method: string, url: string) => method === 'PATCH' && url.includes('/capital_changes?') },
    { where: 'before it posts', nth: 1, held: committing },
  ])('that wakes up $where, after it was booked again, posts nothing', async ({ nth, held }) => {
    const company = await prepared()
    const input = { capital_change_id: company.changeId, step, date }
    const slow = clientHeldAt(held, nth)
    const stalled = bookCapitalChange(contextOf(company, slow.client), input, { dryRun: false }).then((o) => (o.ok ? 'booked' : o.code), () => 'threw')
    await slow.reached
    await ageChange(company.changeId)
    const again = await bookCapitalChange(contextOf(company, createToolPgClient()), input, { dryRun: false })
    slow.release()
    expect(await stalled).not.toBe('booked')
    expect(again).toMatchObject({ ok: true })
    expect(await standing(company, text)).toBe(1)
  })

  it.each([{ left: 'claimed', claim: step }, { left: 'released', claim: null }])('left $left beside a posted verifikat nothing names, is not booked again until that one is reversed', async ({ claim }) => {
    const company = await prepared()
    const whole = contextOf(company, createToolPgClient())
    const input = { capital_change_id: company.changeId, step, date }
    const booked = await bookCapitalChange(whole, input, { dryRun: false })
    if (!booked.ok || booked.dryRun) throw new Error('not booked')
    // As the code before this one could leave it: posted, and the name never written.
    await withTriggersOff(
      step === 'payment'
        ? `UPDATE public.capital_changes SET payment_entry_id = NULL, booking_claim = $2, updated_at = now() - interval '1 hour' WHERE id = $1`
        : `UPDATE public.capital_changes SET registration_entry_id = NULL, registered_on = NULL, status = 'decided', booking_claim = $2, updated_at = now() - interval '1 hour' WHERE id = $1`,
      [company.changeId, claim],
    )
    for (const dryRun of [true, false]) expect(await bookCapitalChange(whole, input, { dryRun })).toMatchObject({ ok: false, code: 'CAPITAL_VOUCHER_UNLINKED', details: { vouchers: [expect.stringContaining(date)] } })
    await reverseCapitalEntry({ supabase: whole.supabase, companyId: company.companyId, userId: company.userId, entryId: booked.data.journal_entry_id! })
    expect(await bookCapitalChange(whole, input, { dryRun: false })).toMatchObject({ ok: true })
    expect(await standing(company, text)).toBe(1)
  })
})

it('a minskning för återbetalning whose registration was never posted is not one that KU31 and K10 name', async () => {
  const company = await seedCompany()
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.capital_changes (company_id, kind, decided_on, decided_by, share_count, share_capital_amount, purpose, target_account, created_by)
     VALUES ($1, 'minskning', '2026-05-01', 'extra_stamma', 0, 25000, 'aterbetalning', '2890', $2) RETURNING id`,
    [company.companyId, company.userId],
  )
  const whole = contextOf(company, createToolPgClient())
  const input = { capital_change_id: rows[0]!.id, step: 'registration' as const, date: '2026-05-11' }
  let writes = 0
  const dying = clientDyingAfter((method, url) => method === 'PATCH' && url.includes('/capital_changes?') && (writes += 1) === 2)
  await expect(bookCapitalChange(contextOf(company, dying), input, { dryRun: false })).rejects.toThrow()
  expect(await loadRegisteredRepayments(whole, 2026)).toEqual([])
  await ageChange(input.capital_change_id)
  expect(await bookCapitalChange(whole, input, { dryRun: false })).toMatchObject({ ok: true })
  expect(await loadRegisteredRepayments(whole, 2026)).toMatchObject([{ registered_on: '2026-05-11' }])
})

describe('an aktieägartillskott', () => {
  const input = (party_id: string): ContributionInput => ({ holder: { party_id }, promised_on: '2026-03-01', amount: 50_000, conditional: true })

  it.each([
    { what: 'posting', lost: committing },
    { what: 'record', lost: (method: string, url: string) => method === 'POST' && url.includes('/shareholder_contributions') },
  ])('whose $what lost its answer is never booked twice', async ({ lost }) => {
    const company = await seedCompany()
    const anna = await shareholder(company)
    await createShareholderContribution(contextOf(company, clientLosing(lost)), input(anna), { dryRun: false }).catch(() => null)
    await createShareholderContribution(contextOf(company, createToolPgClient()), input(anna), { dryRun: false }).catch(() => null)
    expect(await standing(company, 'Villkorat aktieägartillskott')).toBe(1)
  })

  const ageAll = (company: Company) => withTriggersOff(`UPDATE public.shareholder_contributions SET updated_at = now() - interval '1 hour' WHERE company_id = $1`, [company.companyId])
  const rowsOf = async (company: Company) => (await getPool().query<{ status: string }>(`SELECT status FROM public.shareholder_contributions WHERE company_id = $1 ORDER BY status`, [company.companyId])).rows.map((r) => r.status)

  it('whose record lost its answer is withdrawn, and can be booked at once', async () => {
    const company = await seedCompany()
    const anna = await shareholder(company)
    await expect(createShareholderContribution(contextOf(company, clientLosing((method, url) => method === 'POST' && url.includes('/shareholder_contributions'))), input(anna), { dryRun: false })).rejects.toThrow()
    expect(await createShareholderContribution(contextOf(company, createToolPgClient()), input(anna), { dryRun: false })).toMatchObject({ ok: true })
    expect(await rowsOf(company)).toEqual(['booked', 'cancelled'])
  })

  it('asked for again names the verifikat that has it, and is booked beside it only when that one is named', async () => {
    const company = await seedCompany()
    const whole = contextOf(company, createToolPgClient())
    const anna = await shareholder(company)
    const first = await createShareholderContribution(whole, input(anna), { dryRun: false })
    if (!first.ok || first.dryRun) throw new Error('not booked')
    await ageAll(company)
    // By the person, or by the name typed again.
    for (const holder of [{ party_id: anna }, { name: 'Anna Ek' }]) {
      expect(await createShareholderContribution(whole, { ...input(anna), holder }, { dryRun: false })).toMatchObject({ ok: false, code: 'CONTRIBUTION_ALREADY_BOOKED', details: { vouchers: expect.stringMatching(/^A\d+$/) } })
    }
    const preview = await createShareholderContribution(whole, input(anna), { dryRun: true })
    expect(preview).toMatchObject({ ok: true, preview: { same_booked_contribution_ids: [first.data.shareholder_contribution_id], warnings: [expect.stringMatching(/redan bokfört i verifikat A\d+/)] } })
    const another = { ...input(anna), besides_contribution_ids: [first.data.shareholder_contribution_id] }
    const second = await createShareholderContribution(whole, another, { dryRun: false })
    expect(second).toMatchObject({ ok: true })
    expect(second).not.toHaveProperty('warnings')
    // Sent again, its answer lost: the one just booked is not among those it names.
    expect(await createShareholderContribution(whole, another, { dryRun: false })).toMatchObject({ ok: false, code: 'CONTRIBUTION_ALREADY_BOOKED' })
    expect(await standing(company, 'Villkorat aktieägartillskott')).toBe(2)
  })

  it('of another owner, the same day and amount, is another one', async () => {
    const company = await seedCompany()
    const whole = contextOf(company, createToolPgClient())
    for (const holder of [{ name: 'Karl Erik Berg' }, { name: 'Anna Ek' }, { name: 'Erik Andersson Holding AB', kind: 'company' as const, org_number: '556012-5790' }, { name: 'Andersson Holding AB', kind: 'company' as const, org_number: '556036-0793' }]) {
      expect(await createShareholderContribution(whole, { ...input(''), holder }, { dryRun: false })).toMatchObject({ ok: true })
      expect(await createShareholderContribution(whole, { ...input(''), holder }, { dryRun: false })).toMatchObject({ ok: false, code: 'CONTRIBUTION_ALREADY_BOOKED' })
    }
    expect(await standing(company, 'Villkorat aktieägartillskott')).toBe(4)
  })

  it('whose draft was named and the answer lost is withdrawn, and can be booked at once', async () => {
    const company = await seedCompany()
    const anna = await shareholder(company)
    await expect(createShareholderContribution(contextOf(company, clientLosing((method, url) => method === 'PATCH' && url.includes('/shareholder_contributions'))), input(anna), { dryRun: false })).rejects.toThrow()
    expect(await rowsOf(company)).toEqual(['cancelled'])
    expect(await createShareholderContribution(contextOf(company, createToolPgClient()), input(anna), { dryRun: false })).toMatchObject({ ok: true })
    expect(await entriesLike(company, 'Villkorat aktieägartillskott')).toEqual({ cancelled: 1, posted: 1 })
  })

  it.each([
    { stage: 'recorded', last: (method: string, url: string) => method === 'POST' && url.includes('/shareholder_contributions'), left: {} },
    { stage: 'drafted and named', last: (method: string, url: string) => method === 'PATCH' && url.includes('/shareholder_contributions'), left: { draft: 1 } },
  ])('that stopped once $stage is not listed, and is booked once when nobody can be working on it', async ({ last, left }) => {
    const company = await seedCompany()
    const whole = contextOf(company, createToolPgClient())
    const anna = await shareholder(company)
    await expect(createShareholderContribution(contextOf(company, clientDyingAfter(last)), input(anna), { dryRun: false })).rejects.toThrow()
    expect(await entriesLike(company, 'Villkorat aktieägartillskott')).toEqual(left)
    expect(await loadContributions(whole)).toEqual([])
    for (const dryRun of [true, false]) expect(await createShareholderContribution(whole, input(anna), { dryRun })).toEqual({ ok: false, code: 'CAPITAL_STEP_IN_PROGRESS' })
    await ageAll(company)
    expect(await createShareholderContribution(whole, input(anna), { dryRun: true })).toMatchObject({ ok: true, dryRun: true })
    expect(await entriesLike(company, 'Villkorat aktieägartillskott')).toEqual(left)
    expect(await createShareholderContribution(whole, input(anna), { dryRun: false })).toMatchObject({ ok: true })
    expect(await entriesLike(company, 'Villkorat aktieägartillskott')).toEqual({ ...(left.draft ? { cancelled: 1 } : {}), posted: 1 })
    expect(await rowsOf(company)).toEqual(['booked', 'cancelled'])
  })

  it('beside a posted verifikat nothing names is not booked again until that one is reversed', async () => {
    const company = await seedCompany()
    const whole = contextOf(company, createToolPgClient())
    const anna = await shareholder(company)
    const booked = await createShareholderContribution(whole, input(anna), { dryRun: false })
    if (!booked.ok || booked.dryRun) throw new Error('not booked')
    // As the code before this one could leave it: posted, and never recorded.
    await withTriggersOff(`DELETE FROM public.shareholder_contributions WHERE company_id = $1`, [company.companyId])
    for (const dryRun of [true, false]) expect(await createShareholderContribution(whole, input(anna), { dryRun })).toMatchObject({ ok: false, code: 'CAPITAL_VOUCHER_UNLINKED' })
    await reverseCapitalEntry({ supabase: whole.supabase, companyId: company.companyId, userId: company.userId, entryId: booked.data.journal_entry_id! })
    expect(await createShareholderContribution(whole, input(anna), { dryRun: false })).toMatchObject({ ok: true })
    expect(await standing(company, 'Villkorat aktieägartillskott')).toBe(1)
  })

  it('approved twice at once is never booked twice', async () => {
    const company = await seedCompany()
    const anna = await shareholder(company)
    const slow = clientHeldAt((method, url) => method === 'POST' && url.includes('/shareholder_contributions'), 1)
    const first = createShareholderContribution(contextOf(company, slow.client), input(anna), { dryRun: false }).catch(() => null)
    await slow.reached
    expect(await createShareholderContribution(contextOf(company, createToolPgClient()), input(anna), { dryRun: false })).toMatchObject({ ok: true })
    slow.release()
    expect(await first).toEqual({ ok: false, code: 'CAPITAL_STEP_IN_PROGRESS' })
    expect(await standing(company, 'Villkorat aktieägartillskott')).toBe(1)
    expect(await rowsOf(company)).toEqual(['booked', 'cancelled'])
  })
})
