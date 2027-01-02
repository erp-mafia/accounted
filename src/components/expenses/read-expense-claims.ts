/**
 * The company's expense claims as the utlägg forms read them for their
 * suggestions: the owner's name, the cost account and the liability account
 * of last time. Forms that ask at the same moment share one request. Null
 * when the list could not be read, which means no suggestion.
 */
let pending: Promise<unknown[] | null> | null = null

export function readExpenseClaims(): Promise<unknown[] | null> {
  pending ??= fetch('/api/expense-claims')
    .then(async (res) => (res.ok ? ((await res.json()) as { data?: unknown }).data : null))
    .then((rows) => (Array.isArray(rows) ? rows : null))
    .catch(() => null) // a suggestion only: the person fills in the field
    .finally(() => {
      pending = null
    })
  return pending
}
