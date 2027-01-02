import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase } from '@/tests/helpers'

const auth = vi.hoisted(()=>vi.fn())
const write = vi.hoisted(()=>vi.fn())
const submit = vi.hoisted(()=>vi.fn())
const action = vi.hoisted(()=>vi.fn())
vi.mock('@/lib/auth/require-auth',()=>({requireAuth:auth}))
vi.mock('@/lib/auth/require-write',()=>({requireWritePermission:write}))
vi.mock('@/lib/company/context',()=>({getActiveCompanyId:vi.fn().mockResolvedValue('company-1')}))
vi.mock('@/lib/import/sie-jobs',async load=>({...await load<typeof import('@/lib/import/sie-jobs')>(),submitSIEJob:submit,requestSIEJobAction:action}))
vi.mock('@/lib/import/sie-job-worker',()=>({runSIEWorker:vi.fn()}))
vi.mock('next/server',async load=>({...await load<typeof import('next/server')>(),after:vi.fn()}))

import {POST as execute} from '../route'
import {POST as createAccounts} from '../../create-accounts/route'
import {POST as upload} from '../../upload/route'
import {POST as act} from '../../[id]/action/route'
import {DELETE as undo} from '../../[id]/undo/route'
import {GET as holds} from '../../holds/route'

const queued=createQueuedMockSupabase()
const sign=vi.fn()
const supabase={...queued.supabase,storage:{from:vi.fn().mockReturnValue({createSignedUploadUrl:sign})}}
const params={params:Promise.resolve({id:'11111111-1111-4111-8111-111111111111'})}
const staticParams={params:Promise.resolve({})}
const routes={execute:(r:Request)=>execute(r,staticParams),upload:(r:Request)=>upload(r,staticParams),
  act:(r:Request)=>act(r,params),holds:(r:Request)=>holds(r,staticParams)}
