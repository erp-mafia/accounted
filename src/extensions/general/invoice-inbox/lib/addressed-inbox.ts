/**
 * Which inbox a mail's address means.
 *
 * Every address is the company's name, a hyphen and four random characters
 * (generate_inbox_local_part), with +lev or +ver after it when the sender
 * says what comes. People type it by hand into suppliers' systems, and one
 * month of deliveries held acme.ab-x7f2, acme-abx7f2, acme-ab-x7f2-lev,
 * acme-ab-x7f2lev, a name longer than the address has room for, and
 * "x7f2+lev". Each was answered 404 until Resend gave up: the invoice was
 * gone, and neither the sender nor the company was told.
 *
 * The four characters make an address one company's. So an address nobody
 * has is read as the inbox that ends with them and whose name is what stands
 * before them: the same letters and digits, or the start of them (the name in
 * an address is cut at 24 characters). With no name at all the mail must carry
 * one of the two tags: only a person who holds one of our addresses writes
 * those, while four letters alone may be any word. An address that can mean
 * two inboxes is nobody's.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { KNOWN_INBOX_TAGS, type SharedInboxTarget } from './resend-inbound'

/** The random characters that end every address. */
const ENDING_LENGTH = 4

export interface AddressedInbox {
  inbox: { id: string; company_id: string; status: string }
  /** The tags the address carried, also one whose plus sign was lost. */
  tags: string[]
  /** The address is no inbox's as it was written. */
  misspelt: boolean
}

/** The letters and digits alone, accents off: what is still right when the separators are not. */
function lettersAndDigits(value: string): string {
  return value.normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** The inbox the address is, or can only mean; null when there is none. Throws when it cannot be read. */
export async function findAddressedInbox(
  supabase: SupabaseClient,
  { localPart, tags }: SharedInboxTarget,
): Promise<AddressedInbox | null> {
  const { data: inbox, error } = await supabase
    .from('company_inboxes')
    .select('id, company_id, status')
    .eq('local_part', localPart)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (inbox) return { inbox, tags, misspelt: false }

  const typed = lettersAndDigits(localPart)
  const readings = [{ typed, tags }]
  // The plus sign lost on the way: the tag stands at the end of the address.
  const joined = tags.length === 0 ? KNOWN_INBOX_TAGS.find((tag) => typed.endsWith(tag)) : undefined
  if (joined) readings.push({ typed: typed.slice(0, -joined.length), tags: [joined] })

  const meant = new Map<string, AddressedInbox>()
  for (const reading of readings) {
    const name = reading.typed.slice(0, -ENDING_LENGTH)
    const ending = reading.typed.slice(-ENDING_LENGTH)
    if (ending.length < ENDING_LENGTH) continue
    if (!name && !reading.tags.some((tag) => KNOWN_INBOX_TAGS.includes(tag))) continue
    const { data, error: readError } = await supabase
      .from('company_inboxes')
      .select('id, company_id, status, local_part')
      .like('local_part', `%-${ending}`)
    if (readError) throw new Error(readError.message)
    for (const { local_part, ...inbox } of (data ?? []) as Array<AddressedInbox['inbox'] & { local_part: string }>) {
      const own = lettersAndDigits(local_part).slice(0, -ENDING_LENGTH)
      if (!name || name.startsWith(own)) meant.set(inbox.id, { inbox, tags: reading.tags, misspelt: true })
    }
  }
  return meant.size === 1 ? [...meant.values()][0] : null
}
