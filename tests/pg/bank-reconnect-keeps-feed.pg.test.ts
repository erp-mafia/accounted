import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { getClient } from './setup'

// A company with a working Open Payments feed connects the same bank again
// (Koppla bank, or Förnya) and gets through BankID: the new consent turns
// valid (finalize_open_payments_consent) and the person is at the account
// step. Finalize used to supersede the working row right there, before any
// account was chosen, and closing the flow at the account step then removed
// the new row (disconnect_bank_connection): no feed was left, and the old
// row's consent was gone from it. The working row is superseded only once the
// new connection's accounts are saved: save_bank_account_selection, then
// supersede_bank_connections, in the order lib/bank-feed/service.ts
// (saveSelection) runs them.

let owner: Awaited<ReturnType<typeof seedCompany>>
let client: PoolClient
let oldId: string
let newId: string
let cashId: string
let txId: string
let oldSession: string
let newSession: string
const iban = 'SE0000000000000000000071'
const oldAccount = { uid: 'old-uid', iban, currency: 'SEK', enabled: true, ledger_account: '1930', dedup_scope: 'legacy-scope' }
const consentAccounts = [{ uid: 'new-uid', iban, currency: 'SEK', name: 'Företagskonto', enabled: true }]
const chart = [{ account_number: '1930', account_name: 'Företagskonto', account_class: 1, account_group: '19', account_type: 'asset', normal_balance: 'debit' }]

beforeEach(async () => {
  owner = await seedCompany()
  client = await getClient()
  await client.query('BEGIN')
  oldId = randomUUID(); newId = randomUUID(); cashId = randomUUID(); txId = randomUUID()
  oldSession = randomUUID(); newSession = randomUUID()
  await client.query(`INSERT INTO bank_connections(id,company_id,user_id,aggregator,provider,bank_name,bic,status,session_id,accounts_data,
      consent_expires,last_synced_at,initial_sync_completed_at)
    VALUES($1,$2,$3,'open_payments','open_payments','Test bank','ESSESESS','active',$4,$5,'2027-05-01T21:59:59Z','2026-11-30T06:00:00Z','2026-11-14T15:00:00Z')`,
  [oldId, owner.companyId, owner.userId, oldSession, JSON.stringify([oldAccount])])
  await client.query(`INSERT INTO cash_accounts(id,company_id,ledger_account,currency,bank_connection_id,external_uid,iban,source,is_primary)
    VALUES($1,$2,'1930','SEK',$3,'old-uid',$4,'open_payments',true)`, [cashId, owner.companyId, oldId, iban])
  await client.query(`INSERT INTO transactions(id,company_id,user_id,currency,date,amount,description,cash_account_id,bank_connection_id,import_source)
    VALUES($1,$2,$3,'SEK','2026-11-28',-100,'Reconnect fixture',$4,$5,'open_payments')`, [txId, owner.companyId, owner.userId, cashId, oldId])
  // The new attempt at the same bank, its BankID signed.
  await client.query(`INSERT INTO bank_connections(id,company_id,user_id,aggregator,provider,bank_name,bic,status,session_id,authorization_id,consent_attempt)
    VALUES($1,$2,$3,'open_payments','open_payments','Test bank','ESSESESS','pending',$4,'auth-1',$5)`,
  [newId, owner.companyId, owner.userId, newSession, JSON.stringify({ method: 'qr', state: 'pending', listing_only: false, replace_connection_id: null })])
})
afterEach(async () => { await client.query('ROLLBACK'); client.release() })

