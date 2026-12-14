import { randomBytes, randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, insertDraftJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getClient, getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'

/**
 * pg-real coverage for 20261214113517_spend_item_link_hand_booked_verifikat
 * and 20261214161513_spend_item_link_keeps_its_release: a card expense
 * linked to the verifikat a person booked by hand.
 *   - spend_item_link_verdict: which expense may take a link (received, not
 *     booked, or released by a plain storno) and to which verifikat (the
 *     company's own, posted, booked by hand, free, and after the storno);
 *   - link_spend_item_to_entry: the write, its pins, who and when, the audit
 *     row, and that only the service role may call it;
 *   - spend_items_freeze_booked restated: a link names the company's own
 *     verifikat, and moves only off a released one onto a posted one;
 *   - spend_items_one_per_journal_entry: one expense per verifikat;
 *   - spend_item_link_candidates: the offer, its amount first, and a typed
 *     voucher number at any date;
 *   - one purchase booked by hand and corrected closes one expense: the
 *     rättelse chain and a moved storno;
 *   - the expense keeps every verifikat that booked it (20261214161513):
 *     Radera senaste verifikat refuses the verifikat it is linked to once it
 *     was booked before, and a storno of one that released it, each by its
 *     own name (spend_item_entry_delete_refusal, which the page reads too),
 *     while a first booking is deleted as before; the releases a link moved
 *     off are recorded and read; and an expense booked by a release or by
 *     its own Kortköp verifikat stays frozen without a link;
 *   - the audit row names the credential a service-role request acts through;
 *   - a booked expense without receipts takes the ones a later export brings.
 * Nothing here changes a verifikat: each test reads the linked verifikat
 * back unchanged.
 */

type Seed = { userId: string; companyId: string; fiscalPeriodId: string }
type Line = [account: string, debit: number, credit: number]

const SHA = 'a'.repeat(64)
/** A card purchase of 625 kr: 500 kr cost, 125 kr VAT, against the card. */
const CARD_LINES: Line[] = [['6071', 500, 0], ['2641', 125, 0], ['1940', 0, 625]]

async function insertConnection(companyId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.spend_connections (company_id, provider, provider_name, mode, connection_handle, status)
     VALUES ($1, 'pleo', 'Pleo', 'oauth', $2, 'active')
     RETURNING id`,
    [companyId, `spend_${randomBytes(30).toString('base64url')}`],
  )
  return rows[0].id
}

async function insertItem(
  companyId: string,
  connectionId: string,
  overrides: { status?: string; ackOutcome?: string | null; amount?: number } = {},
): Promise<string> {
  const externalId = randomUUID()
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.spend_items
       (company_id, connection_id, provider, external_id, kind, expense_date, currency, amount,
        merchant_name, person_name, status, expense, raw_body, raw_content_type, raw_sha256,
        received_at, ack_outcome, acknowledged_at)
     VALUES ($1, $2, 'pleo', $3, 'card_purchase', '2026-09-30', 'SEK', $4,
             'Restaurang Exempel AB', 'Anna Exempel', $5, jsonb_build_object('externalId', $3::text),
             '{"id":"exp"}', 'application/json', $6, now(), $7, CASE WHEN $7::text IS NULL THEN NULL ELSE now() END)
     RETURNING id`,
    [companyId, connectionId, externalId, overrides.amount ?? 625, overrides.status ?? 'review', SHA, overrides.ackOutcome === undefined ? 'received' : overrides.ackOutcome],
  )
  return rows[0].id
}

/** A verifikat posted through commit_journal_entry, numbered in series A in posting order. */
async function post(
  seed: Seed,
  options: {
    lines?: Line[]
    sourceType?: string
    sourceId?: string | null
    reversesId?: string
    correctionOfId?: string
    date?: string
  } = {},
): Promise<string> {
  const id = randomUUID()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
        entry_date, description, source_type, source_id, status, reverses_id, correction_of_id)
     VALUES ($1, $2, $3, $4, 0, 'A', $5, 'Representation, kundlunch', $6, $7, 'draft', $8, $9)`,
    [
      id,
      seed.userId,
      seed.companyId,
      seed.fiscalPeriodId,
      options.date ?? '2026-09-30',
      options.sourceType ?? 'manual',
      options.sourceId ?? null,
      options.reversesId ?? null,
      options.correctionOfId ?? null,
    ],
  )
  for (const [index, [account, debit, credit]] of (options.lines ?? CARD_LINES).entries()) {
    await pool.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, account, debit, credit, index],
    )
  }
  await pool.query(`SELECT public.commit_journal_entry($1::uuid, $2::uuid)`, [seed.companyId, id])
  return id
}

const negate = (lines: Line[]): Line[] => lines.map(([account, debit, credit]) => [account, credit, debit])

/** A plain storno of `entryId`, the original left reversed as reverseEntry leaves it. */
async function storno(seed: Seed, entryId: string, lines: Line[] = CARD_LINES): Promise<string> {
  const stornoId = await post(seed, { lines: negate(lines), sourceType: 'storno', reversesId: entryId })
  await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [entryId, stornoId])
  return stornoId
}

/** The Kortköp booking of an expense: its verifikat posted and the expense linked to it. */
async function kortkopBooking(seed: Seed, itemId: string): Promise<string> {
  const entryId = await post(seed, { sourceType: 'spend_item', sourceId: itemId })
  await getPool().query(
    `UPDATE public.spend_items SET journal_entry_id = $2, status = 'booked', booked_at = now(), booked_by = $3 WHERE id = $1`,
    [itemId, entryId, seed.userId],
  )
  return entryId
}

interface Verdict {
  verdict: string
  current_entry_id: string | null
  released_entry_id: string | null
  storno_entry_id: string | null
  released_entry_ids: string[] | null
  amount_matches: boolean | null
}

async function verdict(seed: Seed, itemId: string, entryId: string | null): Promise<Verdict> {
  const { rows } = await getPool().query<Verdict>(
    `SELECT verdict, current_entry_id, released_entry_id, storno_entry_id, released_entry_ids::text[] AS released_entry_ids, amount_matches
       FROM public.spend_item_link_verdict($1, $2, $3)`,
    [seed.companyId, itemId, entryId],
  )
  return rows[0]
}

/** A storno dated past a lock, as correctEntry moves it: the original stays 'posted'. */
async function movedStorno(seed: Seed, entryId: string, lines: Line[] = CARD_LINES): Promise<string> {
  return post(seed, { lines: negate(lines), sourceType: 'storno', reversesId: entryId })
}

/** A verifikat removed by a path other than Radera senaste verifikat: the row goes, and the link with it (ON DELETE SET NULL). */
async function removeEntry(entryId: string): Promise<void> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('gnubok.allow_delete', 'true', true)`)
    await client.query('DELETE FROM public.journal_entries WHERE id = $1', [entryId])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** A released link moved as 20261214113517 moved it, before releases were recorded. */