const request=(body:unknown)=>new Request('https://example.test/api/import/sie',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
const job={id:'11111111-1111-4111-8111-111111111111',job_state:'queued',chunks_done:0,chunks_total:0}
beforeEach(()=>{
  vi.clearAllMocks();queued.reset()
  auth.mockResolvedValue({user:{id:'actor-1'},supabase})
  write.mockResolvedValue({ok:true})
  sign.mockResolvedValue({data:{token:'upload-token'},error:null})
  submit.mockResolvedValue(job);action.mockResolvedValue(job)
})
afterEach(() => vi.unstubAllEnvs())

describe('durable SIE HTTP boundaries',()=>{
  it.each(['undo', 'resume', 'compatibility-undo'])('returns actionable legacy guidance through the real %s service', async name => {
    const actual = await vi.importActual<typeof import('@/lib/import/sie-jobs')>('@/lib/import/sie-jobs')
    action.mockImplementationOnce(actual.requestSIEJobAction)
    queued.enqueue({ data: { id: job.id, job_state: null } })
    const response = name === 'compatibility-undo' ? await undo(request({}), params) : await act(request({ action: name }), params)
    expect(response.status).toBe(409)
    expect((await response.json()).error).toMatchObject({ code: 'SIE_IMPORT_LEGACY_REVIEW_REQUIRED',
      message_en: expect.stringContaining('Review'), remediation: { tool: 'gnubok_sie_import_status' } })
    expect(supabase.rpc).not.toHaveBeenCalled()
    const { after } = await import('next/server')
    expect(after).not.toHaveBeenCalled()
  })
  // crm#1022: a locked range is refused before anything is queued, and the
  // database's sentence (the range, the setting to change) is what the
  // dashboard shows, not the generic conflict line.
  it.each(['undo', 'resume', 'compatibility-undo'])('answers a locked range with the database sentence through the real %s service', async name => {
    const sentence = 'Bokföringen är låst t.o.m. 2025-12-31, och ångringen bokför storno med de importerade verifikationernas datum, ' +
      '2024-03-04 till 2024-12-31. Lås upp till och med 2024-03-04 först: sätt Bokföring låst t.o.m. till 2024-03-03 eller tidigare, ' +
      'eller töm fältet, under Inställningar > Bokföring och försök igen. Lås bokföringen igen när ångringen är klar.'
    const actual = await vi.importActual<typeof import('@/lib/import/sie-jobs')>('@/lib/import/sie-jobs')
    action.mockImplementationOnce(actual.requestSIEJobAction)
    queued.enqueueMany([{ data: { id: job.id, job_state: 'paused' } },
      { error: { code: '55000', message: `SIE_IMPORT_PERIOD_LOCKED: ${sentence}` } }])
    const response = name === 'compatibility-undo' ? await undo(request({}), params) : await act(request({ action: name }), params)
    expect(response.status).toBe(409)
    expect((await response.json()).error).toMatchObject({ code: 'SIE_IMPORT_PERIOD_LOCKED', message: sentence })
    const { after } = await import('next/server')
    expect(after).not.toHaveBeenCalled()
  })
  for(const [name,route] of Object.entries(routes)) it(`${name} requires authentication`,async()=>{
    auth.mockResolvedValue({user:null,supabase,error:NextResponse.json({error:'Unauthorized'},{status:401})})
    expect((await route(request({}))).status).toBe(401)
  })
  for(const [name,route] of Object.entries(routes).filter(([name])=>name!=='holds')) it(`${name} refuses viewers`,async()=>{
    write.mockResolvedValue({ok:false,response:NextResponse.json({error:'Forbidden'},{status:403})})
    expect((await route(request({}))).status).toBe(403)
    expect(submit).not.toHaveBeenCalled();expect(action).not.toHaveBeenCalled();expect(sign).not.toHaveBeenCalled()
  })
  it('issues a tenant-scoped immutable storage upload',async()=>{
    const response=await routes.upload(request({filename:'large.se',size:50*1024*1024}))
    expect(response.status).toBe(201)
    expect(sign).toHaveBeenCalledWith(expect.stringMatching(/^company-1\/sie-intake\/[a-f0-9-]+\.se$/),{upsert:false})
    expect((await response.json()).data.token).toBe('upload-token')
  })
  // accounted#32: the reservation takes every SIE extension from the shared
  // list (.si included) and refuses a name without one before any token.
  it.each(['bok.se','BOK.SIE','lon.si'])('reserves an upload for %s',async filename=>{
    expect((await routes.upload(request({filename,size:1024}))).status).toBe(201)
  })
  it.each(['bok','bok.txt','bok.sie.zip'])('refuses %s before issuing a token',async filename=>{
    expect((await routes.upload(request({filename,size:1024}))).status).toBe(400)
    expect(sign).not.toHaveBeenCalled()
  })
  it.each(['bok','bok.txt'])('execute refuses %s as an unsupported file type',async filename=>{
    const form=new FormData()
    form.set('file',new File(['#SIETYP 4\n#RAR 0 20260101 20261231'],filename))
    const response=await routes.execute(new Request('https://example.test/api/import/sie/execute',{method:'POST',body:form}))
    expect(response.status).toBe(400)
    expect((await response.json()).error.code).toBe('SIE_PARSE_INVALID_TYPE')
    expect(submit).not.toHaveBeenCalled()
  })
  it('refuses an oversized upload before issuing a token',async()=>{
    expect((await routes.upload(request({filename:'large.se',size:50*1024*1024+1}))).status).toBe(400)
    expect(sign).not.toHaveBeenCalled()
  })
  it('accepts a file without running the worker inline',async()=>{
    const form=new FormData()
    form.set('file',new File(['#SIETYP 4\n#RAR 0 20260101 20261231'],'small.se'))
    form.set('mappings','[]')
    const response=await routes.execute(new Request('https://example.test/api/import/sie/execute',{method:'POST',body:form}))
    expect(response.status).toBe(202)
    expect((await response.json()).data.importId).toBe(job.id)
    expect(submit).toHaveBeenCalledWith(supabase,'company-1','actor-1',expect.any(String),[],expect.objectContaining({filename:'small.se'}),expect.any(File))
    const {runSIEWorker}=await import('@/lib/import/sie-job-worker')
    expect(runSIEWorker).not.toHaveBeenCalled()
  })
  it('answers a year that already holds an import with the same 409 code as the migration wizard', async () => {
    const { jobDatabaseError } = await import('@/lib/import/sie-jobs')
    submit.mockRejectedValueOnce(jobDatabaseError({ code: '55000', message: 'Existing SIE import requires reviewed replacement or reconciliation' }))
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231'], 'again.se'))
    form.set('mappings', '[]')
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(409)
    expect((await response.json()).error.code).toBe('SIE_IMPORT_PERIOD_ALREADY_IMPORTED')
  })
  // The active company switched in another tab after the door let the upload
  // in: the year's räkenskapsår insert runs in the other company's session and
  // the database refuses it (42501). Nothing started; the answer says why.
  it('answers a write the database refused for a company switch as ACTIVE_COMPANY_CHANGED', async () => {
    submit.mockRejectedValueOnce({ code: '42501', details: null, hint: null,
      message: 'new row violates row-level security policy for table "fiscal_periods"' })
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231'], 'switched.se'))
    form.set('mappings', '[]')
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(409)
    expect((await response.json()).error.code).toBe('ACTIVE_COMPANY_CHANGED')
  })
  // crm#1272: a hand-booked IB in the target year, with the IB toggle on.
  it('answers a year with a booked IB with its own 409 code and the sentence naming the verifikat', async () => {
    const { jobDatabaseError } = await import('@/lib/import/sie-jobs')
    const sentence = 'Räkenskapsåret 2026-01-01 till 2026-12-31 har redan en bokförd ingående balans (verifikation A1, 2026-01-01), ' +
      'och importen skulle bokföra filens ingående balans en gång till. Importera filen utan ingående balanser, så läggs verifikationerna ovanpå den bokförda.'
    submit.mockRejectedValueOnce(jobDatabaseError({ code: '55000', message: `SIE_IMPORT_PERIOD_HAS_OPENING_BALANCE: ${sentence}` }))
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231'], 'ib.se'))
    form.set('mappings', '[]')
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(409)
    const { error } = await response.json()
    expect(error.code).toBe('SIE_IMPORT_PERIOD_HAS_OPENING_BALANCE')
    expect(error.message).toBe(sentence)
    expect(error.remediation).toMatchObject({ tool: 'gnubok_import_sie', args: { import_opening_balances: false } })
  })
  it('answers a second opening balance with the refusal\'s own sentence, in English too', async () => {
    const { sieAppendRefusalError } = await import('@/lib/import/sie-jobs')
    const { secondOpeningBalanceRefusal } = await import('@/lib/import/sie-append')
    submit.mockRejectedValueOnce(sieAppendRefusalError(secondOpeningBalanceRefusal(
      { sourceId: 'A1', date: '2026-01-01' }, { journal_entry_id: 'ib-1', voucher_label: 'A-5', linked: true })))
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231'], 'opening.se'))
    form.set('mappings', '[]')
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(409)
    expect((await response.json()).error).toMatchObject({
      code: 'OB_PERIOD_ALREADY_HAS_BALANCES',
      message: 'Filens verifikation A1 (2026-01-01) är en ingående balans, och räkenskapsåret har redan en bokförd (verifikation A5). ' +
        'Ett räkenskapsår kan bara ha en, så ingenting har importerats. Importera en fil utan verifikation A1. ' +
        'Är det filens ingående balans som stämmer, rätta den bokförda först.',
      message_en: 'The file\'s voucher A1 (2026-01-01) is an opening balance, and the fiscal year already has one booked (voucher A5). ' +
        'A fiscal year can only have one, so nothing has been imported. Import a file without voucher A1. ' +
        'If the file\'s opening balance is the right one, correct the booked one first.',
      details: { sourceVoucher: 'A1', existingEntryId: 'ib-1' },
    })
  })
  it('answers a klarmarkerat target year with the reopen sentence as a 400, not a generic 500', async () => {
    // ensureFiscalPeriod throws a plain Error marked user-facing, which the
    // route hands to errorResponse (it is not a SIEJobValidationError).
    const { userFacing } = await import('@/lib/errors/user-facing')
    const refusal = 'Räkenskapsåret 2021 (2021-01-01 till 2021-12-31) är markerat som avslutat i ett tidigare program och tar inte emot verifikationer. ' +
      'Öppna det igen under Inställningar > Bokföring och skatt > Räkenskapsår (knappen Öppna igen), importera filen på nytt och klarmarkera året igen efteråt.'
    submit.mockRejectedValueOnce(userFacing(new Error(refusal)))
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20210101 20211231'], 'closed.se'))
    form.set('mappings', '[]')
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(400)
    const { error } = await response.json()
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message).toBe(refusal)
    expect(error.message_en).toBe(refusal)
  })
  it('accepts a custom account created during preview without requiring it to be remapped', async () => {
    queued.enqueue({ data: [{ account_number: '9999' }] })
    const created = await createAccounts(request({ accounts: [{ number: '9999', name: 'Custom account' }] }), staticParams)
    expect(created.status).toBe(200)
    expect((await created.json()).created).toBe(1)

    // A chart-only custom account must not block otherwise ordinary vouchers.
    const mappings = ['9999', '1930', '3001'].map(number => ({
      sourceAccount: number, targetAccount: number, sourceName: 'Account', targetName: 'Account',
      confidence: 1, matchType: 'manual', isOverride: false,
    }))
    const form = new FormData()
    form.set('file', new File([
      '#SIETYP 4\n#RAR 0 20260101 20261231\n#KONTO 9999 "Custom account"\n' +
      '#KONTO 1930 "Bank"\n#KONTO 3001 "Sales"\n' +
      '#VER A 1 20260201 "Sale"\n{\n#TRANS 1930 {} 100\n#TRANS 3001 {} -100\n}',
    ], 'custom-account.se'))
    form.set('mappings', JSON.stringify(mappings))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))

    expect(response.status).toBe(202)
    expect((await response.json()).data.importId).toBe(job.id)
    expect(submit).toHaveBeenCalledWith(supabase, 'company-1', 'actor-1', expect.any(String), mappings,
      expect.objectContaining({ filename: 'custom-account.se' }), expect.any(File))
  })

  it.each(['999', '99999', '99A9', 9999])('rejects malformed target account %j before submitting a job', async targetAccount => {
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231'], 'invalid-account.se'))
    form.set('mappings', JSON.stringify([{
      sourceAccount: '9999', targetAccount, sourceName: 'Account', targetName: 'Account',
      confidence: 1, matchType: 'manual', isOverride: false,
    }]))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))

    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatchObject({
      code: 'VALIDATION_ERROR', details: { issues: [expect.objectContaining({ field: '0.targetAccount' })] },
    })
    expect(submit).not.toHaveBeenCalled()
  })
  it('returns actionable bilingual 400 for financial use of class 0 through the real submission validator', async () => {
    vi.stubEnv('SIE_IMPORT_JOBS', 'true')
    const actual = await vi.importActual<typeof import('@/lib/import/sie-jobs')>('@/lib/import/sie-jobs')
    submit.mockImplementationOnce(actual.submitSIEJob)
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231\n' +
      '#VER A 1 20260201 "Sale"\n{\n#TRANS 1930 {} 100\n#TRANS 0999 {} -100\n}'], 'custom.se'))
    form.set('mappings', JSON.stringify(['1930', '0999'].map(number => ({
      sourceAccount: number, targetAccount: number, sourceName: 'Account', targetName: 'Account',
      confidence: 1, matchType: 'manual', isOverride: true,
    }))))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatchObject({
      code: 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS',
      message: expect.stringContaining('1000-8999'), message_en: expect.stringContaining('1000-8999'),
      // The offending accounts ride along so the client can name them (desk crm#63).
      details: { account_numbers: ['0999'] },
    })
    expect(supabase.from).not.toHaveBeenCalled()
    expect(supabase.storage.from).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('answers another organisation\'s file with 409 and both numbers through the real submission gate', async () => {
    vi.stubEnv('SIE_IMPORT_JOBS', 'true')
    const actual = await vi.importActual<typeof import('@/lib/import/sie-jobs')>('@/lib/import/sie-jobs')
    submit.mockImplementationOnce(actual.submitSIEJob)
    queued.enqueue({ data: { org_number: '5599887766' } })
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#FNAMN "Other AB"\n#ORGNR 556677-8899\n#RAR 0 20260101 20261231\n' +
      '#VER A 1 20260201 "Sale"\n{\n#TRANS 1930 {} 100\n#TRANS 3001 {} -100\n}'], 'other.se'))
    form.set('mappings', JSON.stringify(['1930', '3001'].map(number => ({
      sourceAccount: number, targetAccount: number, sourceName: 'Account', targetName: 'Account',
      confidence: 1, matchType: 'manual', isOverride: true,
    }))))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(409)
    expect((await response.json()).error).toMatchObject({
      code: 'SIE_IMPORT_ORG_NUMBER_MISMATCH',
      details: { file_org_number: '556677-8899', company_org_number: '5599887766', file_company_name: 'Other AB' },
    })
    expect(supabase.storage.from).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it.each([[{ confirmOrgNumberMismatch: true }], [{ splitVouchersByMonth: true }]])('passes the review step\'s answer %j through to submission', async (answer) => {
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231'], 'confirmed.se'))
    form.set('mappings', '[]')
    form.set('options', JSON.stringify(answer))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(202)
    expect(submit.mock.calls[0][5]).toMatchObject(answer)
  })

  // #63: the switch travels as an option; submitSIEJob drops the unused
  // definitions' mappings (covered in sie-job-input.test.ts).
  it('passes the only-used-accounts option through to submission, also without supplied mappings', async () => {
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231\n#KONTO 1930 "Bank"\n#KONTO 3001 "Sales"\n#KONTO 6110 "Unused"\n' +
      '#VER A 1 20260201 "Sale"\n{\n#TRANS 1930 {} 100\n#TRANS 3001 {} -100\n}'], 'used-only.se'))
    form.set('options', JSON.stringify({ onlyUsedAccounts: true }))
    queued.enqueue({ data: [] }) // stored mappings
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(202)
    expect(submit.mock.calls[0][5]).toMatchObject({ onlyUsedAccounts: true, filename: 'used-only.se' })
  })

  it.each([['onlyUsedAccounts'], ['splitVouchersByMonth']])('refuses a non-boolean %s option before submitting', async (option) => {
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231'], 'bad-option.se'))
    form.set('mappings', '[]')
    form.set('options', JSON.stringify({ [option]: 'yes' }))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(400)
    expect(submit).not.toHaveBeenCalled()
  })

  it('without supplied mappings, applies the upload\'s class 9 decision over a stored 9xxx mapping (#3312)', async () => {
    // What an earlier provider import saved for the account, which the job refuses as a target for amounts.
    queued.enqueue({ data: [{ id: 'm-1', user_id: 'actor-1', source_account: '9999', source_name: 'OBS', target_account: '9999',
      confidence: 1, match_type: 'exact', created_at: '', updated_at: '' }] })
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231\n#KONTO 1930 "Bank"\n#KONTO 9999 "OBS"\n' +
      '#VER A 1 20260201 "Okänd inbetalning"\n{\n#TRANS 1930 {} 100\n#TRANS 9999 {} -100\n}'], 'no-mappings.se'))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(202)
    const mappings = submit.mock.calls[0][4] as Array<{ sourceAccount: string; targetAccount: string }>
    expect(mappings.find(m => m.sourceAccount === '9999')).toMatchObject({ targetAccount: '2999', matchType: 'class' })
    expect(mappings.find(m => m.sourceAccount === '1930')).toMatchObject({ targetAccount: '1930' })
  })

  it('carries the submission validator\'s own sentence instead of the generic validation text', async () => {
    const actual = await vi.importActual<typeof import('@/lib/import/sie-jobs')>('@/lib/import/sie-jobs')
    submit.mockRejectedValueOnce(new actual.SIEJobValidationError('SIE-verifikation LESSLIE3 (2025-01-02) ligger utanför räkenskapsåret.'))
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231\n#VER A 1 20260201 "Sale"\n{\n#TRANS 1930 {} 100\n#TRANS 3001 {} -100\n}'], 'year.se'))
    form.set('mappings', JSON.stringify(['1930', '3001'].map(number => ({
      sourceAccount: number, targetAccount: number, sourceName: 'Account', targetName: 'Account',
      confidence: 1, matchType: 'manual', isOverride: true,
    }))))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    expect(response.status).toBe(400)
    const { error } = await response.json()
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message).toBe('SIE-verifikation LESSLIE3 (2025-01-02) ligger utanför räkenskapsåret.')
    expect(error.message_en).toBe('SIE-verifikation LESSLIE3 (2025-01-02) ligger utanför räkenskapsåret.')
  })

  it('names both invalid source mappings in the API response instead of a generic 400', async () => {
    const form = new FormData()
    form.set('file', new File(['#SIETYP 4\n#RAR 0 20260101 20261231'], 'invalid-mappings.se'))
    form.set('mappings', JSON.stringify(['999', '193000'].map(number => ({
      sourceAccount: number, targetAccount: number, sourceName: 'Source', targetName: 'Target',
      confidence: 1, matchType: 'manual', isOverride: true,
    }))))
    const response = await routes.execute(new Request('https://example.test/api/import/sie/execute', { method: 'POST', body: form }))
    const { error } = await response.json()
    expect(response.status).toBe(400)
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.message).toContain('Källkonto 999')
    expect(error.message).toContain('Källkonto 193000')
    expect(error.message).toContain('måste ha exakt fyra siffror')
    expect(error.message_en).toContain('Source account 193000')
    expect(error.message_en).toContain('four digits')
    expect(submit).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
  it('refuses malformed action input before ownership RPCs',async()=>{
    expect((await act(request({action:'delete'}),params)).status).toBe(400)
    expect(action).not.toHaveBeenCalled()
  })
  it('returns not found for a foreign or missing execution',async()=>{
    action.mockRejectedValue(Object.assign(new Error('Missing execution'),{code:'NOT_FOUND'}))
    expect((await act(request({action:'resume'}),params)).status).toBe(404)
  })
  it('passes authenticated identity to resume and undo',async()=>{
    for(const value of ['resume','undo']) {
      expect((await act(request({action:value}),params)).status).toBe(202)
      expect(action).toHaveBeenLastCalledWith(supabase,'company-1','actor-1',job.id,value)
    }
  })
  it('returns active holds without caching them',async()=>{
    queued.enqueue({data:[{id:'period',name:'2026',import_hold:job.id}]})
    const response=await routes.holds(new Request('https://example.test/api/import/sie/holds'))
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect((await response.json()).data[0].import_hold).toBe(job.id)
  })
  it('returns manual-review flags after the import hold is released',async()=>{
    queued.enqueue({data:[{id:'period',name:'2027',import_hold:null,opening_balance_review_token:'review'}]})
    const response=await routes.holds(new Request('https://example.test/api/import/sie/holds'))
    expect((await response.json()).data[0]).toMatchObject({import_hold:null,opening_balance_review_token:'review'})
  })
  it('says whether a flagged year has its own IB verifikat, so the banner can tell a derived IB apart (crm#1099)',async()=>{
    queued.enqueue({data:[{id:'period',name:'2019',import_hold:null,opening_balance_review_token:'review',opening_balance_entry_id:null}]})
    const response=await routes.holds(new Request('https://example.test/api/import/sie/holds'))
    expect((await response.json()).data[0]).toMatchObject({opening_balance_entry_id:null})
    expect(String(queued.findCall('fiscal_periods','select')?.[0])).toContain('opening_balance_entry_id')
  })
})
