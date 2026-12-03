import { NextResponse } from 'next/server'
import { resolveDiscoveryBaseUrl } from '@/lib/api/v1/base-url'

/**
 * RFC 8414: OAuth 2.0 Authorization Server Metadata.
 * Tells MCP clients where the authorize/token endpoints are.
 *
 * The issuer reflects the request host when this deployment serves it (see
 * resolveDiscoveryBaseUrl): clients that connected via the legacy
 * app.gnubok.se domain or a byrå's brand domain must see a self-consistent
 * issuer there, or their issuer validation fails.
 */
export async function GET(request: Request) {
  const appUrl = await resolveDiscoveryBaseUrl(request)

  return NextResponse.json({
    issuer: appUrl,
    authorization_endpoint: `${appUrl}/api/mcp-oauth/authorize`,
    token_endpoint: `${appUrl}/api/mcp-oauth/token`,
    registration_endpoint: `${appUrl}/api/mcp-oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    // What the token endpoint does (lib/auth/oauth-client-auth.ts): a public
    // client sends no credentials and PKCE binds its code; a partner client
    // that holds a secret authenticates with it in the Authorization header
    // or the form body. Basic is the method RFC 6749 section 2.3.1 requires
    // of a server that issues secrets. The register endpoint still answers
    // every dynamic registration as a public client ('none').
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    // RFC 7009 (app/api/mcp-oauth/revoke): the same client authentication
    // as the token endpoint.
    revocation_endpoint: `${appUrl}/api/mcp-oauth/revoke`,
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    // Client ID Metadata Documents (MCP auth spec 2025-11-25) are deliberately
    // NOT advertised yet. Advertising the flag makes Claude.ai, Claude Code
    // and Codex send an HTTPS URL as client_id, and the spec then expects the
    // authorization server to fetch that document and match redirect_uri
    // exactly against its redirect_uris. Our authorize endpoint validates
    // redirect_uri against the user-bound allowlist (lib/auth/oauth-allowlist.ts)
    // and never fetches client metadata, so advertising CIMD would claim a
    // check we do not perform. The stateless register endpoint makes DCR
    // free for us, so nothing is lost by waiting: add the flag together with
    // an SSRF-safe, cached CIMD fetch and exact redirect matching.
    // RFC 9207: the authorize endpoint includes `iss` in every authorization
    // response (success and error) so clients can detect mix-up attacks.
    authorization_response_iss_parameter_supported: true,
    // Only the coarse `mcp` marker, as in the protected-resource document
    // (lib/auth/protected-resource-metadata.ts): the user picks the grant on
    // the consent page. Clients that request whatever this list holds (Grok,
    // Gemini) used to echo the read scopes listed here, and /authorize takes
    // an explicit request as the consent ceiling, so every such connection
    // was read-only. Granular scopes are still accepted when requested
    // explicitly; write and approve scopes stay unlisted because enumerating
    // them in public discovery aids scope-escalation reconnaissance (CC6.1).
    scopes_supported: ['mcp'],
  })
}
