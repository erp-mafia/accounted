import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'

/**
 * remove_cash_account (20260927212000, #3130; 20261204100000): a bank account
 * whose rows never became bookkeeping leaves together with them, in one
 * transaction, or not at all, with the reason. The books never refuse it: the
 * ledger account, its verifikat and invoice payment details stay, and the dry
 * run names what is kept and what changes. Every test runs inside one
 * client transaction that is rolled back; fixtures that other connections
 * must see (company, user, posted vouchers) are committed through the pool.
 */

let owner: Awaited<ReturnType<typeof seedCompany>>
let client: PoolClient

beforeEach(async () => {
  owner = await seedCompany()
  client = await getClient()
  await client.query('BEGIN')
})
afterEach(async () => {
  await client.query('ROLLBACK')
  client.release()
})

async function asUser(userId: string) {
  await client.query("SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claims',$2,true)", [
    userId,
    JSON.stringify({ sub: userId, role: 'authenticated' }),
  ])
  await client.query('SET LOCAL ROLE authenticated')
}
async function asServiceRole() {
  await client.query(
    "SELECT set_config('request.jwt.claims','{\"role\":\"service_role\"}',true), set_config('request.jwt.claim.role','service_role',true), set_config('request.jwt.claim.sub','',true)",
  )
  await client.query('SET LOCAL ROLE service_role')
}
async function asSuperuser() {
  await client.query('RESET ROLE')
  await client.query("SELECT set_config('request.jwt.claims','',true), set_config('request.jwt.claim.sub','',true), set_config('request.jwt.claim.role','',true)")
}

async function cashAccount(ledger: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const row = {
    id: randomUUID(),
    company_id: owner.companyId,
    ledger_account: ledger,
    currency: 'SEK',
    name: `Konto ${ledger}`,
    iban: `SE00000000000000000${ledger}`,
    source: 'enable_banking',
    is_primary: false,
    enabled: true,
    ...overrides,
  }
  const keys = Object.keys(row)
  await client.query(
    `INSERT INTO cash_accounts(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`,
    Object.values(row),
  )
  return row.id as string
}

async function transaction(cashAccountId: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const row = {
    id: randomUUID(),
    company_id: owner.companyId,
    user_id: owner.userId,
    cash_account_id: cashAccountId,
    date: '2026-06-01',
    description: 'Synced by mistake',
    amount: -100,
    currency: 'SEK',
    category: 'uncategorized',
    external_id: randomUUID(),
    ...overrides,
  }
  const keys = Object.keys(row)
  await client.query(
    `INSERT INTO transactions(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`,
    Object.values(row),
  )
  return row.id as string
}

/**
 * A posted verifikat, written on this client: the cash_accounts fixtures above
 * already hold the company's cash lock in this transaction, so posting from
 * another connection would meet it (CASH_ACCOUNT_OPERATION_BUSY).
 */
async function postedEntry(lines: Array<[account: string, debit: number, credit: number]>): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO journal_entries(id,user_id,company_id,fiscal_period_id,voucher_number,voucher_series,entry_date,description,source_type,status)
     VALUES($1,$2,$3,$4,0,'A','2026-06-01','PG remove fixture','manual','draft')`,
    [id, owner.userId, owner.companyId, owner.fiscalPeriodId],
  )
  for (const [account, debit, credit] of lines) {
    await client.query(
      'INSERT INTO journal_entry_lines(journal_entry_id,account_number,debit_amount,credit_amount) VALUES($1,$2,$3,$4)',
      [id, account, debit, credit],
    )
  }
  await client.query("UPDATE journal_entries SET status='posted' WHERE id=$1", [id])
  return id
}

async function document(): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO document_attachments(id,user_id,company_id,file_name,mime_type,file_size_bytes,storage_path,sha256_hash,upload_source)
     VALUES($1,$2,$3,'kvitto.pdf','application/pdf',1024,$4,$5,'file_upload')`,
    [id, owner.userId, owner.companyId, `documents/${owner.companyId}/${id}.pdf`, randomUUID().replace(/-/g, '').padEnd(64, '0')],
  )
  return id
}

