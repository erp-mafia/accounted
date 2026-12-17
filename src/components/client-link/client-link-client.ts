'use client'

import type { ClientLinkView } from '@/lib/clients/connect-link/view'

/**
 * The browser side of the client connect link's token routes
 * (/api/anslut/<token>/...). Every call carries the sitting cookie the
 * BankID identification set; a refused call throws ClientLinkError with the
 * structured error body, for getErrorMessage.
 */
export class ClientLinkError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`client link call failed: ${status}`)
  }

  /** The structured error's code: the routes answer `{ error: { code, message } }`. */
  get code(): string | null {
    const code = (this.body as { error?: { code?: unknown } } | null)?.error?.code
    return typeof code === 'string' ? code : null
  }
}

export interface IdentifyStarted {
  autoStartToken: string
  qrStartToken: string
  qrStartSecret: string
}

export type IdentifyPoll =
  | { status: 'pending'; hintCode: string | null; qrStartToken: string | null; qrStartSecret: string | null }
  | { status: 'complete'; person: NonNullable<ClientLinkView['person']> }
  | { status: 'failed'; hintCode: string | null }
  | { status: 'cancelled' | 'gone' }

async function call<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/anslut/${encodeURIComponent(token)}/${path}`, {
    ...init,
    headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
    credentials: 'same-origin',
    cache: 'no-store',
  })
  const body = (await res.json().catch(() => null)) as { data?: T } | null
  if (!res.ok) throw new ClientLinkError(res.status, body)
  return body?.data as T
}

export function createClientLinkClient(token: string) {
  return {
    startIdentify: () => call<IdentifyStarted>(token, 'identify/start', { method: 'POST' }),
    pollIdentify: (signal?: AbortSignal) => call<IdentifyPoll>(token, 'identify/poll', { method: 'POST', signal }),
    state: () => call<ClientLinkView>(token, 'state'),
    answer: (pep: boolean, note: string | null) => call<ClientLinkView>(token, 'answer', { method: 'POST', body: JSON.stringify({ pep, note }) }),
    /** The bank step; `bic` is the bank chosen on the link's tiles, null for the bank list. */
    bank: (bic: string | null = null) => call<{ url: string }>(token, 'bank', { method: 'POST', ...(bic ? { body: JSON.stringify({ bic }) } : {}) }),
    skatteverket: () => call<{ already_appointed: boolean; url?: string }>(token, 'skatteverket', { method: 'POST' }),
    checkSkatteverket: () => call<ClientLinkView>(token, 'skatteverket/check', { method: 'POST' }),
    kivra: () => call<{ url: string | null }>(token, 'kivra', { method: 'POST' }),
    checkKivra: () => call<ClientLinkView>(token, 'kivra/check', { method: 'POST' }),
  }
}

export type ClientLinkClient = ReturnType<typeof createClientLinkClient>
