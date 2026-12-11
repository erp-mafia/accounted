import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ onFile: vi.fn(), storedBatchPsu: vi.fn(), storedBatchSigner: vi.fn() }))
vi.mock('@/lib/auth/bankid-signer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/bankid-signer')>()),
  signerPersonalNumberOnFile: (...a: unknown[]) => mocks.onFile(...a),
}))
vi.mock('@/lib/auth/resource-psu', () => ({
  storedBatchPsu: (...a: unknown[]) => mocks.storedBatchPsu(...a),
  storedBatchSigner: (...a: unknown[]) => mocks.storedBatchSigner(...a),
}))

import { paymentsPartySchema } from '@accounted/connect-contract'
import { createTableMockSupabase } from '@/tests/helpers'
import { normalizeSignerPersonalNumber, signerPersonalNumberOnFile } from '@/lib/auth/bankid-signer'
import { storedBatchPsu, storedBatchSigner } from '@/lib/auth/resource-psu'
import { psuAuthoriserIdFor } from '@/lib/bank-feed/psu-authoriser'
import { readAccountOwner } from '@/lib/bank-feed/private-account-holder'
import { companyOrgNumber } from '@/lib/company/org-number'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import type { OperationContext } from '@/lib/operations/types'
import { toConnectorParty } from '@/lib/payments/initiation/connect'
import { buildPartyContext, ownerSignsAccount, type SignerInput } from '../party'
import { paymentAccountContext, type DebtorSnapshot } from '../debtor'

// Skatteverket's published test identities (scripts/checks/identity-in-tests.mjs),
// and spellings of them put together here so that no other person's number
// stands in the file.
const BIRTH = '900101'
const SERIAL = '2385'
const OWNER = `19${BIRTH}${SERIAL}`
const OWNER_TEN = `${BIRTH}-${SERIAL}`
const PREPARER = '198406012388'
const TYPED = '198507162389'
const KEPT = '199604102393'
const TEN = '1212121212'
const BORN_2012 = `20${TEN}`
const BORN_1912 = `19${TEN}`
const tenAs = (prefix: string, sep = '-') => `${prefix}${TEN.slice(0, 6)}${sep}${TEN.slice(6)}`
const NOW = new Date('2026-12-11T12:00:00Z')

/** Every stored spelling the review probed: ten digits, a stated century, a plus, prefixes no person has, a samordningsnummer shape with a wrong check digit. */
const SPELLINGS = [
  OWNER_TEN, `${BIRTH}${SERIAL}`, `19${BIRTH}-${SERIAL}`, OWNER, `20${BIRTH}-${SERIAL}`, `${BIRTH}+${SERIAL}`,
  `16${BIRTH}-${SERIAL}`, `18${BIRTH}-${SERIAL}`, tenAs(''), tenAs('', '+'), tenAs('19'), tenAs('20'), `${BIRTH.slice(0, 4)}61-${SERIAL}`,
]

type Order = { debtor_snapshot: DebtorSnapshot }
type Options = NonNullable<Parameters<typeof buildPartyContext>[3]>
type Row = Record<string, unknown> | null

const account = (psuType: 'personal' | 'business' | undefined): Order => ({
  debtor_snapshot: { iban: 'SE4550000000058398257466', bban: null, bic: 'SWEDSESS', name: 'Konto', currency: 'SEK', bank_name: 'Swedbank', ...(psuType ? { psu_type: psuType } : {}) },
})

/** A company as its two rows hold it: the settings row, the company row, and whether reading the company row fails. */
function company(settings: Row, companyRow: Row, companyError = false) {
  const db = createTableMockSupabase({
    company_settings: { data: settings, error: null },
    companies: { data: companyRow, error: companyError ? { message: 'connection reset' } : null },
  })
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }
  return { db, log, ctx: { supabase: db.supabase, companyId: 'co-1', userId: 'preparer-1', log } as unknown as OperationContext }
}

