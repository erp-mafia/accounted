/**
 * pg-real test for a company card the bank connection reads (migration
 * 20261213190000_bank_fed_company_card).
 *
 *   - cash_accounts_card_shape: a card may carry an IBAN, a bank connection
 *     and the aggregator as its source, and is still never the primary and
 *     never off the card ledgers; a bank row still never books on 2xxx;
 *   - save_bank_account_selection moves a synced account from 1935 onto 2899
 *     in place: the same row, its open rows along, kind 'card', settling on
 *     2899; a later save keeps it there, and a move back onto 19xx makes it a
 *     bank account again with its card fields cleared; the primary and a
 *     ledger outside the card range are refused whole;
 *   - a swap parks each account on a free ledger of its own kind, so two
 *     cards trade places with their card fields intact, and a bank account
 *     and a card trade places with the kind following the ledger;
 *   - finalize_bank_callback re-mirrors a card onto its ledger on renewal only
 *     when the mirror names the row it keeps;
 *   - cash_accounts_card_admin_only: a member's session can neither save a
 *     synced account onto a card ledger or back, nor move a synced card onto
 *     another liability account, nor, directly, write a bank-connected card
 *     into cash_accounts, bind a card no connection holds, point a synced
 *     card at another account, change its IBAN or currency (or, once
 *     released, its liability account), delete it, add a card with an IBAN,
 *     or rewrite the IBAN or currency of an account the connection lists; an
 *     owner's can, and a member's re-save that leaves a card where it is
 *     still goes through;
 *   - promote_psd2_cash_account: a member's save cannot put a synced account
 *     onto a row of the other kind another row keeps (a card read from
 *     statement files, a bank account kept by hand), nor a synced card onto
 *     another card's row, nor a released card's account onto a bank row; a
 *     member's save on a connection that reads the account anew still
 *     carries its card over, or binds a card a disconnect released, by the
 *     IBAN;
 *   - the first save of a connection, before any of its accounts has a row,
 *     makes the account chosen onto a card ledger a card
 *     (20261229160300_bank_card_chosen_at_connect): an owner's session and
 *     the service role can, a member's cannot.
 */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getClient } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'

const IBAN_BANK = 'SE0000000000000000000081'
const IBAN_CARD = 'SE0000000000000000000082'
const accounts = [
  { uid: 'card-feed-bank', currency: 'SEK', iban: IBAN_BANK, enabled: true },
  { uid: 'card-feed-card', currency: 'SEK', iban: IBAN_CARD, enabled: true },
]
const at = (first: string, second: string) => [
  { uid: accounts[0].uid, currency: 'SEK', enabled: true, ledger_account: first },
  { uid: accounts[1].uid, currency: 'SEK', enabled: true, ledger_account: second },
]
const bankChart = (...ledgers: string[]) => ledgers.map((account_number) => ({
  account_number, account_name: 'Bank', account_class: 1, account_group: '19', account_type: 'asset', normal_balance: 'debit',
}))

let owner: Awaited<ReturnType<typeof seedCompany>>
let client: PoolClient
let connectionId: string

beforeEach(async () => {
  owner = await seedCompany()
  client = await getClient()
  await client.query('BEGIN')
  connectionId = randomUUID()
  await client.query(`INSERT INTO bank_connections(id,company_id,user_id,session_id,status,accounts_data)
    VALUES($1,$2,$3,'card-feed-session','pending_selection',$4)`,
  [connectionId, owner.companyId, owner.userId, JSON.stringify(accounts)])
})
afterEach(async () => {
  await client.query('ROLLBACK')
  client.release()
})

