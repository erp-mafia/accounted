/**
 * Saving what the byrå lets one of its connections do at its clients
 * (connection_limits, migration 20261220194217). The whole set is replaced at
 * once and the change is kept with who made it (set_connection_limits).
 *
 * For the byrå's owners and admins, and for a connection that acts for someone
 * on the byrå's team: a client's own connection is the client's to decide. The
 * limits belong to the agent identity, so they hold when it reconnects with a
 * new key, and they apply at the byrå's clients only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { LIMITABLE_PERMISSIONS, type ConnectionLimitSet } from './access-model'

const limit = {
  paused: z.boolean(),
  levels: z
    .partialRecord(z.enum(LIMITABLE_PERMISSIONS), z.enum(['never', 'propose']))
    .refine((levels) => levels['payroll.read'] !== 'propose', { message: 'payroll.read is never or not limited' }),
}

export const ConnectionLimitsSchema = z
  .object({ ...limit, exceptions: z.array(z.object({ company_id: z.uuid(), ...limit }).strict()).max(500) })
  .strict()
  .refine((set) => new Set(set.exceptions.map((exception) => exception.company_id)).size === set.exceptions.length, {
    message: 'a client has one exception at most',
    path: ['exceptions'],
  })

export type ConnectionLimitsBody = z.infer<typeof ConnectionLimitsSchema>

export type SaveLimitsResult = { kind: 'saved'; limits: ConnectionLimitSet } | { kind: 'not_found' } | { kind: 'foreign_clients'; companyIds: string[] }

/** Throws when a read or the write fails. */
export async function saveConnectionLimits(
  supabase: SupabaseClient,
  service: SupabaseClient,
  input: { teamId: string; keyId: string; userId: string; body: ConnectionLimitsBody },
): Promise<SaveLimitsResult> {
  const { teamId, keyId, userId, body } = input

  const { data: key, error: keyError } = await service.from('api_keys').select('user_id, agent_identity_id').eq('id', keyId).is('revoked_at', null).maybeSingle()
  if (keyError) throw keyError
  const { user_id: personId, agent_identity_id: identityId } = (key ?? {}) as { user_id?: string; agent_identity_id?: string | null }
  if (!personId || !identityId) return { kind: 'not_found' }
  // The person it acts for is on this byrå's team (a service account's key carries its sponsor).
  const { data: member, error: memberError } = await supabase.from('team_members').select('user_id').eq('team_id', teamId).eq('user_id', personId).maybeSingle()
  if (memberError) throw memberError
  if (!member) return { kind: 'not_found' }

  const companyIds = body.exceptions.map((exception) => exception.company_id)
  if (companyIds.length > 0) {
    const clients = await readInSlices<{ id: string }>(companyIds, (slice) => supabase.from('companies').select('id').eq('team_id', teamId).in('id', slice))
    if (clients.error) throw clients.error
    const onTeam = new Set(clients.data.map((client) => client.id))
    const foreign = companyIds.filter((id) => !onTeam.has(id))
    if (foreign.length > 0) return { kind: 'foreign_clients', companyIds: foreign }
  }

  const { error } = await service.rpc('set_connection_limits', {
    p_team_id: teamId,
    p_agent_identity_id: identityId,
    p_actor: userId,
    p_limits: [{ company_id: null, paused: body.paused, levels: body.levels }, ...body.exceptions],
  })
  if (error) throw error
  return {
    kind: 'saved',
    limits: { paused: body.paused, levels: body.levels, exceptions: body.exceptions.map(({ company_id, ...rest }) => ({ companyId: company_id, ...rest })) },
  }
}
