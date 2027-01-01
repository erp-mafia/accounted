import type { SkattekontoLedgerCoverInfo, SkattekontoLedgerTwin } from '@/types/skatteverket'

/** The ledger already holds the event, and how: the three refusals SkattekontoBookDialog answers. */
export type SkattekontoHeld =
  | { kind: 'twin'; twins: SkattekontoLedgerTwin[] }
  | { kind: 'cover'; cover: SkattekontoLedgerCoverInfo | null }
  | { kind: 'direct'; holders: SkattekontoLedgerTwin[] }

export type SkattekontoDraftAnswer =
  | { kind: 'draft'; entryId: string }
  | SkattekontoHeld
  /** Any other refusal, with the route's own body and status for getErrorMessage. */
  | { kind: 'refused'; body: unknown; status: number }

const EVENTS_URL = '/api/extensions/ext/skatteverket/skattekonto/transaktioner'

const list = (value: unknown): SkattekontoLedgerTwin[] => (Array.isArray(value) ? (value as SkattekontoLedgerTwin[]) : [])

/**
 * Asks for an editable draft of a skattekonto event, against the account its
 * rule names. Nothing is booked: the draft opens in Bokföring, where the
 * accounts can be changed first. Throws when the request got no answer.
 */
export async function requestSkattekontoDraft(
  rowId: string,
  options: { voucherSeries?: string | null; duplicateReason?: string | null } = {},
): Promise<SkattekontoDraftAnswer> {
  const body = {
    ...(options.voucherSeries ? { voucher_series: options.voucherSeries } : {}),
    ...(options.duplicateReason ? { allow_duplicate: true, duplicate_reason: options.duplicateReason } : {}),
  }
  const res = await fetch(
    `${EVENTS_URL}/${rowId}/bokfor`,
    Object.keys(body).length > 0
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { method: 'POST' },
  )
  const json = await res.json()
  if (res.ok) return { kind: 'draft', entryId: json.data.entry.id }
  switch (json?.code) {
    case 'LEDGER_TWIN_EXISTS':
      return { kind: 'twin', twins: list(json.ledger_twins) }
    case 'LEDGER_COVER_EXISTS':
      return { kind: 'cover', cover: (json.ledger_cover as SkattekontoLedgerCoverInfo | undefined) ?? null }
    case 'LEDGER_DIRECT_EXISTS':
      return { kind: 'direct', holders: list(json.ledger_direct) }
    default:
      return { kind: 'refused', body: json, status: res.status }
  }
}
