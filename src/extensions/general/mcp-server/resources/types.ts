import type { SupabaseClient } from '@supabase/supabase-js'
import type { ApiKeyScope } from '@/lib/auth/api-keys'

export interface ResourceContext {
  supabase: SupabaseClient
  companyId: string
  userId: string
  scopes: ApiKeyScope[]
  query?: URLSearchParams
}

export interface McpResource {
  uri: string
  name: string
  description: string
  mimeType: string
  /**
   * The tools that read what this resource shows. resources/read needs the
   * scope of every one (TOOL_SCOPE_MAP, assertResourceScopes), so a key
   * reads nothing through a resource that it could not read with a tool.
   * Empty only for a resource that shows no company data.
   */
  tools: readonly string[]
  read: (ctx: ResourceContext) => Promise<unknown>
}
