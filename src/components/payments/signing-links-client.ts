/**
 * The browser side of the payment signing link (lib/payments/orders/
 * signing-links.ts): the session calls behind Be någon annan signera on
 * Betalningar, and the token calls of the page a firmatecknare opens at
 * /betala/<token>. The token routes answer the same signing shapes as the
 * session routes, so the page drives the same BankIdSigningFlow through a
 * SigningClient bound to its token. The token is the credential: it travels
 * in the path, never in a header or a log line.
 */

import type { SigningClient } from './BankIdSigningFlow'
import { failureEndsPolling } from '@/lib/http/failed-request'
import type { SigningLinkPageData as ServedSigningLinkPage } from '@/lib/payments/orders/signing-links'
import { PaymentsClientError, psuAuthoriserBody, type SigningMethod, type SigningView } from './payments-client'
import { keepTypedPersonalNumber } from './typed-personal-number'

async function send<T>(input: string, init?: RequestInit): Promise<T> {
  const res = await fetch(input, {
    ...init,
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...(init?.headers ?? {}) },
  })
  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (!res.ok) throw new PaymentsClientError(body, res.status)
  return (body as { data: T }).data
}

// ---------------------------------------------------------------------------
// Session: Betalningar
// ---------------------------------------------------------------------------

export interface IssuedSigningLink {
  signing_link_id: string
  url: string
  expires_at: string
  email_sent: boolean
  order_count: number
  total_amount: number
  currency: string
}

/** GET /api/payments/signing-links: an open link, never its token. */
export interface OpenSigningLink {
  signing_link_id: string
  recipient_email: string | null
  payment_order_ids: string[]
  expires_at: string
  created_by: string
  created_at: string
  email_sent: boolean
}

export function issueSigningLink(input: { orderIds: string[]; recipientEmail: string | null; note: string | null }): Promise<IssuedSigningLink> {
  return send<IssuedSigningLink>('/api/payments/signing-links', {
    method: 'POST',
    body: JSON.stringify({ order_ids: input.orderIds, recipient_email: input.recipientEmail, note: input.note }),
  })
}

export function listOpenSigningLinks(): Promise<OpenSigningLink[]> {
  return send<OpenSigningLink[]>('/api/payments/signing-links')
}

export function cancelSigningLink(signingLinkId: string): Promise<{ signing_link_id: string; cancelled: true }> {
  return send<{ signing_link_id: string; cancelled: true }>(`/api/payments/signing-links/${signingLinkId}`, { method: 'DELETE' })
}

/** The open link covering each order, by order id. */
export function openLinksByOrder(links: readonly OpenSigningLink[]): Map<string, OpenSigningLink> {
  const byOrder = new Map<string, OpenSigningLink>()
  for (const link of links) for (const id of link.payment_order_ids) if (!byOrder.has(id)) byOrder.set(id, link)
  return byOrder
}

// ---------------------------------------------------------------------------
// Token: the page at /betala/<token>
// ---------------------------------------------------------------------------

/** What a server from before these leaves out. */
type AbsentFromOlderServers = 'second_signature_here' | 'possible_duplicates'

/** GET /api/betala/:token, and what the page is rendered with on the server: the shape the route answers with, one definition. */
export type SigningLinkPageData = Omit<ServedSigningLinkPage, AbsentFromOlderServers> & Partial<Pick<ServedSigningLinkPage, AbsentFromOlderServers>>

export function signingLinkBase(token: string): string {
  return `/api/betala/${encodeURIComponent(token)}`
}

/** The BankIdSigningFlow's calls through the link's token routes. The link names the orders; the body never does. */
export function createSigningLinkClient(token: string): SigningClient {
  const base = signingLinkBase(token)
  // The link names its orders and its signing: the start route signs them, as the other signatory when the link asks for that.
  const sign = (input: { method: SigningMethod; personalNumber: string | null; psuAuthoriserId?: string | null }) => {
    keepTypedPersonalNumber(token, input.personalNumber)
    return send<SigningView>(`${base}/signing`, {
      method: 'POST',
      body: JSON.stringify({ method: input.method, personal_number: input.personalNumber, ...psuAuthoriserBody(input.psuAuthoriserId) }),
    })
  }
  return {
    verification: false,
    ordersFixed: true,
    // The link fixes the company and the signing, so its 404 (a link expired,
    // cancelled, unknown or long consumed, a signing not the link's) stays a 404.
    pollEnds: failureEndsPolling,
    start: sign,
    secondSignature: sign,
    restart(input) {
      keepTypedPersonalNumber(token, input.personalNumber)
      return send<SigningView>(`${base}/signing/${input.batchId}/restart`, {
        method: 'POST',
        body: JSON.stringify({ method: input.method, personal_number: input.personalNumber, ...psuAuthoriserBody(input.psuAuthoriserId) }),
      })
    },
    poll(input, signal) {
      return send<SigningView>(`${base}/signing/${input.batchId}/poll`, {
        method: 'POST',
        body: JSON.stringify({ personal_number: input.personalNumber, ...psuAuthoriserBody(input.psuAuthoriserId) }),
        signal,
      })
    },
  }
}
