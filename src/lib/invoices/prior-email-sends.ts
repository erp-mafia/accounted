import { todayIsoStockholm } from '@/lib/dates/iso'

/** A row of the delivery history, as list_invoice_delivery_summaries returns it. */
export interface PriorEmailSendRow {
  channel: string
  status: string
  sent_at: string | null
}

export interface PriorEmailSends {
  /** How many emails of the document went out. */
  count: number
  /** The day the latest one went out (Stockholm), or null when none did. */
  lastSentOn: string | null
  /** Emails the mail provider gave no clear answer to: the document may have arrived. */
  unconfirmed: number
}

function timeOf(value: string | null): number {
  const parsed = value ? Date.parse(value) : Number.NaN
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

/**
 * How many times a document was already emailed, and on which day last: the
 * email deliveries in its history that went out (status sent, the provider
 * took the mail). A bounce still counts, the mail was sent. A pending one may
 * have arrived and is counted on its own. A failed send reached nobody, and a
 * manual mark or an imported copy was no email by this app.
 *
 * The agent's send staging states it, so a document already emailed is not
 * emailed again unseen. A warning, never a refusal.
 */
export function priorEmailSends(deliveries: readonly PriorEmailSendRow[]): PriorEmailSends {
  const sent = deliveries.filter((delivery) => delivery.channel === 'email' && delivery.status === 'sent')
  let latest: number = Number.NEGATIVE_INFINITY
  for (const delivery of sent) latest = Math.max(latest, timeOf(delivery.sent_at))
  return {
    count: sent.length,
    lastSentOn: Number.isFinite(latest) ? todayIsoStockholm(new Date(latest)) : null,
    unconfirmed: deliveries.filter((delivery) => delivery.channel === 'email' && delivery.status === 'pending').length,
  }
}
