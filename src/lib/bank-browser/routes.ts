import 'server-only'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { bankBrowserConfigured, bankBrowserOriginAllowed, bankBrowserRequest } from './client'
import { bankSessionOrganizationNumber } from './start-checks'
import { FETCH_BANKS, isFetchBank, type FetchBank } from '@/lib/cash-accounts/fetch-banks'
import { chooseFetchAccount, listFetchAccounts, storeFetchedBalance } from './fetch-accounts'
import { readFetchStartBody } from './start-body'
import { syncFetchedStatement } from './sync-statement'
import { attachAvanzaNotes } from './avanza-notes'
import { ISO_DATE_RE } from '@/lib/invariants'

/**
 * The HTTP contract of every site the private browser worker serves, built per bank:
 *   /api/import/<bank>                  GET availability (+ the bank's accounts), POST start
 *   /api/import/<bank>/<id>             GET status, DELETE close
 *   /api/import/<bank>/<id>/<resource>  GET screen|file, POST action|sync
 * A bank's route files only call these with its id (lib/cash-accounts/fetch-banks.ts).
 */

type IdParams = { params: Promise<{ id: string }> }
type ResourceParams = { params: Promise<{ id: string; resource: string }> }
type Ctx = Parameters<Parameters<typeof withRouteContext>[1]>[1]

const SESSION_ID = z.uuid()

/** The company's organisation number, which every login is checked against; a sandbox company is refused. */
export async function companyOrganizationNumber(ctx: Ctx): Promise<string | Response> {
  return bankSessionOrganizationNumber(ctx.supabase, ctx.companyId)
}

/**
 * The day before the newest row already on the account, so an incremental fetch asks only for
 * what may be new (the import drops the overlap as duplicates). No rows yet: the whole history.
 */
