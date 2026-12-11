/**
 * Operator tool for Peppol access (service role).
 *
 *   npx tsx --env-file=.env.local scripts/peppol/access.ts list
 *       Open requests first, then every company with a row (status, monthly cap, sends this month).
 *   npx tsx --env-file=.env.local scripts/peppol/access.ts enable <company_id|orgnr> [--max-sends N] [--receive] [--included-in-plan|--addon] [--by you@example.com] [--note "..."]
 *       Grants sending (capped at N transmissions per calendar month, omit for no cap; N at what
 *       a month includes does not hold while the charge for more is open and is refused then) and, with
 *       --receive, the right to publish the company's identifier (one contracted
 *       tenant slot). --included-in-plan makes Peppol part of the company's plan,
 *       --addon makes it the add-on (usage kind peppol_addon); omitted, a new row
 *       is the add-on and an existing one keeps what it had. Re-running adjusts
 *       the same row.
 *   npx tsx --env-file=.env.local scripts/peppol/access.ts disable <company_id|orgnr> [--note "..."]
 *   npx tsx --env-file=.env.local scripts/peppol/access.ts show <company_id|orgnr>
 *   npx tsx --env-file=.env.local scripts/peppol/access.ts gln <company_id|orgnr> <gln|none>
 *       Sets a sole trader's own GLN, its Peppol id when it sends, once you have
 *       checked that the GLN is the firm's (GS1); "none" clears it. Refuses a
 *       wrong check digit, a company that sends as its organisationsnummer and
 *       a GLN another company holds.
 *
 * Nothing here talks to Qvalia; it only flips what the product allows.
 */

import { createClient } from '@supabase/supabase-js'
import {
  countPeppolSends,
  getPeppolAccess,
  setPeppolAccess,
} from '@/lib/invoices/peppol-access'
import { setCompanyPeppolGln } from '@/lib/invoices/peppol-gln'
import { readOpenConsents } from '@/lib/usage/consent'
import { USAGE_PRICES } from '@/lib/usage/kinds'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!supabaseUrl || !serviceRoleKey) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY (run with --env-file=.env.local)')
  process.exit(2)
}
const service = createClient(supabaseUrl, serviceRoleKey)

const [, , command = 'list', target, ...rest] = process.argv

function flag(name: string): string | null {
  const index = rest.indexOf(`--${name}`)
  if (index === -1) return null
  return rest[index + 1] ?? ''
}

async function resolveCompanyId(input: string | undefined): Promise<string> {
  if (!input) throw new Error('company id or organisation number required')
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input)) return input
  const digits = input.replace(/\D/g, '')
  const { data, error } = await service
    .from('company_settings')
    .select('company_id, company_name, org_number')
    .limit(2000)
  if (error) throw error
  const hits = ((data ?? []) as Array<{ company_id: string; company_name: string | null; org_number: string | null }>)
    .filter((row) => (row.org_number ?? '').replace(/\D/g, '') === digits)
  if (hits.length !== 1) throw new Error(`${hits.length} companies match org number ${input}`)
  return hits[0].company_id
}

async function describe(companyId: string): Promise<string> {
  const { data } = await service
    .from('company_settings')
    .select('company_name, org_number')
    .eq('company_id', companyId)
    .maybeSingle()
  const row = data as { company_name: string | null; org_number: string | null } | null
  return `${row?.company_name ?? '?'} (${row?.org_number ?? '?'}) ${companyId}`
}

async function main(): Promise<void> {
  switch (command) {
    case 'list': {
      const { data, error } = await service
        .from('peppol_access')
        .select('*')
        .order('status', { ascending: true })
        .order('requested_at', { ascending: true })
      if (error) throw error
      const rows = (data ?? []) as Array<{ company_id: string; status: string; max_sends: number | null; receive_enabled: boolean; requested_at: string | null; enabled_at: string | null; request_note: string | null }>
      if (rows.length === 0) { console.log('No Peppol access rows.'); return }
      for (const row of rows) {
        const sends = row.status === 'enabled' ? await countPeppolSends(service, row.company_id) : 0
        console.log(
          `${row.status.padEnd(9)} ${await describe(row.company_id)}  sends this month ${sends}/${row.max_sends ?? '∞'}  receive=${row.receive_enabled}`
          + (row.requested_at ? `  requested ${row.requested_at}` : '')
          + (row.request_note ? `\n           note: ${row.request_note}` : ''),
        )
      }
      return
    }
    case 'show': {
      const companyId = await resolveCompanyId(target)
      console.log(await describe(companyId))
      console.log(JSON.stringify(await getPeppolAccess(service, companyId), null, 2))
      console.log('sends this month:', await countPeppolSends(service, companyId))
      return
    }
    case 'enable': {
      const companyId = await resolveCompanyId(target)
      const maxSendsRaw = flag('max-sends')
      const maxSends = maxSendsRaw === null ? undefined : (maxSendsRaw === '' || maxSendsRaw === 'none' ? null : Number.parseInt(maxSendsRaw, 10))
      if (maxSends !== undefined && maxSends !== null && !Number.isFinite(maxSends)) throw new Error('--max-sends expects a number or "none"')
      if (maxSends === USAGE_PRICES.peppol_send.includedPerMonth && (await readOpenConsents(service, companyId)).has('peppol_send')) {
        throw new Error(`--max-sends ${maxSends} would not stop this company: its charge for more is open. To stop at ${maxSends}, close it (usage_consents.revoked_at) after the billing run on the 1st: what was sent above ${maxSends} before that run is billed only while it is open.`)
      }
      const row = await setPeppolAccess({
        service,
        companyId,
        status: 'enabled',
        maxSends,
        receiveEnabled: rest.includes('--receive') ? true : (rest.includes('--no-receive') ? false : undefined),
        includedInPlan: rest.includes('--included-in-plan') ? true : (rest.includes('--addon') ? false : undefined),
        by: flag('by') ?? `scripts/peppol/access.ts (${process.env.USER ?? 'operator'})`,
        note: flag('note') ?? undefined,
      })
      console.log(`enabled: ${await describe(companyId)}`)
      console.log(JSON.stringify(row, null, 2))
      return
    }
    case 'disable': {
      const companyId = await resolveCompanyId(target)
      const row = await setPeppolAccess({
        service,
        companyId,
        status: 'disabled',
        by: flag('by') ?? `scripts/peppol/access.ts (${process.env.USER ?? 'operator'})`,
        note: flag('note') ?? undefined,
      })
      console.log(`disabled: ${await describe(companyId)}`)
      console.log(JSON.stringify(row, null, 2))
      return
    }
    case 'gln': {
      const companyId = await resolveCompanyId(target)
      const value = rest[0]
      if (!value) throw new Error('gln expects a GLN or "none"')
      const result = await setCompanyPeppolGln(service, companyId, value === 'none' ? null : value)
      if (!result.ok) throw new Error(`GLN not set (${result.reason}): ${await describe(companyId)}`)
      console.log(`GLN ${result.gln ?? 'cleared'}: ${await describe(companyId)}`)
      return
    }
    default:
      throw new Error(`Unknown command "${command}". See the header comment.`)
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
