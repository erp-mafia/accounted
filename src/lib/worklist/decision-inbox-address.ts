/**
 * The address of Inkorg, the decision inbox (lib/worklist/decision-inbox.ts),
 * and of a row in it: what the menu, the routes that lead there and the page
 * agree on. Kept apart from the list's logic so the menu, which is on every
 * page, reads an address and nothing more.
 *
 * Pure: no client, no I/O, no React.
 */

import { INTAKE_SOURCE_IDS, type IntakeSourceId } from '@/lib/intake/sources'
import { LIST_SEARCH_KEY, listSortKeys, listViewHref, listViewQuery, type ListSort } from '@/lib/navigation/list-view-query'

/** The inbox's page. */
export const DECISION_INBOX_PATH = '/att-gora'

/** The address parameter that names the open row (its key in the list). */
export const DECISION_INBOX_ROW_PARAM = 'rad'

/** The key of a question's row: a link to the question opens this row. */
export function questionRowKey(questionId: string): string {
  return `q:${questionId}`
}

/** The key of a proposal's row: a link to the proposal opens this row. */
export function proposalRowKey(operationId: string): string {
  return `op:${operationId}`
}

/** The key of the row of an invoice that waits for the person's attest. */
export function attestRowKey(supplierInvoiceId: string): string {
  return `attest:${supplierInvoiceId}`
}

/** The row keys the list makes (to-book.ts and next-step-list.ts): a prefix and an id. */
const ROW_KEY_RE = /^(tx|doc|skv|q|op|attest|si|task|reading):[A-Za-z0-9-]{1,64}$/

/** A row key from an address, or null for anything that is not one. */
export function parseRowKey(raw: string | readonly string[] | null | undefined): string | null {
  const value = (typeof raw === 'string' ? raw : raw?.[0])?.trim()
  return value && ROW_KEY_RE.test(value) ? value : null
}

/** The address parameter that names the tab the list shows (a group's verb, or På väg). */
export const DECISION_INBOX_PLACE_PARAM = 'grupp'

/** The list's places, as the address spells them (next-step-list.ts NEXT_STEP_GROUPS, then På väg). */
const PLACES = ['godkann', 'attestera', 'ratta', 'svara', 'hantera', 'betala', 'koppla', 'bokfor', 'hitta', 'pa_vag'] as const
export type DecisionInboxPlace = (typeof PLACES)[number]

/** A place from an address, or null for anything that is not one. */
export function parsePlace(raw: string | readonly string[] | null | undefined): DecisionInboxPlace | null {
  const value = (typeof raw === 'string' ? raw : raw?.[0])?.trim()
  return (PLACES as readonly string[]).includes(value ?? '') ? (value as DecisionInboxPlace) : null
}

/** The address parameter that names the way in the list shows rows from (a door: Gmail, Kivra, an upload). */
export const DECISION_INBOX_SOURCE_PARAM = 'kalla'

/** A way in from an address (a door, or one mailbox as "mailbox:<address>"), or null for anything that is not one. */
export function parseSource(raw: string | readonly string[] | null | undefined): IntakeSourceId | `mailbox:${string}` | null {
  const value = (typeof raw === 'string' ? raw : raw?.[0])?.trim()
  if (value && /^mailbox:[^\s@:]+@[^\s@:]+\.[^\s@:]+$/.test(value)) return value.toLowerCase() as `mailbox:${string}`
  return (INTAKE_SOURCE_IDS as readonly string[]).includes(value ?? '') ? (value as IntakeSourceId) : null
}

/** The address parameter that names an inbox item to open: the row it stands in, once the list is read. */
export const DECISION_INBOX_ITEM_PARAM = 'dokument'

/** An inbox item's id from an address, or null for anything that is not one. */
export function parseItemId(raw: string | readonly string[] | null | undefined): string | null {
  const value = (typeof raw === 'string' ? raw : raw?.[0])?.trim()
  return value && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : null
}

/** The address parameter that names a fold to show unfolded (next-step-list.ts RowFold): a feed's, a portal's or the previous system's rows. */
export const DECISION_INBOX_FOLD_PARAM = 'samlat'

