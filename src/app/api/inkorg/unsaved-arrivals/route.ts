import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readUnsavedArrivals, type UnsavedArrivalsResponse } from '@/lib/inkorg/unsaved-arrivals'
import type { UserUiState } from '@/types'

/**
 * GET /api/inkorg/unsaved-arrivals
 *
 * The files the company's inbox address received in the last 30 days and did
 * not keep (lib/inkorg/unsaved-arrivals.ts): a file the company already had,
 * named with where the earlier copy is, the files past a mail's attachment
 * cap, and the mails refused whole. Only what arrived after the person's own
 * seen mark (user_preferences.ui_state.inbox_unsaved_seen, per company), so
 * the line on both inbox pages shows what is new to them; their "Ok" stores
 * the newest arrival's time through POST /api/user/ui-state. A mark that
 * cannot be read hides nothing.
 *
 * Read only.
 */
export const GET = withRouteContext('inkorg.unsaved_arrivals', async (_request, { supabase, companyId, user }) => {
  const { data: preferences } = await supabase
    .from('user_preferences')
    .select('ui_state')
    .eq('user_id', user.id)
    .maybeSingle()
  const seenUntil = (preferences?.ui_state as UserUiState | null | undefined)?.inbox_unsaved_seen?.[companyId] ?? null
  const unsaved = await readUnsavedArrivals(supabase, companyId, { seenUntil })
  const data: UnsavedArrivalsResponse = { ...unsaved, company_id: companyId }
  return NextResponse.json({ data })
})
