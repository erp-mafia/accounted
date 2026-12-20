/**
 * The text of docs.accounted.se, as the docs site reads it.
 *
 * The site is another repository. It used to hold a copy of every page, and
 * the copy went a month stale. It now fetches this index and one page at a
 * time from /docs/source/ (app/docs/source) and refreshes hourly, so a page
 * added or changed here reaches the site with the next production deploy.
 *
 * One file per page, not one file for all: the pages are several MB
 * together, and the site's framework does not cache a response over 2 MB.
 */

import { createHash } from 'node:crypto'
import { getCanonicalBaseUrl } from '@/lib/api/v1/base-url'
import { API_V1_VERSION } from '@/lib/api/v1/version'
import { ANSLUT_CLAUDE_MD } from './content/anslut-claude'
import { CHANGELOG_MD } from './content/changelog'
import { CLI_MD } from './content/cli'
import { CONNECT_CLAUDE_MD } from './content/connect-claude'
import { COOKBOOK, buildPlaceholderMd } from './content/cookbook'
import { buildErrorReferenceMd } from './content/errors'
import { KOMMANDORAD_MD } from './content/kommandorad'
import { LANDING_MD } from './content/landing'
import { buildReferenceOverviewMd, buildResourcePages } from './content/reference'
import { LISTED_RESOURCES } from './content/reference-resources'
import { VERSIONING_MD } from './content/versioning'
import { WEBHOOKS_MD } from './content/webhooks'
import { DOCS_NAV, FEATURED_REFERENCE_LINKS, type DocsNavLink, type DocsNavSection } from './nav'

export interface DocsSourcePage {
  /** The page's address on the docs site without the leading slash; the start page is `index`. */
  path: string
  title: string
  description: string
  markdown: string
}

export interface DocsSourceIndex {
  /** The commit this deployment was built from; empty outside Vercel. */
  commit: string
  api_version: string
  nav: DocsNavSection[]
  /** The reference pages the start page shows as cards. */
  featured: DocsNavLink[]
  /** `sha256` is the hash of the page's Markdown file, which the docs site repeats on the page it renders. */
  pages: Array<Omit<DocsSourcePage, 'markdown'> & { sha256: string }>
}

/** The app serves these itself, so on the docs site a root-relative link to them would be dead. */
const APP_SERVED_PREFIXES = ['/api/v1/', '/.well-known/'] as const

function withAppAddress(markdown: string): string {
  const base = getCanonicalBaseUrl()
  return APP_SERVED_PREFIXES.reduce((md, prefix) => md.replaceAll(`](${prefix}`, `](${base}${prefix}`), markdown)
}

function navWithAppAddress(): DocsNavSection[] {
  const base = getCanonicalBaseUrl()
  return DOCS_NAV.map((section) => ({
    ...section,
    links: section.links.map((link) =>
      APP_SERVED_PREFIXES.some((prefix) => link.href.startsWith(prefix)) ? { ...link, href: `${base}${link.href}` } : link,
    ),
  }))
}

let cachedPages: DocsSourcePage[] | null = null

/** Every page of docs.accounted.se, links to the app written out in full. */
export function buildSourcePages(): DocsSourcePage[] {
  if (cachedPages) return cachedPages
  const listed = new Set(LISTED_RESOURCES.map((r) => r.slug))
  const pages: DocsSourcePage[] = [
    { path: 'index', title: 'Documentation', description: 'Swedish double-entry bookkeeping as a public REST API for agents and integrations.', markdown: LANDING_MD },
    { path: 'connect-claude', title: 'Connect with Claude', description: 'Connect Accounted to Claude (claude.ai, Claude Desktop, Claude Code) via the MCP server: OAuth 2.1 connector or the npx accounted-mcp stdio bridge.', markdown: CONNECT_CLAUDE_MD },
    { path: 'anslut-claude', title: 'Anslut Claude', description: 'Koppla Accounted till Claude (claude.ai, Claude Desktop, Claude Code) via MCP-servern: OAuth 2.1-connector, Claude Code-plugin eller npx accounted-mcp.', markdown: ANSLUT_CLAUDE_MD },
    { path: 'cli', title: 'Command line (CLI)', description: 'Every Accounted tool from a terminal, a script, or a shell agent such as Claude Code, Codex or Cursor: npm install -g accounted.', markdown: CLI_MD },
    { path: 'kommandorad', title: 'Kommandoraden', description: 'Alla Accounted-verktyg från terminalen, skript och agenter med npm install -g accounted.', markdown: KOMMANDORAD_MD },
    { path: 'webhooks', title: 'Webhooks', description: 'HMAC-signed webhook delivery with at-least-once retries, signature verification, and event types.', markdown: WEBHOOKS_MD },
    { path: 'versioning', title: 'Versioning, idempotency, dry-run', description: 'How API versions are pinned, safe retries via Idempotency-Key, and previewing writes with dry-run.', markdown: VERSIONING_MD },
    { path: 'reference', title: 'API reference', description: 'Every endpoint exposed by the Accounted REST API, grouped by resource.', markdown: buildReferenceOverviewMd() },
    { path: 'errors', title: 'Errors', description: 'Every stable error code returned by the Accounted REST API with status, message, and remediation.', markdown: buildErrorReferenceMd() },
    { path: 'changelog', title: 'Changelog', description: 'Per-version release notes for the Accounted REST API.', markdown: CHANGELOG_MD },
    ...COOKBOOK.map((recipe) => ({
      path: `cookbook/${recipe.slug}`,
      title: recipe.title,
      description: recipe.description,
      markdown: recipe.markdown ?? buildPlaceholderMd(recipe),
    })),
    ...buildResourcePages()
      .filter((page) => listed.has(page.slug))
      .map((page) => ({ path: `reference/${page.slug}`, title: page.label, description: page.description, markdown: page.markdown })),
  ]
  cachedPages = pages.map((page) => ({ ...page, markdown: withAppAddress(page.markdown) }))
  return cachedPages
}

export function buildSourceIndex(): DocsSourceIndex {
  return {
    commit: process.env.VERCEL_GIT_COMMIT_SHA ?? '',
    api_version: API_V1_VERSION,
    nav: navWithAppAddress(),
    featured: FEATURED_REFERENCE_LINKS,
    pages: buildSourcePages().map(({ markdown, ...page }) => ({
      ...page,
      sha256: createHash('sha256').update(markdown, 'utf8').digest('hex'),
    })),
  }
}

/**
 * Every page in one file for an agent that ingests the docs in one call:
 * the concepts, the errors, the reference, each cookbook recipe once, and
 * the changelog last. The sections are separated by `---`.
 */
export function buildLlmsFullMd(): string {
  const pages = buildSourcePages()
  const markdownOf = (path: string): string => {
    const page = pages.find((p) => p.path === path)
    if (!page) throw new Error(`docs page ${path} does not exist`)
    return page.markdown
  }
  const under = (prefix: string): string[] => pages.filter((p) => p.path.startsWith(prefix)).map((p) => p.markdown)
  const sections = [
    ...['index', 'connect-claude', 'anslut-claude', 'cli', 'kommandorad', 'versioning', 'webhooks', 'errors', 'reference'].map(markdownOf),
    ...under('reference/'),
    // Two recipe slugs are aliases that serve another recipe's text, so the
    // same text goes in once.
    ...new Set(under('cookbook/')),
    markdownOf('changelog'),
  ]
  return sections.map((s) => s.trim()).join('\n\n---\n\n')
}
