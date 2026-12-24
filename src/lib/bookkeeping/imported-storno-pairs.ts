import { formatVoucher } from './voucher-series-resolver'

/**
 * An imported storno (an SIE file from another system): two ordinary posted
 * verifikat with no link between them, where the second has exactly the
 * opposite amount on exactly the same accounts. SIE names no storno, so the
 * pair is found by content: the per-account nets mirror each other AND the
 * pair is anchored by either the same entry date or the correcting voucher
 * naming the original ("Korrigering av ver.nr. A177"). The anchor keeps a real
 * payment and a later refund of the same amount (also a mirror) out.
 *
 * Read by the skattekonto (lib/skatteverket/skattekonto-cancelled-entries.ts),
 * where such a pair is no event of Skatteverket's, and by the search for the
 * verifikat that books an open invoice (booked-voucher-candidates.ts), which
 * warns for one.
 */

export interface EntryForCancellation {
  id: string
  entry_date: string
  status: 'draft' | 'posted' | 'reversed' | string
  voucher_series?: string | null
  voucher_number?: number | null
  description?: string | null
  source_type?: string | null
  reverses_id?: string | null
  reversed_by_id?: string | null
  lines: Array<{
    account_number: string
    debit_amount: number | string | null
    credit_amount: number | string | null
  }>
}

function signature(entry: EntryForCancellation, negate: boolean): string {
  const net = new Map<string, number>()
  for (const l of entry.lines) {
    const ore =
      Math.round(Number(l.debit_amount || 0) * 100) - Math.round(Number(l.credit_amount || 0) * 100)
    net.set(l.account_number, (net.get(l.account_number) ?? 0) + ore)
  }
  return Array.from(net.entries())
    .filter(([, v]) => v !== 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([acc, v]) => `${acc}:${negate ? -v : v}`)
    .join('|')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Does `text` name the voucher (series + number, e.g. "A177") as a whole
 * token? A row without a series is shown as series A (formatVoucher), so a
 * correction typed from the screen says "A177"; an imported text from a
 * system without series says "177". Both name it.
 */
function namesVoucher(text: string | null | undefined, entry: EntryForCancellation): boolean {
  if (!text || !entry.voucher_number) return false
  const refs = [formatVoucher(entry)]
  if (!entry.voucher_series) refs.push(String(entry.voucher_number))
  return refs.some((ref) => new RegExp(`(^|[^0-9A-Za-z])${escapeRegExp(ref)}($|[^0-9A-Za-z])`, 'i').test(text))
}

function anchored(a: EntryForCancellation, b: EntryForCancellation): boolean {
  return (
    a.entry_date === b.entry_date ||
    namesVoucher(b.description, a) ||
    namesVoucher(a.description, b)
  )
}

/** An in-app storno, or the verifikat it reversed: the link fields say it. */
export function isLinkedStorno(e: EntryForCancellation): boolean {
  return e.status === 'reversed' || !!e.reverses_id || !!e.reversed_by_id
}

/**
 * The imported storno pairs among `entries`, each as [earlier, later]. Pure:
 * pass every entry with ALL its lines, both halves of a pair included. Pairs
 * are formed one to one, in date then voucher order, so two identical bookings
 * with one storno only lose one of them; entries with storno link fields are
 * never paired.
 */
export function findImportedStornoPairs(entries: EntryForCancellation[]): Array<[string, string]> {
  const open = entries
    .filter((e) => e.status === 'posted' && !isLinkedStorno(e))
    .sort(
      (a, b) =>
        (a.entry_date < b.entry_date ? -1 : a.entry_date > b.entry_date ? 1 : 0) ||
        (a.voucher_number ?? 0) - (b.voucher_number ?? 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
  const sig = new Map(open.map((e) => [e.id, signature(e, false)]))
  const neg = new Map(open.map((e) => [e.id, signature(e, true)]))
  const paired = new Set<string>()
  const pairs: Array<[string, string]> = []
  for (let i = 0; i < open.length; i++) {
    const a = open[i]
    if (paired.has(a.id) || !sig.get(a.id)) continue
    for (let j = i + 1; j < open.length; j++) {
      const b = open[j]
      if (paired.has(b.id)) continue
      if (sig.get(b.id) !== neg.get(a.id)) continue
      if (!anchored(a, b)) continue
      paired.add(a.id)
      paired.add(b.id)
      pairs.push([a.id, b.id])
      break
    }
  }
  return pairs
}