async function remove(cashAccountId: string, opts: { dryRun?: boolean; companyId?: string; userId?: string | null } = {}) {
  const { rows } = await client.query('SELECT remove_cash_account($1,$2,$3,$4) AS result', [
    opts.companyId ?? owner.companyId,
    cashAccountId,
    opts.userId === undefined ? null : opts.userId,
    opts.dryRun ?? false,
  ])
  return rows[0].result
}

async function snapshot() {
  return (
    await client.query(
      `SELECT jsonb_build_object(
         'cash', (SELECT coalesce(jsonb_agg(c.id ORDER BY c.id), '[]') FROM cash_accounts c WHERE c.company_id = $1),
         'transactions', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'cash', t.cash_account_id) ORDER BY t.id), '[]')
                            FROM transactions t WHERE t.company_id = $1),
         'audit', (SELECT count(*) FROM audit_log a WHERE a.company_id = $1 AND a.table_name = 'cash_accounts' AND a.action = 'DELETE')
       ) AS s`,
      [owner.companyId],
    )
  ).rows[0].s
}

/** Asserts a refusal and that nothing moved, for a dry run and a real call alike. */
async function expectRefused(cashAccountId: string, reason: string) {
  await asUser(owner.userId)
  const before = await snapshot()
  const dry = await remove(cashAccountId, { dryRun: true })
  const real = await remove(cashAccountId)
  expect(dry).toMatchObject({ ok: false, reason })
  expect(real).toEqual(dry)
  await asSuperuser()
  expect(await snapshot()).toEqual(before)
  return real
}

