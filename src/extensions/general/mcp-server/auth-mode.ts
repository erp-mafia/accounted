/**
 * Per-URL authentication mode for the MCP endpoint.
 *
 * The default is lazy (issue #1814): a client with no token may initialize,
 * list the catalog and call the public documentation tools (public-tools.ts);
 * the first protected call answers 401 + WWW-Authenticate, which the client
 * turns into its Connect prompt.
 *
 * `auth=required` on the endpoint URL makes that URL eager instead: EVERY
 * tokenless request answers the 401 challenge, `initialize` included. Two
 * consumers. claude.ai's two-step "Add custom connector" dialog probes the
 * URL without credentials and pre-fills the Authentication choice from the
 * answer (Anthropic: "Claude checks the URL and pre-fills the authentication
 * settings it detects"). A 200 on that probe is read as "None", an authless
 * server, and a connector added with that default never opens the sign-in
 * when the challenge arrives later. A 401 is the only answer the dialog reads
 * as OAuth (Anthropic: "Claude does not honor a WWW-Authenticate header on a
 * 200 response"), so the links we control (Settings -> API & MCP, the
 * onboarding checklist, both docs pages, the website) carry the flag. Grok's
 * custom-connector dialog behaves the same way: on the lazy URL it lists
 * every tool and never starts OAuth (observed 2026-09-02), so the Grok links
 * carry the flag too. So does the plugin (packages/claude-plugin): claude.ai
 * installs its server as a connector, and on the lazy URL that connector
 * says "No sign-in required" and never signs in.
 *
 * The bare URL keeps lazy authentication for Claude Code, Cursor,
 * ChatGPT developer mode and hand-typed adds, and connector records created
 * before the flag existed are unaffected. Either way the flag only changes the
 * answer to tokenless requests: a caller that holds a token never notices it.
 */
export const AUTH_MODE_QUERY_PARAM = 'auth'
export const AUTH_MODE_REQUIRED = 'required'

export function isEagerAuthRequested(request: Request): boolean {
  return new URL(request.url).searchParams.get(AUTH_MODE_QUERY_PARAM) === AUTH_MODE_REQUIRED
}
