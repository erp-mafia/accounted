import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool } from '@/tests/pg/setup'
import { stagingSIEClient } from '@/tests/pg/sie-client'
import { prepareSIEJob } from '../sie-job-preparation'
import { runSIEWorker } from '../sie-job-worker'
import { createHash } from 'node:crypto'
import type { SIEJob } from '../sie-job-contract'
import type { SIEVoucher } from '../types'

// The learning after completion (sie-import-learning.ts) is observed here,
// not run: the staging client has no insert. Its wiring is what this checks.
const learn = vi.hoisted(() => vi.fn(async (_supabase: unknown, _job: SIEJob, _vouchers: SIEVoucher[]) =>
  ({ templates: 0, parties: null })))
vi.mock('../sie-import-learning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-import-learning')>()),
  learnFromCompletedSIEImport: learn,
}))

// Fixtures and optional migration dry run always roll back on staging.
let client: PoolClient
let company: string
let actor: string
let period: string
let worker: string
let job: string
let attempt: number
let accounts: string[]
const manifest = { input: { filename: 'synthetic.se', options: {}, mappings: [], fiscalYear:{start:'2026-01-01',end:'2026-12-31'} }, file_storage_path:'synthetic.se' }

beforeAll(async () => {
  client = await getPool().connect()
  await client.query('BEGIN')
  if (process.env.SIE_MIGRATION_DRY_RUN === '1') {
    await client.query("SET LOCAL lock_timeout = '3s'")
    for (const name of ['20260911140515_sie_import_job_backbone.sql', '20260911140523_sie_import_chunk_writer.sql',
      '20260911140525_sie_import_job_metadata_and_recovery.sql', '20260911140528_sie_import_atomic_batch_storno.sql',
      '20260911140531_sie_import_period_holds.sql', '20260911140532_sie_import_replacement_handoff.sql']) {
      await client.query(readFileSync(`supabase/migrations/${name}`, 'utf8'))
    }
  }
})
afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release() }
})
beforeEach(async () => {
  learn.mockClear()
  await client.query('SAVEPOINT scenario')
  ;[company, actor, period, worker] = Array.from({ length: 4 }, () => randomUUID())
  await client.query(`INSERT INTO auth.users(id,email,instance_id) VALUES($1,$2,'00000000-0000-0000-0000-000000000000')`, [actor, `sie-${actor}@test.invalid`])
  await client.query(`INSERT INTO companies(id,name,entity_type,created_by) VALUES($1,'Synthetic SIE AB','aktiebolag',$2)`, [company, actor])
  await client.query(`INSERT INTO company_members(company_id,user_id,role) VALUES($1,$2,'owner')`, [company, actor])
  await client.query(`INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end) VALUES($1,$2,$3,'2026','2026-01-01','2026-12-31')`, [period, company, actor])
  accounts = [randomUUID(), randomUUID()]
  for (const [i, number] of ['1930','3001'].entries()) {
    await client.query(`INSERT INTO chart_of_accounts(id,company_id,user_id,account_number,account_name,account_type,account_class,normal_balance) VALUES($1,$2,$3,$4,'Synthetic account',$5,$6,$7)`, [accounts[i], company, actor, number, i ? 'revenue' : 'asset', i ? 3 : 1, i ? 'credit' : 'debit'])
  }
  await client.query(`SELECT set_config('request.jwt.claims','{"role":"service_role"}',true)`)
  await client.query(`SELECT set_config('request.jwt.claim.role','service_role',true)`)
  await client.query('SET LOCAL ROLE service_role')
  const started = await client.query(`SELECT (start_sie_import_job($1,$2,$3,'synthetic.se',$4,$5)).id`, [company, actor, period, 'a'.repeat(64), JSON.stringify(manifest)])
  job = started.rows[0].id
  const claimed = await client.query(`SELECT j.* FROM claim_sie_import_job($1,$2) j`, [worker, job])
  attempt = claimed.rows[0].job_attempt
})
afterEach(async () => { await client.query('ROLLBACK TO SAVEPOINT scenario') })

function voucher(ordinal: number, amount = 100) {
  return { sourceId: `A${ordinal + 1}`, sourceOrdinal: ordinal, sieImportId: job,
    series: 'A', date: '2026-02-01', description: 'Synthetic voucher', sourceSeries: 'A',
    sourceNumber: ordinal + 1, sourceType: 'import', lines: [
      { account_number: '1930', account_id: accounts[0], debit_amount: amount, credit_amount: 0, dimensions: {} },
      { account_number: '3001', account_id: accounts[1], debit_amount: 0, credit_amount: amount, dimensions: {} },
    ] }
}
async function prepare(payloads = [[voucher(0)], [voucher(1)]], approvedManifest = manifest) {
  for (const [index, payload] of payloads.entries()) {
    await client.query('SELECT save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)', [company,job,worker,attempt,'vouchers',index,JSON.stringify(payload)])
  }
  await client.query('SELECT seal_sie_import_preparation($1,$2,$3,$4,$5,$6)', [company,job,worker,attempt,JSON.stringify(approvedManifest),payloads.length])
}
async function chunk(index: number) {
  return (await client.query('SELECT import_sie_chunk($1,$2,$3,$4,$5,$6) result', [company,job,worker,attempt,'vouchers',index])).rows[0].result
}
async function rejects(query: () => Promise<unknown>, message: RegExp) {
  await client.query('SAVEPOINT expected_error')
  await expect(query()).rejects.toThrow(message)
  await client.query('ROLLBACK TO SAVEPOINT expected_error')
}