async function asRole(role: 'service_role' | 'authenticated') {
  const sub = role === 'service_role' ? '' : owner.userId
  await client.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true),set_config('request.jwt.claim.role',$3,true)",
    [sub, JSON.stringify({ role, ...(sub ? { sub } : {}) }), role])
  await client.query(`SET LOCAL ROLE ${role}`)
}
async function reset() {
  await client.query('RESET ROLE')
}
/** The poll that sees the new consent valid (service role, as lib/bank-feed/service.ts pollBankFeedConsent). */
async function finalize() {
  await asRole('service_role')
  const result = (await client.query('SELECT finalize_open_payments_consent($1,$2,$3,$4,$5,$6) AS result',
    [owner.companyId, owner.userId, newId, newSession, '2027-05-29T21:59:59Z', JSON.stringify(consentAccounts)])).rows[0].result
  await reset()
  return result
}
async function token() {
  return (await client.query('SELECT bank_configuration_token($1) AS token', [owner.companyId])).rows[0].token
}
/** A connection is removed, as the person (the DELETE route, and the save that ends an older row). */
async function disconnect(id: string) {
  await asRole('authenticated')
  const released = (await client.query('SELECT disconnect_bank_connection($1,$2,$3,$4) AS result', [owner.companyId, owner.userId, id, await token()])).rows[0].result
  await reset()
  return released
}
/** Closing the flow at the account step: the half-made connection is removed. */
async function closeAtAccountStep() {
  await disconnect(newId)
}
/** Saving the accounts: the selection as the person, then the takeover through the service role, as saveSelection does. */
async function saveAccounts() {
  await asRole('authenticated')
  const saved = (await client.query('SELECT save_bank_account_selection($1,$2,$3,$4,$5,$6) AS result', [
    owner.companyId, owner.userId, newId, await token(),
    JSON.stringify([{ uid: 'new-uid', enabled: true, currency: 'SEK', ledger_account: '1930', reuse_cash_account_id: cashId }]),
    JSON.stringify(chart),
  ])).rows[0].result
  await reset()
  await asRole('service_role')
  const snapshot = (await client.query('SELECT read_bank_configuration($1,$2) AS snapshot', [owner.companyId, newId])).rows[0].snapshot
  const preserve = (snapshot.connection.accounts_data as Array<{ uid: string; dedup_scope?: string }>).filter((a) => a.dedup_scope).map((a) => a.uid)
  const takeover = (await client.query('SELECT supersede_bank_connections($1,$2,$3,$4,$5,$6) AS result',
    [owner.companyId, owner.userId, newId, snapshot.token, snapshot.connection.session_id, preserve])).rows[0].result
  await reset()
  return { saved, takeover }
}
/** The working connection, its cash account and its transaction, whole. */
async function workingFeed() {
  return (await client.query(`SELECT jsonb_build_object(
    'connection',(SELECT to_jsonb(b) FROM bank_connections b WHERE id=$1),
    'cash',(SELECT to_jsonb(c) FROM cash_accounts c WHERE id=$2),
    'transaction',(SELECT to_jsonb(t) FROM transactions t WHERE id=$3)) AS feed`, [oldId, cashId, txId])).rows[0].feed
}
async function row(id: string) {
  return (await client.query('SELECT * FROM bank_connections WHERE id=$1', [id])).rows[0]
}

