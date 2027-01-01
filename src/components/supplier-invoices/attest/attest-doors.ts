import type { AnswerWarning } from '@/components/common/outcome-toast'
import type { SupplierInvoiceDecisionFacts } from '@/lib/supplier-invoices/decision-facts'

/** What a door answered, as read. */
export interface DoorAnswer {
  ok: boolean
  status: number
  body: { data?: unknown; error?: { code?: string } | string; warnings?: AnswerWarning[] } | null
}

export async function readAnswer(res: Response): Promise<DoorAnswer> {
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) }
}

export async function send(url: string, method: 'POST' | 'PATCH' | 'PUT', body?: unknown): Promise<DoorAnswer> {
  return readAnswer(
    await fetch(url, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }),
  )
}

/** Invoices per request (the route's own ceiling). */
const FACTS_PER_REQUEST = 100

/** What a yes to each invoice rests on, by id. Throws when it cannot be read. */
export async function fetchDecisionFacts(ids: readonly string[]): Promise<Map<string, SupplierInvoiceDecisionFacts>> {
  const out = new Map<string, SupplierInvoiceDecisionFacts>()
  for (let at = 0; at < ids.length; at += FACTS_PER_REQUEST) {
    const res = await fetch(`/api/supplier-invoices/decision-facts?ids=${ids.slice(at, at + FACTS_PER_REQUEST).join(',')}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const json = (await res.json()) as { data?: Record<string, SupplierInvoiceDecisionFacts> }
    for (const [id, facts] of Object.entries(json.data ?? {})) out.set(id, facts)
  }
  return out
}

export type ApproveAnswer =
  /** The yes is given; `waitsFor` is how many more the invoice needs. */
  | { ok: true; waitsFor: number; warnings: AnswerWarning[] | undefined }
  /** Refused: at the booking, or (`booked`) after it. */
  | { ok: false; booked: boolean; refusal: DoorAnswer }

/** One person's yes to an invoice, booking it first when `book`: the invoice page's own two doors. */
export async function approveInvoice(id: string, book: boolean): Promise<ApproveAnswer> {
  let warnings: AnswerWarning[] | undefined
  if (book) {
    const booked = await send(`/api/supplier-invoices/${id}/book`, 'POST')
    const code = typeof booked.body?.error === 'object' ? booked.body.error.code : null
    // Booked meanwhile is what was asked for.
    if (!booked.ok && code !== 'SI_BOOK_ALREADY_BOOKED') return { ok: false, booked: false, refusal: booked }
    warnings = booked.body?.warnings
  }
  const answer = await send(`/api/supplier-invoices/${id}/approve`, 'POST')
  if (!answer.ok) return { ok: false, booked: book, refusal: answer }
  const left = (answer.body?.data as { attest?: { approved?: boolean; remaining?: unknown[] } } | undefined)?.attest
  return { ok: true, waitsFor: left?.approved === false ? (left.remaining?.length ?? 0) : 0, warnings }
}
