/**
 * Whether the aktiebok suggests a fåmansföretag (IL 56 kap. 2 §): four or
 * fewer delägare together hold more than half of the votes. The aktiebok
 * only knows the holders; IL counts close relatives (närstående) as one
 * delägare, looks through companies to the people who own them, and has a
 * second test (an independent business area run by one delägare). So the
 * aktiebok only suggests an answer; the person confirms it per inkomstår,
 * and the confirmed answer is what KU31 field 061 or 062 uses.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { replayShareRegister, ShareRegisterError, summarizeHoldings } from '../register-state'
import { loadShareClasses, loadShareEvents } from '../share-register'

export interface FamansHolder {
  party_id: string
  votes: number
}

export interface FamansDerivation {
  /** True when the four largest holders by votes hold more than half of the votes. */
  derived: boolean
  /** Their share of the votes, in percent (two decimals). */
  top_four_votes_pct: number
  holders: number
}

export function deriveFamansforetag(holders: readonly FamansHolder[]): FamansDerivation {
  const total = holders.reduce((n, h) => n + h.votes, 0)
  if (total <= 0) return { derived: false, top_four_votes_pct: 0, holders: 0 }
  const topFour = [...holders].sort((a, b) => b.votes - a.votes).slice(0, 4).reduce((n, h) => n + h.votes, 0)
  const pct = roundOre((topFour / total) * 100)
  return { derived: topFour * 2 > total, top_four_votes_pct: pct, holders: holders.length }
}

/**
 * Whether the aktiebok as it stands today suggests a fåmansföretag, read with
 * the caller's client: the company's AI is given the Fåmansbolag knowledge on
 * it (agent-skills/profile-knowledge). An empty register suggests nothing, and
 * so does one whose entries do not replay: the share register page names that
 * problem. A failed read throws.
 */
export async function aktiebokSuggestsFamansforetag(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const [classes, events] = await Promise.all([loadShareClasses(supabase, companyId), loadShareEvents(supabase, companyId)])
  if (events.length === 0) return false
  let replay: ReturnType<typeof replayShareRegister>
  try {
    replay = replayShareRegister(events, todayIsoStockholm(), { notes: 'collect' })
  } catch (error) {
    if (error instanceof ShareRegisterError) return false
    throw error
  }
  const { holders } = summarizeHoldings(replay.ranges, classes)
  return deriveFamansforetag(holders.map((h) => ({ party_id: h.party_id, votes: h.votes }))).derived
}