async function save(selections: unknown, chart: unknown = []) {
  const token = (await client.query('SELECT read_bank_configuration($1,$2) AS s', [owner.companyId, connectionId])).rows[0].s.token
  return (await client.query('SELECT save_bank_account_selection($1,$2,$3,$4,$5,$6) AS result',
    [owner.companyId, owner.userId, connectionId, token, JSON.stringify(selections), JSON.stringify(chart)])).rows[0].result
}
async function liability(account: string) {
  await client.query(`INSERT INTO chart_of_accounts(company_id,user_id,account_number,account_name,account_class,account_group,account_type,normal_balance)
    VALUES($1,$2,$3,'Skuld på företagskort',2,$4,'liability','credit')`, [owner.companyId, owner.userId, account, account.slice(0, 2)])
}
async function row(uid: string) {
  return (await client.query(`SELECT id, ledger_account, kind, iban, bank_connection_id, card_issuer, card_last4, is_primary
    FROM cash_accounts WHERE company_id=$1 AND external_uid=$2`, [owner.companyId, uid])).rows[0]
}
async function storedLedger(uid: string) {
  return (await client.query(`SELECT a->>'ledger_account' AS ledger FROM bank_connections b, jsonb_array_elements(b.accounts_data) a
    WHERE b.id=$1 AND a->>'uid'=$2`, [connectionId, uid])).rows[0].ledger
}
async function state() {
  return (await client.query(`SELECT jsonb_build_object(
    'connections',(SELECT jsonb_agg(to_jsonb(b) ORDER BY id) FROM bank_connections b WHERE company_id=$1),
    'cash',(SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM cash_accounts c WHERE company_id=$1)) AS state`,
  [owner.companyId])).rows[0].state
}
/** The rest of the transaction runs as this user's session (auth.uid(), RLS). */
async function as(userId: string) {
  await client.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",
    [userId, JSON.stringify({ role: 'authenticated', sub: userId })])
  await client.query('SET LOCAL ROLE authenticated')
}
/** The save, refused and rolled back whole: nothing it touched has changed. */
async function refused(selections: unknown) {
  const before = await state()
  await client.query('SAVEPOINT refused')
  const error = await save(selections).then(() => null, (e: unknown) => e)
  await client.query('ROLLBACK TO SAVEPOINT refused')
  expect(await state()).toEqual(before)
  return error
}

describe('cash_accounts_card_shape', () => {
  it('lets a card come from the bank connection, and keeps every other rule', async () => {
    await client.query(`INSERT INTO cash_accounts(company_id,ledger_account,currency,kind,iban,bank_connection_id,external_uid,source)
      VALUES($1,'2899','SEK','card',$2,$3,$4,'open_payments')`, [owner.companyId, IBAN_CARD, connectionId, accounts[1].uid])
    expect(await row(accounts[1].uid)).toMatchObject({ kind: 'card', ledger_account: '2899', iban: IBAN_CARD, bank_connection_id: connectionId })

    for (const [ledger, kind, primary] of [
      ['2893', 'card', false],
      ['1935', 'card', false],
      ['2890', 'card', true],
      ['2890', 'bank', false],
    ] as const) {
      await client.query('SAVEPOINT shape')
      await expect(client.query(`INSERT INTO cash_accounts(company_id,ledger_account,currency,kind,is_primary) VALUES($1,$2,'SEK',$3,$4)`,
        [owner.companyId, ledger, kind, primary])).rejects.toMatchObject({ constraint: 'cash_accounts_card_shape' })
      await client.query('ROLLBACK TO SAVEPOINT shape')
    }
  })
})