/** A fold's key from an address, or null for anything that is not one. */
export function parseFoldKey(raw: string | readonly string[] | null | undefined): string | null {
  const value = (typeof raw === 'string' ? raw : raw?.[0])?.trim()
  return value && /^(feed|portal|prev):[A-Za-z0-9-]{1,64}$/.test(value) ? value : null
}

/** A portal's part of a fold's key: its name in lower-case letters, digits and hyphens. */
export function portalFoldId(vendor: string): string {
  const id = vendor
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return id || 'portal'
}

/**
 * Where an address of Inkommande (/inkorg, lib/inkorg/flag.ts) leads where
 * the decision inbox is the company's one inbox: an item in focus
 * (?fokus=<id>) opens the row it stands in, Saknar underlag (?view=missing)
 * is Hitta, one portal's view (?view=portal:<name>) is Hitta with that
 * portal's purchases unfolded, a door's view (?view=door:<id>) lists that
 * door's rows, and anything else the list.
 */
export function decisionInboxHrefFromInkorg(query: Readonly<Record<string, string | string[] | undefined>>): string {
  const first = (key: string) => {
    const value = query[key]
    return typeof value === 'string' ? value : value?.[0]
  }
  const params = new URLSearchParams()
  const focus = first('fokus')
  const item = focus && focus !== 'forsta' ? parseItemId(focus) : null
  if (item) params.set(DECISION_INBOX_ITEM_PARAM, item)
  const view = first('view') ?? ''
  if (view === 'missing' || view.startsWith('portal:')) params.set(DECISION_INBOX_PLACE_PARAM, 'hitta')
  const portal = view.startsWith('portal:') ? view.slice('portal:'.length).trim() : ''
  if (portal) params.set(DECISION_INBOX_FOLD_PARAM, `portal:${portalFoldId(portal)}`)
  const door = view.startsWith('door:') ? parseSource(view.slice('door:'.length)) : null
  if (door) params.set(DECISION_INBOX_SOURCE_PARAM, door)
  const search = params.toString()
  return search ? `${DECISION_INBOX_PATH}?${search}` : DECISION_INBOX_PATH
}

/**
 * The address parameter that names the row to open when the one named by
 * DECISION_INBOX_ROW_PARAM has left the list: a page opened from a row (the
 * booking screen) returns with both, and once the row is booked the next one
 * opens, as Inkommande steps to the next item.
 */
export const DECISION_INBOX_NEXT_PARAM = 'nasta'

/** The inbox's address, with a row open when one is named, the row after it for when it has left, and the search and the sort it was listed by. */
export function decisionInboxHref(rowKey?: string | null, nextKey?: string | null, search = '', sort: ListSort<string> | null = null): string {
  const key = parseRowKey(rowKey)
  if (!key) return DECISION_INBOX_PATH
  const params = new URLSearchParams({ [DECISION_INBOX_ROW_PARAM]: key })
  const next = parseRowKey(nextKey)
  if (next && next !== key) params.set(DECISION_INBOX_NEXT_PARAM, next)
  return listViewHref(DECISION_INBOX_PATH, listViewQuery(params.toString(), { [LIST_SEARCH_KEY]: search, ...listSortKeys(sort) }))
}

/**
 * The address parameter that keeps a proposal's full review (/pending/[id])
 * where the inbox is switched on: Att godkänna's own walk, and the inbox's way
 * to a proposal it does not decide in its pane (a daily batch, a proposal no
 * longer in its list). Without it the address opens the proposal's row in the
 * inbox.
 */
export const PROPOSAL_REVIEW_PARAM = 'granska'

/** A proposal's full review on Att godkänna's page, kept there with the inbox switched on. */
export function proposalReviewHref(operationId: string): string {
  return `/pending/${encodeURIComponent(operationId)}?${PROPOSAL_REVIEW_PARAM}=1`
}

/** Whether an address to a proposal asks for its full review rather than its row in the inbox. */
export function wantsProposalReview(query: Readonly<Record<string, string | string[] | undefined>>): boolean {
  return query[PROPOSAL_REVIEW_PARAM] !== undefined
}

/** Where a link to one proposal leads with the inbox switched on: its row, open. */
export function proposalInInboxHref(operationId: string): string {
  return decisionInboxHref(proposalRowKey(operationId))
}
