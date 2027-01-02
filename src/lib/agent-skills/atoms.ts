/**
 * Atom-registry → MCP skill adapter.
 *
 * The in-app composer (lib/agent/composer/) writes to `agent_atom_registry`;
 * each row points to a SKILL.md body on disk (under `.claude/skills/`). This
 * loader hydrates those rows into `Skill` objects so the existing
 * `gnubok_list_skills` / `gnubok_load_skill` tools can surface them to
 * Claude.ai users with no further work (plan §13 MCP parity).
 *
 * Atom slugs match their registry id verbatim: "horizontal/swedish-vat",
 * "vertical/konsult-it", "modifier/holding-ab". Workflow skills keep their
 * flat slugs ("month-end-close") and never collide with atom slugs.
 *
 * Active state is checked on every load, including reference parents.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Skill, SkillTier } from './types'
import { createLogger } from '@/lib/logger'

const log = createLogger('agent-skills')

interface AtomRegistryRow {
  version?: number
  reviewed_at?: string | null
  id: string
  tier: 'horizontal' | 'vertical' | 'modifier' | 'community'
  title: string | null
  description: string
  sni_prefixes: string[] | null
  body: string | null
  body_path: string
  updated_at?: string
}

// Always query current active rows: withdrawals must affect the next load.

/**
 * When an atom's row last changed: updated_at, which a trigger sets on every
 * update. What is worked out from a body holds until it moves. Absent for a
 * body read from disk (atomBody): that file changes without its row.
 */
interface ChangeStamp {
  changedAt?: string
}

/** A skill as a list shows it. The body, most of the bytes, is read only by who shows or hashes it. */
export type SkillListing = Omit<Skill, 'body'> & ChangeStamp

const LISTING_COLUMNS = 'id, tier, title, description, sni_prefixes, version, reviewed_at, updated_at'

/**
 * An id the database can be asked for. The slug is the caller's text and goes
 * into the read's URL, where one of any length, or one with a NUL in it, fails
 * the read instead of finding nothing. Every id is far shorter than this.
 */
const ASKABLE_ID = /^\P{Cc}{1,200}$/u

/**
 * SKILL.md frontmatter `description` fields are long, keyword-stuffed trigger
 * lists authored for CLI skill-matching: not display copy (the project-accounting
 * atom is ~1,100 chars). `gnubok_list_skills` and `gnubok_get_agent_briefing`
 * surface them as one-line summaries, where the raw string gets truncated
 * mid-sentence by the client. Trim to the first sentence, or a clean word
 * boundary capped at `maxLen` with an ellipsis. The full text always stays
 * available in the skill body (gnubok_load_skill). Idempotent for short input.
 */
export function toSummary(description: string, maxLen = 200): string {
  const text = (description ?? '').trim().replace(/\s+/g, ' ')
  if (text.length <= maxLen) return text
  // Prefer the first sentence when it ends within the cap.
  const firstStop = text.search(/[.!?](\s|$)/)
  if (firstStop !== -1 && firstStop + 1 <= maxLen) return text.slice(0, firstStop + 1)
  // Otherwise cut at the last word boundary before the cap and ellipsize so the
  // truncation is ours (clean) rather than the client's (mid-word).
  const slice = text.slice(0, maxLen)
  const lastSpace = slice.lastIndexOf(' ')
  return `${(lastSpace > 0 ? slice.slice(0, lastSpace) : slice).trimEnd()}…`
}

function atomListing(row: Omit<AtomRegistryRow, 'body' | 'body_path'>): Omit<Skill, 'body'> {
  const sniRoot = row.sni_prefixes?.[0]?.split('.')[0]
  return {
    slug: row.id,
    name: row.title ?? row.id,
    summary: toSummary(row.description),
    description: row.description,
    tags: [row.tier, ...(sniRoot ? [`sni-${sniRoot}`] : [])],
    tier: row.tier as SkillTier,
    version: row.version,
    reviewedAt: row.reviewed_at,
  }
}

/**
 * An atom's body: from the DB, else (outside production only) from disk.
 * Dev convenience: before `npm run skills:generate` has populated the DB, the
 * SKILL.md on disk stands in. In production the body is always seeded by the
 * generated migration, so the fallback is never taken. '' when there is none.
 */
async function atomBody(row: Pick<AtomRegistryRow, 'body' | 'body_path'>): Promise<string> {
  if (row.body) return row.body
  if (process.env.NODE_ENV === 'production') return ''
  // A file that is not there is an atom without a body, as in the DB.
  return readFile(join(process.cwd(), row.body_path), 'utf8').catch(() => '')
}

/**
 * The atoms loadAtomsAsSkills returns, without their bodies: what a list of
 * names and summaries needs. The bodies are 350 KB, read on every connect
 * when a list asked for them.
 *
 * An atom with no body is left out there, so it is left out here: in the query
 * in production, where the DB is the only source of a body. Elsewhere the file
 * on disk may stand in, so the row is listed.
 */
export async function listAtoms(supabase: SupabaseClient): Promise<SkillListing[]> {
  const active = supabase
    .from('agent_atom_registry')
    .select(LISTING_COLUMNS)
    .eq('is_active', true)
    .eq('mcp_exposed', true)
    .is('parent_atom_id', null)
  const { data, error } = await (process.env.NODE_ENV === 'production' ? active.neq('body', '') : active).order('id')
  if (error) throw new Error(`Failed to load atom registry: ${error.message}`)
  return ((data ?? []) as Array<Omit<AtomRegistryRow, 'body' | 'body_path'>>)
    .map((row) => ({ ...atomListing(row), changedAt: row.updated_at }))
}

