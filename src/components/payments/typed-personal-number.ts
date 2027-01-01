/**
 * Where a typed personnummer waits while its person signs on the bank's own
 * page: this tab's session storage, read on the way back. Nothing is on file
 * for who signs by a link, nor for somebody else at the screen of whoever is
 * logged in, and the bank wants the PSU on the poll as on the start; without
 * this the poll after the return, or a signing given again, would name nobody
 * or the wrong person. Kept under what is signed: the link's token, or the
 * signing. Never the server, never local storage.
 */
const KEPT = 'betala:pn:'

function keyOf(signed: string): string {
  return `${KEPT}${signed.slice(0, 8)}`
}

export function keepTypedPersonalNumber(signed: string, personalNumber: string | null): void {
  if (!personalNumber) return
  try {
    window.sessionStorage.setItem(keyOf(signed), personalNumber)
  } catch {
    // Storage blocked: the person types it again.
  }
}

export function recallTypedPersonalNumber(signed: string): string | null {
  try {
    return window.sessionStorage.getItem(keyOf(signed))
  } catch {
    // Storage blocked: the person types it again.
    return null
  }
}

export function forgetTypedPersonalNumber(signed: string): void {
  try {
    window.sessionStorage.removeItem(keyOf(signed))
  } catch {
    // Nothing kept.
  }
}

/** Every number this tab keeps: nobody is on the way back from the bank's page, so none is asked for again. */
export function forgetTypedPersonalNumbers(): void {
  try {
    const { sessionStorage } = window
    const keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i))
    for (const key of keys) if (key?.startsWith(KEPT)) sessionStorage.removeItem(key)
  } catch {
    // Nothing kept.
  }
}
