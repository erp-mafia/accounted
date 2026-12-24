/**
 * Every provider client (Bokio, Fortnox, Visma, Briox, Björn Lundén, Wint)
 * hands its parsed JSON body through `cleanProviderPayload` before anything
 * else reads it, so no provider string can carry a character the database
 * refuses (lib/invariants/storable-text.ts).
 *
 * Why here and not per field: one NUL inside a Bokio invoice number made the
 * insert AND its per-row retry fail and the invoice was silently absent from
 * the import. Cleaning the whole payload once, at the boundary where provider
 * data enters the process, covers every field every mapper will ever read
 * instead of the one that happened to fail first.
 */
import { storableJson } from '@/lib/invariants/storable-text'

/** The parsed body with every string in it storable, at any depth. */
export const cleanProviderPayload = storableJson