describe('save_bank_account_selection onto a card ledger', () => {
  beforeEach(async () => {
    await save(at('1930', '1935'), bankChart('1930', '1935'))
    await client.query('UPDATE cash_accounts SET is_primary = (ledger_account = $2) WHERE company_id=$1', [owner.companyId, '1930'])
  })

  it('makes the synced account a card on 2899 in place, its open rows along', async () => {
    await liability('2899')
    const before = await row(accounts[1].uid)
    const open = randomUUID()
    await client.query(`INSERT INTO transactions(id,company_id,user_id,date,amount,currency,description,cash_account_id,category)
      VALUES($1,$2,$3,'2026-06-01',-349,'SEK','Kortköp',$4,'uncategorized')`, [open, owner.companyId, owner.userId, before.id])

    expect((await save(at('1930', '2899'))).status).toBe('active')

    expect(await row(accounts[1].uid)).toMatchObject({
      id: before.id, ledger_account: '2899', kind: 'card', iban: IBAN_CARD, bank_connection_id: connectionId,
      card_issuer: null, card_last4: null, is_primary: false,
    })
    expect(await storedLedger(accounts[1].uid)).toBe('2899')
    expect((await client.query('SELECT cash_account_id FROM transactions WHERE id=$1', [open])).rows[0].cash_account_id).toBe(before.id)
    expect((await client.query('SELECT public.bank_anchor_settlement_account($1,$2,$3) AS ledger',
      [owner.companyId, before.id, 'SEK'])).rows[0].ledger).toBe('2899')
    expect(await row(accounts[0].uid)).toMatchObject({ ledger_account: '1930', kind: 'bank', is_primary: true })

    // The next save names the same ledger: the card stays a card.
    await save(at('1930', '2899'))
    expect(await row(accounts[1].uid)).toMatchObject({ id: before.id, ledger_account: '2899', kind: 'card' })
  })

  it('makes a card a bank account again when it moves back onto 19xx, its card fields cleared', async () => {
    await liability('2899')
    await save(at('1930', '2899'))
    const card = await row(accounts[1].uid)
    await client.query("UPDATE cash_accounts SET card_issuer='danske', card_last4=ARRAY['3667'] WHERE id=$1", [card.id])

    await save(at('1930', '1935'))

    expect(await row(accounts[1].uid)).toMatchObject({ id: card.id, ledger_account: '1935', kind: 'bank', card_issuer: null, card_last4: null })
  })

  // Migration 20261229160500: a bank account may carry card numbers too.
  it('keeps a bank account\'s card numbers when it moves to another 19xx account or becomes a card', async () => {
    const moving = await row(accounts[1].uid)
    await client.query("UPDATE cash_accounts SET card_last4=ARRAY['3667'] WHERE id=$1", [moving.id])

    await save(at('1930', '1936'), bankChart('1936'))
    expect(await row(accounts[1].uid)).toMatchObject({ id: moving.id, ledger_account: '1936', kind: 'bank', card_last4: ['3667'] })

    await liability('2899')
    await save(at('1930', '2899'))
    expect(await row(accounts[1].uid)).toMatchObject({ id: moving.id, ledger_account: '2899', kind: 'card', card_last4: ['3667'] })
  })

  // The account's own row merges into the one that books there.
  describe('onto a 19xx account another row of the company books on', () => {
    let keeper: string
    beforeEach(async () => {
      keeper = (await client.query(`INSERT INTO cash_accounts(company_id,ledger_account,currency,name,card_last4)
        VALUES($1,'1940','SEK','Kortkonto',ARRAY['4821','3667']) RETURNING id`, [owner.companyId])).rows[0].id
    })
    const numbers = async (id: string, value: string[] | null) => client.query('UPDATE cash_accounts SET card_last4=$2 WHERE id=$1', [id, value])
    const stored = async (id: string) => (await client.query('SELECT card_last4, bank_connection_id FROM cash_accounts WHERE id=$1', [id])).rows

    it('adds the account\'s card numbers to those of the row it merges into', async () => {
      const own = await row(accounts[1].uid)
      await numbers(own.id, ['3667', '1204'])

      await save(at('1930', '1940'), bankChart('1940'))

      expect(await row(accounts[1].uid)).toMatchObject({ id: keeper, ledger_account: '1940', card_last4: ['4821', '3667', '1204'] })
      expect(await stored(own.id)).toEqual([])
    })

    it('leaves the kept row\'s numbers alone when the account has none', async () => {
      await save(at('1930', '1940'), bankChart('1940'))
      expect(await stored(keeper)).toEqual([{ card_last4: ['4821', '3667'], bank_connection_id: connectionId }])
    })
  })

  it('refuses a card ledger the chart lacks, the primary, and a ledger outside the card range, whole', async () => {
    expect(await refused(at('1930', '2899'))).toMatchObject({ message: 'BANK_SELECTION_CHART_ACCOUNT_MISSING' })
    await liability('2899')
    await liability('2893')
    expect(await refused(at('2899', '1935'))).toMatchObject({ constraint: 'cash_accounts_card_shape' })
    expect(await refused(at('1930', '2893'))).toMatchObject({ message: 'BANK_SELECTION_INVALID' })
  })

  it('trades two cards\' places through a free card ledger, their card fields intact', async () => {
    await liability('2899')
    await liability('2890')
    await client.query('UPDATE cash_accounts SET is_primary=false WHERE company_id=$1', [owner.companyId])
    await save(at('2890', '2899'))
    const first = await row(accounts[0].uid)
    const second = await row(accounts[1].uid)
    expect([first.kind, second.kind]).toEqual(['card', 'card'])
    await client.query("UPDATE cash_accounts SET card_issuer='amex' WHERE id=$1", [first.id])

    await save(at('2899', '2890'))

    expect(await row(accounts[0].uid)).toMatchObject({ id: first.id, ledger_account: '2899', kind: 'card', card_issuer: 'amex' })
    expect(await row(accounts[1].uid)).toMatchObject({ id: second.id, ledger_account: '2890', kind: 'card' })
    expect((await client.query('SELECT count(*)::int AS n FROM cash_accounts WHERE company_id=$1', [owner.companyId])).rows[0].n).toBe(2)
  })

  it('trades a bank account\'s and a card\'s places, the kind following the ledger', async () => {
    await liability('2899')
    await client.query('UPDATE cash_accounts SET is_primary=false WHERE company_id=$1', [owner.companyId])
    await save(at('1930', '2899'))
    const bank = await row(accounts[0].uid)
    const card = await row(accounts[1].uid)

    await save(at('2899', '1930'))

    expect(await row(accounts[0].uid)).toMatchObject({ id: bank.id, ledger_account: '2899', kind: 'card' })
    expect(await row(accounts[1].uid)).toMatchObject({ id: card.id, ledger_account: '1930', kind: 'bank' })
  })
})

