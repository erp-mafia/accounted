import type { CatalogSkill } from '@/lib/agent-skills/catalog'
import type { WorklistCategory } from '@/lib/worklist/types'
import type { SkillUsage } from '@/lib/agent-skills/usage'
import type { AgentsOverview } from '@/lib/agent-skills/agent-bundle'
import type { KnowledgeOption } from '@/lib/agent-skills/knowledge-choices'
import type { CommunityMeta } from '@/lib/agent-skills/community'
import { isCheckable } from '@/lib/agent-skills/agents'
import type { RegistrySkillId } from '@/lib/agent-skills/registry'
import { AI_CLIENTS, aiConnectionFromWire, type AiClient, type AiConnection } from '@/lib/onboarding/ai-clients'
import { catalogHref, type ItemKind, type Presence } from './hues'

/** Reads shared by the Agenter list and an agent's page. */
export type SkillSummary = Omit<CatalogSkill, 'body'>

/**
 * Null when the status is unavailable: a failed read never makes a connected
 * client look disconnected. `connected` is any live agent key, also one that
 * names no client; `clients` is who work can be handed to (AiConnection).
 */
export async function fetchConnections(signal: AbortSignal): Promise<AiConnection | null> {
  try {
    const response = await fetch('/api/ai/connections', { signal })
    if (!response.ok) return null
    const body = (await response.json()) as { data: AiClient[]; agentConnected?: boolean }
    return aiConnectionFromWire(body.data, body.agentConnected)
  } catch {
    // null: unavailable, as the comment above says, never disconnected
    return null
  }
}

/** Dev only: the connection /skills?ai=… simulates (see simulatedClient). */
export function simulatedConnection(client: AiClient): AiConnection {
  return { connected: true, clients: [client] }
}

/**
 * Local development only: /skills?ai=claude (or chatgpt, grok) shows the page
 * as connected without a real MCP connection. Compiled out of production.
 */
export function simulatedClient(): AiClient | null {
  if (process.env.NODE_ENV !== 'development') return null
  const value = new URLSearchParams(window.location.search).get('ai')
  return AI_CLIENTS.find((c) => c.id === value)?.id ?? null
}

/**
 * Dev only: `?todo=1` fakes waiting Att göra work (and a few runs) so the
 * counts and run counters can be seen without writing data.
 */
export function simulatedTodo(): boolean {
  return process.env.NODE_ENV === 'development' && new URLSearchParams(window.location.search).get('todo') === '1'
}

/** The "Att göra" counts; a failed read tags nothing rather than breaking the page. */
export async function readWorklist(url: string): Promise<Partial<Record<WorklistCategory, number>>> {
  if (simulatedTodo()) return { book_transaction: 14, verifikat_missing_document: 3, inbox_document: 2 }
  const response = await fetch(url)
  if (!response.ok) return {}
  return ((await response.json()).data as { counts: Record<WorklistCategory, number> }).counts
}

/** How often each skill was run; a failed read shows no counts. */
export async function readUsage(url: string): Promise<SkillUsage> {
  if (simulatedTodo()) return { bookkeep: { count: 12, last_at: new Date().toISOString() }, 'reconcile-month': { count: 3, last_at: new Date().toISOString() } }
  const response = await fetch(url)
  if (!response.ok) return {}
  return (await response.json()).data as SkillUsage
}

/** Each agent's knowledge, company atoms and connections; a failed read leaves the parts empty. */
export async function readAgents(url: string): Promise<AgentsOverview | null> {
  const response = await fetch(url)
  if (!response.ok) return null
  return (await response.json()).data as AgentsOverview
}

/**
 * The knowledge packs an agent can hold. A failed read throws, like
 * readCatalog: an empty list would read as "this pack does not exist".
 */
export async function readOptions(url: string): Promise<KnowledgeOption[]> {
  const response = await fetch(url)
  if (!response.ok) throw new Error('Knowledge options request failed')
  return (await response.json()).data as KnowledgeOption[]
}

/** One item's own text, as the AI reads it (GET /api/skills?slug=). A failed read throws. */
export async function readBody(url: string): Promise<string> {
  const response = await fetch(url)
  if (!response.ok) throw new Error('Item body request failed')
  return ((await response.json()).data as { body: string }).body
}

export async function readCatalog(url: string): Promise<SkillSummary[]> {
  const response = await fetch(url)
  if (!response.ok) throw new Error('Skills request failed')
  return (await response.json()).data as SkillSummary[]
}


