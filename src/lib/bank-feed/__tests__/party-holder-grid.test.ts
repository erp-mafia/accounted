/**
 * The bank feed's party is what it was on main: its holder of a private
 * agreement moved to lib/bank-feed/private-account-holder.ts and nothing else
 * changed. Main's builder is restated below, word for word, and both are run
 * over every stored spelling the review probed, the legal form on either row
 * or both, the number on either row, a failed read of the company row, and
 * every kind of signer, on hosted and on a self-hosted installation with a
 * connector key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ onFile: vi.fn(), stored: vi.fn() }))
vi.mock('@/lib/auth/bankid-signer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/bankid-signer')>()),
  signerPersonalNumberOnFile: (...a: unknown[]) => mocks.onFile(...a),
}))
vi.mock('@/lib/auth/resource-psu', () => ({ storedConnectionPsu: (...a: unknown[]) => mocks.stored(...a) }))

import type { AisParty } from '@accounted/connect-contract'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { normalizeSignerPersonalNumber, signerPersonalNumberOnFile } from '@/lib/auth/bankid-signer'
import { storedConnectionPsu, type ConnectionPsuSource } from '@/lib/auth/resource-psu'
import { isEntityType, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { companyOrgNumber } from '@/lib/company/org-number'
import { accountContextOf, buildBankFeedParty, type PartyInput, type PartyResult } from '../party'
import { psuAuthoriserIdFor } from '../psu-authoriser'

// main (574ce57186), src/lib/bank-feed/party.ts, as it was.
async function privateAccountHolderBefore(supabase: SupabaseClient, companyId: string, orgNumber: string, accountContext: AisParty['accountContext']): Promise<string | null> {
  if (accountContext !== 'private') return null
  const { data } = await supabase.from('companies').select('entity_type').eq('id', companyId).maybeSingle()
  const entityType = (data as { entity_type?: unknown } | null)?.entity_type
  if (!isEntityType(entityType) || !usesPersonnummerAsOrgNumber(entityType)) return null
  return normalizeSignerPersonalNumber(orgNumber)
}

async function partyBefore(supabase: SupabaseClient, input: PartyInput): Promise<PartyResult> {
  const orgNumber = await companyOrgNumber(supabase, input.companyId)
  if (!orgNumber) return { ok: false, outcome: { ok: false, code: 'BANK_CONSENT_ORG_NUMBER_MISSING', details: { field: 'org_number', reason: 'missing' } } }
  const typed = normalizeSignerPersonalNumber(input.signer.personalNumber)
  if (input.signer.personalNumber && !typed) {
    return { ok: false, outcome: { ok: false, code: 'BANK_CONSENT_PERSONAL_NUMBER_REQUIRED', details: { reason: 'invalid' } } }
  }
  const accountContext = accountContextOf(input.psuType)
  const stored = input.connectionId && !input.coSigner ? await storedConnectionPsu(input.connectionId) : null
  const holder = !stored && !typed && !input.coSigner ? await privateAccountHolderBefore(supabase, input.companyId, orgNumber, accountContext) : null
  const onFile = !stored && !typed && !holder && input.userId && input.signer.lookupOnFile !== false ? await signerPersonalNumberOnFile(input.userId, input.companyId) : null
  const personalNumber = stored?.personalNumber ?? typed ?? holder ?? onFile
  if (input.requireSigner && !personalNumber) return { ok: false, outcome: { ok: false, code: 'BANK_CONSENT_PERSONAL_NUMBER_REQUIRED' } }
  const source: ConnectionPsuSource | null = stored
    ? stored.source
    : typed
      ? input.signer.lookupOnFile === false ? 'signatory_link' : 'typed'
      : holder || onFile ? 'on_file' : null
  const authoriser = psuAuthoriserIdFor(input.bic, input.signer.psuAuthoriserId)
  if (!authoriser.ok) return { ok: false, outcome: { ok: false, code: 'VALIDATION_ERROR', details: { field: 'psu_authoriser_id', reason: 'invalid' } } }
  return {
    ok: true,
    source,
    party: {
      orgNumber,
      accountContext,
      bic: input.bic,
      personalNumber,
      psuIpAddress: input.signer.ipAddress,
      psuUserAgent: input.signer.userAgent ? input.signer.userAgent.slice(0, 300) : null,
      affiliatedAspspId: input.affiliatedAspspId ?? null,
      ...(authoriser.value ? { psuAuthoriserId: authoriser.value } : {}),
    },
  }
}

// Spellings of Skatteverket's published test identities, put together here so
// that no other person's number stands in the file.
const BIRTH = '900101'
const SERIAL = '2385'
const TEN = '1212121212'
const tenAs = (prefix: string, sep = '-') => `${prefix}${TEN.slice(0, 6)}${sep}${TEN.slice(6)}`
const SPELLINGS = [
  `${BIRTH}-${SERIAL}`, `${BIRTH}${SERIAL}`, `19${BIRTH}-${SERIAL}`, `19${BIRTH}${SERIAL}`, `20${BIRTH}-${SERIAL}`, `${BIRTH}+${SERIAL}`,
  `16${BIRTH}-${SERIAL}`, `18${BIRTH}-${SERIAL}`, tenAs(''), tenAs('', '+'), tenAs('19'), tenAs('20'), `${BIRTH.slice(0, 4)}61-${SERIAL}`,
]
const ON_FILE = '198406012388'
const TYPED = '198507162389'
const STORED = { personalNumber: '199604102393', source: 'typed' as const }

type Row = Record<string, unknown> | null
interface Variant { name: string; settings: Row; company: Row; companyError: boolean }

function* variants(): Generator<Variant> {
  for (const org of SPELLINGS)
    for (const settingsForm of [undefined, null, 'enskild_firma', 'aktiebolag'] as const)
      for (const companyForm of ['enskild_firma', 'aktiebolag', null] as const)
        for (const placement of ['both', 'settings', 'company'] as const)
          for (const companyError of [false, true]) {
            const settings: Record<string, unknown> = { org_number: placement === 'company' ? null : org }
            if (settingsForm !== undefined) settings.entity_type = settingsForm
            const company = companyError ? null : { org_number: placement === 'settings' ? null : org, entity_type: companyForm }
            yield { name: `${org} settings=${String(settingsForm)} company=${String(companyForm)} ${placement}${companyError ? ' unreadable' : ''}`, settings, company, companyError }
          }
}

interface Signer { psuType: string | null; input: Omit<PartyInput, 'companyId' | 'bic' | 'affiliatedAspspId' | 'psuType'>; onFile: string | null; stored: boolean }

function* signers(): Generator<Signer> {
  const kinds: Array<Omit<PartyInput, 'companyId' | 'bic' | 'affiliatedAspspId' | 'psuType'>> = [
    { signer: { personalNumber: null, ipAddress: '203.0.113.1', userAgent: 'UA' }, userId: 'user-1' },
    { signer: { personalNumber: null, ipAddress: null, userAgent: null } },
    { signer: { personalNumber: TYPED, ipAddress: '203.0.113.1', userAgent: 'UA' }, userId: 'user-1' },
    { signer: { personalNumber: '12345', ipAddress: null, userAgent: null }, userId: 'user-1' },
    { signer: { personalNumber: null, ipAddress: null, userAgent: null, lookupOnFile: false }, userId: 'sender-1' },
    { signer: { personalNumber: null, ipAddress: null, userAgent: null }, userId: 'co-1', connectionId: 'conn-1', coSigner: true },
    { signer: { personalNumber: null, ipAddress: null, userAgent: null }, userId: 'user-1', connectionId: 'conn-1' },
  ]
  for (const psuType of ['personal', 'business', null])
    for (const kind of kinds)
      for (const requireSigner of [false, true])
        for (const onFile of [null, ON_FILE])
          for (const stored of kind.connectionId ? [false, true] : [false]) yield { psuType, input: { ...kind, ...(requireSigner ? { requireSigner } : {}) }, onFile, stored }
}

async function run(build: typeof partyBefore, db: ReturnType<typeof createTableMockSupabase>, variant: Variant, signer: Signer) {
  db.reset()
  db.supabase.from.mockClear()
  mocks.onFile.mockClear().mockResolvedValue(signer.onFile)
  mocks.stored.mockClear().mockResolvedValue(signer.stored ? STORED : null)
  let answer: unknown
  try {
    answer = await build(db.supabase as never, { companyId: 'co-1', bic: 'SWEDSESS', affiliatedAspspId: null, psuType: signer.psuType, ...signer.input })
  } catch (error) {
    answer = { threw: error instanceof Error ? error.message : String(error) }
  }
  return { answer, tables: db.tables(), onFile: mocks.onFile.mock.calls.length, stored: mocks.stored.mock.calls.length }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
  vi.stubEnv('GNUBOK_CONNECTOR_KEY', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the bank feed\'s party before and after the holder moved', () => {
  const installations: Array<[string, () => void]> = [
    ['hosted, with its connector key', () => vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_hosted')],
    ['a self-hosted installation with a connector key', () => {
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
      vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
    }],
  ]
  it.each(installations)('%s: every answer and every read is the same, over the whole grid', async (_name, install) => {
    install()
    const first: unknown[] = []
    let differing = 0
    let cells = 0
    let holders = 0
    for (const variant of variants()) {
      const db = createTableMockSupabase({
        company_settings: { data: variant.settings, error: null },
        companies: { data: variant.company, error: variant.companyError ? { message: 'connection reset' } : null },
      })
      for (const signer of signers()) {
        cells += 1
        const before = await run(partyBefore, db, variant, signer)
        const now = await run(buildBankFeedParty, db, variant, signer)
        if (JSON.stringify(now) !== JSON.stringify(before)) {
          differing += 1
          if (first.length < 20) first.push({ variant: variant.name, signer, before, now })
        }
        const party = (before.answer as { ok?: boolean; party?: { personalNumber?: string | null } }).party
        if (party?.personalNumber && signer.psuType === 'personal' && !signer.input.signer.personalNumber && !signer.stored && !signer.input.coSigner && party.personalNumber !== signer.onFile) holders += 1
      }
    }
    expect(cells).toBe(936 * 108)
    // The grid reaches the holder: a private agreement where the owner, not the person on file, is named.
    expect(holders).toBeGreaterThan(0)
    expect({ differing, first }).toEqual({ differing: 0, first: [] })
  })
})