describe('finalize_bank_callback renews a card', () => {
  let oauthState: string
  beforeEach(async () => {
    oauthState = randomUUID()
    await liability('2899')
    await client.query(`INSERT INTO chart_of_accounts(company_id,user_id,account_number,account_name,account_class,account_group,account_type,normal_balance)
      VALUES($1,$2,'1930','Företagskonto',1,'19','asset','debit')`, [owner.companyId, owner.userId])
    await client.query(`UPDATE bank_connections SET status='expired', session_id=$2, oauth_state=$3, bank_name='Card bank', provider='seb-se'
      WHERE id=$1`, [connectionId, randomUUID(), oauthState])
    await client.query(`INSERT INTO cash_accounts(company_id,ledger_account,currency,iban,bank_connection_id,external_uid,is_primary)
      VALUES($1,'1930','SEK',$2,$3,$4,true)`, [owner.companyId, IBAN_BANK, connectionId, accounts[0].uid])
    await client.query(`INSERT INTO cash_accounts(company_id,ledger_account,currency,kind,iban,bank_connection_id,external_uid)
      VALUES($1,'2899','SEK','card',$2,$3,$4)`, [owner.companyId, IBAN_CARD, connectionId, accounts[1].uid])
  })
  async function finalize(cardRow: string | null) {
    const read = (await client.query('SELECT read_bank_callback_configuration($1,$2,$3,$4) AS r',
      [owner.companyId, owner.userId, connectionId, oauthState])).rows[0].r
    return (await client.query('SELECT finalize_bank_callback($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result', [
      owner.companyId, owner.userId, connectionId, oauthState, read.token, randomUUID(), '2027-06-01T00:00:00Z',
      JSON.stringify(accounts), JSON.stringify([
        { uid: accounts[0].uid, ledger_account: '1930', reuse_cash_account_id: (await row(accounts[0].uid)).id },
        { uid: accounts[1].uid, ledger_account: '2899', reuse_cash_account_id: cardRow },
      ]), '[]', '{}',
    ])).rows[0].result
  }

  it('keeps the card on its ledger when the mirror names its row, and refuses one that does not', async () => {
    const card = await row(accounts[1].uid)

    await client.query('SAVEPOINT unnamed')
    await expect(finalize(null)).rejects.toMatchObject({ code: '22023', message: 'BANK_CALLBACK_INPUT_INVALID' })
    await client.query('ROLLBACK TO SAVEPOINT unnamed')

    const receipt = await finalize(card.id)

    expect(receipt.accounts).toEqual(expect.arrayContaining([expect.objectContaining({ uid: accounts[1].uid, ledger_account: '2899' })]))
    expect(await row(accounts[1].uid)).toMatchObject({ id: card.id, ledger_account: '2899', kind: 'card', bank_connection_id: connectionId })
  })
})