/**
 * How an agent is doing right now, as one line and a presence dot. `aiKnown`
 * is false only when no AI is known to be connected; while the status loads
 * it is null and the line says what the agent itself is doing.
 */
export function agentStatus({ id, aiKnown, overview, waiting, lastAt, t, formatDate }: {
  id: RegistrySkillId
  aiKnown: boolean | null
  overview: AgentsOverview | null | undefined
  waiting: number | undefined
  lastAt: string | undefined
  t: (key: string, values?: Record<string, string | number>) => string
  formatDate: (iso: string) => string
}): { presence: Presence; text: string } | undefined {
  // Only when the agent is stuck (no "12 att göra", no "Redo"): no AI yet, or a connection it cannot work without.
  void waiting; void lastAt; void formatDate
  if (aiKnown === false) return { presence: 'idle', text: t('status_ai_missing') }
  const missing = overview?.agents.find((a) => a.id === id)?.connections.find((c) => isCheckable(c.kind) && c.status === 'missing')
  if (missing) return { presence: 'blocked', text: t('status_needs', { conn: t(`conn_${missing.kind}`) }) }
  return undefined
}

/** The URL segment of an agent: its id, or own-<uuid> for an own agent (own/<uuid> in the API). */
export function agentSegment(agentId: string): string {
  return agentId.startsWith('own/') ? `own-${agentId.slice(4)}` : agentId
}
export function agentIdFromSegment(segment: string): string {
  return segment.startsWith('own-') ? `own/${segment.slice(4)}` : segment
}

/**
 * What the community says about a shared item: its kind, who shared it and
 * its upvotes. The catalog sends it on every community item
 * (src/lib/agent-skills/community.ts, the one definition).
 */
export type { CommunityMeta }
export function communityMeta(skill: SkillSummary): CommunityMeta | null {
  return (skill as SkillSummary & { community?: CommunityMeta }).community ?? null
}
/** A catalog item's type: community items say it, everything else in the catalog is a flow. */
export function kindOf(skill: SkillSummary): ItemKind {
  return communityMeta(skill)?.kind ?? 'workflow'
}

/** The URL segments of the item pages that are not flows: a knowledge pack, or a shared community item. */
export function rulesSegment(atomId: string): string {
  return `kunskap.${atomId.replace('/', '.')}`
}
/** An analysis of Accounted's own (analys-kassaprognos) opens at analys.<slug>. */
export function analysisSegment(slug: string): string {
  return `analys.${slug}`
}
/**
 * Skriv själv's hand-over when knowledge chosen for a new flow did not all
 * save: the flow's page opens on its knowledge (?kunskap=fel) and says so.
 */
export const KNOWLEDGE_FAILED_PARAM = 'kunskap'
export const KNOWLEDGE_FAILED_VALUE = 'fel'
export function withKnowledgeFailed(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${KNOWLEDGE_FAILED_PARAM}=${KNOWLEDGE_FAILED_VALUE}`
}

/** Where a knowledge chip leads: an own knowledge item's page (egen.<id>), else the pack's. */
export function knowledgeHref(base: string, id: string): string {
  return id.startsWith('own/') ? `${base}/egen.${id.slice(4)}` : `${base}/${rulesSegment(id)}`
}

/** An item of the catalogue the company holds itself: one it or its firm wrote, or one its AI saved (a draft). */
export type OwnCatalogItem = SkillSummary & { installations: [{ installation_id: string; scope: 'company' | 'team' }] }

/**
 * Whether a catalogue item is one of the company's own. The catalogue page's
 * Egna and the agent picture's Kunskap panel list the same items by it.
 */
export function isOwnItem(skill: SkillSummary): skill is OwnCatalogItem {
  return skill.tier === 'own' && !!skill.installations[0]
}

/** Where an own item opens: a flow on the flow page (own-<id>), own knowledge and an own analysis on the item page (egen.<id>). */
export function ownItemHref(base: string, slug: string, kind: ItemKind): string {
  return kind === 'workflow' ? `${base}/${agentSegment(slug)}` : knowledgeHref(base, slug)
}

/**
 * "Skriv själv": the new item's own page, empty, on the kind given. The kind
 * goes in ?typ= as the catalogue's addresses spell it (catalogHref), which
 * is what the page reads.
 */
export function createItemHref(base: string, kind: ItemKind): string {
  return catalogHref(`${base}/ny`, kind)
}
export function communitySegment(slug: string): string {
  // community/<name> -> community.<name>: the address accounted.se links to for "Lägg till i Accounted".
  return `community.${slug.replace(/^community\//, '').replaceAll('/', '.')}`
}