describe('remove_cash_account: what goes', () => {
  it('removes a clean account with its unbooked rows, leaves the rest, and logs who, which and how many', async () => {
    const primary = await cashAccount('1930', { is_primary: true, iban: null, source: 'manual' })
    const primaryRow = await transaction(primary)
    const wrong = await cashAccount('1931')
    const plain = await transaction(wrong)
    const docId = await document()
    const withDoc = await transaction(wrong, { document_id: docId, amount: 250 })
    const matched = await transaction(wrong)
    await client.query(
      `INSERT INTO invoice_inbox_items(company_id,user_id,document_id,matched_transaction_id) VALUES($1,$2,$3,$4)`,
      [owner.companyId, owner.userId, docId, matched],
    )

    await asUser(owner.userId)
    const dry = await remove(wrong, { dryRun: true })
    expect(dry).toEqual({
      ok: true, dry_run: true, cash_account_id: wrong, ledger_account: '1931', transactions: 3, underlag: 2,
      ledger_entries: 0, primary: false, invoice_payee: false, invoices: 0,
    })
    await asSuperuser()
    expect((await client.query('SELECT count(*)::int AS n FROM transactions WHERE cash_account_id=$1', [wrong])).rows[0].n).toBe(3)

    await asUser(owner.userId)
    expect(await remove(wrong)).toEqual({
      ok: true,
      dry_run: false,
      cash_account_id: wrong,
      ledger_account: '1931',
      deleted_transactions: 3,
      released_underlag: 2,
      released_obligations: 0,
    })
    await asSuperuser()

    expect((await client.query('SELECT id FROM cash_accounts WHERE id=$1', [wrong])).rows).toEqual([])
    expect((await client.query('SELECT id FROM transactions WHERE id = ANY($1)', [[plain, withDoc, matched]])).rows).toEqual([])
    // The primary's own row is untouched and stays where it was.
    expect((await client.query('SELECT cash_account_id FROM transactions WHERE id=$1', [primaryRow])).rows).toEqual([
      { cash_account_id: primary },
    ])
    // The underlag is never deleted; only its pairing with the removed row goes.
    expect((await client.query('SELECT id FROM document_attachments WHERE id=$1', [docId])).rows).toHaveLength(1)
    expect(
      (await client.query('SELECT matched_transaction_id FROM invoice_inbox_items WHERE document_id=$1', [docId])).rows,
    ).toEqual([{ matched_transaction_id: null }])

    const audit = (
      await client.query(
        `SELECT user_id, actor_id, action, table_name, record_id, old_state, new_state FROM audit_log
          WHERE company_id=$1 AND table_name='cash_accounts' AND record_id=$2`,
        [owner.companyId, wrong],
      )
    ).rows
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      user_id: owner.userId,
      actor_id: owner.userId,
      action: 'DELETE',
      record_id: wrong,
      old_state: { id: wrong, name: 'Konto 1931', ledger_account: '1931', currency: 'SEK' },
      new_state: { name: 'Konto 1931', ledger_account: '1931', deleted_transactions: 3, released_underlag: 2 },
    })
    // The wrong account is often a private one: its bank identity does not
    // go into the immutable log.
    expect(audit[0].old_state).not.toHaveProperty('iban')
    expect(audit[0].old_state).not.toHaveProperty('balance')
  })

  it('removes an account that holds no transactions at all', async () => {
    const empty = await cashAccount('1932')
    await asUser(owner.userId)
    expect(await remove(empty)).toMatchObject({ ok: true, deleted_transactions: 0 })
  })

  it('puts a matched agreement obligation back to expected instead of failing its CHECK', async () => {
    const wrong = await cashAccount('1931')
    const row = await transaction(wrong)
    const docId = await document()
    const agreementId = (
      await client.query(
        `INSERT INTO agreements(company_id,kind,title,amount,period,starts_on,ends_on,source_document_id)
         VALUES($1,'rental','Hyresavtal',100,'monthly','2026-01-01','2028-12-31',$2) RETURNING id`,
        [owner.companyId, docId],
      )
    ).rows[0].id
    const obligationId = (
      await client.query(
        `INSERT INTO agreement_obligations(company_id,agreement_id,kind,due_on,amount,status,transaction_id,matched_basis,matched_at)
         VALUES($1,$2,'payment','2026-06-01',100,'matched',$3,'guessed',now()) RETURNING id`,
        [owner.companyId, agreementId, row],
      )
    ).rows[0].id

    await asUser(owner.userId)
    expect(await remove(wrong)).toMatchObject({ ok: true, deleted_transactions: 1, released_obligations: 1 })
    await asSuperuser()
    expect(
      (await client.query('SELECT status, transaction_id, matched_basis, matched_at FROM agreement_obligations WHERE id=$1', [obligationId])).rows,
    ).toEqual([{ status: 'expected', transaction_id: null, matched_basis: null, matched_at: null }])
  })

  it('treats a row whose connection is already revoked as free', async () => {
    const connectionId = randomUUID()
    await client.query(`INSERT INTO bank_connections(id,company_id,user_id,status) VALUES($1,$2,$3,'revoked')`, [
      connectionId,
      owner.companyId,
      owner.userId,
    ])
    const wrong = await cashAccount('1931', { bank_connection_id: connectionId, external_uid: 'uid-1' })
    await transaction(wrong)
    await asUser(owner.userId)
    expect(await remove(wrong)).toMatchObject({ ok: true, deleted_transactions: 1 })
  })

  it('attributes a service-role call to p_user_id', async () => {
    const wrong = await cashAccount('1931')
    await transaction(wrong)
    await asServiceRole()
    expect(await remove(wrong, { userId: owner.userId })).toMatchObject({ ok: true, deleted_transactions: 1 })
    await asSuperuser()
    expect(
      (await client.query(`SELECT user_id FROM audit_log WHERE record_id=$1 AND table_name='cash_accounts'`, [wrong])).rows,
    ).toEqual([{ user_id: owner.userId }])
  })
})

