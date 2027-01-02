import { cache } from 'react'
import { getDashboardAuthContext, getDashboardCompanyRole, getDashboardSettings } from './request-context'
import { readBankStateRows } from '@/lib/bank-sync/company-bank-state'
import { whereMigrationImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { filterOpenDeadlines } from '@/lib/deadlines/open'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import type { AiClient, AiConnection } from '@/lib/onboarding/ai-clients'
import { readAiConnection, readFirstTaskClient } from '@/lib/onboarding/ai-clients.server'
import { awaitsAgentQuestionsAnswer, putOffAgentQuestions } from '@/lib/questions/consent'
import { readMoveReceipt, type MoveReceipt } from '@/lib/providers/move-receipt'
import { isConfinedRole } from '@/lib/auth/confined-role'
import { roleMayWrite } from '@/lib/auth/role-may-write'
import { loadLeftAfterKnownPayments, type LeftAfterKnownPayments } from '@/lib/forecast/known-left'
import { listSkattekontoPaymentDue } from '@/lib/worklist'
import { hasSkatteverketOmbudReadAccess } from '@/lib/skatteverket/ombud-access'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import type { UserUiState } from '@/types'

const log = createLogger('hem')

/**
 * Reads the Hem islands share. The islands stream independently and would
 * otherwise run these once each per page load; React cache keys them on
 * their arguments for the length of one request, so whichever island asks
 * first pays and the others reuse the answer. The page itself awaits none of
 * them: one it waited for held up every island, not only the ones that show
 * what it answers. The query reads return the raw query result.
 */
export const readBankConnections = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return readBankStateRows(supabase, companyId)
})

export const countTransactions = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return supabase.from('transactions').select('*', { count: 'exact', head: true }).eq('company_id', companyId)
})

export const countCompletedSieImports = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return whereMigrationImportInPlace(supabase.from('sie_imports').select('*', { count: 'exact', head: true }).eq('company_id', companyId))
})

export const countInboxItems = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return supabase.from('invoice_inbox_items').select('*', { count: 'exact', head: true }).eq('company_id', companyId)
})

/** The next open deadline from `today` on: the same rows /deadlines lists, with the title it shows there. */
export const readNextDeadline = cache(async (companyId: string, today: string) => {
  const { supabase } = await getDashboardAuthContext()
  return filterOpenDeadlines(supabase.from('deadlines').select('title, due_date').eq('company_id', companyId))
    .gte('due_date', today)
    .order('due_date', { ascending: true })
    .limit(1)
    .maybeSingle()
})

/** How many deadlines Hem's block lists. */
const DEADLINES_SHOWN = 4

/** The open deadlines from `today` on, soonest first: the block's rows, the same as readNextDeadline's one. */
export const readNextDeadlines = cache(async (companyId: string, today: string) => {
  const { supabase } = await getDashboardAuthContext()
  return filterOpenDeadlines(supabase.from('deadlines').select('id, title, due_date, tax_deadline_type, tax_period').eq('company_id', companyId))
    .gte('due_date', today)
    .order('due_date', { ascending: true })
    .limit(DEADLINES_SHOWN)
})

/** The next open momsdeklaration from `today` on. */
export const readNextVatDeadline = cache(async (companyId: string, today: string) => {
  const { supabase } = await getDashboardAuthContext()
  return filterOpenDeadlines(supabase.from('deadlines').select('due_date').eq('company_id', companyId))
    .in('tax_deadline_type', ['moms_monthly', 'moms_quarterly', 'moms_yearly'])
    .gte('due_date', today)
    .order('due_date', { ascending: true })
    .limit(1)
    .maybeSingle()
})

/** What has to be paid in to the skattekonto: Hem's Betala row and the tax account block. */
export const readSkattekontoPaymentDue = cache(async (companyId: string) => {
  const { supabase } = await getDashboardAuthContext()
  return listSkattekontoPaymentDue(supabase, companyId)
})

/**
 * What is left in the bank after the known payments, read once per request:
 * PageHeader writes its facts line twice (in the bar, and under it on a
 * phone), and Hem as an overview draws it as a block. Nothing for a role that
 * does not see the bank (a confined role, which is sent off Hem before
 * this anyway), without a balance to start from, or when the read fails: Hem never
 * shows a figure with a part missing.
 */
