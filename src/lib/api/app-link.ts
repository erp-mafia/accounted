import { getCanonicalBaseUrl } from '@/lib/api/v1/base-url'

/**
 * A link into the app for the user's browser, for an agent to hand over as
 * it is: absolute on a deployment that knows its origin, else the path alone
 * (a self-host without NEXT_PUBLIC_APP_URL, where getCanonicalBaseUrl would
 * answer localhost, a dead link for a remote user).
 *
 * The page or session route it names authenticates with the user's own
 * Accounted session and carries no token (CASA 2.1.1). It opens for the
 * company that is active in the user's Accounted, like every other page.
 * The MCP file links (extensions/general/mcp-server/file-links.ts) and the
 * operations that answer an app_url build their links with it.
 */
export function appLink(path: string): string {
  // Blank counts as unset: getCanonicalBaseUrl trims it and would answer localhost.
  return process.env.NEXT_PUBLIC_APP_URL?.trim() ? `${getCanonicalBaseUrl()}${path}` : path
}

/**
 * A stored document for the user's browser: GET /api/documents/[id]/inline,
 * with `original=1` for the file itself and not the viewer's preview. The
 * MCP file links (documentAppUrl) and the årsredovisning file links
 * (lib/bokslut/arsredovisning/download-links.ts) answer it.
 */
export function documentAppLink(documentId: string): string {
  return appLink(`/api/documents/${encodeURIComponent(documentId)}/inline?original=1`)
}
