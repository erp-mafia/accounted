'use client'

import { useEffect, useSyncExternalStore } from 'react'

/**
 * The decision inbox's places as its menu rows show them (Svara 6, Betala 3,
 * …, under Inkorg in the Att göra menu): each place with its count, and the
 * place the page shows. The inbox builds its list in the browser, so it
 * publishes them here and the menu draws what was last published for the
 * company, as need-count.ts does for the rows' totals. Kept for the browser
 * session, so the rows stand at once on a reload.
 */
export interface InboxPlaces {
  places: ReadonlyArray<{ place: string; count: number }>
  /** The place the page shows: its menu row is the open one. */
  shown: string | null
}

const STORAGE_PREFIX = 'accounted:inbox-places:'
const known = new Map<string, InboxPlaces>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function isPlaces(value: unknown): value is InboxPlaces {
  if (!value || typeof value !== 'object') return false
  const { places, shown } = value as Record<string, unknown>
  return (
    Array.isArray(places) &&
    places.every((entry) => entry && typeof entry.place === 'string' && typeof entry.count === 'number') &&
    (shown === null || typeof shown === 'string')
  )
}

function read(companyId: string): InboxPlaces | null {
  const cached = known.get(companyId)
  if (cached) return cached
  try {
    const stored = window.sessionStorage.getItem(STORAGE_PREFIX + companyId)
    const parsed: unknown = stored === null ? null : JSON.parse(stored)
    if (isPlaces(parsed)) {
      known.set(companyId, parsed)
      return parsed
    }
  } catch {
    // Storage may be blocked or hold something else: the rows then live for the page only.
  }
  return null
}

function sameAs(a: InboxPlaces | undefined, b: InboxPlaces): boolean {
  return !!a && a.shown === b.shown && a.places.length === b.places.length && a.places.every((entry, i) => entry.place === b.places[i].place && entry.count === b.places[i].count)
}

/** Publish the places the decision inbox shows for this company. */
export function publishInboxPlaces(companyId: string, value: InboxPlaces): void {
  if (sameAs(known.get(companyId), value)) return
  known.set(companyId, value)
  try {
    window.sessionStorage.setItem(STORAGE_PREFIX + companyId, JSON.stringify(value))
  } catch {
    // See read().
  }
  for (const listener of listeners) listener()
}

/** The decision inbox: publish its places once its list has loaded (`value` null while loading). */
export function usePublishInboxPlaces(companyId: string | null | undefined, value: InboxPlaces | null): void {
  const key = value ? JSON.stringify(value) : null
  useEffect(() => {
    if (companyId && key !== null) publishInboxPlaces(companyId, JSON.parse(key) as InboxPlaces)
  }, [companyId, key])
}

/** The last places the decision inbox published for the company; null when none are known yet. */
export function useInboxPlaces(companyId: string | null | undefined): InboxPlaces | null {
  return useSyncExternalStore(
    subscribe,
    () => (companyId ? read(companyId) : null),
    () => null,
  )
}