describe('remove_cash_account: what the books keep', () => {
  it('the primary may go: the dry run says so and the company has no primary after', async () => {
    const primary = await cashAccount('1930', { is_primary: true })
    await transaction(primary)
    await asUser(owner.userId)
    expect(await remove(primary, { dryRun: true })).toMatchObject({ ok: true, dry_run: true, primary: true })
    expect(await remove(primary)).toMatchObject({ ok: true, dry_run: false, deleted_transactions: 1 })
    await asSuperuser()
    expect((await client.query('SELECT id FROM cash_accounts WHERE company_id=$1 AND is_primary', [owner.companyId])).rows).toEqual([])
  })

  it('invoice payee details do not keep the row: the dry run names them', async () => {
    const payee = await cashAccount('1931', { invoice_payee: true, bankgiro: '5050-1055' })
    await transaction(payee)
    await asUser(owner.userId)
    expect(await remove(payee, { dryRun: true })).toMatchObject({ ok: true, dry_run: true, invoice_payee: true })
    expect(await remove(payee)).toMatchObject({ ok: true, dry_run: false })
  })

  // 20261212080000: every invoice prints what it printed, and no draft prints the removed account.
  it('an issued invoice that printed the default keeps those details; a draft that chose the account lets go of them', async () => {
    const payee = await cashAccount('1931', { invoice_payee: true, bankgiro: '5050-1055' })
    await client.query("INSERT INTO invoice_payee_defaults(company_id, currency, cash_account_id) VALUES ($1, 'SEK', $2)", [owner.companyId, payee])
    const printed = (await client.query('SELECT public.cash_account_payee_json($1) AS j', [payee])).rows[0].j
    expect(printed).toMatchObject({ bankgiro: '5050-1055' })
    const customer = randomUUID()
    await client.query(`INSERT INTO customers(id,company_id,user_id,name,customer_type) VALUES ($1,$2,$3,'PG customer','swedish_business')`,
      [customer, owner.companyId, owner.userId])
    let number = 0
    const invoice = async (status: string, columns: Record<string, unknown> = {}) => {
      const id = randomUUID()
      number += 1
      const extra = Object.keys(columns)
      await client.query(
        `INSERT INTO invoices(id,company_id,user_id,customer_id,invoice_number,invoice_date,due_date,status,currency,
           subtotal,vat_amount,total,paid_amount,remaining_amount,vat_treatment${extra.map((k) => `,${k}`).join('')})
         VALUES ($1,$2,$3,$4,$5,'2026-06-01','2026-07-01',$6,'SEK',100,25,125,0,125,'standard_25'${extra.map((_, i) => `,$${i + 7}`).join('')})`,
        [id, owner.companyId, owner.userId, customer, `PG-${number}`, status, ...Object.values(columns)],
      )
      return id
    }
    const onDefault = await invoice('sent')
    const ownFrozen = { bankgiro: '9999-9999' }
    const frozen = await invoice('sent', { payment_details: JSON.stringify(ownFrozen) })
    const chosenSent = await invoice('sent', { payment_cash_account_id: payee, payment_details: JSON.stringify(printed) })
    const draft = await invoice('draft', { payment_cash_account_id: payee, payment_details: JSON.stringify(printed) })
    const draftOnDefault = await invoice('draft')

    await asUser(owner.userId)
    expect(await remove(payee)).toMatchObject({ ok: true, dry_run: false })
    await asSuperuser()
    const rows = Object.fromEntries((await client.query(
      'SELECT id, payment_cash_account_id, payment_details FROM invoices WHERE company_id=$1', [owner.companyId],
    )).rows.map((r) => [r.id, { account: r.payment_cash_account_id, details: r.payment_details }]))
    expect(rows[onDefault]).toEqual({ account: null, details: printed })
    expect(rows[frozen]).toEqual({ account: null, details: ownFrozen })
    expect(rows[chosenSent]).toEqual({ account: null, details: printed })
    expect(rows[draft]).toEqual({ account: null, details: null })
    expect(rows[draftOnDefault]).toEqual({ account: null, details: null })
  })

  // 20261214130000: an invoice issued while the account goes keeps the default it printed.
  it('waits for an invoice being issued on the default, and freezes its details once it is issued', async () => {
    // Committed fixtures: two connections take part.
    const pool = getPool()
    const payee = randomUUID()
    await pool.query(
      `INSERT INTO cash_accounts(id,company_id,ledger_account,currency,name,iban,source,is_primary,enabled,invoice_payee,bankgiro)
       VALUES ($1,$2,'1932','SEK','Konto 1932','SE000000000000000001932','enable_banking',false,true,true,'5050-1055')`,
      [payee, owner.companyId],
    )
    await pool.query("INSERT INTO invoice_payee_defaults(company_id, currency, cash_account_id) VALUES ($1, 'SEK', $2)", [owner.companyId, payee])
    const printed = (await pool.query('SELECT public.cash_account_payee_json($1) AS j', [payee])).rows[0].j
    const customer = randomUUID()
    await pool.query(`INSERT INTO customers(id,company_id,user_id,name,customer_type) VALUES ($1,$2,$3,'PG customer','swedish_business')`,
      [customer, owner.companyId, owner.userId])
    const draft = randomUUID()
    await pool.query(
      `INSERT INTO invoices(id,company_id,user_id,customer_id,invoice_number,invoice_date,due_date,status,currency,
         subtotal,vat_amount,total,paid_amount,remaining_amount,vat_treatment)
       VALUES ($1,$2,$3,$4,'PG-RACE','2026-06-01','2026-07-01','draft','SEK',100,25,125,0,125,'standard_25')`,
      [draft, owner.companyId, owner.userId, customer],
    )

    const issuer = await getClient()
    const remover = await getClient()
    try {
      // The issue flips the draft to sent and has not committed yet.
      await issuer.query('BEGIN')
      await issuer.query("UPDATE invoices SET status = 'sent' WHERE id = $1", [draft])

      await remover.query('BEGIN')
      await remover.query("SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claims',$2,true)", [
        owner.userId,
        JSON.stringify({ sub: owner.userId, role: 'authenticated' }),
      ])
      await remover.query('SET LOCAL ROLE authenticated')
      let done = false
      const removal = remover
        .query('SELECT remove_cash_account($1,$2,null,false) AS result', [owner.companyId, payee])
        .then((r) => { done = true; return r.rows[0].result })
      await new Promise((resolve) => setTimeout(resolve, 500))
      // The removal waits for the issue in flight.
      expect(done).toBe(false)
      await issuer.query('COMMIT')
      expect(await removal).toMatchObject({ ok: true, dry_run: false })
      await remover.query('COMMIT')
    } finally {
      await issuer.query('ROLLBACK').catch(() => undefined)
      await remover.query('ROLLBACK').catch(() => undefined)
      issuer.release()
      remover.release()
    }
    const row = (await pool.query('SELECT status, payment_details FROM invoices WHERE id = $1', [draft])).rows[0]
    expect(row).toEqual({ status: 'sent', payment_details: printed })
  })

  // 20261216150000: an issue pins the default it printed, and is refused when it moved on.
  it('an issue pins the default it printed and is refused once the default changed or went', async () => {
    const first = await cashAccount('1933', { invoice_payee: true, bankgiro: '5050-1055' })
    const second = await cashAccount('1934', { invoice_payee: true, bankgiro: '5050-2066' })
    await client.query("INSERT INTO invoice_payee_defaults(company_id, currency, cash_account_id) VALUES ($1, 'SEK', $2)", [owner.companyId, first])
    const printed = (await client.query('SELECT public.cash_account_payee_json($1) AS j', [first])).rows[0].j
    const customer = randomUUID()
    await client.query(`INSERT INTO customers(id,company_id,user_id,name,customer_type) VALUES ($1,$2,$3,'PG customer','swedish_business')`,
      [customer, owner.companyId, owner.userId])
    const draft = async (n: string) => {
      const id = randomUUID()
      await client.query(
        `INSERT INTO invoices(id,company_id,user_id,customer_id,invoice_number,invoice_date,due_date,status,currency,
           subtotal,vat_amount,total,paid_amount,remaining_amount,vat_treatment)
         VALUES ($1,$2,$3,$4,$5,'2026-06-01','2026-07-01','draft','SEK',100,25,125,0,125,'standard_25')`,
        [id, owner.companyId, owner.userId, customer, n],
      )
      return id
    }
    const issuePinned = (id: string) => client.query(
      "UPDATE invoices SET status = 'sent', payment_cash_account_id = $2, payment_details = $3 WHERE id = $1",
      [id, first, JSON.stringify(printed)],
    )

    const kept = await draft('PG-PIN-1')
    await issuePinned(kept)
    expect((await client.query('SELECT status, payment_cash_account_id FROM invoices WHERE id=$1', [kept])).rows[0])
      .toEqual({ status: 'sent', payment_cash_account_id: first })

    // The default moved to another account after the render.
    const switched = await draft('PG-PIN-2')
    await client.query("UPDATE invoice_payee_defaults SET cash_account_id = $2 WHERE company_id = $1 AND currency = 'SEK'", [owner.companyId, second])
    await client.query('SAVEPOINT s1')
    await expect(issuePinned(switched)).rejects.toThrow('INVOICE_PAYEE_CHANGED')
    await client.query('ROLLBACK TO SAVEPOINT s1')

    // No default any more (the removal ran first).
    const gone = await draft('PG-PIN-3')
    await client.query("DELETE FROM invoice_payee_defaults WHERE company_id = $1 AND currency = 'SEK'", [owner.companyId])
    await client.query('SAVEPOINT s2')
    await expect(issuePinned(gone)).rejects.toThrow('INVOICE_PAYEE_CHANGED')
    await client.query('ROLLBACK TO SAVEPOINT s2')
    expect((await client.query('SELECT status, payment_cash_account_id, payment_details FROM invoices WHERE id = ANY($1) ORDER BY invoice_number', [[switched, gone]])).rows)
      .toEqual([
        { status: 'draft', payment_cash_account_id: null, payment_details: null },
        { status: 'draft', payment_cash_account_id: null, payment_details: null },
      ])

    const legacy = await draft('PG-PIN-4')
    const issueLegacy = () => client.query(
      "UPDATE invoices SET status = 'sent', payment_details = $2 WHERE id = $1",
      [legacy, JSON.stringify(printed)],
    )
    // A default committed between preparing the legacy PDF and issuing it.
    await client.query("INSERT INTO invoice_payee_defaults(company_id, currency, cash_account_id) VALUES ($1, 'SEK', $2)", [owner.companyId, second])
    await client.query('SAVEPOINT s3')
    await expect(issueLegacy()).rejects.toThrow('INVOICE_PAYEE_CHANGED')
    await client.query('ROLLBACK TO SAVEPOINT s3')
    await client.query("DELETE FROM invoice_payee_defaults WHERE company_id = $1 AND currency = 'SEK'", [owner.companyId])
    await issueLegacy()
    expect((await client.query('SELECT status, payment_cash_account_id, payment_details FROM invoices WHERE id=$1', [legacy])).rows[0])
      .toEqual({ status: 'sent', payment_cash_account_id: null, payment_details: printed })
  })

  it('posted lines on its ledger stay, counted in the dry run', async () => {
    const wrong = await cashAccount('1931')
    const entry = await postedEntry([
      ['1931', 500, 0],
      ['2081', 0, 500],
    ])
    await transaction(wrong)
    await asUser(owner.userId)
    expect(await remove(wrong, { dryRun: true })).toMatchObject({ ok: true, dry_run: true, ledger_account: '1931', ledger_entries: 1 })
    expect(await remove(wrong)).toMatchObject({ ok: true, dry_run: false })
    await asSuperuser()
    expect((await client.query('SELECT count(*)::int AS n FROM journal_entry_lines WHERE journal_entry_id=$1', [entry])).rows[0].n).toBe(2)
  })
})