describe('SIE database execution protocol', () => {
  it('compares a re-sync across execution IDs without touching the original journal', async () => {
    await finishOne()
    const original=(await client.query('SELECT id,source_content_hash FROM journal_entries WHERE import_batch_id=$1',[job])).rows[0]
    const before=(await client.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1',[company])).rows[0].n
    const incoming=[{...voucher(0),sieImportId:randomUUID(),sourceOrdinal:91}, {...voucher(1),sourceOrdinal:92}]
    const compared=(await client.query('SELECT * FROM classify_sie_resync_entries($1,$2,$3)',[company,period,JSON.stringify(incoming)])).rows
    expect(compared).toEqual([
      {source_ordinal:91,outcome:'unchanged',entry_id:original.id},
      {source_ordinal:92,outcome:'new',entry_id:null},
    ])
    const changed=(await client.query('SELECT * FROM classify_sie_resync_entries($1,$2,$3)',[company,period,JSON.stringify([voucher(0,200)])])).rows
    expect(changed[0]).toMatchObject({outcome:'changed',entry_id:original.id})
    expect((await client.query('SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1',[company])).rows[0].n).toBe(before)
    expect((await client.query('SELECT source_content_hash FROM journal_entries WHERE id=$1',[original.id])).rows[0].source_content_hash).toBe(original.source_content_hash)
  })
  it('adds only a new voucher to an existing period and preserves the predecessor', async () => {
    await finishOne()
    const predecessor=job
    const original=(await client.query('SELECT id FROM journal_entries WHERE import_batch_id=$1',[job])).rows[0].id
    const next={...manifest,input:{...manifest.input,options:{onExistingPeriod:'incremental',importOpeningBalances:false,importTransactions:true}}}
    job=(await client.query("SELECT (start_sie_import_job($1,$2,$3,'delta.se',$4,$5)).id",[company,actor,period,'b'.repeat(64),JSON.stringify(next)])).rows[0].id
    attempt=(await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,job])).rows[0].job_attempt
    await prepare([[voucher(1)]],next)
    await chunk(0)
    await client.query('SELECT complete_sie_import_job($1,$2,$3,$4,$5,$6)',[company,job,worker,attempt,JSON.stringify({success:true,journalEntriesCreated:1,warnings:[]}),'{}'])
    expect((await client.query('SELECT job_state FROM sie_imports WHERE id=$1',[predecessor])).rows[0].job_state).toBe('completed')
    expect((await client.query('SELECT status FROM journal_entries WHERE id=$1',[original])).rows[0].status).toBe('posted')
    expect((await client.query("SELECT count(*)::int n FROM journal_entries WHERE company_id=$1 AND source_type='import' AND status='posted'",[company])).rows[0].n).toBe(2)
  })
  it('refuses incremental opening balances and still fences conflicting source references', async () => {
    await finishOne()
    const invalid={...manifest,input:{...manifest.input,options:{onExistingPeriod:'incremental',importOpeningBalances:true,importTransactions:true}}}
    await rejects(()=>client.query("SELECT start_sie_import_job($1,$2,$3,'bad.se',$4,$5)",[company,actor,period,'c'.repeat(64),JSON.stringify(invalid)]),/Invalid incremental/)
    const allowed={...manifest,input:{...manifest.input,options:{onExistingPeriod:'incremental',importOpeningBalances:false,importTransactions:true}}}
    job=(await client.query("SELECT (start_sie_import_job($1,$2,$3,'delta.se',$4,$5)).id",[company,actor,period,'b'.repeat(64),JSON.stringify(allowed)])).rows[0].id
    attempt=(await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,job])).rows[0].job_attempt
    await prepare([[voucher(0)]],allowed)
    await rejects(()=>chunk(0),/conflicting voucher/)
  })
  it('does not recreate a locally reversed source voucher as new', async () => {
    await finishOne()
    await undoOne()
    const result=(await client.query('SELECT * FROM classify_sie_resync_entries($1,$2,$3)',[company,period,JSON.stringify([voucher(0)])])).rows
    expect(result[0].outcome).toBe('changed')
    expect(result[0].entry_id).toBeTruthy()
  })

  async function nextOpening(start = '2027-01-01') {
    const next = randomUUID(), entry = randomUUID(), equity = randomUUID()
    await client.query('RESET ROLE')
    await client.query("INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end) VALUES($1,$2,$3,'Next year',$4,$4::date+interval '1 year'-interval '1 day')",[next,company,actor,start])
    await client.query("INSERT INTO chart_of_accounts(id,company_id,user_id,account_number,account_name,account_type,account_class,normal_balance) VALUES($1,$2,$3,'2091','Equity','equity',2,'credit')",[equity,company,actor])
    await client.query("INSERT INTO journal_entries(id,company_id,user_id,fiscal_period_id,voucher_number,voucher_series,entry_date,description,source_type,status) VALUES($1,$2,$3,$4,0,'IB',$5,'Existing next-year IB','opening_balance','draft')",[entry,company,actor,next,start])
    await client.query("INSERT INTO journal_entry_lines(journal_entry_id,account_id,account_number,debit_amount,credit_amount) VALUES($1,$2,'1930',100,0),($1,$3,'2091',0,100)",[entry,accounts[0],equity])
    await client.query('SELECT commit_journal_entry($1,$2)',[company,entry])
    await client.query('UPDATE fiscal_periods SET opening_balance_entry_id=$1,opening_balances_set=true WHERE id=$2',[entry,next])
    await client.query('SET LOCAL ROLE service_role')
    return {next,entry}
  }
  async function finishOne() {
    await prepare([[voucher(0)]])
    await chunk(0)
    await client.query('SELECT complete_sie_import_job($1,$2,$3,$4,$5,$6)',
      [company,job,worker,attempt,JSON.stringify({success:true,journalEntriesCreated:1,warnings:[]}),'{}'])
  }
  async function undoOne() {
    await client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor])
    attempt=(await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,job])).rows[0].job_attempt
    for (let i=0;i<2;i++) {
      const step=await client.query('SELECT undo_sie_import_chunk($1,$2,$3,$4) result',[company,job,worker,attempt])
      if(step.rows[0].result.done) break
    }
  }
  it('rejects forged holds on direct period inserts while allowing ordinary creation and trusted admission', async () => {
    await finishOne()
    let nextPeriod = ''
    for (const [index, role] of ['authenticated', 'service_role'].entries()) {
      await client.query('RESET ROLE')
      await client.query("SELECT set_config('request.jwt.claims',$1,true),set_config('request.jwt.claim.sub',$2,true),set_config('request.jwt.claim.role',$3,true)",
        [JSON.stringify({sub:actor,role}),actor,role])
      await client.query(role === 'authenticated' ? 'SET LOCAL ROLE authenticated' : 'SET LOCAL ROLE service_role')
      nextPeriod = randomUUID()
      const year = 2027 + index
      const args = [nextPeriod,company,actor,String(year),`${year}-01-01`,`${year}-12-31`,job]
      await client.query('SAVEPOINT forged_hold')
      await expect(client.query('INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end,import_hold) VALUES($1,$2,$3,$4,$5,$6,$7)',args))
        .rejects.toMatchObject({code:'42501',message:'SIE import hold requires an authorized RPC'})
      await client.query('ROLLBACK TO SAVEPOINT forged_hold')
      await client.query('INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end) VALUES($1,$2,$3,$4,$5,$6)',args.slice(0,6))
      await rejects(()=>client.query('UPDATE fiscal_periods SET import_hold=$1 WHERE id=$2',[job,nextPeriod]),/authorized RPC/)
    }
    const nextManifest={...manifest,input:{...manifest.input,fiscalYear:{start:'2028-01-01',end:'2028-12-31'}}}
    const admitted=(await client.query('SELECT j.* FROM start_sie_import_job($1,$2,$3,$4,$5,$6) j',
      [company,actor,nextPeriod,'2028.se','c'.repeat(64),JSON.stringify(nextManifest)])).rows[0]
    expect((await client.query('SELECT import_hold FROM fiscal_periods WHERE id=$1',[nextPeriod])).rows[0].import_hold).toBe(admitted.id)
  })
  it('finishes with a durable manual IB review, preserves next-year entries, and renews review after undo',async()=>{
    const {next,entry}=await nextOpening()
    const original=(await client.query('SELECT to_jsonb(j) header,(SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM journal_entry_lines l WHERE journal_entry_id=j.id) lines FROM journal_entries j WHERE id=$1',[entry])).rows[0]
    await finishOne()
    const finished=(await client.query('SELECT job_state,job_result,manifest FROM sie_imports WHERE id=$1',[job])).rows[0]
    expect(finished.job_state).toBe('completed')
    const receipt=finished.job_result.nextPeriodOpeningBalanceReview
    expect(receipt).toMatchObject({nextPeriodId:next,openingBalanceEntryId:entry,importId:job,reason:'import'})
    expect(finished.manifest.nextPeriodOpeningBalanceReview).toEqual(receipt)
    expect(finished.job_result.warnings[0]).toContain('inte ändrats automatiskt')
    await rejects(()=>client.query('SELECT acknowledge_sie_opening_balance_review($1,$2,$3,$4,$5)',[randomUUID(),next,actor,receipt.reviewToken,entry]),/company write access/)
    await rejects(()=>client.query('SELECT acknowledge_sie_opening_balance_review($1,$2,$3,$4,$5)',[company,randomUUID(),actor,receipt.reviewToken,entry]),/not found/)
    await rejects(()=>client.query('UPDATE fiscal_periods SET opening_balance_review_token=NULL WHERE id=$1',[next]),/authorized RPC/)
    await rejects(()=>client.query('SELECT acknowledge_sie_opening_balance_review($1,$2,$3,$4,$5)',[company,next,actor,randomUUID(),entry]),/changed/)
    await rejects(()=>client.query('SELECT acknowledge_sie_opening_balance_review($1,$2,$3,$4,$5)',[company,next,actor,receipt.reviewToken,randomUUID()]),/changed/)
    await client.query('SELECT acknowledge_sie_opening_balance_review($1,$2,$3,$4,$5)',[company,next,actor,receipt.reviewToken,entry])
    expect((await client.query('SELECT opening_balance_review_token FROM fiscal_periods WHERE id=$1',[next])).rows[0].opening_balance_review_token).toBeNull()
    expect((await client.query("SELECT count(*)::int n FROM audit_log WHERE company_id=$1 AND description='Manual review of adjacent-year opening balance confirmed'",[company])).rows[0].n).toBe(1)
    await undoOne()
    const renewed=(await client.query('SELECT * FROM fiscal_periods WHERE id=$1',[next])).rows[0]
    expect(renewed.opening_balance_review_reason).toBe('undo')
    expect(renewed.opening_balance_review_token).not.toBe(receipt.reviewToken)
    expect(renewed.opening_balance_entry_id).toBe(entry)
    await rejects(()=>client.query('SELECT acknowledge_sie_opening_balance_review($1,$2,$3,$4,$5)',[company,next,actor,receipt.reviewToken,entry]),/changed/)
    expect((await client.query('SELECT to_jsonb(j) header,(SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM journal_entry_lines l WHERE journal_entry_id=j.id) lines FROM journal_entries j WHERE id=$1',[entry])).rows[0]).toEqual(original)
    expect((await client.query('SELECT manifest FROM sie_imports WHERE id=$1',[job])).rows[0].manifest).toEqual(finished.manifest)
  })
  it('does not flag a nonadjacent year',async()=>{
    const {next}=await nextOpening('2028-01-01')
    await finishOne()
    expect((await client.query('SELECT opening_balance_review_token FROM fiscal_periods WHERE id=$1',[next])).rows[0].opening_balance_review_token).toBeNull()
    expect((await client.query('SELECT job_result FROM sie_imports WHERE id=$1',[job])).rows[0].job_result.nextPeriodOpeningBalanceReview).toBeUndefined()
  })
  it('does not flag adjacent balances after a preparation-only undo',async()=>{
    const {next}=await nextOpening()
    await undoOne()
    expect((await client.query('SELECT opening_balance_review_token FROM fiscal_periods WHERE id=$1',[next])).rows[0].opening_balance_review_token).toBeNull()
  })
  // The next year has no IB verifikat: its IB is derived from this year's
  // lines, as for every year after the first in a multi-year migration.
  async function nextDerived() {
    const next=randomUUID()
    await client.query('RESET ROLE')
    await client.query("INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end) VALUES($1,$2,$3,'Next year','2027-01-01','2027-12-31')",[next,company,actor])
    await client.query('SET LOCAL ROLE service_role')
    return next
  }
  it('reviews a derived next-year IB when the source year is undone, never on completion (crm#1099)',async()=>{
    const next=await nextDerived()
    await finishOne()
    expect((await client.query('SELECT job_result FROM sie_imports WHERE id=$1',[job])).rows[0].job_result.nextPeriodOpeningBalanceReview).toBeUndefined()
    expect((await client.query('SELECT opening_balance_review_token FROM fiscal_periods WHERE id=$1',[next])).rows[0].opening_balance_review_token).toBeNull()
    await undoOne()
    const flagged=(await client.query('SELECT * FROM fiscal_periods WHERE id=$1',[next])).rows[0]
    expect(flagged).toMatchObject({opening_balance_review_reason:'undo',opening_balance_review_import_id:job,
      opening_balance_review_entry_id:null,opening_balance_entry_id:null})
    expect(flagged.opening_balance_review_token).not.toBeNull()
    const undone=(await client.query('SELECT job_result FROM sie_imports WHERE id=$1',[job])).rows[0].job_result
    expect(undone.nextPeriodOpeningBalanceReview).toMatchObject({nextPeriodId:next,openingBalanceEntryId:null,importId:job,
      reason:'undo',reviewToken:flagged.opening_balance_review_token})
    expect(undone.warnings.at(-1)).toContain('räknades fram från föregående räkenskapsår')
    await client.query('SELECT acknowledge_sie_opening_balance_review($1,$2,$3,$4,$5)',[company,next,actor,flagged.opening_balance_review_token,null])
    expect((await client.query('SELECT opening_balance_review_token FROM fiscal_periods WHERE id=$1',[next])).rows[0].opening_balance_review_token).toBeNull()
  })
  it('does not flag a derived next year after a preparation-only undo',async()=>{
    const next=await nextDerived()
    await undoOne()
    expect((await client.query('SELECT opening_balance_review_token FROM fiscal_periods WHERE id=$1',[next])).rows[0].opening_balance_review_token).toBeNull()
  })
  it('carries an IB booked after the undo into later years, without the undone year (crm#1099)',async()=>{
    const next=await nextDerived()
    await finishOne()
    const equity=randomUUID()
    async function post(date:string,source:string,lines:[string,string,number,number][]) {
      const entry=randomUUID()
      await client.query("INSERT INTO journal_entries(id,company_id,user_id,fiscal_period_id,voucher_number,voucher_series,entry_date,description,source_type,status) VALUES($1,$2,$3,$4,0,'A',$5,'Synthetic',$6,'draft')",[entry,company,actor,next,date,source])
      for (const [account,number,debit,credit] of lines) {
        await client.query('INSERT INTO journal_entry_lines(journal_entry_id,account_id,account_number,debit_amount,credit_amount) VALUES($1,$2,$3,$4,$5)',[entry,account,number,debit,credit])
      }
      await client.query('SELECT commit_journal_entry($1,$2)',[company,entry])
    }
    await client.query('RESET ROLE')
    await client.query("INSERT INTO chart_of_accounts(id,company_id,user_id,account_number,account_name,account_type,account_class,normal_balance) VALUES($1,$2,$3,'2091','Equity','equity',2,'credit')",[equity,company,actor])
    await post('2027-03-01','manual',[[accounts[0],'1930',10,0],[accounts[1],'3001',0,10]])
    await client.query('SET LOCAL ROLE service_role')
    await undoOne()
    await client.query('RESET ROLE')
    await post('2027-01-01','opening_balance',[[accounts[0],'1930',500,0],[equity,'2091',0,500]])
    await client.query('SET LOCAL ROLE service_role')
    const rows=(await client.query("SELECT account_number,debit::float8 AS debit,credit::float8 AS credit FROM compute_prior_opening_balances($1,'2028-01-01') ORDER BY account_number",[company])).rows
    // 2027 earned 10 and was never closed: the derived IB carries it on 2099
    // (20261024140000), so the opening balance balances.
    expect(rows).toEqual([{account_number:'1930',debit:510,credit:0},{account_number:'2091',debit:0,credit:500},{account_number:'2099',debit:0,credit:10}])
  })
  it('keeps reset preview and execution fail-closed for retained import history, including after storno',async()=>{
    await finishOne()
    for(const undone of [false,true]) {
      if(undone) await undoOne()
      const result=(await client.query('SELECT get_fiscal_year_reset_eligibility($1,$2,$3) result',[company,period,actor])).rows[0].result
      expect(result.eligible).toBe(false)
      expect(result.blockers).toContainEqual({code:'retained_import_history'})
      const reset=(await client.query('SELECT reset_fiscal_year($1,$2,$3,$4) result',[company,period,'2026',actor])).rows[0].result
      expect(reset.code).toBe('FISCAL_YEAR_RESET_INELIGIBLE')
      expect(reset.blockers).toContainEqual({code:'retained_import_history'})
    }
    expect((await client.query('SELECT count(*)::int n FROM journal_entries WHERE import_batch_id=$1',[job])).rows[0].n).toBe(1)
  })
  it('refuses archive/start-fresh while a completed-status import is being undone',async()=>{
    await finishOne()
    await client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor])
    await client.query('RESET ROLE')
    const snapshot=(await client.query('SELECT company_migration_reset_snapshot($1) result',[company])).rows[0].result
    expect(snapshot.eligible).toBe(false)
    expect(snapshot.blockers).toContainEqual({code:'imports_in_progress'})
    await client.query('SET LOCAL ROLE service_role')
  })
  it('pins optional chunk audit before writes and retains exact voucher identities once', async () => {
    await client.query('SELECT set_sie_import_audit_mode($1,$2,$3,$4,$5)',[company,job,worker,attempt,'chunk'])
    await prepare([[voucher(0),voucher(1)]])
    const receipt=await chunk(0)
    await chunk(0)
    const headerAudit=await client.query("SELECT count(*)::int n FROM audit_log WHERE company_id=$1 AND table_name='journal_entries'",[company])
    expect(headerAudit.rows[0].n).toBe(0)
    const chunkAudit=await client.query("SELECT new_state FROM audit_log WHERE company_id=$1 AND table_name='sie_import_chunks'",[company])
    expect(chunkAudit.rows).toHaveLength(1)
    expect(chunkAudit.rows[0].new_state.entries).toEqual(receipt.inserted_entries)
    expect(chunkAudit.rows[0].new_state.payload_hash).toMatch(/^[a-f0-9]{64}$/)
    await rejects(()=>client.query('SELECT set_sie_import_audit_mode($1,$2,$3,$4,$5)',[company,job,worker,attempt,'full']),/before journal writes/)
    expect((await client.query("SELECT has_function_privilege('authenticated','set_sie_import_audit_mode(uuid,uuid,uuid,integer,text)','EXECUTE') permitted")).rows[0].permitted).toBe(false)
  })
  it('keeps full header auditing by default', async () => {
    await prepare([[voucher(0)]])
    const result=await chunk(0)
    expect((await client.query("SELECT count(*)::int n FROM audit_log WHERE company_id=$1 AND record_id=$2 AND table_name='journal_entries'",[company,result.inserted_entries[0].id])).rows[0].n).toBeGreaterThan(0)
  })
  it('rejects a source year and voucher date outside the selected period', async () => {
    const forged = {...manifest,input:{...manifest.input,fiscalYear:{start:'2025-01-01',end:'2025-12-31'}}}
    await rejects(()=>client.query('SELECT start_sie_import_job($1,$2,$3,$4,$5,$6)',
      [company,actor,period,'wrong-year.se','b'.repeat(64),JSON.stringify(forged)]),/source fiscal year/)
    await prepare([[{...voucher(0),date:'2025-02-01'}]])
    await rejects(()=>chunk(0),/outside the target fiscal period/)
    expect((await client.query('SELECT count(*)::int n FROM journal_entries WHERE import_batch_id=$1',[job])).rows[0].n).toBe(0)
  })
  it('discards caller-supplied progress before workers read the manifest', async () => {
    await client.query('SELECT fail_sie_preparation($1,$2,$3,$4,$5)',[company,job,worker,attempt,'Test refusal'])
    const forged={...manifest,snapshotComplete:true,preparedGroups:9999,preparationTotals:{entries:1},prior_activity:true}
    const row=(await client.query('SELECT j.* FROM start_sie_import_job($1,$2,$3,$4,$5,$6) j',
      [company,actor,period,'forged.se','b'.repeat(64),JSON.stringify(forged)])).rows[0]
    expect(row.manifest).toEqual({...manifest,originalSource:null,prior_activity:false})
    expect(row.chunks_done).toBe(0)
  })
  it('rejects undo while a different year of the company is importing', async () => {
    await prepare([[voucher(0)]])
    await chunk(0)
    await client.query('SELECT complete_sie_import_job($1,$2,$3,$4,$5,$6)',
      [company,job,worker,attempt,JSON.stringify({success:true,journalEntriesCreated:1}),'{}'])
    const nextPeriod=randomUUID()
    await client.query('RESET ROLE')
    await client.query("INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end) VALUES($1,$2,$3,'2027','2027-01-01','2027-12-31')",[nextPeriod,company,actor])
    await client.query('SET LOCAL ROLE service_role')
    const nextManifest={...manifest,input:{...manifest.input,fiscalYear:{start:'2027-01-01',end:'2027-12-31'}}}
    await client.query('SELECT start_sie_import_job($1,$2,$3,$4,$5,$6)',[company,actor,nextPeriod,'2027.se','b'.repeat(64),JSON.stringify(nextManifest)])
    await rejects(()=>client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor]),/Another SIE execution/)
  })
  // The job's IB and migration adjustment follow its vouchers (sieFinalOrdinals).
  // They sat at 50 000 and 50 001, where a file of more than 50 000 vouchers
  // has vouchers of its own; such a file seals another pair in its manifest.
  async function completeWithAdjustment(vouchers: unknown[], adjustmentAt: number, sealed: Record<string, unknown>) {
    await client.query('SELECT save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)',[company,job,worker,attempt,'vouchers',0,JSON.stringify(vouchers)])
    await client.query('SELECT save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)',[company,job,worker,attempt,'finalize',0,
      JSON.stringify([{...voucher(adjustmentAt,7),sourceId:'MIGRATION_ADJUSTMENT',sourceSeries:null,sourceNumber:null}])])
    await client.query('SELECT seal_sie_import_preparation($1,$2,$3,$4,$5,$6)',[company,job,worker,attempt,JSON.stringify(sealed),1])
    await chunk(0)
    await client.query('SELECT import_sie_chunk($1,$2,$3,$4,$5,$6)',[company,job,worker,attempt,'finalize',0])
    await client.query('SELECT complete_sie_import_job($1,$2,$3,$4,$5,$6)',
      [company,job,worker,attempt,JSON.stringify({success:true,journalEntriesCreated:vouchers.length+1}),'{}'])
    const entries=(await client.query('SELECT id,source_ordinal FROM journal_entries WHERE import_batch_id=$1 ORDER BY source_ordinal',[job])).rows
    const completed=(await client.query('SELECT job_state,manifest FROM sie_imports WHERE id=$1',[job])).rows[0]
    return {entries,completed}
  }
  it('records the adjustment at the ordinal the job sealed, past its own vouchers at 50 000 and 50 001', async () => {
    const at=(ordinal:number,number:number)=>({...voucher(ordinal),sourceId:`A${number}`,sourceNumber:number})
    const {entries,completed}=await completeWithAdjustment([at(50_000,1),at(50_001,2)],1_000_001,
      {...manifest,finalOrdinals:{openingBalance:1_000_000,adjustment:1_000_001}})
    expect(completed.job_state).toBe('completed')
    expect(entries.map(e=>e.source_ordinal)).toEqual([50_000,50_001,1_000_001])
    expect(completed.manifest.adjustmentEntryId).toBe(entries[2].id)
  })
  it('records the adjustment at 50 001 for a job sealed before its manifest named the ordinals', async () => {
    const {entries,completed}=await completeWithAdjustment([voucher(0)],50_001,manifest)
    expect(entries.map(e=>e.source_ordinal)).toEqual([0,50_001])
    expect(completed.manifest.adjustmentEntryId).toBe(entries[1].id)
  })
  it('prepares repeated identical account definitions, resumes, and finalizes through the real engine', async () => {
    const content = '#FLAGGA 0\n#PROGRAM "Synthetic" 1\n#SIETYP 4\n#FNAMN "Synthetic AB"\n#RAR 0 20260101 20261231\n#KONTO 1930 "Bank"\n#KONTO 1930 "Bank"\n#KONTO 3001 "Sales"\n'+
      Array.from({length:205},(_,i)=>`#VER A ${i+1} 20260201 "Test"\n{\n#TRANS 1930 {} 100\n#TRANS 3001 {} -100\n}`).join('\n')
    const hash = createHash('sha256').update(content).digest('hex')
    const mappings = ['1930','3001'].map(number=>({sourceAccount:number,targetAccount:number,sourceName:number === '1930' ? 'Bank' : 'Sales',
      targetName:'Account',confidence:1,matchType:'exact',isOverride:false}))
    const input = {version:1,sourceHash:hash,mappings:[...mappings,mappings[0]],options:{filename:'synthetic.se',createFiscalPeriod:true,
      importOpeningBalances:false,importTransactions:true,updateAccountNames:true,markImportedNoDocRequired:true}}
    await client.query('RESET ROLE')
    await client.query('UPDATE sie_imports SET manifest=$1,file_hash=$2,file_storage_path=$3 WHERE id=$4',
      [JSON.stringify({input,prior_activity:false}),hash,`${company}/sie-jobs/${hash}.se`,job])
    await client.query('SET LOCAL ROLE service_role')
    const state = (await client.query('SELECT * FROM sie_imports WHERE id=$1',[job])).rows[0] as SIEJob
    const supabase = stagingSIEClient(client,content)
    expect(await prepareSIEJob(supabase,state,Date.now()+30_000)).toBe(true)
    await client.query('SELECT yield_sie_import_job($1,$2,$3,$4)',[company,job,worker,attempt])
    await runSIEWorker({supabase,importId:job,budgetMs:60_000})
    const finished = (await client.query('SELECT * FROM sie_imports WHERE id=$1',[job])).rows[0]
    expect(finished.error_message).toBeNull()
    expect(finished.job_state).toBe('completed')
    expect(finished.transactions_count).toBe(205)
    expect(finished.job_result.journalEntriesCreated).toBe(205)
    // At most 50 000 vouchers: the IB and adjustment keep the ordinals every earlier job used.
    expect(finished.manifest.finalOrdinals).toEqual({openingBalance:50_000,adjustment:50_001})
    expect((await client.query('SELECT count(*)::int n FROM journal_entry_no_doc_required WHERE company_id=$1',[company])).rows[0].n).toBe(205)
    expect((await client.query("SELECT count(*)::int n FROM sie_import_chunks WHERE import_id=$1 AND phase='vouchers' AND payload IS NOT NULL",[job])).rows[0].n).toBe(0)
    // Issue #2835: the worker follows a completed import with the bank sweep and
    // leaves its receipt. This company has no bank rows, so the matcher is skipped.
    expect(finished.bank_sweep).toMatchObject({state:'done',attempt:1,skipped:'no_unlinked_bank_rows',
      auto_linked:0,date_from:'2026-01-01',date_to:'2026-12-31'})
    // The completing invocation teaches the company once, from the source
    // vouchers on the company's accounts, read before completion deleted them.
    expect(learn).toHaveBeenCalledTimes(1)
    const [, learnedJob, learnedVouchers] = learn.mock.calls[0]
    expect(learnedJob).toMatchObject({id:job,job_state:'completed'})
    expect(learnedVouchers).toHaveLength(205)
    expect(learnedVouchers[0].date).toBeInstanceOf(Date)
    expect(learnedVouchers[0].lines.map(line=>line.account)).toEqual(['1930','3001'])
    expect((await client.query("SELECT count(*)::int n FROM sie_import_chunks WHERE import_id=$1 AND phase='prepare' AND chunk_no > 100000 AND chunk_no < 200000 AND payload IS NOT NULL",[job])).rows[0].n).toBe(0)
    // An undo through the worker never learns.
    await client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor])
    await runSIEWorker({supabase,importId:job,budgetMs:60_000})
    expect((await client.query('SELECT job_state FROM sie_imports WHERE id=$1',[job])).rows[0].job_state).toBe('undone')
    expect(learn).toHaveBeenCalledTimes(1)
  },60_000)
  // A voucher is never split between chunks, so the 2 000-row chunk budget was
  // a limit on the source's own vouchers: one larger refused the whole file.
  it('imports and undoes a voucher larger than one write chunk, whole and in order', async () => {
    const pair=(amount:number)=>`#TRANS 1930 {} ${amount}\n#TRANS 3001 {} -${amount}`
    const content = '#FLAGGA 0\n#PROGRAM "Synthetic" 1\n#SIETYP 4\n#FNAMN "Synthetic AB"\n#RAR 0 20260101 20261231\n#KONTO 1930 "Bank"\n#KONTO 3001 "Sales"\n'+
      `#VER A 1 20260201 "Before"\n{\n${pair(100)}\n}\n`+
      `#VER E 1 20260228 "Summary"\n{\n${Array.from({length:2_500},(_,i)=>pair(i+1)).join('\n')}\n}\n`+
      `#VER E 2 20260301 "After"\n{\n${pair(50)}\n}`
    const hash = createHash('sha256').update(content).digest('hex')
    const mappings = ['1930','3001'].map(number=>({sourceAccount:number,targetAccount:number,sourceName:number === '1930' ? 'Bank' : 'Sales',
      targetName:'Account',confidence:1,matchType:'exact',isOverride:false}))
    const input = {version:1,sourceHash:hash,mappings,options:{filename:'synthetic.se',createFiscalPeriod:true,
      importOpeningBalances:false,importTransactions:true}}
    await client.query('RESET ROLE')
    await client.query('UPDATE sie_imports SET manifest=$1,file_hash=$2,file_storage_path=$3 WHERE id=$4',
      [JSON.stringify({input,prior_activity:false}),hash,`${company}/sie-jobs/${hash}.se`,job])
    await client.query('SET LOCAL ROLE service_role')
    const state = (await client.query('SELECT * FROM sie_imports WHERE id=$1',[job])).rows[0] as SIEJob
    const supabase = stagingSIEClient(client,content)
    expect(await prepareSIEJob(supabase,state,Date.now()+60_000)).toBe(true)
    expect((await client.query("SELECT jsonb_array_length(payload) n FROM sie_import_chunks WHERE import_id=$1 AND phase='vouchers' ORDER BY chunk_no",[job]))
      .rows.map(r=>r.n)).toEqual([1,1,1])
    await client.query('SELECT yield_sie_import_job($1,$2,$3,$4)',[company,job,worker,attempt])
    await runSIEWorker({supabase,importId:job,budgetMs:60_000})
    const finished = (await client.query('SELECT * FROM sie_imports WHERE id=$1',[job])).rows[0]
    expect(finished.error_message).toBeNull()
    expect(finished.job_state).toBe('completed')
    const sums = `SELECT j.voucher_series||j.voucher_number ref,j.status,count(*)::int lines,sum(l.debit_amount)::float debit,sum(l.credit_amount)::float credit
      FROM journal_entries j JOIN journal_entry_lines l ON l.journal_entry_id=j.id WHERE j.company_id=$1 AND j.import_batch_id=$2
      GROUP BY j.id ORDER BY j.source_ordinal`
    expect((await client.query(sums,[company,job])).rows).toEqual([
      {ref:'A1',status:'posted',lines:2,debit:100,credit:100},
      {ref:'E1',status:'posted',lines:5_000,debit:3_126_250,credit:3_126_250},
      {ref:'E2',status:'posted',lines:2,debit:50,credit:50}])

    await client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor])
    await runSIEWorker({supabase,importId:job,budgetMs:60_000})
    expect((await client.query('SELECT job_state,error_message FROM sie_imports WHERE id=$1',[job])).rows[0]).toEqual({job_state:'undone',error_message:null})
    expect((await client.query(sums,[company,job])).rows.map(r=>r.status)).toEqual(['reversed','reversed','reversed'])
    expect((await client.query(`SELECT l.account_number,sum(l.debit_amount-l.credit_amount)::float net FROM journal_entry_lines l
      JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.company_id=$1 AND j.status IN ('posted','reversed') GROUP BY 1 ORDER BY 1`,[company])).rows)
      .toEqual([{account_number:'1930',net:0},{account_number:'3001',net:0}])
  },120_000)
  it('keeps the chunk budget for several vouchers and 20 000 rows for one', async () => {
    const save=(payload:unknown[])=>client.query('SELECT save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)',[company,job,worker,attempt,'vouchers',0,JSON.stringify(payload)])
    const sized=(ordinal:number,rows:number)=>{
      const entry=voucher(ordinal)
      return {...entry,lines:Array.from({length:rows},(_,i)=>entry.lines[i%2])}
    }
    await rejects(()=>save([sized(0,20_002)]),/exceeds its limits/)
    await rejects(()=>save([sized(0,2_000),sized(1,2)]),/exceeds its limits/)
    await save([sized(0,20_000)])
  })
  it('splits the IB per project from #OIB through the resumable job path (issue #3313)', async () => {
    const content = ['#FLAGGA 0','#PROGRAM "Synthetic" 1','#SIETYP 4','#FNAMN "Synthetic AB"','#RAR 0 20260101 20261231',
      '#KONTO 1470 "WIP"','#KONTO 2081 "Share capital"','#KONTO 3001 "Sales"','#DIM 6 "Projekt"',
      '#IB 0 1470 5000.00','#IB 0 2081 -5000.00','#OIB 0 1470 {6 "P1"} 1200.00','#OIB 0 1470 {1 "K1"} 99.00',
      '#VER A 1 20260201 "Arbete"','{','#TRANS 1470 {6 "P1"} 100','#TRANS 3001 {6 "P1"} -100','}'].join('\n')
    const hash = createHash('sha256').update(content).digest('hex')
    const mappings = ['1470','2081','3001'].map(number=>({sourceAccount:number,targetAccount:number,sourceName:number,
      targetName:'Account',confidence:1,matchType:'exact',isOverride:false}))
    const input = {version:1,sourceHash:hash,mappings,options:{filename:'synthetic.se',createFiscalPeriod:true,
      importOpeningBalances:true,importTransactions:true,updateAccountNames:false,markImportedNoDocRequired:false}}
    await client.query('RESET ROLE')
    await client.query('UPDATE sie_imports SET manifest=$1,file_hash=$2,file_storage_path=$3 WHERE id=$4',
      [JSON.stringify({input,prior_activity:false}),hash,`${company}/sie-jobs/${hash}.se`,job])
    await client.query('SET LOCAL ROLE service_role')
    const state = (await client.query('SELECT * FROM sie_imports WHERE id=$1',[job])).rows[0] as SIEJob
    const supabase = stagingSIEClient(client,content)
    expect(await prepareSIEJob(supabase,state,Date.now()+30_000)).toBe(true)
    await client.query('SELECT yield_sie_import_job($1,$2,$3,$4)',[company,job,worker,attempt])
    await runSIEWorker({supabase,importId:job,budgetMs:60_000})
    const finished = (await client.query('SELECT * FROM sie_imports WHERE id=$1',[job])).rows[0]
    expect(finished.error_message).toBeNull()
    expect(finished.job_state).toBe('completed')
    const ib = (await client.query(`SELECT l.account_number, l.debit_amount::float8 AS debit, l.credit_amount::float8 AS credit, l.dimensions
      FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE e.company_id = $1 AND e.source_type = 'opening_balance' AND e.status = 'posted'
      ORDER BY l.account_number, (l.dimensions='{}'::jsonb) DESC, l.dimensions::text`, [company])).rows
    // #OIB on dimension 1 (kostnadsställe) resets annually: not carried.
    expect(ib).toEqual([
      { account_number: '1470', debit: 3800, credit: 0, dimensions: {} },
      { account_number: '1470', debit: 1200, credit: 0, dimensions: { '6': 'P1' } },
      { account_number: '2081', debit: 0, credit: 5000, dimensions: {} },
    ])
  },60_000)
  it('books the IB per account, with a notice, when the registry refuses a #OIB project (issue #3313)', async () => {
    const content = ['#FLAGGA 0','#PROGRAM "Synthetic" 1','#SIETYP 4','#FNAMN "Synthetic AB"','#RAR 0 20260101 20261231',
      '#KONTO 1470 "WIP"','#KONTO 2081 "Share capital"','#KONTO 3001 "Sales"','#DIM 6 "Projekt"',
      '#IB 0 1470 5000.00','#IB 0 2081 -5000.00','#OIB 0 1470 {6 "P1"} 1200.00',
      '#VER A 1 20260201 "Arbete"','{','#TRANS 1470 {} 100','#TRANS 3001 {} -100','}'].join('\n')
    const hash = createHash('sha256').update(content).digest('hex')
    const mappings = ['1470','2081','3001'].map(number=>({sourceAccount:number,targetAccount:number,sourceName:number,
      targetName:'Account',confidence:1,matchType:'exact',isOverride:false}))
    const input = {version:1,sourceHash:hash,mappings,options:{filename:'synthetic.se',createFiscalPeriod:true,
      importOpeningBalances:true,importTransactions:true,updateAccountNames:false,markImportedNoDocRequired:false}}
    await client.query('RESET ROLE')
    // Dimensions on, and project P1 archived in this company before the
    // import: the import's registry upsert leaves it archived.
    await client.query('INSERT INTO company_settings(company_id,user_id,dimensions_enabled) VALUES($1,$2,true)',[company,actor])
    await client.query('SELECT public.ensure_company_dimensions($1)',[company])
    await client.query(`INSERT INTO dimension_values(company_id,dimension_id,code,name,is_active)
      SELECT $1,d.id,'P1','Avslutat projekt',false FROM dimensions d WHERE d.company_id=$1 AND d.sie_dim_no=6`,[company])
    await client.query('UPDATE sie_imports SET manifest=$1,file_hash=$2,file_storage_path=$3 WHERE id=$4',
      [JSON.stringify({input,prior_activity:false}),hash,`${company}/sie-jobs/${hash}.se`,job])
    await client.query('SET LOCAL ROLE service_role')
    const state = (await client.query('SELECT * FROM sie_imports WHERE id=$1',[job])).rows[0] as SIEJob
    const supabase = stagingSIEClient(client,content)
    expect(await prepareSIEJob(supabase,state,Date.now()+30_000)).toBe(true)
    await client.query('SELECT yield_sie_import_job($1,$2,$3,$4)',[company,job,worker,attempt])
    await runSIEWorker({supabase,importId:job,budgetMs:60_000})
    const finished = (await client.query('SELECT * FROM sie_imports WHERE id=$1',[job])).rows[0]
    expect(finished.error_message).toBeNull()
    expect(finished.job_state).toBe('completed')
    const ib = (await client.query(`SELECT l.account_number, l.debit_amount::float8 AS debit, l.credit_amount::float8 AS credit, l.dimensions
      FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE e.company_id = $1 AND e.source_type = 'opening_balance' AND e.status = 'posted'
      ORDER BY l.account_number, (l.dimensions='{}'::jsonb) DESC, l.dimensions::text`, [company])).rows
    expect(ib).toEqual([
      { account_number: '1470', debit: 5000, credit: 0, dimensions: {} },
      { account_number: '2081', debit: 0, credit: 5000, dimensions: {} },
    ])
    expect(finished.job_result.notices).toContainEqual(expect.objectContaining({ code: 'sie_ib_project_split_refused', severity: 'notice' }))
    expect(finished.job_result.warnings.join(' ')).toMatch(/utan fördelning per projekt/)
  },60_000)
  it('keeps a replacement queued through resume and hands over the hold atomically', async () => {
    await prepare([[voucher(0)]])
    await chunk(0)
    await client.query('SELECT complete_sie_import_job($1,$2,$3,$4,$5,$6)',
      [company,job,worker,attempt,JSON.stringify({success:true,journalEntriesCreated:1}),'{}'])
    const args = [company,actor,period,'synthetic.se','a'.repeat(64),JSON.stringify(manifest),job]
    const next = (await client.query('SELECT j.* FROM replace_sie_import_job($1,$2,$3,$4,$5,$6,$7) j',args)).rows[0]
    expect((await client.query('SELECT j.* FROM replace_sie_import_job($1,$2,$3,$4,$5,$6,$7) j',args)).rows[0].id).toBe(next.id)
    expect((await client.query('SELECT j.* FROM resume_sie_import_job($1,$2,$3) j',[company,next.id,actor])).rows[0].job_state).toBe('queued')
    expect((await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,next.id])).rows[0].id).toBeNull()
    attempt = (await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,job])).rows[0].job_attempt
    for (let i=0;i<2;i++) await client.query('SELECT undo_sie_import_chunk($1,$2,$3,$4)',[company,job,worker,attempt])
    expect((await client.query('SELECT import_hold FROM fiscal_periods WHERE id=$1',[period])).rows[0].import_hold).toBe(next.id)
    expect((await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,next.id])).rows[0].id).toBe(next.id)
  })
  it('undoes a completed job without rewriting its completed operation', async () => {
    await prepare([[voucher(0)]])
    await chunk(0)
    await client.query('SELECT complete_sie_import_job($1,$2,$3,$4,$5,$6)',
      [company,job,worker,attempt,JSON.stringify({success:true,journalEntriesCreated:1}),'{}'])
    await client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor])
    attempt = (await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,job])).rows[0].job_attempt
    for (let i=0;i<2;i++) await client.query('SELECT undo_sie_import_chunk($1,$2,$3,$4)',[company,job,worker,attempt])
    expect((await client.query('SELECT job_state FROM sie_imports WHERE id=$1',[job])).rows[0].job_state).toBe('undone')
    expect((await client.query('SELECT status FROM operations WHERE id=$1',[job])).rows[0].status).toBe('succeeded')
    const next = await client.query('SELECT j.* FROM start_sie_import_job($1,$2,$3,$4,$5,$6,$7) j',
      [company,actor,period,'synthetic.se','a'.repeat(64),JSON.stringify(manifest),job])
    expect(next.rows[0].supersedes_import_id).toBe(job)
    expect(next.rows[0].manifest.prior_activity).toBe(false)
  })
  it('reverses only this batch and resumes without a second storno', async () => {
    await prepare()
    await chunk(0)
    await client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor])
    const claimed = await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,job])
    attempt = claimed.rows[0].job_attempt
    const undo = () => client.query('SELECT undo_sie_import_chunk($1,$2,$3,$4) result',[company,job,worker,attempt])
    expect((await undo()).rows[0].result).toEqual({reversed:1,done:false})
    expect((await undo()).rows[0].result).toEqual({reversed:0,done:true})
    const totals = await client.query(`SELECT status,count(*)::int n FROM journal_entries WHERE company_id=$1 GROUP BY status`,[company])
    expect(totals.rows).toEqual(expect.arrayContaining([{status:'posted',n:1},{status:'reversed',n:1}]))
    expect((await client.query('SELECT import_hold FROM fiscal_periods WHERE id=$1',[period])).rows[0].import_hold).toBeNull()
  })
  it('retains documents and imported dimension history while releasing bank matches on undo',async()=>{
    const dimension=(await client.query(`INSERT INTO dimensions(company_id,sie_dim_no,name,resets_annually,is_system,created_by_import_id)
      VALUES($1,20,'Imported dimension',true,false,$2) RETURNING id`,[company,job])).rows[0].id
    const value=(await client.query(`INSERT INTO dimension_values(company_id,dimension_id,code,name,created_by_import_id)
      VALUES($1,$2,'X','Imported value',$3) RETURNING id`,[company,dimension,job])).rows[0].id
    const entry=voucher(0);entry.lines[0].dimensions={'20':'X'}
    await prepare([[entry]])
    const receipt=await chunk(0),id=receipt.inserted_entries[0].id
    await client.query('SELECT complete_sie_import_job($1,$2,$3,$4,$5,$6)',[company,job,worker,attempt,'{"success":true}','{}'])
    const doc=(await client.query(`INSERT INTO document_attachments(company_id,user_id,storage_path,file_name,sha256_hash,journal_entry_id,upload_source)
      VALUES($1,$2,'test/retained.pdf','retained.pdf','synthetic',$3,'file_upload') RETURNING id`,[company,actor,id])).rows[0].id
    const bank=(await client.query(`INSERT INTO transactions(company_id,user_id,date,amount,description,journal_entry_id)
      VALUES($1,$2,'2026-02-01',100,'Matched imported voucher',$3) RETURNING id`,[company,actor,id])).rows[0].id
    await client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor])
    attempt=(await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,job])).rows[0].job_attempt
    for(let i=0;i<2;i++) await client.query('SELECT undo_sie_import_chunk($1,$2,$3,$4)',[company,job,worker,attempt])
    expect((await client.query('SELECT journal_entry_id FROM document_attachments WHERE id=$1',[doc])).rows[0].journal_entry_id).toBe(id)
    expect((await client.query('SELECT journal_entry_id FROM transactions WHERE id=$1',[bank])).rows[0].journal_entry_id).toBeNull()
    expect((await client.query('SELECT created_by_import_id FROM dimension_values WHERE id=$1',[value])).rows[0].created_by_import_id).toBe(job)
    expect((await client.query("SELECT count(*)::int n FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE j.company_id=$1 AND l.dimensions->>'20'='X'",[company])).rows[0].n).toBe(2)
    await rejects(()=>client.query('DELETE FROM sie_imports WHERE id=$1',[job]),/cannot be deleted/)
  })
  it('turns dimensions on for a file that brings values, never for one that only declares dimensions', async () => {
    await client.query('RESET ROLE')
    await client.query('INSERT INTO company_settings(company_id,user_id) VALUES($1,$2)',[company,actor])
    await client.query('SET LOCAL ROLE service_role')
    const enabled = async () => (await client.query('SELECT dimensions_enabled FROM company_settings WHERE company_id=$1',[company])).rows[0].dimensions_enabled
    const apply = (chunkNo: number, kind: string, payload: unknown[]) =>
      client.query('SELECT apply_sie_import_metadata($1,$2,$3,$4,$5,$6,$7)',[company,job,worker,attempt,chunkNo,kind,JSON.stringify(payload)])
    // #DIM alone: the dimensions are registered, the switch stays off.
    await apply(1_000_000,'dimensions',[{sie_dim_no:1,name:'Kostnadsställe',parent_sie_dim_no:null},{sie_dim_no:20,name:'Avdelning',parent_sie_dim_no:null}])
    expect((await client.query('SELECT sie_dim_no FROM dimensions WHERE company_id=$1 ORDER BY sie_dim_no',[company])).rows.map(r => r.sie_dim_no)).toEqual([1,6,20])
    expect(await enabled()).toBe(false)
    // A values step that carries nothing changes nothing.
    await apply(1_010_000,'dimension_values',[])
    expect(await enabled()).toBe(false)
    // A value arrives: now there is something to pick.
    await apply(1_010_001,'dimension_values',[{sie_dim_no:20,code:'A1',name:'Avdelning ett'}])
    expect(await enabled()).toBe(true)
  })
  it('turns dimensions on for a file whose values the register already holds', async () => {
    await client.query('RESET ROLE')
    await client.query('INSERT INTO company_settings(company_id,user_id) VALUES($1,$2)',[company,actor])
    await client.query('SELECT public.ensure_company_dimensions($1)',[company])
    await client.query(`INSERT INTO dimension_values(company_id,dimension_id,code,name)
      SELECT $1,d.id,'P1','Projekt ett' FROM dimensions d WHERE d.company_id=$1 AND d.sie_dim_no=6`,[company])
    await client.query('SET LOCAL ROLE service_role')
    const applied = await client.query('SELECT apply_sie_import_metadata($1,$2,$3,$4,$5,$6,$7) result',
      [company,job,worker,attempt,1_010_000,'dimension_values',JSON.stringify([{sie_dim_no:6,code:'P1',name:'Projekt ett'}])])
    // Nothing new to register, and still something to pick.
    expect(applied.rows[0].result).toEqual({created:0})
    expect((await client.query('SELECT dimensions_enabled FROM company_settings WHERE company_id=$1',[company])).rows[0].dimensions_enabled).toBe(true)
  })
  it('checkpoints account-name changes and restores them on undo', async () => {
    await prepare([[voucher(0)]])
    await chunk(0)
    const args = [company,job,worker,attempt,50000,'account_names',JSON.stringify([{account_number:'1930',name:'Renamed bank'}])]
    const first = await client.query('SELECT apply_sie_import_metadata($1,$2,$3,$4,$5,$6,$7) result',args)
    expect((await client.query('SELECT apply_sie_import_metadata($1,$2,$3,$4,$5,$6,$7) result',args)).rows).toEqual(first.rows)
    await client.query('SELECT request_sie_import_undo($1,$2,$3)',[company,job,actor])
    attempt = (await client.query('SELECT j.* FROM claim_sie_import_job($1,$2) j',[worker,job])).rows[0].job_attempt
    for (let i=0;i<3;i++) await client.query('SELECT undo_sie_import_chunk($1,$2,$3,$4)',[company,job,worker,attempt])
    expect((await client.query('SELECT account_name FROM chart_of_accounts WHERE id=$1',[accounts[0]])).rows[0].account_name).toBe('Synthetic account')
  })
  it('replays committed chunks without duplicate entries or consumed numbers', async () => {
    await prepare()
    const first = await chunk(0)
    expect(await chunk(0)).toEqual(first)
    expect((await client.query('SELECT count(*)::int n FROM journal_entries WHERE import_batch_id=$1',[job])).rows[0].n).toBe(1)
    expect((await client.query('SELECT last_number FROM voucher_sequences WHERE company_id=$1',[company])).rows[0].last_number).toBe(1)
    await chunk(1)
    expect((await client.query('SELECT job_state,chunks_done FROM sie_imports WHERE id=$1',[job])).rows[0]).toEqual({ job_state: 'finalizing', chunks_done: 2 })
  })
  it('reconciles a middle chunk and fences a delayed old request', async () => {
    await prepare()
    await chunk(0)
    const result = await client.query('SELECT j.* FROM reconcile_sie_import($1,$2,$3) j',[company,job,actor])
    expect(result.rows[0].job_state).toBe('running')
    expect(result.rows[0].chunks_done).toBe(1)
    await rejects(() => chunk(1), /stale/)
  })
  it('refuses out-of-order chunks and period closing under a hold', async () => {
    await prepare()
    await rejects(() => chunk(1), /out of order/)
    await rejects(() => client.query('UPDATE fiscal_periods SET is_closed=true WHERE id=$1',[period]), /unfinished/)
  })
  it('rolls back an unbalanced chunk with its reservation and completion receipt', async () => {
    const invalid = voucher(0)
    invalid.lines[1].credit_amount = 90
    await prepare([[invalid]])
    await rejects(() => chunk(0), /unbalanced|balanc/i)
    expect((await client.query('SELECT count(*)::int n FROM journal_entries WHERE import_batch_id=$1',[job])).rows[0].n).toBe(0)
    expect((await client.query('SELECT chunks_done FROM sie_imports WHERE id=$1',[job])).rows[0].chunks_done).toBe(0)
  })
  it('refuses a changed retry payload and a different-company batch', async () => {
    await client.query('SELECT save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)',[company,job,worker,attempt,'vouchers',0,JSON.stringify([voucher(0)])])
    await rejects(() => client.query('SELECT save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)',[company,job,worker,attempt,'vouchers',0,JSON.stringify([voucher(0,200)])]), /changed payload/)
    await rejects(() => client.query('SELECT import_sie_chunk($1,$2,$3,$4,$5,$6)',[randomUUID(),job,worker,attempt,'vouchers',0]), /not found/)
  })
  it('retains execution metadata even if a direct caller tries deleting it', async () => {
    await rejects(() => client.query('DELETE FROM sie_imports WHERE id=$1',[job]), /cannot be deleted/)
    await rejects(() => client.query("UPDATE sie_imports SET job_state='completed' WHERE id=$1",[job]), /authorized RPC/)
  })
  it('excludes financial downloads and new imports with a database read lease', async () => {
    await rejects(() => client.query("SELECT acquire_sie_period_read($1,'report_export')",[company]), /SIE_IMPORT_HOLD/)
    await client.query('SELECT fail_sie_preparation($1,$2,$3,$4,$5)',[company,job,worker,attempt,'Synthetic refusal'])
    const token = (await client.query("SELECT acquire_sie_period_read($1,'report_export') token",[company])).rows[0].token
    await rejects(() => client.query('SELECT start_sie_import_job($1,$2,$3,$4,$5,$6)',
      [company,actor,period,'synthetic.se','c'.repeat(64),JSON.stringify(manifest)]), /export|submission/i)
    await client.query('SELECT finish_sie_period_read($1,$2,true)',[company,token])
    await rejects(() => client.query('SELECT finish_sie_period_read($1,$2,true)',[company,token]), /expired/)
  })
})