/** The grids' log: plain functions, since a mock per run would keep every one of some hundred thousand runs alive. */
const GRID_LOG: Record<string, unknown> = { info() {}, warn() {}, error() {}, debug() {} }
GRID_LOG.child = () => GRID_LOG
type Made = ReturnType<typeof company>
/** One company per variant for a whole grid, its answers and records reset before each run. */
function gridCompany(variant: Variant): Made {
  const made = company(variant.settings, variant.company, variant.companyError)
  return { ...made, ctx: { ...made.ctx, log: GRID_LOG } as unknown as OperationContext }
}
/** An enskild firma: the number on both rows, the legal form on the company row only, as onboarding leaves it. */
const soleTrader = (orgNumber = OWNER_TEN) => company({ org_number: orgNumber }, { org_number: orgNumber, entity_type: 'enskild_firma' })
const nothingTyped: SignerInput = { personalNumber: null, ipAddress: '203.0.113.1', userAgent: 'UA' }

function selfHostedWithConnectorKey() {
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
  vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
  vi.stubEnv('GNUBOK_CONNECTOR_KEY', '')
  vi.stubEnv('GNUBOK_CONNECT_URL', '')
  mocks.onFile.mockResolvedValue(PREPARER)
  mocks.storedBatchPsu.mockResolvedValue(null)
  mocks.storedBatchSigner.mockResolvedValue({ psuId: null, ipAddress: null })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

/**
 * The payment party as it stands on main before this change, restated from
 * its source: the number kept for the signing, a typed number, the number on
 * file. The judge every answer outside the owner's mode is held to.
 */
async function partyAsBefore(ctx: OperationContext, order: Order, signer: SignerInput, options: Options = {}) {
  const orgNumber = await companyOrgNumber(ctx.supabase, ctx.companyId)
  if (!orgNumber) return { ok: false, outcome: { ok: false, code: 'PAYMENT_ORG_NUMBER_MISSING', details: { field: 'org_number', reason: 'missing' } } }
  const typed = normalizeSignerPersonalNumber(signer.personalNumber)
  if (signer.personalNumber && !typed) return { ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED', details: { reason: 'invalid' } } }
  const kept = !options.batchId ? null : options.unattended ? await storedBatchSigner(options.batchId) : { psuId: await storedBatchPsu(options.batchId), ipAddress: null }
  const stored = kept?.psuId ?? null
  const personalNumber = stored ?? typed ?? (signer.lookupOnFile === false ? null : await signerPersonalNumberOnFile(ctx.userId))
  if (options.requireSigner && !personalNumber) return { ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' } }
  const authoriser = psuAuthoriserIdFor(order.debtor_snapshot.bic, signer.psuAuthoriserId)
  if (!authoriser.ok) return { ok: false, outcome: { ok: false, code: 'VALIDATION_ERROR', details: { field: 'psu_authoriser_id', reason: 'invalid' } } }
  return {
    ok: true,
    storedPsu: stored !== null,
    ctx: {
      companyId: ctx.companyId,
      companyOrgNumber: orgNumber,
      accountContext: paymentAccountContext(order.debtor_snapshot.psu_type),
      debtorBic: order.debtor_snapshot.bic,
      affiliatedAspspId: order.debtor_snapshot.affiliated_aspsp_id ?? null,
      signerPersonalNumber: personalNumber,
      psuIpAddress: signer.ipAddress ?? kept?.ipAddress ?? null,
      psuUserAgent: signer.userAgent,
      ...(authoriser.value ? { psuAuthoriserId: authoriser.value } : {}),
    },
  }
}

interface Variant { name: string; settings: Row; company: Row; companyError?: boolean }
/** The 13 spellings as onboarding leaves them, then the legal form on the settings row, alone or against the company row, and failed reads. */
const VARIANTS: Variant[] = [
  ...SPELLINGS.map((org) => ({ name: org, settings: { org_number: org }, company: { org_number: org, entity_type: 'enskild_firma' } })),
  { name: 'settings enskild firma, company aktiebolag', settings: { org_number: OWNER_TEN, entity_type: 'enskild_firma' }, company: { org_number: OWNER_TEN, entity_type: 'aktiebolag' } },
  { name: 'settings aktiebolag, company enskild firma', settings: { org_number: OWNER_TEN, entity_type: 'aktiebolag' }, company: { org_number: OWNER_TEN, entity_type: 'enskild_firma' } },
  { name: 'settings enskild firma, company none', settings: { org_number: OWNER_TEN, entity_type: 'enskild_firma' }, company: { org_number: OWNER_TEN, entity_type: null } },
  { name: 'no legal form', settings: { org_number: OWNER_TEN, entity_type: null }, company: { org_number: OWNER_TEN, entity_type: null } },
  { name: 'aktiebolag', settings: { org_number: '559538-6219', entity_type: 'aktiebolag' }, company: { org_number: '559538-6219', entity_type: 'aktiebolag' } },
  { name: 'number on the company row only', settings: { org_number: null }, company: { org_number: OWNER_TEN, entity_type: 'enskild_firma' } },
  { name: 'company row unreadable', settings: { org_number: OWNER_TEN }, company: null, companyError: true },
  { name: 'company row unreadable, form on settings', settings: { org_number: OWNER_TEN, entity_type: 'enskild_firma' }, company: null, companyError: true },
]

interface Cell {
  psuType: 'personal' | 'business' | undefined
  typed: string | null
  kept: 'no_signing' | 'nothing_kept' | 'kept'
  unattended: boolean
  lookupOnFile: boolean | undefined
  onFile: string | null
  requireSigner: boolean
  otherSignatory: boolean
}

function* signerCells(onFiles: Array<string | null>): Generator<Cell> {
  for (const psuType of ['personal', 'business', undefined] as const)
    for (const typed of [null, OWNER_TEN, TYPED, '12345'])
      for (const kept of ['no_signing', 'nothing_kept', 'kept'] as const)
        for (const unattended of kept === 'no_signing' ? [false] : [false, true])
          for (const lookupOnFile of [undefined, false] as const)
            for (const onFile of onFiles)
              for (const requireSigner of [false, true])
                for (const otherSignatory of [false, true]) yield { psuType, typed, kept, unattended, lookupOnFile, onFile, requireSigner, otherSignatory }
}

/** One cell through one builder: the answer (a thrown error included), the two new fields, and everything read on the way. */
async function run(build: typeof partyAsBefore, made: Made, cell: Cell) {
  mocks.onFile.mockClear().mockResolvedValue(cell.onFile)
  mocks.storedBatchPsu.mockClear().mockResolvedValue(cell.kept === 'kept' ? KEPT : null)
  mocks.storedBatchSigner.mockClear().mockResolvedValue({ psuId: cell.kept === 'kept' ? KEPT : null, ipAddress: '198.51.100.7' })
  const { db, ctx } = made
  db.reset()
  db.supabase.from.mockClear()
  db.supabase.rpc.mockClear()
  const signer: SignerInput = { personalNumber: cell.typed, ipAddress: '203.0.113.1', userAgent: 'UA', ...(cell.lookupOnFile === false ? { lookupOnFile: false } : {}) }
  const options: Options = {
    ...(cell.requireSigner ? { requireSigner: true } : {}),
    ...(cell.kept === 'no_signing' ? {} : { batchId: 'batch-1' }),
    ...(cell.unattended ? { unattended: true } : {}),
    ...(cell.otherSignatory ? { otherSignatory: true } : {}),
  }
  let answer: Record<string, unknown>
  try {
    answer = (await build(ctx, account(cell.psuType), signer, options)) as Record<string, unknown>
  } catch (error) {
    answer = { threw: error instanceof Error ? error.message : String(error) }
  }
  const { holderSigns, typedIsOwner, ...rest } = answer
  return {
    answer: rest,
    holderSigns: holderSigns === true,
    typedIsOwner: typedIsOwner === true,
    read: { tables: db.tables(), onFile: mocks.onFile.mock.calls.length, psu: mocks.storedBatchPsu.mock.calls.length, signer: mocks.storedBatchSigner.mock.calls.length },
  }
}

describe('outside a self-hosted installation with a connector key, the payment party is what it was', () => {
  const installations: Array<[string, () => void]> = [
    ['hosted, which pays through its own connector key', () => vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_hosted')],
    ['self-hosted without a connector key', () => vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')],
    ['neither', () => {}],
  ]
  it.each(installations)('%s: every answer and every read equals the party before the change', async (_name, install) => {
    install()
    const differences: unknown[] = []
    let differing = 0
    let cells = 0
    for (const variant of VARIANTS) {
      const made = gridCompany(variant)
      for (const cell of signerCells([null, PREPARER])) {
        cells += 1
        const before = await run(partyAsBefore, made, cell)
        const now = await run(buildPartyContext as unknown as typeof partyAsBefore, made, cell)
        if (now.holderSigns || now.typedIsOwner || JSON.stringify(now.answer) !== JSON.stringify(before.answer) || JSON.stringify(now.read) !== JSON.stringify(before.read)) {
          differing += 1
          if (differences.length < 20) differences.push({ variant: variant.name, cell, before, now })
        }
      }
    }
    expect(cells).toBe(VARIANTS.length * 960)
    expect({ differing, first: differences }).toEqual({ differing: 0, first: [] })
  })
})

describe('on a self-hosted installation with a connector key', () => {
  beforeEach(selfHostedWithConnectorKey)

  it('changes nothing but a private agreement nothing was kept for, and never for another signatory', async () => {
    const outside: unknown[] = []
    const note = (entry: unknown) => {
      if (outside.length < 20) outside.push(entry)
    }
    let changed = 0
    let told = 0
    for (const variant of VARIANTS) {
      const made = gridCompany(variant)
      for (const cell of signerCells([null, PREPARER, OWNER])) {
        const before = await run(partyAsBefore, made, cell)
        const now = await run(buildPartyContext as unknown as typeof partyAsBefore, made, cell)
        const session = cell.lookupOnFile !== false
        const decides = cell.psuType === 'personal' && !cell.otherSignatory && cell.kept !== 'kept' && cell.typed !== '12345' && (cell.typed !== null || session)
        const tells = cell.psuType === 'personal' && !cell.otherSignatory && cell.kept === 'kept' && cell.requireSigner && cell.typed === null && session
        const differs = JSON.stringify(now.answer) !== JSON.stringify(before.answer)
        if (differs) changed += 1
        if (now.holderSigns) told += 1
        if (differs && !decides) note({ variant: variant.name, cell, before: before.answer, now: now.answer })
        if (JSON.stringify(now.read) !== JSON.stringify(before.read) && !decides && !tells) note({ variant: variant.name, cell, read: [before.read, now.read] })
        if (now.holderSigns && (!cell.requireSigner || cell.typed !== null || !session || (!decides && !tells))) note({ variant: variant.name, cell, holderSigns: true })
        if (now.typedIsOwner && (!decides || cell.typed === null)) note({ variant: variant.name, cell, typedIsOwner: true })
      }
    }
    expect(outside).toEqual([])
    expect(changed).toBeGreaterThan(0)
    expect(told).toBeGreaterThan(0)
  })

  it('names the owner when nobody typed a number, and the screen says whose BankID it takes', async () => {
    const built = await buildPartyContext(soleTrader().ctx, account('personal'), nothingTyped, { requireSigner: true })
    if (!built.ok) throw new Error('party not built')
    expect(built).toMatchObject({ storedPsu: false, holderSigns: true, typedIsOwner: false, ctx: { accountContext: 'private', signerPersonalNumber: OWNER } })
    // The outside judge: the request names no company in the private context,
    // only who signs, so the signer sent has to be the person the company's
    // number belongs to.
    const sent = toConnectorParty(built.ctx)
    expect(paymentsPartySchema.safeParse(sent).success).toBe(true)
    expect(sent.signerPersonalNumber?.slice(-10)).toBe(sent.orgNumber)
  })

  it('takes the owner\'s twelve digits from the person\'s own number on file when it has the owner\'s ten', async () => {
    mocks.onFile.mockResolvedValue(BORN_2012)
    const built = await buildPartyContext(soleTrader(tenAs('19')).ctx, account('personal'), nothingTyped, { requireSigner: true })
    expect(built).toMatchObject({ ok: true, holderSigns: true, ctx: { signerPersonalNumber: BORN_2012 } })
  })

  it.each([
    ['a stated century', tenAs('19'), BORN_1912],
    ['a plus', tenAs('', '+'), BORN_1912],
    ['ten digits, the usual guess', tenAs(''), BORN_2012],
    ['a stated century of this one', tenAs('20'), BORN_2012],
  ])('else from the stored number as written: %s', async (_name, stored, expected) => {
    const built = await buildPartyContext(soleTrader(stored).ctx, account('personal'), nothingTyped, { requireSigner: true })
    expect(built).toMatchObject({ ok: true, holderSigns: true, ctx: { signerPersonalNumber: expected } })
  })

  it('takes a typed number whose ten digits are the owner\'s as typed, whatever century it states, in a session and on the link', async () => {
    for (const typed of [BORN_2012, tenAs(''), BORN_1912]) {
      const session = await buildPartyContext(soleTrader(tenAs('19')).ctx, account('personal'), { ...nothingTyped, personalNumber: typed }, { requireSigner: true })
      expect(session).toMatchObject({ ok: true, holderSigns: false, typedIsOwner: true, ctx: { signerPersonalNumber: normalizeSignerPersonalNumber(typed) } })
      const link = await buildPartyContext(soleTrader(tenAs('19')).ctx, account('personal'), { ...nothingTyped, personalNumber: typed, lookupOnFile: false }, { requireSigner: true })
      expect(link).toMatchObject({ ok: true, typedIsOwner: true, ctx: { signerPersonalNumber: normalizeSignerPersonalNumber(typed) } })
    }
  })

  it('refuses a typed number whose ten digits are someone else\'s, in a session and on the link', async () => {
    for (const lookupOnFile of [undefined, false]) {
      const refused = await buildPartyContext(soleTrader().ctx, account('personal'), { ...nothingTyped, personalNumber: TYPED, ...(lookupOnFile === false ? { lookupOnFile } : {}) }, { requireSigner: true })
      expect(refused).toEqual({ ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_NOT_ACCOUNT_HOLDER' } })
    }
    expect(mocks.onFile).not.toHaveBeenCalled()
  })

  const unknownOwners: Array<[string, Row, Row, string]> = [
    ['the legal form is aktiebolag', { org_number: OWNER_TEN }, { org_number: OWNER_TEN, entity_type: 'aktiebolag' }, 'legal_form'],
    ['no legal form on either row', { org_number: OWNER_TEN }, { org_number: OWNER_TEN, entity_type: null }, 'legal_form'],
    ['the settings row says enskild firma, the company row aktiebolag', { org_number: OWNER_TEN, entity_type: 'enskild_firma' }, { org_number: OWNER_TEN, entity_type: 'aktiebolag' }, 'legal_form_rows_disagree'],
    ['the settings row says aktiebolag, the company row enskild firma', { org_number: OWNER_TEN, entity_type: 'aktiebolag' }, { org_number: OWNER_TEN, entity_type: 'enskild_firma' }, 'legal_form_rows_disagree'],
    ['a stated century gives a birth date after today', { org_number: `20${BIRTH}-${SERIAL}` }, { org_number: `20${BIRTH}-${SERIAL}`, entity_type: 'enskild_firma' }, 'org_number'],
    ['a 16 prefix', { org_number: `16${BIRTH}-${SERIAL}` }, { org_number: `16${BIRTH}-${SERIAL}`, entity_type: 'enskild_firma' }, 'org_number'],
    ['a year before 1900', { org_number: `18${BIRTH}-${SERIAL}` }, { org_number: `18${BIRTH}-${SERIAL}`, entity_type: 'enskild_firma' }, 'org_number'],
    ['a plus that puts the year before 1900', { org_number: `${BIRTH}+${SERIAL}` }, { org_number: `${BIRTH}+${SERIAL}`, entity_type: 'enskild_firma' }, 'org_number'],
    ['a samordningsnummer shape with a wrong check digit', { org_number: `${BIRTH.slice(0, 4)}61-${SERIAL}` }, { org_number: `${BIRTH.slice(0, 4)}61-${SERIAL}`, entity_type: 'enskild_firma' }, 'org_number'],
  ]
  it.each(unknownOwners)('refuses a signing up front when the owner cannot be read: %s', async (_name, settings, companyRow, reason) => {
    const refusal = { ok: false, outcome: { ok: false, code: 'PAYMENT_PRIVATE_ACCOUNT_OWNER_UNKNOWN', details: { reason } } }
    expect(await buildPartyContext(company(settings, companyRow).ctx, account('personal'), nothingTyped, { requireSigner: true })).toEqual(refusal)
    // A typed number does not get past it, not even the owner's.
    expect(await buildPartyContext(company(settings, companyRow).ctx, account('personal'), { ...nothingTyped, personalNumber: OWNER }, { requireSigner: true })).toEqual(refusal)
  })

  it('gives the refusal a sentence of its own in both languages, saying what to check', () => {
    const entry = getErrorEntry('PAYMENT_PRIVATE_ACCOUNT_OWNER_UNKNOWN')
    expect(entry).toMatchObject({ httpStatus: 400 })
    expect(entry?.message_sv).toContain('företagsform och organisationsnummer')
    expect(entry?.message_sv).toContain('Inställningar')
    expect(entry?.message_en).toContain('legal form and the organisation number')
    expect(entry?.message_en).toContain('Settings')
    expect(getErrorEntry('PAYMENT_SIGNER_NOT_ACCOUNT_HOLDER')?.message_sv).toContain('ägarens personnummer')
  })

  it('keeps the old order for a call that starts no signing when the owner cannot be read', async () => {
    const aktiebolag = company({ org_number: OWNER_TEN }, { org_number: OWNER_TEN, entity_type: 'aktiebolag' })
    const cancel = await buildPartyContext(aktiebolag.ctx, account('personal'), { personalNumber: null, ipAddress: null, userAgent: null }, { batchId: 'batch-1', unattended: true })
    expect(cancel).toMatchObject({ ok: true, ctx: { signerPersonalNumber: PREPARER } })
  })

  it('names the owner on a cancel no person is behind, when nothing was kept for the signing', async () => {
    const built = await buildPartyContext(soleTrader().ctx, account('personal'), { personalNumber: null, ipAddress: null, userAgent: null }, { batchId: 'batch-1', unattended: true })
    expect(built).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: OWNER } })
  })

  it('answers an error to try again when the rows cannot be read, never the preparer in the owner\'s place', async () => {
    for (const personalNumber of [null, OWNER, TYPED]) {
      const failing = company({ org_number: OWNER_TEN }, null, true)
      const built = await buildPartyContext(failing.ctx, account('personal'), { ...nothingTyped, personalNumber }, { requireSigner: true })
      expect(built).toEqual({ ok: false, outcome: { ok: false, code: 'TRANSIENT_ERROR' } })
      expect(failing.log.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(failing.log.warn.mock.calls)).not.toMatch(/\d{6}/)
    }
    expect(getErrorEntry('TRANSIENT_ERROR')).toMatchObject({ retryable: true })
    expect(mocks.onFile).not.toHaveBeenCalled()
  })

  it('lets another signatory sign as themselves, typed or on file, with nothing about the owner read or refused', async () => {
    const second = soleTrader()
    expect(await buildPartyContext(second.ctx, account('personal'), nothingTyped, { requireSigner: true, otherSignatory: true })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: PREPARER } })
    expect(await buildPartyContext(second.ctx, account('personal'), { ...nothingTyped, personalNumber: TYPED }, { requireSigner: true, otherSignatory: true })).toMatchObject({ ok: true, typedIsOwner: false, ctx: { signerPersonalNumber: TYPED } })
    // The party of the payments around a second signature, with no number kept for them.
    expect(await buildPartyContext(second.ctx, account('personal'), { ...nothingTyped, personalNumber: TYPED }, { batchId: 'batch-1', otherSignatory: true })).toMatchObject({ ok: true, ctx: { signerPersonalNumber: TYPED } })
    expect(second.db.tables()).not.toContain('companies')
  })

  it('reads nothing on the signing link without a typed number, and refuses the signing for a number', async () => {
    const link = soleTrader()
    expect(await buildPartyContext(link.ctx, account('personal'), { ...nothingTyped, lookupOnFile: false }, { requireSigner: true })).toEqual({
      ok: false,
      outcome: { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' },
    })
    expect(link.db.tables()).not.toContain('companies')
    expect(mocks.onFile).not.toHaveBeenCalled()
  })

  it('tells the screen on a signing reopened later, whose payments were kept with the owner\'s number, and only then', async () => {
    mocks.storedBatchPsu.mockResolvedValue(OWNER)
    const restart = soleTrader()
    expect(await buildPartyContext(restart.ctx, account('personal'), nothingTyped, { requireSigner: true, batchId: 'batch-1' })).toMatchObject({ ok: true, storedPsu: true, holderSigns: true, ctx: { signerPersonalNumber: OWNER } })
    expect(restart.db.tables()).toContain('companies')
    // A poll of the same signing reads nothing about the owner and says nothing.
    const poll = soleTrader()
    expect(await buildPartyContext(poll.ctx, account('personal'), nothingTyped, { batchId: 'batch-1' })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: OWNER } })
    expect(poll.db.tables()).not.toContain('companies')
    // Payments kept with another number: that number signs, and the screen is told nothing.
    mocks.storedBatchPsu.mockResolvedValue(KEPT)
    expect(await buildPartyContext(soleTrader().ctx, account('personal'), nothingTyped, { requireSigner: true, batchId: 'batch-1' })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: KEPT } })
  })

  it('restarts a reopened signing under its kept number when the rows cannot be read, only without the line', async () => {
    mocks.storedBatchPsu.mockResolvedValue(OWNER)
    const failing = company({ org_number: OWNER_TEN }, null, true)
    expect(await buildPartyContext(failing.ctx, account('personal'), nothingTyped, { requireSigner: true, batchId: 'batch-1' })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: OWNER } })
    expect(failing.log.warn).toHaveBeenCalledTimes(1)
  })

  it('leaves a corporate agreement alone: the person\'s number, typed or on file, and nothing read', async () => {
    const corporate = soleTrader()
    expect(ownerSignsAccount('corporate')).toBe(false)
    expect(await buildPartyContext(corporate.ctx, account('business'), nothingTyped, { requireSigner: true })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: PREPARER } })
    expect(await buildPartyContext(corporate.ctx, account('business'), { ...nothingTyped, personalNumber: TYPED }, { requireSigner: true })).toMatchObject({ ok: true, typedIsOwner: false, ctx: { signerPersonalNumber: TYPED } })
    expect(corporate.db.tables()).not.toContain('companies')
  })
})