describe('remove_cash_account: what refuses, with nothing removed', () => {
  it('a booked row blocks (journal_entry_id on the row)', async () => {
    const wrong = await cashAccount('1931')
    const entryId = await postedEntry([
      ['6991', 100, 0],
      ['1931', 0, 100],
    ])
    await transaction(wrong)
    await transaction(wrong, { journal_entry_id: entryId })
    // The ledger has history too; the more precise reason wins.
    expect(await expectRefused(wrong, 'booked')).toEqual({ ok: false, reason: 'booked', transactions: 1 })
  })

  it('a voucher link blocks', async () => {
    const wrong = await cashAccount('1931')
    const entryId = await postedEntry([
      ['1930', 1000, 0],
      ['3001', 0, 1000],
    ])
    const row = await transaction(wrong)
    await client.query(
      `INSERT INTO transaction_voucher_links(company_id,user_id,transaction_id,journal_entry_id,role,allocated_amount) VALUES($1,$2,$3,$4,'other',100)`,
      [owner.companyId, owner.userId, row, entryId],
    )
    await expectRefused(wrong, 'booked')
  })

  it('an ignored row blocks', async () => {
    const wrong = await cashAccount('1931')
    await transaction(wrong)
    await transaction(wrong, { is_ignored: true })
    expect(await expectRefused(wrong, 'ignored')).toEqual({ ok: false, reason: 'ignored', transactions: 1 })
  })

  it('payment match history blocks (the log is append-only)', async () => {
    const wrong = await cashAccount('1931')
    const row = await transaction(wrong)
    await client.query(
      `INSERT INTO payment_match_log(user_id,company_id,transaction_id,action) VALUES($1,$2,$3,'auto_suggested')`,
      [owner.userId, owner.companyId, row],
    )
    await expectRefused(wrong, 'match_history')
  })

  it('an active bank connection blocks', async () => {
    const connectionId = randomUUID()
    await client.query(`INSERT INTO bank_connections(id,company_id,user_id,status,session_id) VALUES($1,$2,$3,'active',$4)`, [
      connectionId,
      owner.companyId,
      owner.userId,
      randomUUID(),
    ])
    const wrong = await cashAccount('1931', { bank_connection_id: connectionId, external_uid: 'uid-1' })
    await transaction(wrong)
    await expectRefused(wrong, 'bank_connected')
  })


  it("another company's account is not found, and another company's id is forbidden", async () => {
    const other = await seedCompany()
    const theirs = randomUUID()
    await client.query(
      `INSERT INTO cash_accounts(id,company_id,ledger_account,currency,source) VALUES($1,$2,'1931','SEK','manual')`,
      [theirs, other.companyId],
    )
    await expectRefused(theirs, 'not_found')
    await asUser(owner.userId)
    await client.query('SAVEPOINT foreign_company')
    await expect(remove(theirs, { companyId: other.companyId })).rejects.toMatchObject({ code: '42501' })
    await client.query('ROLLBACK TO SAVEPOINT foreign_company')
    await asSuperuser()
    expect((await client.query('SELECT id FROM cash_accounts WHERE id=$1', [theirs])).rows).toHaveLength(1)
  })

  it.each(['member', 'viewer'] as const)('a %s is refused', async (role) => {
    const wrong = await cashAccount('1931')
    await transaction(wrong)
    const userId = await insertAuthUser()
    await insertCompanyMember({ companyId: owner.companyId, userId, role })
    await asUser(userId)
    for (const dryRun of [true, false]) {
      await client.query('SAVEPOINT denied')
      await expect(remove(wrong, { dryRun })).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK TO SAVEPOINT denied')
    }
  })

  it('a session caller cannot name another actor, and anon cannot execute it', async () => {
    const wrong = await cashAccount('1931')
    const stranger = await insertAuthUser()
    await asUser(stranger)
    await client.query('SAVEPOINT forged')
    // p_user_id is ignored for a session caller: the stranger is its own actor.
    await expect(remove(wrong, { userId: owner.userId })).rejects.toMatchObject({ code: '42501' })
    await client.query('ROLLBACK TO SAVEPOINT forged')
    await asSuperuser()
    await client.query("SELECT set_config('request.jwt.claims','{\"role\":\"anon\"}',true)")
    await client.query('SET LOCAL ROLE anon')
    await client.query('SAVEPOINT anon')
    await expect(remove(wrong, { userId: owner.userId })).rejects.toMatchObject({ code: '42501' })
    await client.query('ROLLBACK TO SAVEPOINT anon')
  })
})
