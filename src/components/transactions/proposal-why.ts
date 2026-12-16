'use client'

import { useTranslations } from 'next-intl'
import { reverseChargeBoxDispute, statedVatOf, whyKeyFor, type BookingProposal } from '@/lib/bookkeeping/proposal'

/**
 * The one-line why behind a proposal, in the viewer's language: the same
 * words on the review header, under the drawer's chip and on the Bokförd
 * toast of a booking that skipped the review. A proposal the assistant's
 * read puts in another reverse-charge box says so, which is why its Bokför
 * opens the review (accounted#37). So does a learned pair whose
 * reverse-charge box nothing confirms (reverse_charge_box_unconfirmed), one
 * that repeats the box it was last booked in (remembered_reverse_charge_kind), and
 * a learned counterpart whose moms is no one rate (vat_unknown): it books no
 * moms of its own, so the underlag's moms is stated in the review. A saved
 * fact's account without one catalog template says the fact names no moms.
 */
export function useProposalWhy(): (p: BookingProposal) => string {
  const t = useTranslations('tx_quick_review')
  return (p) => {
    const why = whyKeyFor(p)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const base = t(why.key as any, why.values)
    // Unknown moms first; a disputed or unconfirmed box still follows it. A
    // refund of a personbil hire states the share it takes back instead.
    const text = statedVatOf(p) !== undefined
      ? `${base} · ${t('rec_why_refund_vat_share')}`
      : p.vat_unknown
      ? `${base} · ${t(p.source === 'memory' ? 'rec_why_memory_vat' : 'rec_why_vat_unknown')}`
      : base
    if (reverseChargeBoxDispute(p)) return `${text} · ${t('rec_why_box_disputed')}`
    if (p.remembered_reverse_charge_kind) return `${text} · ${t('rec_why_box_remembered')}`
    return p.reverse_charge_box_unconfirmed ? `${text} · ${t('rec_why_box_unconfirmed')}` : text
  }
}
