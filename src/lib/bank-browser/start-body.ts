import { z } from 'zod'

/** The optional body of a fetch start: which of the company's accounts, or `discover` to list the bank's accounts and add one. */
const StartBody = z.object({ cash_account_id: z.uuid().optional(), discover: z.literal(true).optional() }).strict()

export async function readFetchStartBody(request: Request): Promise<{ cashAccountId?: string; discover?: true } | null> {
  const text = await request.text().catch(() => null)
  if (text === null) return null
  if (!text.trim()) return {}
  let json: unknown
  try { json = JSON.parse(text) } catch { /* Malformed input is refused by the caller, never treated as an empty start. */ return null }
  const parsed = StartBody.safeParse(json)
  return parsed.success ? { cashAccountId: parsed.data.cash_account_id, discover: parsed.data.discover } : null
}