describe('reconnecting a bank that already has a working Open Payments feed', () => {
  it('leaves the working connection exactly as it was when the new consent turns valid', async () => {
    const before = await workingFeed()
    const result = await finalize()
    expect(result).toMatchObject({ connection_id: newId, superseded: [], already_finalized: false })
    expect(await row(newId)).toMatchObject({ status: 'pending_selection', superseded_by: null })
    expect(await workingFeed()).toEqual(before)
  })

  it('leaves the working connection exactly as it was when the person closes the flow at the account step', async () => {
    const before = await workingFeed()
    await finalize()
    await closeAtAccountStep()
    expect(await row(newId)).toMatchObject({ status: 'revoked', session_id: null, superseded_by: null })
    expect(await workingFeed()).toEqual(before)
    expect(before.connection).toMatchObject({ status: 'active', session_id: oldSession, superseded_by: null })
  })

  it('hands the feed over to the new connection once its accounts are saved', async () => {
    await finalize()
    const { saved, takeover } = await saveAccounts()
    expect(saved).toMatchObject({ status: 'active' })
    expect(takeover).toMatchObject({ superseded: [{ id: oldId, session_id: oldSession }], moved_transactions: 1 })
    expect(await row(oldId)).toMatchObject({ status: 'revoked', session_id: null, superseded_by: newId, superseded_at: expect.any(Date) })
    // The account keeps its cash row, ledger and history; the new connection reads it.
    expect((await client.query('SELECT id, ledger_account, bank_connection_id, external_uid, is_primary FROM cash_accounts WHERE company_id=$1', [owner.companyId])).rows)
      .toEqual([{ id: cashId, ledger_account: '1930', bank_connection_id: newId, external_uid: 'new-uid', is_primary: true }])
    expect((await client.query('SELECT cash_account_id, bank_connection_id FROM transactions WHERE id=$1', [txId])).rows[0])
      .toEqual({ cash_account_id: cashId, bank_connection_id: newId })
    // The old feed's dedup scope and sync history carry over, so its rows are not imported twice.
    const survivor = await row(newId)
    expect(survivor).toMatchObject({ status: 'active', superseded_by: null, session_id: newSession })
    expect(survivor.accounts_data).toEqual([expect.objectContaining({ uid: 'new-uid', ledger_account: '1930', dedup_scope: 'legacy-scope' })])
    expect(survivor.last_synced_at).toEqual(new Date('2026-11-30T06:00:00Z'))
    expect(survivor.initial_sync_completed_at).toEqual(new Date('2026-11-14T15:00:00Z'))
  })

  // A savings bank and its group are two names of one bank. The takeover
  // finds the bank's older rows by name, so the save ends this one itself
  // (openPaymentsRowsTakenOver in lib/bank-feed/handover.ts) by removing it.
  it('under another bank name: the takeover finds nothing, and removing the older connection keeps the account, its history and the new connection\'s own first import', async () => {
    await client.query("UPDATE bank_connections SET bank_name='Test savings bank' WHERE id=$1", [newId])
    const { accounts } = await finalize()
    const { saved, takeover } = await saveAccounts()
    expect(saved).toMatchObject({ status: 'active' })
    expect(takeover).toMatchObject({ superseded: [], moved_transactions: 0 })
    expect(await row(oldId)).toMatchObject({ status: 'active', session_id: oldSession, superseded_by: null })

    // The account moved to the new connection with the save: the older row holds no cash account any more.
    expect(await disconnect(oldId)).toMatchObject({ connection_id: oldId, session_id: oldSession, released_cash_accounts: 0 })
    expect(await row(oldId)).toMatchObject({ status: 'revoked', session_id: null })
    expect((await client.query('SELECT id, ledger_account, bank_connection_id, external_uid, is_primary FROM cash_accounts WHERE company_id=$1', [owner.companyId])).rows)
      .toEqual([{ id: cashId, ledger_account: '1930', bank_connection_id: newId, external_uid: 'new-uid', is_primary: true }])
    expect((await client.query('SELECT cash_account_id FROM transactions WHERE id=$1', [txId])).rows).toEqual([{ cash_account_id: cashId }])
    // Nothing of the older row's sync history is carried over, so an account only the new one reads gets its whole first import.
    const survivor = await row(newId)
    expect(survivor).toMatchObject({ status: 'active', session_id: newSession, last_synced_at: null, initial_sync_completed_at: null })
    // It keeps the scope its own consent was given; the older row's ('legacy-scope') is not carried over, so the rows
    // that row imported are told from new ones by their content, as after any removal.
    expect(survivor.accounts_data).toEqual([expect.objectContaining({ uid: 'new-uid', ledger_account: '1930' })])
    expect(survivor.accounts_data[0].dedup_scope).toEqual(accounts[0].dedup_scope)
  })

  it('keeps the dedup scope finalize took from an Enable Banking feed of the same account when the accounts are saved', async () => {
    await client.query(`INSERT INTO bank_connections(company_id,user_id,provider,bank_name,status,session_id,accounts_data)
      VALUES($1,$2,'test-se','Test bank','revoked',NULL,$3)`,
    [owner.companyId, owner.userId, JSON.stringify([{ uid: 'eb-uid', iban, currency: 'SEK', dedup_scope: iban }])])
    expect((await finalize()).accounts[0]).toMatchObject({ uid: 'new-uid', dedup_scope: iban })
    await saveAccounts()
    expect((await row(newId)).accounts_data[0]).toMatchObject({ uid: 'new-uid', dedup_scope: iban })
    expect(await row(oldId)).toMatchObject({ status: 'revoked', superseded_by: newId })
  })
})