async function fromDateFor(supabase: SupabaseClient, companyId: string, cashAccountId: string): Promise<string | undefined> {
  const { data } = await supabase.from('transactions').select('date')
    .eq('company_id', companyId).eq('cash_account_id', cashAccountId)
    .order('date', { ascending: false }).limit(1).maybeSingle()
  const newest = (data as { date?: string } | null)?.date
  if (!newest || !ISO_DATE_RE.test(newest)) return undefined
  const day = new Date(`${newest}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() - 1)
  return day.toISOString().slice(0, 10)
}

/** GET availability with the bank's accounts, POST start a fetch (one account, or the account listing). */
export function fetchBankStartRoutes(bank: FetchBank) {
  const info = FETCH_BANKS[bank]
  const missing = `${bank.toUpperCase()}_ACCOUNT_REQUIRED`

  const GET = withRouteContext(`${bank}.available`, async (_request, ctx) => {
    if (!bankBrowserConfigured()) return Response.json({ enabled: false }, { headers: { 'Cache-Control': 'no-store' } })
    const listed = await listFetchAccounts(ctx, bank)
    const accounts = 'error' in listed ? [] : listed.accounts.map(({ id, name, number }) => ({ id, name, number }))
    const error = 'error' in listed ? listed.error : info.accountNumberRequired && accounts.length === 0 ? missing : undefined
    return Response.json({ enabled: true, accounts, ...(error ? { error } : {}) }, { headers: { 'Cache-Control': 'no-store' } })
  }, { requireWrite: true })

  const POST = withRouteContext(`${bank}.start`, async (request, ctx) => {
    if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
    const body = await readFetchStartBody(request)
    if (!body) return Response.json({ error: 'INVALID_BODY' }, { status: 400 })
    const organizationNumber = await companyOrganizationNumber(ctx)
    if (organizationNumber instanceof Response) return organizationNumber
    // Adding an account: the worker lists what the login holds and exports the one picked.
    if (body.discover) {
      if (!info.pickAccountAtBank) return Response.json({ error: 'INVALID_BODY' }, { status: 400 })
      // Avanza names a company account by the company it holds a power of attorney for.
      const named = bank === 'avanza' ? (await ctx.supabase.from('companies').select('name').eq('id', ctx.companyId).single()).data : null
      const companyName = typeof named?.name === 'string' && named.name.trim() ? named.name.trim().slice(0, 200) : undefined
      // The bank's accounts already added are not offered again.
      const listed = bank === 'avanza' ? await listFetchAccounts(ctx, bank) : null
      const knownAccounts = listed && 'accounts' in listed ? [...new Set(listed.accounts.map((a) => a.number).filter((n) => /^\d{4,25}$/.test(n)))] : []
      return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', {
        organizationNumber, bank, discover: true, ...(companyName ? { companyName } : {}), ...(knownAccounts.length ? { knownAccounts } : {}),
      })
    }
    const choice = await chooseFetchAccount(ctx, bank, body.cashAccountId)
    if ('error' in choice) return Response.json({ error: choice.error === 'ACCOUNT_REQUIRED' ? missing : choice.error }, { status: 400 })
    if (!choice.account && info.accountNumberRequired) return Response.json({ error: missing }, { status: 400 })
    const accountNumber = choice.account?.number || undefined
    const fromDate = info.incremental && choice.account ? await fromDateFor(ctx.supabase, ctx.companyId, choice.account.id) : undefined
    return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', {
      organizationNumber, bank, ...(accountNumber ? { accountNumber } : {}), ...(fromDate ? { fromDate } : {}),
      ...(choice.account?.savings ? { accountType: 'savings' } : {}),
    })
  }, { requireWrite: true })

  return { GET, POST }
}

/** GET status, DELETE close: sessions are owner-scoped and bank-agnostic in the worker. */
export function fetchSessionRoutes(bank: string) {
  const GET = withRouteContext<IdParams>(`${bank}.status`, async (_request, ctx, { params }) => {
    const { id } = await params
    if (!SESSION_ID.safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
    return bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}`)
  }, { requireWrite: true })

  const DELETE = withRouteContext<IdParams>(`${bank}.cancel`, async (request, ctx, { params }) => {
    const { id } = await params
    if (!SESSION_ID.safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
    if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
    return bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}`, 'DELETE')
  }, { requireWrite: true })

  return { GET, DELETE }
}

const ACTION = z.discriminatedUnion('type', [
  z.object({ type: z.literal('navigate'), id: z.string().regex(/^[a-f0-9]{24}$/) }).strict(),
  z.object({ type: z.literal('export') }).strict(),
  // Adding an account: the listed account to export.
  z.object({ type: z.literal('choose'), id: z.string().regex(/^[a-f0-9]{24}$/) }).strict(),
  // BankID on the user's own device; a site without it refuses in the worker.
  z.object({ type: z.literal('same_device') }).strict(),
])

const SyncBody = z.object({ cash_account_id: z.uuid() }).strict()

/** Store the balance the bank showed at export, when the worker passed one along. */
async function storeBalance(ctx: Ctx, bank: FetchBank, response: Response) {
  if (!response.headers.has('X-Bank-Balance')) return
  const stored = await storeFetchedBalance(ctx, bank, response.headers.get('X-Bank-Balance'), response.headers.get('X-Bank-Account')).catch(error => { ctx.log.warn('Fetched bank balance could not be stored', { error, bank }); return false })
  if (!stored) ctx.log.info('bank balance not stored', { bank })
}

/** Synka: the session's statement goes straight into one bank account, then the session closes. */
async function sync(request: Request, ctx: Ctx, bank: FetchBank, id: string) {
  const body = SyncBody.safeParse(await request.json().catch(() => null))
  if (!body.success) return Response.json({ error: 'INVALID_BODY' }, { status: 400 })
  const file = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/file`)
  if (!file.ok) {
    const failure = await file.clone().json().catch(() => null) as { error?: string } | null
    ctx.log.warn('bank sync: statement file not available', { bank, status: file.status, code: failure?.error ?? null })
    return file
  }
  await storeBalance(ctx, bank, file)
  const outcome = await syncFetchedStatement({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log, role: ctx.role },
    { bank, file: await file.arrayBuffer(), cashAccountId: body.data.cash_account_id })
  if (!outcome.ok && ['ACCOUNT_LOOKUP_FAILED', 'ACCOUNT_NOT_FOUND', 'BANK_FILE_UNREADABLE'].includes(outcome.code)) {
    return Response.json({ error: outcome.code }, { status: outcome.code === 'ACCOUNT_LOOKUP_FAILED' ? 500 : 400 })
  }
  if (!outcome.ok) {
    ctx.log.warn('bank sync refused', { bank, code: outcome.code })
    return errorResponseFromCode(outcome.code, ctx.log, {
      requestId: ctx.requestId,
      ...(outcome.details ? { details: outcome.details } : {}),
      ...(outcome.messageSv ? { messageSv: outcome.messageSv, messageEn: outcome.messageEn } : {}),
    })
  }
  // Avanza's notor for the new buy, sell and dividend rows, read in the same login.
  let notes: number | undefined
  if (bank === 'avanza') {
    const documents = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/documents`)
    notes = documents.ok ? await attachAvanzaNotes({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log }, body.data.cash_account_id, await documents.json()) : 0
  }
  await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}`, 'DELETE').catch(error => { ctx.log.warn('Completed bank session cleanup failed; worker TTL will close it', { error }); return null })
  return Response.json({ data: { ...outcome.data, ...(notes !== undefined ? { notes } : {}) } })
}

/** GET screen|file, POST action|sync (sync for the fetch banks only). */
export function fetchResourceRoutes(bank: string) {
  const GET = withRouteContext<ResourceParams>(`${bank}.resource`, async (_request, ctx, { params }) => {
    const { id, resource } = await params
    if (!SESSION_ID.safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
    if (resource !== 'screen' && resource !== 'file') return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
    const response = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/${resource}`)
    if (resource === 'file' && response.ok && isFetchBank(bank)) await storeBalance(ctx, bank, response)
    return response
  }, { requireWrite: true })

  const POST = withRouteContext<ResourceParams>(`${bank}.action`, async (request, ctx, { params }) => {
    const { id, resource } = await params
    if (!SESSION_ID.safeParse(id).success) return Response.json({ error: 'INVALID_ID' }, { status: 400 })
    if (resource !== 'action' && !(resource === 'sync' && isFetchBank(bank))) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
    if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
    if (resource === 'sync' && isFetchBank(bank)) return sync(request, ctx, bank, id)
    const input = ACTION.safeParse(await request.json().catch(() => null))
    if (!input.success) return Response.json({ error: 'INVALID_ACTION' }, { status: 400 })
    return bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${id}/action`, 'POST', input.data)
  }, { requireWrite: true })

  return { GET, POST }
}
