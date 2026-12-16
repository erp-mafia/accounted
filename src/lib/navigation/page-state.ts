/**
 * A stored view preference read back: ok false when there is none or it does not fit the page
 * (malformed JSON, another type, or a shape `validate` refuses).
 */
export function readStoredPageState<T>(raw: string | null, initial: T, validate?: (value: unknown) => value is T): { ok: true; value: T } | { ok: false } {
  if (raw === null) return { ok: false }
  let saved: unknown
  try { saved = JSON.parse(raw) } catch { return { ok: false } }
  if (initial instanceof Set) return Array.isArray(saved) ? { ok: true, value: new Set(saved) as T } : { ok: false }
  if (saved === null) return initial === null ? { ok: true, value: saved as T } : { ok: false }
  // A preference with its own shape (an account range) checks it: a well-formed but foreign
  // object must not reach the page, where it would throw while rendering.
  if (validate) return validate(saved) ? { ok: true, value: saved } : { ok: false }
  if (initial === null) return typeof saved === 'object' && !Array.isArray(saved) ? { ok: true, value: saved as T } : { ok: false }
  return typeof saved === typeof initial && Array.isArray(saved) === Array.isArray(initial) ? { ok: true, value: saved as T } : { ok: false }
}

/** Decode view preferences defensively; storage must never prevent opening a page. */
export function decodePageState<T>(raw: string | null, initial: T, validate?: (value: unknown) => value is T): T {
  const stored = readStoredPageState(raw, initial, validate)
  return stored.ok ? stored.value : initial
}

export interface PageStateStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/**
 * The per-tab memory behind usePageState, without React. Only a value someone chose (or one read
 * back from storage) is remembered: a key nobody set answers each caller's own default, so a
 * card that mounts open later is not held to the default an earlier mount had.
 */
export function createPageStateStore(storage: () => PageStateStorage | null) {
  const values = new Map<string, unknown>()
  // Keys whose storage was read and held nothing: storage is not read again on every render.
  const unset = new Set<string>()
  const listeners = new Set<() => void>()

  function read<T>(key: string, initial: T, validate?: (value: unknown) => value is T): T {
    if (values.has(key)) {
      const value = values.get(key)
      return !validate || validate(value) ? value as T : initial
    }
    if (unset.has(key)) return initial
    let raw: string | null = null
    try { raw = storage()?.getItem(key) ?? null } catch { /* Disabled storage only loses the view preference. */ }
    if (raw === null) {
      unset.add(key)
      return initial
    }
    const stored = readStoredPageState(raw, initial, validate)
    // A stored value the page cannot use counts as none.
    if (!stored.ok) {
      unset.add(key)
      return initial
    }
    values.set(key, stored.value)
    return stored.value
  }

  function write<T>(key: string, value: T, persist: boolean): void {
    values.set(key, value)
    unset.delete(key)
    if (persist) {
      try { storage()?.setItem(key, JSON.stringify(value instanceof Set ? [...value] : value)) } catch { /* Memory still preserves back navigation. */ }
    }
    listeners.forEach((listener) => listener())
  }

  function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  return { read, write, subscribe }
}

/** A saved account range: both ends strings (empty for an open end). */
export function isAccountRange(value: unknown): value is { from: string; to: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const range = value as Record<string, unknown>
  return typeof range.from === 'string' && typeof range.to === 'string'
}

/**
 * The default a page-state key falls back to, held stable for that key (the
 * external store compares snapshots by identity) and replaced when the key
 * changes: a key that moves on (another account's range) must not keep the
 * default the hook first mounted with.
 */
export function createKeyedFallback<T>() {
  let held: { key: string; value: T } | null = null
  return (key: string, initial: T): T => {
    if (held === null || held.key !== key) held = { key, value: initial }
    return held.value
  }
}
