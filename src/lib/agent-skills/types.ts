/**
 * Skills over MCP: domain-knowledge bodies the server ships alongside tools.
 *
 * Two flavors live behind the same interface:
 *
 *  - **workflow** skills are static Markdown documents the server ships
 *    alongside tools (month-end close, VAT review, year-end, invoicing,
 *    payroll). They document *how* to compose Accounted tools for a real-world
 *    workflow.
 *  - **horizontal / vertical / modifier** atoms are loaded dynamically from
 *    `agent_atom_registry`: the same atoms the in-app composer assembles for
 *    a company. Exposing them here gives Claude.ai parity with the in-app
 *    surface (plan §13 MCP parity).
 *
 * Agents call `gnubok_list_skills` to discover, then `gnubok_load_skill(slug)`
 * to read a single body. Atom slugs match their registry id verbatim
 * (e.g. "vertical/konsult-it", "modifier/holding-ab").
 *
 * Forward-compatible: when MCP adds a native `skills/list` primitive, the
 * Skill interface and bodies migrate without changes.
 */

import type { Creator } from '@/lib/attribution/person-names'

export type SkillTier = 'workflow' | 'horizontal' | 'vertical' | 'modifier' | 'community' | 'own'

/**
 * Pre-conditions a skill needs to be relevant to a company. `gnubok_list_skills`
 * filters out skills whose applicability doesn't match the current company by
 * default: agents get a focused list. Pass `include_all: true` on the tool
 * call to bypass the filter when needed.
 *
 * Each condition is optional and ANDed, and evaluated only by
 * `skillAppliesToCompany` (./applicability.ts):
 *  - `entity_type: 'AB'` shows the skill only for an aktiebolag
 *  - `entity_type: 'EF'` shows it only for an enskild firma
 *  - `entity_type: 'both'` shows it for every legal form, ideell förening included
 *  - `requires: ['employees']` hides the skill until the company has ≥ 1 employee
 *  - `requires: ['vat_registered']` hides it for non-VAT-registered companies
 *
 * The tags are short codes, not the stored form (`aktiebolag`,
 * `enskild_firma`): never compare them to `entity_type` directly.
 *
 * Workflow skills that are universal (e.g. invoicing-rules) leave applicability
 * undefined and are always shown.
 */
export interface SkillApplicability {
  entity_type?: 'AB' | 'EF' | 'both'
  requires?: ('employees' | 'vat_registered')[]
}

export interface Skill {
  version?: number
  reviewedAt?: string | null
  source?: 'accounted' | 'community' | 'own'
  /** For own items: a flow, knowledge or an analysis. */
  itemKind?: 'workflow' | 'rules' | 'analysis'
  /** For own items, when the caller asked for it: who saved it (never an e-mail). */
  createdBy?: Creator | null
  /** URL-safe id, used in tool args and resource URIs. Workflow skills use a
   *  flat slug ("month-end-close"); atoms use their tier-prefixed registry id
   *  ("vertical/konsult-it"). */
  slug: string
  /** Display name (e.g. "Month-End Close"). */
  name: string
  /** One-line summary used by gnubok_list_skills. */
  summary: string
  /** An atom's full SKILL.md description (the trigger text a host matches a
   *  task against); the MCP skills extension serves it where present, and
   *  `summary` otherwise. */
  description?: string
  /** Tags for filtering (e.g. ['monthly', 'vat', 'reconciliation']). */
  tags: string[]
  /** Full skill body as Markdown. */
  body: string
  /** Where the skill comes from: static workflow or a registry-loaded atom. */
  tier: SkillTier
  /** Optional company-context filter applied by gnubok_list_skills. */
  applicability?: SkillApplicability
}

export const SKILL_MIME_TYPE = 'text/markdown' as const

/** Resource URI prefix for skills exposed via resources/read. */
export const SKILL_URI_PREFIX = 'Accounted://skill/' as const

/** Build a resource URI for a skill. Slugs with slashes (atom ids) are
 *  URL-encoded so the URI remains well-formed. */
export function skillUri(slug: string): string {
  return `${SKILL_URI_PREFIX}${encodeURIComponent(slug)}`
}

export function skillSlugFromUri(uri: string): string | null {
  if (!uri.startsWith(SKILL_URI_PREFIX)) return null
  const raw = uri.slice(SKILL_URI_PREFIX.length)
  if (!raw) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    // Not percent-encoded as skillUri writes it: the raw slug, which the
    // lookup then finds or does not.
    return raw
  }
}