/**
 * One atom by its exact id, as loadAtomsAsSkills would return it: null when it
 * is unknown, withdrawn, a reference child or without a body.
 */
export async function loadAtomById(supabase: SupabaseClient, id: string): Promise<Skill | null> {
  if (!ASKABLE_ID.test(id)) return null
  const { data, error } = await supabase
    .from('agent_atom_registry')
    .select(`${LISTING_COLUMNS}, body, body_path`)
    .eq('id', id)
    .eq('is_active', true)
    .eq('mcp_exposed', true)
    .is('parent_atom_id', null)
    .maybeSingle()
  if (error) throw new Error(`Failed to load atom ${id}: ${error.message}`)
  if (!data) return null
  const row = data as unknown as AtomRegistryRow
  const body = await atomBody(row)
  if (!body) {
    log.warn('Atom has no body in DB and no on-disk fallback; skipping', { atomId: row.id })
    return null
  }
  return { ...atomListing(row), body }
}

export async function loadAtomsAsSkills(supabase: SupabaseClient): Promise<Skill[]> {
  return (await loadStampedAtoms(supabase)).map((atom) => atom.skill)
}

/** loadAtomsAsSkills with each row's change stamp, read in the same query as the body it stands for. */
export async function loadStampedAtoms(supabase: SupabaseClient): Promise<Array<ChangeStamp & { skill: Skill }>> {
  // `body` is read from the DB (seeded by scripts/generate-skill-bodies.ts): not
  // from disk, so skills load identically on Vercel, Docker, and self-hosted.
  // `mcp_exposed` is the curation kill-switch: only atoms flagged for the MCP
  // surface reach Claude (swarm-* audit skills never become atoms in the first
  // place; this guards against any future row that shouldn't be end-user-loadable).
  const { data, error } = await supabase
    .from('agent_atom_registry')
    .select(`${LISTING_COLUMNS}, body, body_path`)
    .eq('is_active', true)
    .eq('mcp_exposed', true)
    .is('parent_atom_id', null) // list top-level skills only; references resolve via loadReferenceById
    .order('id')

  if (error) {
    throw new Error(`Failed to load atom registry: ${error.message}`)
  }
  if (!data) {
    return []
  }

  const rows = data as unknown as AtomRegistryRow[]
  const out: Array<ChangeStamp & { skill: Skill }> = []

  for (const row of rows) {
    const body = await atomBody(row)
    if (!body) {
      log.warn('Atom has no body in DB and no on-disk fallback; skipping', { atomId: row.id })
      continue
    }
    out.push({ skill: { ...atomListing(row), body }, changedAt: row.body ? row.updated_at : undefined })
  }

  return out
}

/**
 * Resolve a single reference child (parent_atom_id IS NOT NULL) by exact id:  * e.g. "horizontal/swedish-vat/vat-compliance-reference". References are
 * deliberately excluded from `loadAtomsAsSkills` (the listed catalog), so this
 * is the only path that surfaces them; gnubok_load_skill falls back here when a
 * slug isn't a workflow or a top-level atom. Returns null for unknown ids,
 * inactive rows, or rows the curation switch (mcp_exposed) has turned off.
 *
 * Not cached: references load rarely and on demand, so a per-id query is cheaper
 * than holding ~90 reference bodies in the process between calls.
 */
export async function loadReferenceById(
  supabase: SupabaseClient,
  id: string,
): Promise<Skill | null> {
  if (!ASKABLE_ID.test(id)) return null
  const { data, error } = await supabase
    .from('agent_atom_registry')
    .select('id, tier, title, description, sni_prefixes, body, body_path, is_active, mcp_exposed, parent_atom_id, version, reviewed_at')
    .eq('id', id)
    .not('parent_atom_id', 'is', null)
    .maybeSingle()

  if (error) throw new Error(`Failed to load reference ${id}: ${error.message}`)
  if (!data || data.is_active === false || data.mcp_exposed === false) return null
  const { data: parent, error: parentError } = await supabase.from('agent_atom_registry')
    .select('id').eq('id', data.parent_atom_id).eq('is_active', true).eq('mcp_exposed', true).maybeSingle()
  if (parentError) throw new Error(`Failed to check reference parent: ${parentError.message}`)
  if (!parent) return null

  const row = data as AtomRegistryRow & { is_active: boolean; mcp_exposed: boolean }
  let body = row.body ?? ''
  if (!body) {
    // Same dev fallback as loadAtomsAsSkills: before the seed migration runs,
    // read the references/*.md straight off disk. Never taken in production.
    if (process.env.NODE_ENV !== 'production') {
      try {
        body = await readFile(join(process.cwd(), row.body_path), 'utf8')
      } catch {
        // Dev only: no file, no reference, as when the row has no body.
        return null
      }
    }
    if (!body) return null
  }

  return {
    slug: row.id,
    name: row.title ?? row.id,
    summary: toSummary(row.description),
    tags: [row.tier, 'reference'],
    body,
    tier: row.tier as SkillTier,
    version: row.version,
    reviewedAt: row.reviewed_at,
  }
}

/** Test-only: clear the module-level cache so the next call re-queries. */
export function __resetAtomCache(): void {
  // Kept for compatibility with callers that previously reset a process cache.
}
