import { NextResponse } from 'next/server'
import type { Extension } from '@/lib/extensions/types'
import { buildProtectedResourceMetadata } from '@/lib/auth/protected-resource-metadata'
import { isForbiddenOrigin, forbiddenOriginResponse } from './origin-guard'
import { registerAgentToolDoorResolver, registerAgentToolLoader } from '@/lib/agent/tools/registry'
import type { AgentTool } from '@/lib/agent/tools/types'
import { currentAppVersion } from '@/lib/reports/app-version'
import { deploymentRefusal } from '@/lib/domains/deployment-refusal'
import { createLogger } from '@/lib/logger'
import { noteCompletionLog } from '@/lib/extensions/completion-log'

const log = createLogger('mcp-server')

/** The host the client called: the Host header, else the URL's own. */
function requestHostname(request: Request): string {
  return request.headers.get('host')?.replace(/:\d+$/, '') ?? new URL(request.url).hostname
}

// lib/init registers every extension on every route, so a static import of
// ./server would load the whole MCP server (every tool and its services) on
// routes that never touch it. Load it on the first MCP request or agent tool
// lookup instead; concurrent callers share one import, a failed one is retried.
type ServerModule = typeof import('./server')
let serverModule: Promise<ServerModule> | null = null
function loadServer(): Promise<ServerModule> {
  serverModule ??= import('./server').catch((err: unknown) => {
    serverModule = null
    throw err
  })
  return serverModule
}

// Make the same tool set available to the in-app chat agent. The chat loop
// (lib/agent/chat/*) dispatches against the core agentToolRegistry so it can
// stay decoupled from this extension's module path. Tools satisfy the
// AgentTool contract structurally: see lib/agent/tools/types.ts.
// Their doors come with them, for the permission shadow in the chat loop.
registerAgentToolLoader(async () => {
  const server = await loadServer()
  registerAgentToolDoorResolver((tool) => server.toolPermissionDoor(tool))
  return server.tools as unknown as AgentTool[]
})

export const mcpServerExtension: Extension = {
  id: 'mcp-server',
  name: 'MCP Server',
  // Build-derived so deploys are distinguishable; '1.0.0' when self-hosted
  // without an inlined commit SHA. Same identifier as serverInfo.version.
  version: currentAppVersion() ?? '1.0.0',

  apiRoutes: [
    {
      method: 'POST',
      path: '/mcp',
      skipAuth: true, // Auth handled via API key in the handler
      handler: async (request: Request) => {
        // MCP spec MUST: validate Origin (DNS-rebinding defense). See origin-guard.ts.
        if (isForbiddenOrigin(request)) return forbiddenOriginResponse()
        // The proxy does not run on this path (PROXY_MATCHER_EXCLUSIONS), so
        // its refusal of a miswired deployment is made here.
        const refusal = deploymentRefusal(requestHostname(request), log)
        if (refusal) return refusal
        const { handleMcpRequest } = await loadServer()
        return handleMcpRequest(request)
      },
    },
    // MCP Streamable HTTP also needs GET for SSE and DELETE for session termination
    {
      method: 'GET',
      path: '/mcp',
      skipAuth: true,
      // This server is stateless and offers no server-initiated SSE stream, so
      // the Streamable HTTP spec requires 405 Method Not Allowed here. Returning
      // 401 (as we previously did) makes spec-compliant clients (Claude
      // connector, Claude Desktop, Cursor) treat the SSE GET as an auth failure
      // and retry-loop: refresh token → re-open GET → 401 → …: which storms
      // the endpoint and churns OAuth key rotation. OAuth discovery is
      // bootstrapped on the POST 401 (WWW-Authenticate), not here.
      handler: async (request: Request) => {
        if (isForbiddenOrigin(request)) return forbiddenOriginResponse()
        // The fixed answer to a spec probe: no log line per call.
        noteCompletionLog(request, { quiet: true })
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { Allow: 'POST, DELETE' },
        })
      },
    },
    {
      method: 'DELETE',
      path: '/mcp',
      skipAuth: true,
      // Stateless: no sessions to terminate
      handler: async (request: Request) => {
        if (isForbiddenOrigin(request)) return forbiddenOriginResponse()
        noteCompletionLog(request, { quiet: true })
        return new Response(null, { status: 204 })
      },
    },
    {
      method: 'GET',
      path: '/mcp/.well-known/oauth-protected-resource',
      skipAuth: true,
      // Endpoint-appended RFC 9728 discovery. Claude.ai's connector setup
      // derives the metadata URL from the server URL and tries both the
      // path-based root form and this one before any 401; a 404 here reads
      // as "Authorization failed". Public by nature: it names the
      // authorization server and nothing tenant-specific.
      handler: async (request: Request) => {
        if (isForbiddenOrigin(request)) return forbiddenOriginResponse()
        return NextResponse.json(await buildProtectedResourceMetadata(request))
      },
    },
  ],

  eventHandlers: [],
}
