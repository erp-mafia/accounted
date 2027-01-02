/**
 * Which company a conversation is routed to right now: the one a receipt
 * sent this moment would be filed into. Read-only, so the receipt worker
 * (process-inbound.ts) and anything else that asks get the same answer.
 *
 * The ladder: the conversation's pin (live, and the sender still a member),
 * then the link's default company (still a member), then the sender's only
 * membership. Every membership here means a company that is not archived and
 * a role that takes receipts.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { UNCONFINED_ROLES } from '@/lib/auth/confined-role'
import { createLogger } from '@/lib/logger'
import type { WhatsAppConversation, WhatsAppPhoneLink } from '@/types'
import { hasLivePin } from './conversation'
import { keepsTheBooks } from './keeps-the-books'

const log = createLogger('whatsapp-inbox/routing')

export interface RoutedCompany {
  companyId: string
  /** The step of the ladder that answered. */
  via: 'pin' | 'default' | 'single'
}

/** Live membership: a pin or default pointing at an ARCHIVED company must not
 *  receive receipts (same filter shape as lib/supabase/middleware.ts). Null
 *  when it could not be read. */
export async function isMember(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
): Promise<boolean | null> {
  const { data, error } = await supabase
    .from('company_members')
    .select('company_id, companies!inner(archived_at)')
    .eq('user_id', userId)
    .eq('company_id', companyId)
    // A confined role's membership (lib/auth/confined-role.ts) takes no receipts.
    .in('role', UNCONFINED_ROLES)
    .is('companies.archived_at', null)
    .limit(1)
    .maybeSingle()
  if (error) {
    log.warn('membership read failed during company resolution; will retry', { error: error.message })
    return null
  }
  return data != null
}

/**
 * The company the conversation is routed to, null when there is none (the
 * sender has several companies and neither a pin nor a default), or
 * 'transient_error' when the membership query FAILED: a DB blip must not
 * read as "no memberships".
 */
export async function resolveRoutedCompany(
  supabase: SupabaseClient,
  link: Pick<WhatsAppPhoneLink, 'user_id' | 'default_company_id'> &
    Partial<Pick<WhatsAppPhoneLink, 'company_id' | 'created_by'>>,
  conversation: WhatsAppConversation | null,
  now: Date = new Date(),
): Promise<RoutedCompany | null | 'transient_error'> {
  // A company link files into its one company and nowhere else: no pin, no
  // default, no other membership is ever read for it.
  if (link.company_id) return resolveCompanyLink(supabase, link.company_id, link.created_by ?? null)
  if (!link.user_id) return null

  if (conversation && hasLivePin(conversation, now) && conversation.company_id) {
    const member = await isMember(supabase, link.user_id, conversation.company_id)
    if (member === null) return 'transient_error'
    if (member) return { companyId: conversation.company_id, via: 'pin' }
  }

  if (link.default_company_id) {
    const member = await isMember(supabase, link.user_id, link.default_company_id)
    if (member === null) return 'transient_error'
    if (member) return { companyId: link.default_company_id, via: 'default' }
  }

  const { data: memberships, error: membershipsError } = await supabase
    .from('company_members')
    .select('company_id, companies!inner(archived_at)')
    .eq('user_id', link.user_id)
    // A confined role's membership (lib/auth/confined-role.ts) takes no receipts.
    .in('role', UNCONFINED_ROLES)
    .is('companies.archived_at', null)
  if (membershipsError) {
    log.warn('membership query failed during company resolution; will retry', {
      error: membershipsError.message,
    })
    return 'transient_error'
  }
  const companyIds = [...new Set((memberships ?? []).map((m) => m.company_id as string))]
  if (companyIds.length === 1) return { companyId: companyIds[0], via: 'single' }
  return null
}

/**
 * A company link's company. The link stands on the authority of the member
 * who made it: it files only while they still keep the books of the live
 * company. When they leave or lose the role the link stops (the settings
 * panel shows it stopped) until a bookkeeper sends the customer a new one.
 */
async function resolveCompanyLink(
  supabase: SupabaseClient,
  companyId: string,
  createdBy: string | null,
): Promise<RoutedCompany | null | 'transient_error'> {
  const keeps = await keepsTheBooks(supabase, createdBy, companyId)
  if (keeps === null) return 'transient_error'
  return keeps ? { companyId, via: 'default' } : null
}