describe('cash_accounts_card_admin_only', () => {
  let memberId: string
  beforeEach(async () => {
    await save(at('1930', '1935'), bankChart('1930', '1935'))
    await client.query('UPDATE cash_accounts SET is_primary = (ledger_account = $2) WHERE company_id=$1', [owner.companyId, '1930'])
    await liability('2899')
    memberId = await insertAuthUser()
    await insertCompanyMember({ companyId: owner.companyId, userId: memberId, role: 'member' })
  })
  async function saveAs(userId: string, selections: unknown, chart: unknown = []) {
    const token = (await client.query('SELECT read_bank_configuration($1,$2) AS s', [owner.companyId, connectionId])).rows[0].s.token
    await as(userId)
    return (await client.query('SELECT save_bank_account_selection($1,$2,$3,$4,$5,$6) AS result',
      [owner.companyId, userId, connectionId, token, JSON.stringify(selections), JSON.stringify(chart)])).rows[0].result
  }
  /** Run as the member, expect the admin-only refusal, and leave nothing changed. */
  async function memberRefused(run: () => Promise<unknown>) {
    const before = await state()
    await client.query('SAVEPOINT member')
    await expect(run()).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('CASH_ACCOUNT_CARD_ADMIN_ONLY') })
    await client.query('ROLLBACK TO SAVEPOINT member')
    expect(await state()).toEqual(before)
  }

  it('refuses a member who saves a synced account onto a card ledger, and lets the owner', async () => {
    await memberRefused(() => saveAs(memberId, at('1930', '2899')))
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '1935', kind: 'bank' })

    expect((await saveAs(owner.userId, at('1930', '2899'))).status).toBe('active')
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '2899', kind: 'card' })
  })

  it('refuses a member who turns the card back into a bank account, and lets a member re-save it in place', async () => {
    await save(at('1930', '2899'))

    await memberRefused(() => saveAs(memberId, at('1930', '1935')))

    await saveAs(memberId, at('1930', '2899'))
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '2899', kind: 'card', bank_connection_id: connectionId })
  })

  it('refuses a member who writes a bank-connected card into cash_accounts directly', async () => {
    const synced = await row(accounts[1].uid)
    await memberRefused(async () => {
      await as(memberId)
      await client.query("UPDATE cash_accounts SET kind='card', ledger_account='2899' WHERE id=$1", [synced.id])
    })
    await memberRefused(async () => {
      await as(memberId)
      await client.query(`INSERT INTO cash_accounts(company_id,ledger_account,currency,kind,bank_connection_id,external_uid,source)
        VALUES($1,'2899','SEK','card',$2,'card-feed-extra','open_payments')`, [owner.companyId, connectionId])
    })
  })

  // Migration 20261229160500: a number decides which account a receipt names.
  it('refuses a member who sets, changes, clears or adds card numbers directly, and lets the owner', async () => {
    const synced = await row(accounts[1].uid)
    const set = (numbers: string[] | null) => client.query('UPDATE cash_accounts SET card_last4=$2 WHERE id=$1', [synced.id, numbers])
    const refuseMember = (run: () => Promise<unknown>) => memberRefused(async () => {
      await as(memberId)
      await run()
    })
    await refuseMember(() => set(['3667']))
    await refuseMember(() => client.query(`INSERT INTO cash_accounts(company_id,ledger_account,currency,card_last4,source)
      VALUES($1,'1939','SEK',ARRAY['3667'],'manual')`, [owner.companyId]))

    await as(owner.userId)
    await set(['3667'])
    await client.query('RESET ROLE')
    expect(await row(accounts[1].uid)).toMatchObject({ card_last4: ['3667'] })

    await refuseMember(() => set(['1234']))
    await refuseMember(() => set(null))
    // A save that leaves the numbers where they are is every bookkeeper's.
    await saveAs(memberId, at('1930', '1935'))
    expect(await row(accounts[1].uid)).toMatchObject({ card_last4: ['3667'] })
  })

  it('refuses a member whose save would move card numbers to another row, and lets the owner', async () => {
    await client.query("UPDATE cash_accounts SET card_last4=ARRAY['3667'] WHERE id=$1", [(await row(accounts[1].uid)).id])
    await client.query("INSERT INTO cash_accounts(company_id,ledger_account,currency) VALUES($1,'1940','SEK')", [owner.companyId])
    await memberRefused(() => saveAs(memberId, at('1930', '1940'), bankChart('1940')))
    await saveAs(owner.userId, at('1930', '1940'), bankChart('1940'))
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '1940', card_last4: ['3667'] })
  })

  it('refuses a member who binds a card read from statement files to the bank connection directly', async () => {
    const card = await keptByHand('2899', 'card')
    await memberRefused(async () => {
      await as(memberId)
      await client.query("UPDATE cash_accounts SET bank_connection_id=$2, external_uid='card-feed-extra', source='open_payments' WHERE id=$1",
        [card, connectionId])
    })
  })

  it('refuses a member who points a synced card at another account, changes its IBAN, deletes it or adds a card with an IBAN, directly', async () => {
    await save(at('1930', '2899'))
    const card = await row(accounts[1].uid)
    for (const write of [
      ["UPDATE cash_accounts SET external_uid='card-feed-bank' WHERE id=$1", [card.id]],
      ['UPDATE cash_accounts SET iban=$2 WHERE id=$1', [card.id, IBAN_BANK]],
      ['DELETE FROM cash_accounts WHERE id=$1', [card.id]],
      [`INSERT INTO cash_accounts(company_id,ledger_account,currency,kind,iban,source) VALUES($1,'2890','SEK','card',$2,'manual')`, [owner.companyId, IBAN_BANK]],
    ] as const) {
      await memberRefused(async () => {
        await as(memberId)
        await client.query(write[0], [...write[1]])
      })
    }
  })

  it('refuses a member who changes the currency or, once released, the liability account of a synced card, directly', async () => {
    await save(at('1930', '2899'))
    await liability('2890')
    const card = await row(accounts[1].uid)
    await as(memberId)

    await memberRefused(() => client.query("UPDATE cash_accounts SET currency='EUR' WHERE id=$1", [card.id]))
    await client.query('UPDATE cash_accounts SET bank_connection_id=NULL, external_uid=NULL WHERE id=$1', [card.id])
    await memberRefused(() => client.query("UPDATE cash_accounts SET ledger_account='2890' WHERE id=$1", [card.id]))
    await memberRefused(() => client.query("UPDATE cash_accounts SET currency='EUR' WHERE id=$1", [card.id]))
  })

  it('refuses a member who rewrites the IBAN or currency of an account the connection lists', async () => {
    await as(memberId)
    for (const change of [{ iban: IBAN_BANK }, { iban: null }, { currency: 'EUR' }]) {
      const before = await state()
      await client.query('SAVEPOINT entry')
      await expect(client.query(`UPDATE bank_connections SET accounts_data = (
          SELECT jsonb_agg(CASE WHEN a->>'uid' = $2 THEN a || $3::jsonb ELSE a END ORDER BY n)
            FROM jsonb_array_elements(accounts_data) WITH ORDINALITY x(a, n))
        WHERE id = $1`, [connectionId, accounts[1].uid, JSON.stringify(change)]))
        .rejects.toMatchObject({ code: '42501', message: expect.stringContaining('accounts_data') })
      await client.query('ROLLBACK TO SAVEPOINT entry')
      expect(await state()).toEqual(before)
    }
  })

  it('refuses a member who releases a synced card and then saves the account as a bank account', async () => {
    await save(at('1930', '2899'))
    const card = await row(accounts[1].uid)
    await as(memberId)
    // Releasing a row is every member's (a disconnect does it).
    await client.query('UPDATE cash_accounts SET bank_connection_id=NULL, external_uid=NULL WHERE id=$1', [card.id])

    await memberRefused(() => saveAs(memberId, at('1930', '1935')))
  })

  it('refuses a member who moves a synced card onto another liability account, and lets the owner', async () => {
    await save(at('1930', '2899'))
    await liability('2890')

    await memberRefused(() => saveAs(memberId, at('1930', '2890')))

    expect((await saveAs(owner.userId, at('1930', '2890'))).status).toBe('active')
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '2890', kind: 'card' })
  })

  /** A card read from statement files, or a bank account kept by hand: a row no connection holds. */
  async function keptByHand(ledger: string, kind: 'bank' | 'card') {
    if (kind === 'bank') {
      await client.query(`INSERT INTO chart_of_accounts(company_id,user_id,account_number,account_name,account_class,account_group,account_type,normal_balance)
        VALUES($1,$2,$3,'Bank',1,'19','asset','debit')`, [owner.companyId, owner.userId, ledger])
    }
    return (await client.query(`INSERT INTO cash_accounts(company_id,ledger_account,currency,kind,name,source)
      VALUES($1,$2,'SEK',$3,'Kept by hand','manual') RETURNING id`, [owner.companyId, ledger, kind])).rows[0].id as string
  }

  it('refuses a member who puts a synced bank account onto the row of a card read from statement files, and lets the owner', async () => {
    const card = await keptByHand('2899', 'card')

    await memberRefused(() => saveAs(memberId, at('1930', '2899')))
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '1935', kind: 'bank' })

    expect((await saveAs(owner.userId, at('1930', '2899'))).status).toBe('active')
    expect(await row(accounts[1].uid)).toMatchObject({ id: card, ledger_account: '2899', kind: 'card', bank_connection_id: connectionId })
  })

  it.each([
    ['a bank account kept by hand', '1940', 'bank'],
    ['another card\'s row', '2890', 'card'],
  ] as const)('refuses a member who puts a synced card onto %s', async (_what, ledger, kind) => {
    await save(at('1930', '2899'))
    if (kind === 'card') await liability(ledger)
    await keptByHand(ledger, kind)

    await memberRefused(() => saveAs(memberId, at('1930', ledger)))
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '2899', kind: 'card' })
  })

  describe('on a connection that reads the account anew (a renewal, a reconnect)', () => {
    const renewed = { uid: 'card-feed-renewed', currency: 'SEK', iban: IBAN_CARD, enabled: true }
    let renewal: string
    beforeEach(async () => {
      renewal = randomUUID()
      await client.query(`INSERT INTO bank_connections(id,company_id,user_id,session_id,status,accounts_data)
        VALUES($1,$2,$3,'card-feed-renewal','pending_selection',$4)`,
      [renewal, owner.companyId, memberId, JSON.stringify([renewed])])
    })
    async function renewAs(userId: string, reuse: string | null) {
      const token = (await client.query('SELECT read_bank_configuration($1,$2) AS s', [owner.companyId, renewal])).rows[0].s.token
      await as(userId)
      return (await client.query('SELECT save_bank_account_selection($1,$2,$3,$4,$5,$6) AS result', [owner.companyId, userId, renewal, token,
        JSON.stringify([{ uid: renewed.uid, enabled: true, ledger_account: '2899', reuse_cash_account_id: reuse }]), '[]'])).rows[0].result
    }

    it('lets a member carry a synced card over by its IBAN', async () => {
      await save(at('1930', '2899'))
      const card = await row(accounts[1].uid)

      expect((await renewAs(memberId, card.id)).status).toBe('active')

      expect(await row(renewed.uid)).toMatchObject({ id: card.id, ledger_account: '2899', kind: 'card', bank_connection_id: renewal })
    })

    it('lets a member bind a card a disconnect released, by its IBAN', async () => {
      await save(at('1930', '2899'))
      const card = await row(accounts[1].uid)
      await client.query('UPDATE cash_accounts SET bank_connection_id=NULL, external_uid=NULL WHERE id=$1', [card.id])

      expect((await renewAs(memberId, card.id)).status).toBe('active')

      expect(await row(renewed.uid)).toMatchObject({ id: card.id, ledger_account: '2899', kind: 'card', bank_connection_id: renewal })
    })

    it('refuses a member who binds the account to a card read from statement files', async () => {
      const card = await keptByHand('2899', 'card')

      await memberRefused(() => renewAs(memberId, card))
      await memberRefused(() => renewAs(memberId, null))
    })
  })
})