describe('where the owner alone signs', () => {
  it('is a private agreement on a self-hosted installation with a connector key, nowhere else', () => {
    expect(ownerSignsAccount('private')).toBe(false)
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_hosted')
    expect(ownerSignsAccount('private')).toBe(false)
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    expect(ownerSignsAccount('private')).toBe(true)
    expect(ownerSignsAccount('corporate')).toBe(false)
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', '')
    expect(ownerSignsAccount('private')).toBe(false)
  })
})

describe('the owner as a payment through a connector key reads it (readAccountOwner)', () => {
  const expected: Record<string, unknown> = {
    [SPELLINGS[0]!]: { read: true, owner: OWNER },
    [SPELLINGS[1]!]: { read: true, owner: OWNER },
    [SPELLINGS[2]!]: { read: true, owner: OWNER },
    [SPELLINGS[3]!]: { read: true, owner: OWNER },
    [SPELLINGS[4]!]: { read: true, owner: null, reason: 'org_number' },
    [SPELLINGS[5]!]: { read: true, owner: null, reason: 'org_number' },
    [SPELLINGS[6]!]: { read: true, owner: null, reason: 'org_number' },
    [SPELLINGS[7]!]: { read: true, owner: null, reason: 'org_number' },
    [SPELLINGS[8]!]: { read: true, owner: BORN_2012 },
    [SPELLINGS[9]!]: { read: true, owner: BORN_1912 },
    [SPELLINGS[10]!]: { read: true, owner: BORN_1912 },
    [SPELLINGS[11]!]: { read: true, owner: BORN_2012 },
    [SPELLINGS[12]!]: { read: true, owner: null, reason: 'org_number' },
  }
  it.each(SPELLINGS)('answers for the stored spelling %s', async (stored) => {
    expect(await readAccountOwner(soleTrader(stored).db.supabase as never, 'co-1', NOW)).toEqual(expected[stored])
  })

  it('reads the legal form from both rows: one is enough, two that differ are not, and a failed read says so', async () => {
    const read = (settings: Row, companyRow: Row, error = false) => readAccountOwner(company(settings, companyRow, error).db.supabase as never, 'co-1', NOW)
    expect(await read({ org_number: OWNER_TEN, entity_type: 'enskild_firma' }, { org_number: OWNER_TEN, entity_type: null })).toEqual({ read: true, owner: OWNER })
    expect(await read({ org_number: OWNER_TEN }, { org_number: OWNER_TEN, entity_type: 'enskild_firma' })).toEqual({ read: true, owner: OWNER })
    expect(await read({ org_number: OWNER_TEN, entity_type: 'enskild_firma' }, { org_number: OWNER_TEN, entity_type: 'enskild_firma' })).toEqual({ read: true, owner: OWNER })
    expect(await read({ org_number: OWNER_TEN, entity_type: 'enskild_firma' }, { org_number: OWNER_TEN, entity_type: 'aktiebolag' })).toEqual({ read: true, owner: null, reason: 'legal_form_rows_disagree' })
    expect(await read({ org_number: null }, { org_number: OWNER_TEN, entity_type: 'enskild_firma' })).toEqual({ read: true, owner: OWNER })
    expect(await read({ org_number: OWNER_TEN }, null, true)).toEqual({ read: false })
  })
})