async function moveLinkUnrecorded(itemId: string, entryId: string): Promise<void> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('gnubok.spend_item_link', $1, true)`, [itemId])
    await client.query('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [itemId, entryId])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/** The refusals Radera senaste verifikat gives a card expense's verifikat (spend_item_entry_delete_refusal). */
const SPEND_LINK_REFUSAL = { code: 'PT409', message: 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK' }
const SPEND_STORNO_REFUSAL = { code: 'PT409', message: 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO' }

/** The rule as the verifikat page reads it: with an owner's rights, under RLS. */
async function deleteRefusal(seed: Seed, entryId: string): Promise<string | null> {
  return withUserContext(seed.userId, async (client) => {
    const { rows } = await client.query<{ refusal: string | null }>(
      'SELECT public.spend_item_entry_delete_refusal($1, $2) AS refusal',
      [seed.companyId, entryId],
    )
    return rows[0].refusal
  })
}

/** Radera senaste verifikat, by an owner, committed. */
async function deleteLastVoucher(seed: Seed, entryId: string): Promise<void> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: seed.userId, role: 'authenticated' })])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [seed.userId])
    await client.query('SET LOCAL ROLE authenticated')
    await client.query('SELECT public.delete_last_voucher($1, $2)', [seed.companyId, entryId])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function candidateIds(seed: Seed, itemId: string, voucher?: { series: string | null; number: number }): Promise<string[]> {
  const { rows } = await getPool().query<{ journal_entry_id: string }>(
    'SELECT journal_entry_id FROM public.spend_item_link_candidates($1, $2, 60, 50, $3, $4)',
    [seed.companyId, itemId, voucher?.series ?? null, voucher?.number ?? null],
  )
  return rows.map((row) => row.journal_entry_id)
}

/** A stored receipt of the company's, linked to no verifikat. */
async function insertDocument(seed: { userId: string; companyId: string }): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source)
     VALUES ($1, $2, $3, 'kvitto.pdf', 'application/pdf', 1024, $4, $5, 'api')`,
    [id, seed.userId, seed.companyId, `documents/${seed.companyId}/${id}.pdf`, randomBytes(32).toString('hex')],
  )
  return id
}

async function voucherNumber(entryId: string): Promise<number> {
  const { rows } = await getPool().query<{ voucher_number: number }>('SELECT voucher_number FROM public.journal_entries WHERE id = $1', [entryId])
  return rows[0].voucher_number
}

interface LinkOutcome {
  outcome: string
  released_entry_id: string | null
  storno_entry_id: string | null
}

async function link(
  seed: Seed,
  itemId: string,
  entryId: string,
  pins: { userId?: string; expectedRawSha256?: string | null; currentEntryId?: string | null; headers?: Record<string, string> } = {},
): Promise<LinkOutcome> {
  return runAsServiceRole(async (client) => {
    if (pins.headers) await client.query(`SELECT set_config('request.headers', $1, true)`, [JSON.stringify(pins.headers)])
    const { rows } = await client.query<LinkOutcome>(
      `SELECT * FROM public.link_spend_item_to_entry($1, $2, $3, $4, $5, $6, 'user_confirmed', '{"approved_via":"session"}'::jsonb)`,
      [
        seed.companyId,
        itemId,
        entryId,
        pins.userId ?? seed.userId,
        pins.expectedRawSha256 === undefined ? SHA : pins.expectedRawSha256,
        pins.currentEntryId ?? null,
      ],
    )
    return rows[0]
  })
}

async function itemRow(itemId: string) {
  const { rows } = await getPool().query<{
    journal_entry_id: string | null
    booked_by: string | null
    booked_at: Date | null
    status: string
    released_entry_ids: string[]
  }>(
    'SELECT journal_entry_id, booked_by, booked_at, status, released_entry_ids::text[] AS released_entry_ids FROM public.spend_items WHERE id = $1',
    [itemId],
  )
  return rows[0]
}

