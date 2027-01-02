import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import type { Logger } from '@/lib/logger'
import { listFetchAccounts, storeFetchedBalance } from '@/lib/bank-browser/fetch-accounts'
import { syncFetchedStatement } from '@/lib/bank-browser/sync-statement'

/** The statements the worker read in the payment sync's login (readStatements in northmill-payment-session.mjs). */
const statementFiles = z.object({ statements: z.array(z.union([
  z.object({ cashAccountId: z.uuid(), file: z.base64(), balance: z.number().nullable() }),
  z.object({ cashAccountId: z.uuid(), error: z.string() }),
])) })

export interface NorthmillStatementSummary {
  imported: number
  /** Rows in the statements that could not be read. */
  unread: number
  /** The names of accounts whose rows did not come in. */
  failed: string[]
}

type Ctx = Parameters<typeof syncFetchedStatement>[0] & { supabase: SupabaseClient; user: { id: string }; log: Logger }

/** Puts the fetched rows on their accounts as a sync of each account does. One that fails leaves the others. */
export async function importNorthmillStatements(ctx: Omit<Ctx, 'userId'>, report: unknown): Promise<NorthmillStatementSummary> {
  const summary: NorthmillStatementSummary = { imported: 0, unread: 0, failed: [] }
  const parsed = statementFiles.safeParse(report), listed = await listFetchAccounts(ctx, 'northmill')
  if (!parsed.success || 'error' in listed) return { ...summary, failed: ['Northmill'] }
  for (const statement of parsed.data.statements) {
    const account = listed.accounts.find(row => row.id === statement.cashAccountId)
    if (!account) continue
    let code = 'error' in statement ? statement.error : null
    if ('file' in statement) try {
      const bytes = Uint8Array.from(Buffer.from(statement.file, 'base64'))
      const outcome = await syncFetchedStatement({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.user.id, log: ctx.log, role: ctx.role },
        { bank: 'northmill', file: bytes.buffer, cashAccountId: account.id })
      if (outcome.ok) {
        summary.imported += outcome.data.imported; summary.unread += outcome.data.unread
        if (statement.balance !== null) await storeFetchedBalance(ctx, 'northmill', String(statement.balance), account.number)
      } else code = outcome.code
    } catch (error) {
      code = error instanceof Error ? error.message : 'SYNC_FAILED'
    }
    if (code) {
      ctx.log.warn('northmill statement not imported', { cashAccountId: account.id, code })
      summary.failed.push(account.name)
    }
  }
  return summary
}
