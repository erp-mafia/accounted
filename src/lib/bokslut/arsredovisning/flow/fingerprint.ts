/**
 * What a step of the nine-step årsredovisning showed when a person approved
 * it, as a short string (annual_report_step_approvals.fingerprint). The same
 * content gives the same fingerprint in the browser and on the server, and a
 * change to any figure, answer or text gives another, so an approval reads as
 * stale once its step changes.
 *
 * Not a security hash: an approval is a working note and gates nothing. The
 * version prefix lets the content of a step grow without every stored
 * approval silently matching a different shape.
 */

const FINGERPRINT_VERSION = 'v1'

/**
 * JSON with object keys sorted at every depth, so two objects with the same
 * content serialize alike whatever order their keys were built in. Values
 * JSON.stringify leaves out (undefined, functions) are left out here too.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return text === undefined ? 'null' : text
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined && typeof item !== 'function')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}

/** 32-bit FNV-1a over the text's UTF-16 code units, from the given offset basis. */
function fnv1a32(text: string, basis: number): number {
  let hash = basis >>> 0
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** The fingerprint of a value: `v1.` and 16 hex digits from two FNV-1a passes. */
export function fingerprintOf(value: unknown): string {
  const text = canonicalJson(value)
  const first = fnv1a32(text, 0x811c9dc5).toString(16).padStart(8, '0')
  const second = fnv1a32(text, 0x050c5d1f).toString(16).padStart(8, '0')
  return `${FINGERPRINT_VERSION}.${first}${second}`
}
