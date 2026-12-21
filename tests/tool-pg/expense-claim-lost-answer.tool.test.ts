/**
 * An expense registered from an inbox item is booked once, also when the
 * answer is lost on the way back. The claim row and its verifikat are written
 * first and the inbox item is settled on the verifikat last, so a process that
 * stopped in between, or a lost answer to the claim's link, left the item open
 * beside a posted verifikat, and registering the item again posted a second
 * one.
 *
 * Over a real PostgREST and Postgres. Nothing in the books is faked.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createExpenseClaim } from '@/lib/expenses/expense-claim-actions'
import { deleteExpenseClaim, registerExpenseClaim, type RegisterExpenseClaimInput } from '@/lib/expenses/expense-claims-service'
import { whenInitialized } from '@/lib/initialized'
import { refuseWhenPairBooked } from '@/lib/operations/inbox-pair-guard'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientDyingAfter, clientLosing, contextOf, standing, withTriggersOff } from './lost-answer'

const committing = (_: string, url: string) => url.includes('/rpc/commit_journal_entry')
const linkingTheClaim = (method: string, url: string) => method === 'PATCH' && url.includes('/expense_claims?')

let companyId: string
let userId: string
let fiscalPeriodId: string

beforeAll(async () => {
  ;({ companyId, userId, fiscalPeriodId } = await seedCompany())
  const pool = getPool()
  await pool.query(`INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method) VALUES ($1, $2, 'Utlägg AB', 'accrual')`, [
    userId,
    companyId,
  ])
  await pool.query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '5800', 'Resekostnader', 5, 'expense', 'debit'),
            ($1, $2, '2641', 'Debiterad ingående moms', 2, 'liability', 'debit'),
            ($1, $2, '2893', 'Skulder till närstående personer, kortfristig del', 2, 'liability', 'credit')`,
    [userId, companyId],
  )
  await whenInitialized()
}, 180_000)

/** An open inbox item with its receipt, as an upload leaves it. */
async function inboxItem(): Promise<string> {
  const documentId = randomUUID()
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type)
     VALUES ($1, $2, $3, $4, 'kvitto.pdf', $5, 'application/pdf')`,
    [documentId, companyId, userId, `${companyId}/${documentId}.pdf`, `sha-${documentId}`],
  )
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items (id, company_id, user_id, document_id, status, source)
     VALUES ($1, $2, $3, $4, 'received', 'upload')`,
    [id, companyId, userId, documentId],
  )
  return id
}

function registration(inboxItemId: string, description: string): RegisterExpenseClaimInput {
  return {
    description,
    expense_date: '2026-03-02',
    amount: 500,
    vat_amount: 100,
    currency: 'SEK',
    expense_account: '5800',
    claimant_name: 'Ägaren',
    inbox_item_id: inboxItemId,
  }
}

