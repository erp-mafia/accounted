import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { findAddressedInbox } from '@/extensions/general/invoice-inbox/lib/addressed-inbox'
import { extractSharedRecipientsForDomain, groupSharedRecipientsByInbox } from '@/extensions/general/invoice-inbox/lib/resend-inbound'

const row = (local_part: string, company_id: string, status = 'active') => ({ id: `inbox-${company_id}`, company_id, status, local_part })
type Row = ReturnType<typeof row>

/** company_inboxes holding the rows; `failing` names the filter whose read breaks. */
function inboxes(rows: Row[], failing?: 'eq' | 'like') {
  const asked: string[] = []
  const from = () => {
    let left = rows
    let error: { message: string } | null = null
    const filter = (kind: 'eq' | 'like', keep: (value: string) => boolean) => {
      asked.push(kind)
      if (kind === failing) error = { message: 'connection reset' }
      left = left.filter((r) => keep(r.local_part))
      return read
    }
    const read = {
      select: () => read,
      eq: (_column: 'local_part', value: string) => filter('eq', (part) => part === value),
      like: (_column: 'local_part', pattern: string) => filter('like', (part) => part.endsWith(pattern.replace(/^%/, ''))),
      maybeSingle: async () => ({ data: error ? null : left[0] ?? null, error }),
      then: (resolve: (answer: unknown) => void) => resolve({ data: error ? null : left, error }),
    }
    return read
  }
  return { supabase: { from } as unknown as SupabaseClient, asked }
}

const ACME = row('acme-ab-x7f2', 'acme')
/** 24 characters is all the name gets in an address. */
const LONG = row('fiktiva-malerifirman-i-u-k3mp', 'painter')
const ALL = [ACME, LONG]

/** What the webhook asks for a mail to this address. */
const find = (address: string, rows: Row[] = ALL) => {
  const [target] = groupSharedRecipientsByInbox(extractSharedRecipientsForDomain([address], 'arcim.io'))
  return findAddressedInbox(inboxes(rows).supabase, target)
}

describe('findAddressedInbox', () => {
  it('an address as it is: one read, its tags as written', async () => {
    const { supabase, asked } = inboxes(ALL)
    await expect(findAddressedInbox(supabase, { localPart: 'acme-ab-x7f2', tags: ['ver'] })).resolves.toMatchObject({
      inbox: { id: 'inbox-acme', company_id: 'acme', status: 'active' },
      tags: ['ver'],
      misspelt: false,
    })
    expect(asked).toEqual(['eq'])
  })

  it.each([
    ['a dot for a hyphen', 'acme.ab-x7f2+lev@arcim.io', ['lev']],
    ['a hyphen left out', 'acme-abx7f2@arcim.io', []],
    ['a hyphen for the plus', 'acme-ab-x7f2-lev@arcim.io', ['lev']],
    ['the plus left out', 'acme-ab-x7f2ver@arcim.io', ['ver']],
    ['a space for the plus, in quotes', '"acme-ab-x7f2 lev"@arcim.io', ['lev']],
    ['an unknown tag after a wrong separator', 'acme.ab-x7f2+faktura@arcim.io', ['faktura']],
    ['only the ending, with a tag', 'x7f2+lev@arcim.io', ['lev']],
    ['only the ending, with a tag, in quotes', '"x7f2+lev"@arcim.io', ['lev']],
  ])('%s: the one inbox it can mean', async (_what, address, tags) => {
    await expect(find(address)).resolves.toEqual({
      inbox: { id: 'inbox-acme', company_id: 'acme', status: 'active' },
      tags,
      misspelt: true,
    })
  })

  it('the whole name, or its own letters, where the address holds it cut short and without accents', async () => {
    for (const address of ['fiktiva-malerifirman-i-umea-k3mp@arcim.io', 'fiktiva-målerifirman-i-u-k3mp@arcim.io']) {
      expect((await find(address))?.inbox.company_id).toBe('painter')
    }
  })

  it('nobody, when the rest of the address does not say whose it is', async () => {
    // Another name before the ending, or only its first letters; the ending alone, which may be any word; nothing like an address.
    for (const address of ['other-firm-x7f2@arcim.io', 'acme-x7f2@arcim.io', 'x7f2@arcim.io', 'acme-ab@arcim.io', 'lev@arcim.io', 'a@arcim.io']) {
      await expect(find(address)).resolves.toBeNull()
    }
  })

  it('two inboxes with the same ending: the name says which, and without one it is nobody', async () => {
    const rows = [ACME, row('beta-ab-x7f2', 'beta')]
    expect((await find('beta.ab-x7f2@arcim.io', rows))?.inbox.company_id).toBe('beta')
    await expect(find('x7f2+lev@arcim.io', rows)).resolves.toBeNull()
    // A stopped address keeps its ending to itself.
    await expect(find('x7f2+lev@arcim.io', [ACME, row('beta-ab-x7f2', 'beta', 'deprecated')])).resolves.toBeNull()
  })

  it('an address that is one inbox with its tag and another without it is nobody', async () => {
    // acme-ab-x7f2 with a lost plus and ver, or the ending 2ver after acme-ab-x7f.
    await expect(find('acme.ab-x7f2ver@arcim.io', [ACME, row('acme-ab-x7f-2ver', 'other')])).resolves.toBeNull()
  })

  it('a stopped address is found as stopped, also misspelt', async () => {
    expect((await find('acme.ab-x7f2@arcim.io', [row('acme-ab-x7f2', 'acme', 'deprecated')]))?.inbox.status).toBe('deprecated')
  })

  it('a read that fails is said, never taken for nobody', async () => {
    const target = { localPart: 'acme.ab-x7f2', tags: [] }
    await expect(findAddressedInbox(inboxes(ALL, 'eq').supabase, target)).rejects.toThrow('connection reset')
    await expect(findAddressedInbox(inboxes(ALL, 'like').supabase, target)).rejects.toThrow('connection reset')
  })
})
