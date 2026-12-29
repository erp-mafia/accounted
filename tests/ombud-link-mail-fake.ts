/**
 * What mailing the ombud link reads and writes, in memory: the sender, the
 * company and its members, and idempotency_keys with the claim the real
 * function makes (tests/idempotency-fake.ts). For the tests of
 * src/lib/email/send-ombud-link.ts and of the routes that use it.
 *
 * The fake's rows are created on 1 January 2026, so a test that counts them
 * sets its clock to that day (KEYS_DAY).
 */
import { createIdempotencyKeysFake } from './idempotency-fake'
import { createTableMockSupabase } from './helpers'

export const KEYS_DAY = new Date('2026-01-01T12:00:00Z')

export interface FakeMember {
  id: string
  email: string
  full_name?: string | null
  locale?: string | null
}

export function ombudLinkMailWorld(options: { companyName?: string; byra?: string; members?: FakeMember[]; confirmed?: boolean } = {}) {
  const members = options.members ?? [{ id: 'user-1', email: 'kim@example.com', full_name: 'Kim Holm' }]
  const keys = createIdempotencyKeysFake()
  const eqOf = (calls: { method: string; args: unknown[] }[], column: string) =>
    calls.find((call) => call.method === 'eq' && call.args[0] === column)?.args[1]
  const db = createTableMockSupabase({
    companies: { data: { name: options.companyName ?? 'Testbolaget AB', team_id: options.byra ? 'team-1' : null } },
    company_settings: { data: { is_sandbox: false } },
    company_members: { data: members.map((member) => ({ user_id: member.id })) },
    team_members: { data: options.byra ? { team_id: 'team-1', teams: { name: options.byra, kind: 'byra' } } : null },
    // One person by id (who asks), or the members' addresses (whose language).
    profiles: (calls) => {
      const id = eqOf(calls, 'id')
      return { data: id ? (members.find((member) => member.id === id) ?? null) : members.map(({ id, email }) => ({ id, email })) }
    },
    user_preferences: (calls) => ({ data: { locale: members.find((member) => member.id === eqOf(calls, 'user_id'))?.locale ?? null } }),
  })
  const service = {
    from: (table: string) => (table === 'idempotency_keys' ? keys.table() : db.supabase.from(table)),
    rpc: keys.rpc,
    auth: {
      admin: {
        getUserById: async (id: string) => {
          const member = members.find((one) => one.id === id)
          const user = member ? { email: member.email, email_confirmed_at: options.confirmed === false ? null : '2025-01-01T00:00:00Z' } : null
          return { data: { user }, error: null }
        },
      },
    },
  }
  return { service: service as never, db, keys }
}
