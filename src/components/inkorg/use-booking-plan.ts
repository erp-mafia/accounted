'use client'

import { useEffect, useState } from 'react'
import type { OneClickPlan } from '@/lib/operations/inkorg-one-click'
import type { SellerRegion } from '@/lib/vat/seller-country'

/** What GET /api/inkorg/items/:id/booking-plan answers. */
export interface BookingPlan {
  plan: OneClickPlan
  preview_token: string
}

/** What the person answered on the page, sent with the plan's read and with the booking. */
export interface OneClickAnswers {
  purchase_category?: string
  seller_country?: SellerRegion
}

/** The body of POST /api/inkorg/items/:id/book. */
export interface OneClickBooking extends OneClickAnswers {
  preview_token: string
  transaction_id?: string
}

export const BOOKING_PLAN_URL = (id: string) => `/api/inkorg/items/${id}/booking-plan`
export const BOOK_URL = (id: string) => `/api/inkorg/items/${id}/book`

/** A plan that has not answered in this time holds no editor back any longer. */
export const PLAN_WAIT_MS = 15_000

/**
 * One read of the plan. `answered` gets the plan, or null when the read fails,
 * and null as well once it has taken PLAN_WAIT_MS: a request that hangs must
 * not keep the person from booking by hand. The read goes on, and its plan
 * still counts when it comes. Returns what ends the read.
 */
export function readBookingPlan(url: string, answered: (plan: BookingPlan | null) => void): () => void {
  const controller = new AbortController()
  const late = setTimeout(() => answered(null), PLAN_WAIT_MS)
  fetch(url, { signal: controller.signal })
    .then(async (res) => (res.ok ? (((await res.json()) as { data?: BookingPlan }).data ?? null) : null))
    .catch(() => {
      // No plan is an answer, not a loss: the editors open as they always did, and the booking itself is checked again.
      return null
    })
    .then((plan) => {
      clearTimeout(late)
      if (!controller.signal.aborted) answered(plan)
    })
  return () => {
    clearTimeout(late)
    controller.abort()
  }
}

/**
 * The item's booking plan: what one click books, or what to ask first. Read
 * once per `key` (the item, its revision, the answers), only while
 * `wanted`. No plan is not the person's doing: the answers then open the
 * editors as they always did. `pending` until the read has answered, with a
 * plan or without, PLAN_WAIT_MS at most: an editor opened before it would miss
 * what the plan says.
 */
export function useBookingPlan(
  itemId: string,
  wanted: boolean,
  key: string,
  answers: OneClickAnswers,
): { bookingPlan: BookingPlan | null; pending: boolean } {
  const query = new URLSearchParams(
    Object.entries(answers).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''),
  ).toString()
  const readKey = wanted ? `${key}?${query}` : null
  const [answer, setAnswer] = useState<{ key: string; plan: BookingPlan | null } | null>(null)

  useEffect(() => {
    if (!readKey) return
    return readBookingPlan(`${BOOKING_PLAN_URL(itemId)}${query ? `?${query}` : ''}`, (plan) => setAnswer({ key: readKey, plan }))
    // The key carries the item, its revision and the answers (the query).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readKey])

  if (!readKey) return { bookingPlan: null, pending: false }
  return answer?.key === readKey ? { bookingPlan: answer.plan, pending: false } : { bookingPlan: null, pending: true }
}