export const readLeftAfterKnownPayments = cache(async (companyId: string, today: string): Promise<LeftAfterKnownPayments | null> => {
  const role = await getDashboardCompanyRole()
  if (!role || isConfinedRole(role)) return null
  const { supabase } = await getDashboardAuthContext()
  try {
    return await loadLeftAfterKnownPayments(supabase, companyId, today)
  } catch (err) {
    log.warn('left after known payments unavailable', { companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  }
})

/** This person's ui_state for Hem as an overview (its blocks and linked pages). Throws on a failed read: it is not the same as nothing chosen. */
export const readHemUiState = cache(async (userId: string): Promise<UserUiState | null> => {
  const { supabase } = await getDashboardAuthContext()
  const { data, error } = await supabase.from('user_preferences').select('ui_state').eq('user_id', userId).maybeSingle()
  if (error) throw new Error(error.message)
  return (data?.ui_state as UserUiState | null | undefined) ?? null
})

/**
 * Is an agent connected (the checklist's connect step and the kopplingar
 * chip), and which of Claude / ChatGPT / Grok it is when known (the Att göra
 * row's AI action): one read, one answer for every surface. Keyed on the
 * person, not the company: the connection follows the person. Throws on a
 * failed read: guessing "not connected" would re-open the connect step for a
 * connected user.
 *
 * Service role: api_keys' SELECT policy is company_id IN user_company_ids()
 * (20260330130000), so through the user client a key minted companyless
 * (company_id NULL, the connect-before-signup flow) or bound to a company the
 * user has since archived or left is invisible, and the agent would read as
 * not connected for exactly the user who just connected. The query filters on
 * user_id explicitly, so no other user's rows are reachable.
 */
export const readHemAiConnection = cache((userId: string): Promise<AiConnection> =>
  readAiConnection(createServiceClient(), userId),
)

/**
 * The client Hem asks for a first task. A key only proves the sign-in: until
 * an agent has worked, Hem asks for one (Kopplingar chip), and that chip is
 * the page's agent prompt.
 */
export const readHemFirstTaskClient = cache(async (userId: string): Promise<AiClient | null> =>
  readFirstTaskClient(createServiceClient(), userId, await readHemAiConnection(userId)),
)

/**
 * Whether Skatteverket counts as connected for this person in this company:
 * their own active BankID connection, or Accounted as the company's ombud
 * (lib/skatteverket/ombud-access.ts). 'id', never '*': the token columns are
 * withheld from end-user roles.
 */
export const readSkatteverketConnected = cache(async (companyId: string, userId: string): Promise<boolean> => {
  const { supabase } = await getDashboardAuthContext()
  const [{ count }, ombudReadAccess] = await Promise.all([
    supabase
      .from('skatteverket_tokens')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('company_id', companyId)
      .eq('status', 'active'),
    hasSkatteverketOmbudReadAccess(companyId),
  ])
  return (count || 0) > 0 || ombudReadAccess
})

/**
 * Whether Hem asks this person if Accounted's question agent may ask the
 * company (lib/questions/consent.ts, components/dashboard/HemAgentQuestions):
 * only where the question list is switched on, to an owner or admin, while
 * nobody has answered and this person has not put it off. Nothing is read for
 * any other company; the person's ui_state only when the rest holds. A
 * failed ui_state read asks.
 */
export async function asksAboutAgentQuestions(companyId: string, userId: string): Promise<boolean> {
  if (!isCompanyQuestionsEnabled(companyId)) return false
  const [role, { data: settings }] = await Promise.all([getDashboardCompanyRole(), getDashboardSettings()])
  if (!awaitsAgentQuestionsAnswer({ companyId, role, settings })) return false
  const { supabase } = await getDashboardAuthContext()
  const { data } = await supabase.from('user_preferences').select('ui_state').eq('user_id', userId).maybeSingle()
  return !putOffAgentQuestions((data?.ui_state as UserUiState | null | undefined) ?? null, companyId)
}

/**
 * The receipt of the company's move here (lib/providers/move-receipt.ts,
 * components/dashboard/HemMoveReceipt), or null: nothing moved lately, or this
 * person closed it. Not for a read-only member, who can do nothing about what
 * is left. A failed read shows no receipt: one with a part missing would say
 * that something did not come in.
 */
export async function readHemMoveReceipt(companyId: string, userId: string, now: Date): Promise<MoveReceipt | null> {
  if (!roleMayWrite(await getDashboardCompanyRole())) return null
  const { supabase } = await getDashboardAuthContext()
  try {
    return await readMoveReceipt(supabase, companyId, now, async () => {
      const { data, error } = await supabase.from('user_preferences').select('ui_state').eq('user_id', userId).maybeSingle()
      if (error) throw new Error(error.message)
      return (data?.ui_state as UserUiState | null | undefined)?.move_receipt_closed?.[companyId] ?? null
    })
  } catch (err) {
    log.warn('the move receipt could not be read', { companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  }
}