/** A direct write of the archived answer, which the freeze refuses once the expense is booked. */
const REWRITE_ANSWER = `UPDATE public.spend_items SET raw_body = '{"id":"exp","amount":999}' WHERE id = $1`

/** The verifikat as the books hold it: header and lines. */
async function entrySnapshot(entryId: string) {
  const { rows } = await getPool().query(
    `SELECT je.status, je.voucher_series, je.voucher_number, je.entry_date, je.description, je.updated_at,
            (SELECT jsonb_agg(jsonb_build_array(l.account_number, l.debit_amount, l.credit_amount) ORDER BY l.sort_order)
               FROM public.journal_entry_lines l WHERE l.journal_entry_id = je.id) AS lines
       FROM public.journal_entries je WHERE je.id = $1`,
    [entryId],
  )
  return rows[0]
}

async function expectRefused(sql: string, params: unknown[], code: string): Promise<void> {
  await expect(getPool().query(sql, params), sql).rejects.toMatchObject({ code })
}

describe('linking an expense to a verifikat booked by hand', () => {
  let seed: Seed
  let connectionId: string

  beforeAll(async () => {
    seed = await seedCompany()
    connectionId = await insertConnection(seed.companyId)
  })

  it('links an expense in review, writes who and when, and changes nothing in the books', async () => {
    const itemId = await insertItem(seed.companyId, connectionId)
    const handBooked = await post(seed)
    const before = await entrySnapshot(handBooked)

    expect(await verdict(seed, itemId, null)).toEqual({
      verdict: 'ok',
      current_entry_id: null,
      released_entry_id: null,
      storno_entry_id: null,
      released_entry_ids: [],
      amount_matches: null,
    })
    expect(await verdict(seed, itemId, handBooked)).toMatchObject({ verdict: 'ok', amount_matches: true })

    expect(await link(seed, itemId, handBooked)).toEqual({ outcome: 'linked', released_entry_id: null, storno_entry_id: null })
    const after = await itemRow(itemId)
    expect(after.journal_entry_id).toBe(handBooked)
    expect(after.booked_by).toBe(seed.userId)
    expect(after.booked_at).toBeInstanceOf(Date)
    // Booked reads from the link; the status column keeps what the review said.
    expect(after.status).toBe('review')

    const audit = await getPool().query<{ action: string; actor_id: string; actor_type: string; actor_label: string | null; old_state: Record<string, unknown>; new_state: Record<string, unknown> }>(
      `SELECT action, actor_id, actor_type, actor_label, old_state, new_state FROM public.audit_log WHERE table_name = 'spend_items' AND record_id = $1`,
      [itemId],
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0]).toMatchObject({
      action: 'UPDATE',
      actor_id: seed.userId,
      actor_type: 'user',
      actor_label: null,
      old_state: { journal_entry_id: null },
      new_state: { journal_entry_id: handBooked, booked_by: seed.userId, link_basis: 'user_confirmed', released_entry_id: null },
    })

    expect(await entrySnapshot(handBooked)).toEqual(before)
    // Linked now: the expense takes no second verifikat.
    expect((await verdict(seed, itemId, await post(seed))).verdict).toBe('already_booked')
  })

  it('says when the verifikat does not carry the expense amount, and still lets a person link it', async () => {
    const itemId = await insertItem(seed.companyId, connectionId, { amount: 999 })
    const handBooked = await post(seed)
    expect(await verdict(seed, itemId, handBooked)).toMatchObject({ verdict: 'ok', amount_matches: false })
  })

  it('links a verifikat to one expense only', async () => {
    const first = await insertItem(seed.companyId, connectionId)
    const second = await insertItem(seed.companyId, connectionId)
    const handBooked = await post(seed)
    expect((await link(seed, first, handBooked)).outcome).toBe('linked')
    expect((await verdict(seed, second, handBooked)).verdict).toBe('entry_taken')
    expect((await link(seed, second, handBooked)).outcome).toBe('entry_taken')
    // The index holds a direct write to the same rule.
    await expectRefused('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [second, handBooked], '23505')
    expect((await itemRow(second)).journal_entry_id).toBeNull()
  })

  it('refuses a verifikat that is not posted, not booked by hand, or not the company’s', async () => {
    const itemId = await insertItem(seed.companyId, connectionId)
    const draft = await insertDraftJournalEntry({ ...seed, entryDate: '2026-09-30' })
    expect((await verdict(seed, itemId, draft)).verdict).toBe('entry_not_posted')

    const reversedByHand = await post(seed)
    const reversal = await storno(seed, reversedByHand)
    expect((await verdict(seed, itemId, reversedByHand)).verdict).toBe('entry_not_posted')
    // A storno books nothing of its own.
    expect((await verdict(seed, itemId, reversal)).verdict).toBe('entry_not_hand_booked')

    // Another expense's Kortköp verifikat, and the verifikat of another register.
    const otherItem = await insertItem(seed.companyId, connectionId)
    const otherBooking = await post(seed, { sourceType: 'spend_item', sourceId: otherItem })
    expect((await verdict(seed, itemId, otherBooking)).verdict).toBe('entry_not_hand_booked')
    const invoiceEntry = await post(seed, { sourceType: 'invoice_created', lines: [['1510', 625, 0], ['3001', 0, 500], ['2611', 0, 125]] })
    expect((await verdict(seed, itemId, invoiceEntry)).verdict).toBe('entry_not_hand_booked')

    const other = await seedCompany()
    const foreign = await post(other)
    expect((await verdict(seed, itemId, foreign)).verdict).toBe('entry_not_found')
    expect((await link(seed, itemId, foreign)).outcome).toBe('entry_not_found')
    // The freeze trigger holds a direct write to the company's own verifikat.
    await expectRefused('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [itemId, foreign], '23514')
    expect((await itemRow(itemId)).journal_entry_id).toBeNull()
  })

  it('takes a rättelse by what its chain started as', async () => {
    const itemId = await insertItem(seed.companyId, connectionId)
    // A hand-booked verifikat corrected: its rättelse is booked by hand too.
    const wrong = await post(seed, { lines: [['6072', 500, 0], ['2641', 125, 0], ['1940', 0, 625]] })
    await storno(seed, wrong, [['6072', 500, 0], ['2641', 125, 0], ['1940', 0, 625]])
    const corrected = await post(seed, { sourceType: 'correction', correctionOfId: wrong })
    expect(await verdict(seed, itemId, corrected)).toMatchObject({ verdict: 'ok', amount_matches: true })

    // A rättelse of another expense's Kortköp verifikat books that expense.
    const otherItem = await insertItem(seed.companyId, connectionId)
    const otherBooking = await kortkopBooking(seed, otherItem)
    await storno(seed, otherBooking)
    const otherCorrected = await post(seed, { sourceType: 'correction', correctionOfId: otherBooking })
    expect((await verdict(seed, itemId, otherCorrected)).verdict).toBe('entry_not_hand_booked')
  })

  it('refuses an expense that was sent back, books from the bank row, or is still arriving', async () => {
    const handBooked = await post(seed)
    for (const status of ['rejected', 'no_entry']) {
      const itemId = await insertItem(seed.companyId, connectionId, { status })
      expect((await verdict(seed, itemId, handBooked)).verdict).toBe('not_bookable')
      expect((await link(seed, itemId, handBooked)).outcome).toBe('not_bookable')
    }
    const arriving = await insertItem(seed.companyId, connectionId, { status: 'ready', ackOutcome: null })
    expect((await verdict(seed, arriving, handBooked)).verdict).toBe('not_received')
    expect((await verdict(seed, randomUUID(), handBooked)).verdict).toBe('item_not_found')
  })

  it('writes only the expense the person saw, linked as they saw it, by a writing member', async () => {
    const itemId = await insertItem(seed.companyId, connectionId)
    const handBooked = await post(seed)
    expect((await link(seed, itemId, handBooked, { expectedRawSha256: 'b'.repeat(64) })).outcome).toBe('changed')
    expect((await link(seed, itemId, handBooked, { currentEntryId: handBooked })).outcome).toBe('changed')

    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: seed.companyId, userId: viewer, role: 'viewer' })
    await expect(link(seed, itemId, handBooked, { userId: viewer })).rejects.toMatchObject({ code: '42501' })
    await expect(link(seed, itemId, handBooked, { userId: await insertAuthUser() })).rejects.toMatchObject({ code: '42501' })
    expect((await itemRow(itemId)).journal_entry_id).toBeNull()
  })

  it('clears the claim a failed booking left on a cancelled draft, and links', async () => {
    const itemId = await insertItem(seed.companyId, connectionId, { status: 'ready' })
    const draft = await insertDraftJournalEntry({ ...seed, sourceType: 'spend_item', sourceId: itemId, entryDate: '2026-09-30' })
    await getPool().query('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [itemId, draft])
    await getPool().query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE id = $1`, [draft])

    const handBooked = await post(seed)
    expect(await verdict(seed, itemId, handBooked)).toMatchObject({ verdict: 'ok', current_entry_id: null })
    expect((await link(seed, itemId, handBooked, { currentEntryId: draft })).outcome).toBe('linked')
    expect((await itemRow(itemId)).journal_entry_id).toBe(handBooked)
  })
})

describe('an expense whose verifikat a storno reversed', () => {
  let seed: Seed
  let connectionId: string

  beforeAll(async () => {
    seed = await seedCompany()
    connectionId = await insertConnection(seed.companyId)
  })

  it('stays booked while its Kortköp verifikat stands, and the trigger keeps the link', async () => {
    const itemId = await insertItem(seed.companyId, connectionId, { status: 'ready' })
    const booking = await kortkopBooking(seed, itemId)
    const handBooked = await post(seed)
    expect(await verdict(seed, itemId, null)).toMatchObject({ verdict: 'already_booked', current_entry_id: booking })
    expect((await link(seed, itemId, handBooked, { currentEntryId: booking })).outcome).toBe('already_booked')
    await expectRefused('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [itemId, handBooked], '23514')
  })

  it('is released by a plain storno and links a verifikat booked after it', async () => {
    const itemId = await insertItem(seed.companyId, connectionId, { status: 'ready' })
    const booking = await kortkopBooking(seed, itemId)
    const bookedBefore = await post(seed)
    const reversal = await storno(seed, booking)
    const bookedAfter = await post(seed)

    expect(await verdict(seed, itemId, null)).toEqual({
      verdict: 'ok',
      current_entry_id: booking,
      released_entry_id: booking,
      storno_entry_id: reversal,
      released_entry_ids: [booking],
      amount_matches: null,
    })
    // Before the storno, deleting the storno (Radera senaste verifikat) would
    // post the Kortköp verifikat again beside it.
    expect((await verdict(seed, itemId, bookedBefore)).verdict).toBe('entry_before_storno')
    expect((await link(seed, itemId, bookedAfter)).outcome).toBe('changed')
    // Only the write moves a released link: a direct update is refused.
    await expectRefused('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [itemId, bookedAfter], '23514')

    const before = await entrySnapshot(bookedAfter)
    const reversedBefore = await entrySnapshot(booking)
    expect(await link(seed, itemId, bookedAfter, { currentEntryId: booking })).toEqual({
      outcome: 'linked',
      released_entry_id: booking,
      storno_entry_id: reversal,
    })
    expect(await itemRow(itemId)).toMatchObject({ journal_entry_id: bookedAfter, released_entry_ids: [booking] })
    expect(await entrySnapshot(bookedAfter)).toEqual(before)
    expect(await entrySnapshot(booking)).toEqual(reversedBefore)

    const audit = await getPool().query<{ old_state: Record<string, unknown>; new_state: Record<string, unknown> }>(
      `SELECT old_state, new_state FROM public.audit_log WHERE table_name = 'spend_items' AND record_id = $1`,
      [itemId],
    )
    expect(audit.rows[0]).toMatchObject({
      old_state: { journal_entry_id: booking, released_entry_ids: [] },
      new_state: { journal_entry_id: bookedAfter, released_entry_id: booking, storno_entry_id: reversal, released_entry_ids: [booking] },
    })
    // And the storno is not the last verifikat of the series while it stands.
    const { rows } = await getPool().query<{ last: number; storno: number }>(
      `SELECT (SELECT max(voucher_number) FROM public.journal_entries
                WHERE company_id = $1 AND voucher_series = 'A' AND status NOT IN ('draft', 'cancelled')) AS last,
              (SELECT voucher_number FROM public.journal_entries WHERE id = $2) AS storno`,
      [seed.companyId, reversal],
    )
    expect(rows[0].last).toBeGreaterThan(rows[0].storno)
  })

  it('stays booked when a rättelse took the reversed verifikat’s place', async () => {
    const itemId = await insertItem(seed.companyId, connectionId, { status: 'ready' })
    const booking = await kortkopBooking(seed, itemId)
    await storno(seed, booking)
    await post(seed, { sourceType: 'correction', correctionOfId: booking })
    const handBooked = await post(seed)
    expect(await verdict(seed, itemId, handBooked)).toMatchObject({ verdict: 'already_booked', current_entry_id: booking })
    // The trigger holds the same line for a direct write.
    await expectRefused('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [itemId, handBooked], '23514')
  })

  it('closes one expense with one purchase booked by hand, however it is corrected', async () => {
    const first = await insertItem(seed.companyId, connectionId)
    const second = await insertItem(seed.companyId, connectionId)
    const handBooked = await post(seed)
    expect((await link(seed, first, handBooked)).outcome).toBe('linked')

    // Corrected by storno and rättelse: the rättelse books the purchase the first expense holds.
    await storno(seed, handBooked)
    const corrected = await post(seed, { sourceType: 'correction', correctionOfId: handBooked })
    expect((await verdict(seed, first, null)).verdict).toBe('already_booked')
    expect((await verdict(seed, second, corrected)).verdict).toBe('entry_taken')
    expect((await link(seed, second, corrected)).outcome).toBe('entry_taken')
    expect(await candidateIds(seed, second)).not.toContain(corrected)
    expect((await itemRow(second)).journal_entry_id).toBeNull()

    // Corrected past a lock: the moved storno leaves the original posted, so
    // the original no longer books the purchase alone and its rättelse is taken.
    const third = await insertItem(seed.companyId, connectionId)
    const lockedHand = await post(seed)
    expect((await link(seed, third, lockedHand)).outcome).toBe('linked')
    await movedStorno(seed, lockedHand)
    const lockedCorrected = await post(seed, { sourceType: 'correction', correctionOfId: lockedHand })
    expect((await verdict(seed, second, lockedHand)).verdict).toBe('entry_corrected')
    expect((await verdict(seed, second, lockedCorrected)).verdict).toBe('entry_taken')
    expect(await candidateIds(seed, second)).not.toContain(lockedHand)

    // A verifikat a moved storno stands against books nothing on its own, linked or not.
    const free = await post(seed)
    await movedStorno(seed, free)
    expect((await verdict(seed, second, free)).verdict).toBe('entry_corrected')
    // Its rättelse is free: that is the one to link.
    const freeCorrected = await post(seed, { sourceType: 'correction', correctionOfId: free })
    expect((await verdict(seed, second, freeCorrected)).verdict).toBe('ok')
  })

  it('refuses Radera senaste verifikat on the verifikat it is linked to, and stays booked when that verifikat goes another way', async () => {
    // A series of its own, so Radera senaste verifikat reaches these.
    const own = await seedCompany()
    const ownConnection = await insertConnection(own.companyId)
    const itemId = await insertItem(own.companyId, ownConnection, { status: 'ready' })
    const booking = await kortkopBooking(own, itemId)
    const older = await post(own)
    const reversal = await storno(own, booking)
    const hand = await post(own)
    expect((await link(own, itemId, hand, { currentEntryId: booking })).outcome).toBe('linked')
    expect((await itemRow(itemId)).released_entry_ids).toEqual([booking])

    // The page reads the rule the delete raises by, with the owner's rights.
    expect(await deleteRefusal(own, hand)).toBe('JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK')
    expect(await deleteRefusal(own, reversal)).toBe('JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO')
    expect(await deleteRefusal(own, older)).toBeNull()

    // The hand booking is the last of its series, and still never deleted: a storno corrects it.
    const linked = await entrySnapshot(hand)
    await expect(deleteLastVoucher(own, hand)).rejects.toMatchObject(SPEND_LINK_REFUSAL)
    expect(await entrySnapshot(hand)).toEqual(linked)
    expect((await itemRow(itemId)).journal_entry_id).toBe(hand)

    // Gone another way, the link goes with it (ON DELETE SET NULL); the
    // expense stays booked by what booked it before.
    await removeEntry(hand)
    expect((await itemRow(itemId)).journal_entry_id).toBeNull()
    await expectRefused(REWRITE_ANSWER, [itemId], '23514')
    expect(await verdict(own, itemId, null)).toMatchObject({
      verdict: 'ok',
      current_entry_id: null,
      released_entry_id: booking,
      storno_entry_id: reversal,
      released_entry_ids: [booking],
    })
    expect((await verdict(own, itemId, older)).verdict).toBe('entry_before_storno')
    expect((await link(own, itemId, older)).outcome).toBe('entry_before_storno')

    // The storno is the last of its series again, and is not deleted either:
    // the Kortköp verifikat would stand posted again beside the next link.
    await expect(deleteLastVoucher(own, reversal)).rejects.toMatchObject(SPEND_STORNO_REFUSAL)
    expect((await entrySnapshot(booking)).status).toBe('reversed')
    expect((await entrySnapshot(reversal)).status).toBe('posted')

    // A verifikat after the storno links.
    const again = await post(own)
    expect((await link(own, itemId, again)).outcome).toBe('linked')
    expect(await voucherNumber(again)).toBeGreaterThan(await voucherNumber(reversal))
  })

  it('records a hand booking a storno released when the link moves on, and reads it after the next one is gone', async () => {
    const own = await seedCompany()
    const ownConnection = await insertConnection(own.companyId)
    const itemId = await insertItem(own.companyId, ownConnection)
    const first = await post(own)
    expect((await link(own, itemId, first)).outcome).toBe('linked')
    const reversal = await storno(own, first)
    const second = await post(own)
    expect((await link(own, itemId, second, { currentEntryId: first })).outcome).toBe('linked')
    expect(await itemRow(itemId)).toMatchObject({ journal_entry_id: second, released_entry_ids: [first] })

    await expect(deleteLastVoucher(own, second)).rejects.toMatchObject(SPEND_LINK_REFUSAL)
    expect((await itemRow(itemId)).journal_entry_id).toBe(second)

    // With the second verifikat gone another way, the first one's release is
    // still read: the next link comes after its storno, and the storno stays.
    await removeEntry(second)
    expect(await verdict(own, itemId, null)).toMatchObject({
      verdict: 'ok',
      current_entry_id: null,
      released_entry_id: first,
      storno_entry_id: reversal,
      released_entry_ids: [first],
    })
    await expectRefused(REWRITE_ANSWER, [itemId], '23514')
    await expect(deleteLastVoucher(own, reversal)).rejects.toMatchObject(SPEND_STORNO_REFUSAL)
    expect((await entrySnapshot(first)).status).toBe('reversed')
    const third = await post(own)
    expect((await link(own, itemId, third)).outcome).toBe('linked')
    expect((await itemRow(itemId)).released_entry_ids).toEqual([first])
  })

  it('refuses deleting the storno of its own Kortköp verifikat once the link moved off it, recorded or not', async () => {
    const own = await seedCompany()
    const ownConnection = await insertConnection(own.companyId)
    const itemId = await insertItem(own.companyId, ownConnection, { status: 'ready' })
    const booking = await kortkopBooking(own, itemId)
    const reversal = await storno(own, booking)
    const hand = await post(own)
    // Moved before the releases were recorded: only the Kortköp verifikat says it was released.
    await moveLinkUnrecorded(itemId, hand)
    // Booked before the hand booking, by its own Kortköp verifikat: the hand booking stays.
    await expect(deleteLastVoucher(own, hand)).rejects.toMatchObject(SPEND_LINK_REFUSAL)
    await removeEntry(hand)
    expect(await itemRow(itemId)).toMatchObject({ journal_entry_id: null, released_entry_ids: [] })

    // Booked by its own Kortköp verifikat, link or not.
    await expectRefused(REWRITE_ANSWER, [itemId], '23514')
    await expect(deleteLastVoucher(own, reversal)).rejects.toMatchObject(SPEND_STORNO_REFUSAL)
    expect((await entrySnapshot(booking)).status).toBe('reversed')
  })

  it('deletes a first booking as before, from Kortköp or by hand: the expense is then booked by nothing and may be booked again', async () => {
    const own = await seedCompany()
    const ownConnection = await insertConnection(own.companyId)
    const fromKortkop = await insertItem(own.companyId, ownConnection, { status: 'ready' })
    const booking = await kortkopBooking(own, fromKortkop)
    expect(await deleteRefusal(own, booking)).toBeNull()
    await deleteLastVoucher(own, booking)
    expect(await itemRow(fromKortkop)).toMatchObject({ journal_entry_id: null, released_entry_ids: [] })
    // Booked by nothing: the next export may change it, and Kortköp books it again.
    await getPool().query(REWRITE_ANSWER, [fromKortkop])
    const rebooked = await kortkopBooking(own, fromKortkop)
    expect((await itemRow(fromKortkop)).journal_entry_id).toBe(rebooked)

    const byHand = await insertItem(own.companyId, ownConnection)
    const hand = await post(own)
    expect((await link(own, byHand, hand)).outcome).toBe('linked')
    expect(await deleteRefusal(own, hand)).toBeNull()
    await deleteLastVoucher(own, hand)
    expect(await itemRow(byHand)).toMatchObject({ journal_entry_id: null, released_entry_ids: [] })
    const again = await post(own)
    expect((await link(own, byHand, again)).outcome).toBe('linked')
  })

  it('deletes a storno of the verifikat its link still names, as before: that verifikat books it again', async () => {
    const own = await seedCompany()
    const ownConnection = await insertConnection(own.companyId)
    const fromKortkop = await insertItem(own.companyId, ownConnection, { status: 'ready' })
    const booking = await kortkopBooking(own, fromKortkop)
    await deleteLastVoucher(own, await storno(own, booking))
    expect((await entrySnapshot(booking)).status).toBe('posted')
    expect((await itemRow(fromKortkop)).journal_entry_id).toBe(booking)
    expect((await verdict(own, fromKortkop, null)).verdict).toBe('already_booked')

    const byHand = await insertItem(own.companyId, ownConnection)
    const hand = await post(own)
    expect((await link(own, byHand, hand)).outcome).toBe('linked')
    await deleteLastVoucher(own, await storno(own, hand))
    expect((await entrySnapshot(hand)).status).toBe('posted')
    expect((await itemRow(byHand)).journal_entry_id).toBe(hand)
  })

  it('freezes the answer while its own Kortköp booking is in flight, and frees it once that draft is cancelled', async () => {
    const itemId = await insertItem(seed.companyId, connectionId, { status: 'ready' })
    const draft = await insertDraftJournalEntry({ ...seed, sourceType: 'spend_item', sourceId: itemId, entryDate: '2026-09-30' })
    await expectRefused(REWRITE_ANSWER, [itemId], '23514')
    // The booking's claim and its release after a failed commit still go through.
    await getPool().query('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [itemId, draft])
    await getPool().query('UPDATE public.spend_items SET journal_entry_id = NULL WHERE id = $1', [itemId])
    await getPool().query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE id = $1`, [draft])
    await getPool().query(REWRITE_ANSWER, [itemId])
  })

  it('records releases through the link alone, and never drops one', async () => {
    const itemId = await insertItem(seed.companyId, connectionId, { status: 'ready' })
    const booking = await kortkopBooking(seed, itemId)
    await storno(seed, booking)
    const hand = await post(seed)
    expect((await link(seed, itemId, hand, { currentEntryId: booking })).outcome).toBe('linked')

    await expectRefused('UPDATE public.spend_items SET released_entry_ids = $2::uuid[] WHERE id = $1', [itemId, []], '23514')
    await expectRefused('UPDATE public.spend_items SET released_entry_ids = released_entry_ids || $2::uuid WHERE id = $1', [itemId, hand], '23514')
    // Inside the link's own setting still none is dropped.
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('gnubok.spend_item_link', $1, true)`, [itemId])
      await expect(client.query(`UPDATE public.spend_items SET released_entry_ids = '{}' WHERE id = $1`, [itemId])).rejects.toMatchObject({ code: '23514' })
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
    expect((await itemRow(itemId)).released_entry_ids).toEqual([booking])
  })

  it('names the credential a service-role request acts through in the audit row', async () => {
    const itemId = await insertItem(seed.companyId, connectionId)
    const handBooked = await post(seed)
    const actor = JSON.stringify({ user_id: seed.userId, type: 'api_key', label: 'Bokföringsnyckel' })
    expect((await link(seed, itemId, handBooked, { headers: { 'x-accounted-actor': actor } })).outcome).toBe('linked')
    const { rows } = await getPool().query<{ actor_id: string; actor_type: string; actor_label: string | null }>(
      `SELECT actor_id, actor_type, actor_label FROM public.audit_log WHERE table_name = 'spend_items' AND record_id = $1`,
      [itemId],
    )
    expect(rows).toEqual([{ actor_id: seed.userId, actor_type: 'api_key', actor_label: 'Bokföringsnyckel' }])
  })

  it('lets a booked expense without receipts take the ones a later export brings, and nothing else', async () => {
    const itemId = await insertItem(seed.companyId, connectionId)
    const handBooked = await post(seed)
    expect((await link(seed, itemId, handBooked)).outcome).toBe('linked')
    const own = await insertDocument(seed)
    const foreign = await insertDocument(await seedCompany())

    // Another company's document never.
    await expectRefused('UPDATE public.spend_items SET document_ids = ARRAY[$2]::uuid[] WHERE id = $1', [itemId, foreign], '23514')
    await getPool().query('UPDATE public.spend_items SET document_ids = ARRAY[$2]::uuid[] WHERE id = $1', [itemId, own])
    // Once it has its receipts they stay as they are.
    await expectRefused('UPDATE public.spend_items SET document_ids = ARRAY[]::uuid[] WHERE id = $1', [itemId], '23514')
    await expectRefused('UPDATE public.spend_items SET document_ids = ARRAY[$2, $3]::uuid[] WHERE id = $1', [itemId, own, await insertDocument(seed)], '23514')
  })

  it('finds a typed voucher number at any date, in any series case, through the same rules', async () => {
    const itemId = await insertItem(seed.companyId, connectionId)
    const far = await post(seed, { date: '2026-01-15' })
    const number = await voucherNumber(far)
    expect(await candidateIds(seed, itemId)).not.toContain(far)
    expect(await candidateIds(seed, itemId, { series: 'a', number })).toEqual([far])
    expect(await candidateIds(seed, itemId, { series: null, number })).toEqual([far])
    expect(await candidateIds(seed, itemId, { series: 'B', number })).toEqual([])
    // A storno of it is no candidate, nor the verifikat it reverses.
    const reversal = await storno(seed, far)
    expect(await candidateIds(seed, itemId, { series: 'A', number })).toEqual([])
    expect(await candidateIds(seed, itemId, { series: 'A', number: await voucherNumber(reversal) })).toEqual([])
  })

  it('moves a link only onto a posted verifikat, and never unlinks a reversed one', async () => {
    const itemId = await insertItem(seed.companyId, connectionId, { status: 'ready' })
    const booking = await kortkopBooking(seed, itemId)
    await storno(seed, booking)
    const draft = await insertDraftJournalEntry({ ...seed, entryDate: '2026-09-30' })
    await expectRefused('UPDATE public.spend_items SET journal_entry_id = $2 WHERE id = $1', [itemId, draft], '23514')
    await expectRefused('UPDATE public.spend_items SET journal_entry_id = NULL WHERE id = $1', [itemId], '23514')
  })
})

describe('who may read and write the link', () => {
  it('lets a member read the verdict and the candidates, and only the service role write', async () => {
    const seed = await seedCompany()
    const connectionId = await insertConnection(seed.companyId)
    const itemId = await insertItem(seed.companyId, connectionId)
    const near = await post(seed)
    const otherAmount = await post(seed, { lines: [['6071', 80, 0], ['2641', 20, 0], ['1940', 0, 100]] })
    const far = await post(seed, { date: '2026-01-02' })
    const taken = await post(seed)
    const takenBy = await insertItem(seed.companyId, connectionId)
    expect((await link(seed, takenBy, taken)).outcome).toBe('linked')
    await post(seed, { sourceType: 'invoice_created', lines: [['1510', 625, 0], ['3001', 0, 500], ['2611', 0, 125]] })

    const read = await withUserContext(seed.userId, async (client) => ({
      verdict: (await client.query<Verdict>('SELECT * FROM public.spend_item_link_verdict($1, $2, $3)', [seed.companyId, itemId, near])).rows[0],
      candidates: (
        await client.query<{ journal_entry_id: string; amount_matches: boolean }>(
          'SELECT journal_entry_id, amount_matches FROM public.spend_item_link_candidates($1, $2, 60, 50)',
          [seed.companyId, itemId],
        )
      ).rows,
    }))
    expect(read.verdict.verdict).toBe('ok')
    const ids = read.candidates.map((c) => c.journal_entry_id)
    // The verifikat carrying the amount first; far, taken and the invoice's left out.
    expect(ids).toEqual([near, otherAmount])
    expect(read.candidates[0].amount_matches).toBe(true)
    expect(ids).not.toContain(far)
    expect(ids).not.toContain(taken)

    await expect(
      withUserContext(seed.userId, (client) =>
        client.query(
          `SELECT * FROM public.link_spend_item_to_entry($1, $2, $3, $4, $5, NULL, 'user_confirmed', NULL)`,
          [seed.companyId, itemId, near, seed.userId, SHA],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' })

    // Another company's member reads nothing of it.
    const outsider = await seedCompany()
    const outside = await withUserContext(outsider.userId, async (client) => ({
      verdict: (await client.query<Verdict>('SELECT * FROM public.spend_item_link_verdict($1, $2, $3)', [seed.companyId, itemId, near])).rows[0],
      candidates: (await client.query('SELECT * FROM public.spend_item_link_candidates($1, $2, 60, 50)', [seed.companyId, itemId])).rows,
    }))
    expect(outside.verdict.verdict).toBe('item_not_found')
    expect(outside.candidates).toEqual([])
  })

  it('ends with one unique index on the link and no other', async () => {
    const { rows } = await getPool().query<{ name: string; is_unique: boolean; def: string }>(
      `SELECT c.relname AS name, i.indisunique AS is_unique, pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'public.spend_items'::regclass
          AND pg_get_indexdef(i.indexrelid) LIKE '%(journal_entry_id)%'`,
    )
    expect(rows.map((r) => r.name)).toEqual(['spend_items_one_per_journal_entry'])
    expect(rows[0].is_unique).toBe(true)
    expect(rows[0].def).toContain('WHERE (journal_entry_id IS NOT NULL)')
  })
})
