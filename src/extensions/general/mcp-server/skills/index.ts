import type { SupabaseClient } from '@supabase/supabase-js'
import type { Skill } from '@/lib/agent-skills/types'
import { workflowSkills as coreWorkflowSkills } from '@/lib/agent-skills/workflows'
import { kvittojaktenSkills } from '@/lib/agent-skills/workflows/kvittojakten'
import { listAtoms, loadAtomById, loadAtomsAsSkills, loadReferenceById, loadStampedAtoms, type SkillListing } from '@/lib/agent-skills/atoms'
import { loadCompanySkillRows, resolveOwnSkill } from '@/lib/agent-skills/company-skills'
import { loadSkillCatalog, type CatalogOptions } from '@/lib/agent-skills/catalog'
import { buildSkillFile, skillEntry, type McpSkillFile } from './extension'

/** Static workflow skills the server ships with. Tier: 'workflow'. */
export const workflowSkills: Skill[] = [...coreWorkflowSkills, ...kvittojaktenSkills]

/**
 * Resolve a skill by slug. Checks the static workflow array first (synchronous,
 * always available), then the registry: that one atom, not the whole set with
 * every body.
 */
export async function findSkill(slug: string, supabase?: SupabaseClient, companyId?: string | null): Promise<Skill | null> {
  if (slug.startsWith('own/')) return supabase && companyId ? resolveOwnSkill(supabase, companyId, slug) : null
  const wf = workflowSkills.find((s) => s.slug === slug)
  if (wf) return wf
  if (!supabase) return null
  const atom = await loadAtomById(supabase, slug)
  if (atom) return atom
  // Reference children (e.g. "horizontal/swedish-vat/vat-compliance-reference")
  // are excluded from the listed atom set above, so resolve them directly. This
  // is what makes a SKILL.md footer's gnubok_load_skill(<reference id>) work.
  return loadReferenceById(supabase, slug)
}

/** Workflow skills + registry-loaded atoms in one list. `options.creators` adds who saved each own item. */
export async function loadAllSkills(supabase: SupabaseClient, companyId?: string | null, includeAll = false, options: CatalogOptions = {}): Promise<Skill[]> {
  if (companyId) return (await loadSkillCatalog(supabase, companyId, options)).filter((skill) => !skill.draft && (includeAll || skill.active || skill.tier === 'community'))
  const atoms = await loadAtomsAsSkills(supabase)
  return [...workflowSkills, ...atoms]
}

/** loadAllSkills without a company, for a list that shows names and summaries: no body is read. */
export async function listAllSkills(supabase: SupabaseClient): Promise<SkillListing[]> {
  return [...workflowSkills, ...(await listAtoms(supabase))]
}

/** Maps the tool names in a skill's text to the ones a connection is served under. */
type ProjectNames = (text: string) => string

/** The SKILL.md the skills extension serves for a slug of listAllSkills, or null: references and own items are not served there. */
export async function servedSkillFile(slug: string, supabase: SupabaseClient, project: ProjectNames): Promise<McpSkillFile | null> {
  const skill = workflowSkills.find((s) => s.slug === slug) ?? (await loadAtomById(supabase, slug))
  return skill ? buildSkillFile(skill, project) : null
}

type SkillEntry = ReturnType<typeof skillEntry>

/** Entries of skills/list this process has built, per namespace; null for a skill that is not served. */
const servedEntries = new Map<string, Map<string, SkillEntry | null>>()

/**
 * The entries of skills/list, in the order of listAllSkills. An entry carries
 * the digest of the whole SKILL.md, so building one takes the body, but it
 * stays the same until the row changes. Every call asks which atoms are served
 * now and when each last changed, so a withdrawal or an edit shows at once;
 * the bodies are read only when one of those is new to this process.
 *
 * `namespace` names what `project` does: the same one, the same text.
 */
export async function servedSkillEntries(supabase: SupabaseClient, namespace: string, project: ProjectNames): Promise<SkillEntry[]> {
  const built = servedEntries.get(namespace) ?? new Map<string, SkillEntry | null>()
  servedEntries.set(namespace, built)
  const entryOf = (skill: Skill, version: string | undefined): SkillEntry | null => {
    const key = version && `${skill.slug} ${version}`
    const known = key ? built.get(key) : undefined
    if (known !== undefined) return known
    const file = buildSkillFile(skill, project)
    const entry = file ? skillEntry(file) : null
    if (key) built.set(key, entry)
    return entry
  }
  const atomEntries = async (): Promise<Array<SkillEntry | null>> => {
    // Nothing built yet: one read with the bodies, not a list and then the bodies.
    if (built.size > 0) {
      const known = (await listAtoms(supabase)).map((atom) => built.get(`${atom.slug} ${atom.changedAt}`))
      if (known.every((entry) => entry !== undefined)) return known
    }
    return (await loadStampedAtoms(supabase)).map(({ skill, changedAt }) => entryOf(skill, changedAt))
  }
  const atoms = await atomEntries()
  // The workflow skills ship with the process: one version each.
  return [...workflowSkills.map((skill) => entryOf(skill, 'shipped')), ...atoms].filter((entry) => entry !== null)
}

/**
 * own/<id> names a draft of this company: an AI saved it and no person has
 * added it yet, so it is listed but never loads. Every own/ slug that
 * gnubok_load_skill missed in 30 days named a row of the company: 3 drafts,
 * 3 added after the call.
 */
export async function isOwnSkillDraft(supabase: SupabaseClient, companyId: string, slug: string): Promise<boolean> {
  if (!slug.startsWith('own/')) return false
  const rows = await loadCompanySkillRows(supabase, companyId)
  return rows.some((row) => `own/${row.id}` === slug && row.draft === true)
}

/** Words of a guessed slug that say nothing about which skill: tier and path parts. */
const SLUG_NOISE = new Set(['horizontal', 'vertical', 'modifier', 'community', 'workflow', 'own', 'references', 'reference', 'md'])

function slugWords(slug: string): string[] {
  return slug.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !SLUG_NOISE.has(word))
}

/** The same word, or one a stem of the other: "close" and "closing", "invoice" and "invoicing". */
function sameWord(a: string, b: string): boolean {
  let n = 0
  while (n < a.length && n < b.length && a[n] === b[n]) n++
  return n === a.length || n === b.length || n >= 4
}

/**
 * The slugs closest to one no skill has, best first: most words in common,
 * then fewest words besides. Agents guess a slug from a title ("payroll",
 * "month-close") or add or drop a tier prefix ("horizontal/bank-reconciliation",
 * "swedish-vat"); each lands on the skill it meant.
 */
export function closestSkillSlugs(wanted: string, slugs: readonly string[], max = 3): string[] {
  const asked = slugWords(wanted)
  if (asked.length === 0) return []
  return slugs
    .map((slug, index) => {
      const words = slugWords(slug)
      const shared = asked.filter((word) => words.some((other) => sameWord(word, other))).length
      return { slug, index, shared, extra: words.length - shared }
    })
    .filter((candidate) => candidate.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.extra - b.extra || a.index - b.index)
    .slice(0, max)
    .map((candidate) => candidate.slug)
}

export type { Skill, SkillTier } from '@/lib/agent-skills/types'
export { SKILL_MIME_TYPE, SKILL_URI_PREFIX, skillUri, skillSlugFromUri } from '@/lib/agent-skills/types'
export { loadAtomsAsSkills, toSummary, __resetAtomCache } from '@/lib/agent-skills/atoms'
