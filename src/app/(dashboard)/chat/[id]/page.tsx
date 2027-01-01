import { notFound, redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import ChatConversationView from '@/components/agent/ChatConversationView'
import { intentLabelKey } from '@/components/agent/intent-label-keys'
import type { StoredStagedOperation } from '@/types'
import { readWithOperationNumber } from '@/lib/pending-operations/operation-number-read'
import { withoutSealedPersonnummer } from '@/lib/salary/personnummer'
import { getDashboardAuthContext, getDashboardCompanyId } from '../../request-context'
import { leaveWhenChatSwitchedOff } from '../chat-switch'

export const dynamic = 'force-dynamic'

interface PageProps {
  params: Promise<{ id: string }>
}

// /chat/[id]: server-renders the conversation row + ordered messages, then
// hydrates the client AgentChat with them so the user can continue typing
// against the existing conversation_id. The agent loop on the server picks
// up via /api/agent/invoke with conversation_id supplied.
export default async function ChatConversationPage({ params }: PageProps) {
  const { id } = await params
  const [{ supabase, user }, companyId] = await Promise.all([
    getDashboardAuthContext(),
    getDashboardCompanyId(),
  ])
  if (!user) redirect('/login')
  if (!companyId) redirect('/onboarding')
  // The built-in assistant switched off for the company
  // (ASSISTANT_CHAT_ENABLED): no stored conversation is shown, whatever its
  // intent and whether or not the id exists, and nothing is read for it.
  leaveWhenChatSwitchedOff(companyId)

  // Both queries key on the route id, so they run in parallel. The tenant
  // check on the conversation row still gates rendering - when it fails,
  // notFound() throws and the messages result is discarded unrendered.
  const [{ data: conversation }, { data: messages }, staged] = await Promise.all([
    supabase
      .from('agent_conversations')
      .select('id, intent_id, context_ref, title, pinned, archived, last_message_at')
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase
      .from('agent_messages')
      .select('role, content, hidden, created_at')
      .eq('conversation_id', id)
      .order('created_at', { ascending: true }),
    // Proposals this thread staged that are still unanswered, so the approval
    // card comes back on resume rather than the proposal quietly waiting out
    // its expiry in Granskning with nothing here pointing at it.
    // operation_number: the proposal's number ("Förslag 128"), read without
    // it while the column is not there yet.
    readWithOperationNumber((withOperationNumber) => {
      const numbered = () =>
        supabase
          .from('pending_operations')
          .select('id, operation_number, operation_type, title, title_i18n, risk_level, preview_data, params, created_at')
      const query = withOperationNumber
        ? numbered()
        : (supabase
            .from('pending_operations')
            .select('id, operation_type, title, title_i18n, risk_level, preview_data, params, created_at') as unknown as ReturnType<typeof numbered>)
      return query
        .eq('company_id', companyId)
        .eq('status', 'pending')
        .eq('agent_metadata->>conversation_id', id)
        .order('created_at', { ascending: true })
    }),
  ])

  if (!conversation) notFound()
  // An empty list here would silently hide still-open proposals, which is the
  // failure this query exists to prevent: fail loudly instead of quietly
  // rendering a thread that looks like it never staged anything.
  if (staged.error) throw staged.error
  const t = await getTranslations('agent_chat')

  return (
    <ChatConversationView
      conversationId={id}
      intentId={conversation.intent_id}
      contextRef={conversation.context_ref}
      title={conversation.title ?? t(intentLabelKey(conversation.intent_id))}
      rawMessages={(messages ?? []) as { role: string; content: unknown; hidden?: boolean }[]}
      stagedOperations={((staged.data ?? []) as StoredStagedOperation[]).map(withoutSealedPersonnummer)}
    />
  )
}