describe('an expense registered from an inbox item after a lost answer', () => {
  it('is not booked a second time when the first registration stopped right after its verifikat was posted', async () => {
    const item = await inboxItem()
    const text = `Taxi ${randomUUID()}`
    expect(await registerExpenseClaim(clientDyingAfter(committing), companyId, userId, registration(item, text))).toMatchObject({ ok: false })
    expect(await standing({ companyId }, `Utlägg: ${text}`)).toBe(1)

    const again = await registerExpenseClaim(createToolPgClient(), companyId, userId, registration(item, text))

    expect(again).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' })
    // The same item named in capitals is the same item.
    const shouting = await registerExpenseClaim(createToolPgClient(), companyId, userId, registration(item.toUpperCase(), text))
    expect(shouting).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' })
    expect(await standing({ companyId }, `Utlägg: ${text}`)).toBe(1)
  })

  it('is not booked a second time when the answer to the claim link was lost', async () => {
    const item = await inboxItem()
    const text = `Tåg ${randomUUID()}`
    const first = await registerExpenseClaim(clientLosing(linkingTheClaim), companyId, userId, registration(item, text))
    expect(first).toMatchObject({ ok: false, code: 'LINK_WRITE_FAILED' })

    const again = await registerExpenseClaim(createToolPgClient(), companyId, userId, registration(item, text))

    expect(again).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' })
    expect(await standing({ companyId }, `Utlägg: ${text}`)).toBe(1)
    // The dry run (an agent's staged preview) answers the same.
    const preview = await createExpenseClaim(contextOf({ companyId, userId }, createToolPgClient()), registration(item, text), { dryRun: true })
    expect(preview).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: { inbox_item_id: item } })
  })

  it('is registered again once the earlier utlägg is deleted, which reverses its verifikat', async () => {
    const item = await inboxItem()
    const text = `Buss ${randomUUID()}`
    expect(await registerExpenseClaim(clientDyingAfter(committing), companyId, userId, registration(item, text))).toMatchObject({ ok: false })
    const { rows: claims } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.expense_claims WHERE company_id = $1 AND metadata->>'inbox_item_id' = $2`,
      [companyId, item],
    )
    expect(claims).toHaveLength(1)
    // Ta bort on the utlägg, the way out the refusal names.
    expect(await deleteExpenseClaim(createToolPgClient(), companyId, userId, claims[0]!.id)).toMatchObject({ ok: true })
    expect(await standing({ companyId }, `Utlägg: ${text}`)).toBe(0)

    const again = await registerExpenseClaim(createToolPgClient(), companyId, userId, registration(item, text))

    expect(again).toMatchObject({ ok: true })
    expect(await standing({ companyId }, `Utlägg: ${text}`)).toBe(1)
  })

  it('is refused by every door that books an inbox item, through the guard they all ask', async () => {
    const item = await inboxItem()
    const text = `Hotell ${randomUUID()}`
    expect(await registerExpenseClaim(clientDyingAfter(committing), companyId, userId, registration(item, text))).toMatchObject({ ok: false })

    expect(await refuseWhenPairBooked(createToolPgClient(), companyId, item)).toMatchObject({
      ok: false,
      code: 'VOUCHER_POSTED_NOT_LINKED',
      details: { inbox_item_id: item },
    })
  })

  it('is not booked a second time after the verifikat the claim names was corrected by storno', async () => {
    const item = await inboxItem()
    const text = `Parkering ${randomUUID()}`
    expect(await registerExpenseClaim(clientLosing(linkingTheClaim), companyId, userId, registration(item, text))).toMatchObject({
      ok: false,
      code: 'LINK_WRITE_FAILED',
    })
    // The storno correction: the original reversed, its correction posted with no claim as its
    // source, and the claim's pointer moved onto the correction (correction-payment-relink.ts).
    const { rows } = await getPool().query<{ id: string; journal_entry_id: string }>(
      `SELECT id, journal_entry_id FROM public.expense_claims WHERE company_id = $1 AND metadata ->> 'inbox_item_id' = $2`,
      [companyId, item],
    )
    const correction = await insertPostedJournalEntry({
      userId,
      companyId,
      fiscalPeriodId,
      entryDate: '2026-03-02',
      description: `Rättelse ${text}`,
      voucherNumber: 900 + Math.floor(Math.random() * 1000),
      sourceType: 'correction',
      lines: [
        { accountNumber: '5800', debitAmount: 400, creditAmount: 0 },
        { accountNumber: '2641', debitAmount: 100, creditAmount: 0 },
        { accountNumber: '2893', debitAmount: 0, creditAmount: 500 },
      ],
    })
    await withTriggersOff(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [rows[0]!.journal_entry_id])
    await withTriggersOff(`UPDATE public.expense_claims SET journal_entry_id = $1 WHERE id = $2`, [correction, rows[0]!.id])

    const again = await registerExpenseClaim(createToolPgClient(), companyId, userId, registration(item, text))

    expect(again).toMatchObject({ ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: { journal_entry_id: correction } })
    expect(await standing({ companyId }, `Utlägg: ${text}`)).toBe(0)
  })
})