describe('the first save of a connection, before any account has a row', () => {
  async function firstSaveAs(userId: string, selections: unknown, newBankLedgers: string[]) {
    const token = (await client.query('SELECT read_bank_configuration($1,$2) AS s', [owner.companyId, connectionId])).rows[0].s.token
    await as(userId)
    return (await client.query('SELECT save_bank_account_selection($1,$2,$3,$4,$5,$6) AS result',
      [owner.companyId, userId, connectionId, token, JSON.stringify(selections), JSON.stringify(bankChart(...newBankLedgers))])).rows[0].result
  }

  it('makes the account the owner puts on 2890 a card, and the one on 1930 a bank account', async () => {
    await liability('2890')

    expect((await firstSaveAs(owner.userId, at('1930', '2890'), ['1930'])).status).toBe('active')

    expect(await row(accounts[0].uid)).toMatchObject({ ledger_account: '1930', kind: 'bank', iban: IBAN_BANK })
    const card = await row(accounts[1].uid)
    expect(card).toMatchObject({
      ledger_account: '2890', kind: 'card', iban: IBAN_CARD, bank_connection_id: connectionId,
      card_issuer: null, card_last4: null, is_primary: false,
    })
    expect(await storedLedger(accounts[1].uid)).toBe('2890')
    expect((await client.query('SELECT public.bank_anchor_settlement_account($1,$2,$3) AS ledger',
      [owner.companyId, card.id, 'SEK'])).rows[0].ledger).toBe('2890')
  })

  it('makes cards of two accounts, on any card ledger, for the service role too', async () => {
    await liability('2485')
    await liability('2899')

    await save(at('2485', '2899'))

    expect(await row(accounts[0].uid)).toMatchObject({ ledger_account: '2485', kind: 'card' })
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '2899', kind: 'card' })
  })

  it('refuses a member who puts an account on a card ledger, whole, and lets a member connect bank accounts', async () => {
    await liability('2890')
    const memberId = await insertAuthUser()
    await insertCompanyMember({ companyId: owner.companyId, userId: memberId, role: 'member' })
    const before = await state()
    await client.query('SAVEPOINT member')
    await expect(firstSaveAs(memberId, at('1930', '2890'), ['1930']))
      .rejects.toMatchObject({ code: '42501', message: expect.stringContaining('CASH_ACCOUNT_CARD_ADMIN_ONLY') })
    await client.query('ROLLBACK TO SAVEPOINT member')
    expect(await state()).toEqual(before)

    expect((await firstSaveAs(memberId, at('1930', '1935'), ['1930', '1935'])).status).toBe('active')
    expect(await row(accounts[1].uid)).toMatchObject({ ledger_account: '1935', kind: 'bank' })
  })
})
