/**
 * A service client for one server-only decision function, the function run
 * on the pg harness's service role: production's auth.role() reads the role
 * PostgREST puts in request.jwt.claims, while this image's reads only
 * request.jwt.claim.role, which PostgREST no longer sets, so a server-only
 * function refuses every call made over PostgREST here. The decision
 * protocols have their own pg-real suites; the days are read and written over
 * PostgREST, on the member client.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { runAsServiceRole } from '@/tests/pg/setup'

export function serviceRpcOnPg(fn: string): SupabaseClient {
  return {
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name !== fn) throw new Error(`unexpected function ${name}`)
      const params = Object.keys(args)
      try {
        const data = await runAsServiceRole(async (pg) => {
          // Named arguments: Postgres types each parameter from the function's own signature.
          const { rows } = await pg.query<{ result: unknown }>(
            `SELECT public.${fn}(${params.map((param, i) => `${param} => $${i + 1}`).join(', ')}) AS result`,
            params.map((param) => args[param]),
          )
          return rows[0].result
        })
        return { data, error: null }
      } catch (err) {
        return { data: null, error: { message: (err as Error).message } }
      }
    },
  } as unknown as SupabaseClient
}
