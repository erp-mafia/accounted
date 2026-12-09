import type { JournalEntry } from '@/types'

type DraftForPreview = Pick<JournalEntry, 'fiscal_period_id' | 'voucher_series'>

/**
 * The next-number query for the verifikat a draft becomes when it is posted.
 * commit_journal_entry numbers a draft in its own fiscal period and its own
 * series, COALESCE(voucher_series, 'A'), so the preview asks for exactly
 * those. Asked nothing, the route answers for the company's default series
 * and today's period, which is another verifikat whenever the draft was given
 * a series of its own or is dated in another year.
 */
export function draftVoucherPreviewUrl(entry: DraftForPreview): string {
  const qs = new URLSearchParams({ series: entry.voucher_series || 'A' })
  if (entry.fiscal_period_id) qs.set('period_id', entry.fiscal_period_id)
  return `/api/bookkeeping/voucher-sequences/next?${qs}`
}

/**
 * The predicted voucher ("K5") for the Bokför confirm, or null when there is
 * no prediction. Indicative only: the number is assigned atomically at
 * commit, and the success toast reports the one that landed.
 */
export async function fetchDraftVoucherPreview(entry: DraftForPreview): Promise<string | null> {
  const res = await fetch(draftVoucherPreviewUrl(entry))
  const { data } = await res.json()
  return data?.next != null ? `${data.series}${data.next}` : null
}

/**
 * Opens a preview for one confirm at a time: each call clears the shown
 * preview and asks for the draft's, and only the answer to the latest call
 * is shown. Without that, a draft's preview that lands after the user
 * cancelled and opened another draft (or changed this draft's series)
 * would name the wrong verifikat.
 */
export function draftVoucherPreviewer(show: (voucher: string | null) => void): (entry: DraftForPreview) => void {
  let latest = 0
  return (entry) => {
    const request = ++latest
    show(null)
    fetchDraftVoucherPreview(entry)
      .then((voucher) => {
        if (request === latest && voucher) show(voucher)
      })
      .catch(() => {
        // Safe to ignore: without a preview the confirm shows its generic text, and posting is unaffected.
      })
  }
}
