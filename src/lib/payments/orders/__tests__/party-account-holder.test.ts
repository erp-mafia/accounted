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
import { accountOwnerKey, certainOwnerNumber, likelyOwnerNumber } from '@/lib/bank-feed/private-account-holder'
import { luhnCheckDigit } from '@/lib/bankgiro/luhn'
import { companyOrgNumber } from '@/lib/company/org-number'
import { orgNumberKey } from '@/lib/invariants/org-number'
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

/** Skatteverket's published test samordningsnummer, in ten digits: a person's number with a day past 60. */
const COORDINATION = '780186-2397'
/** A day that is no day of the calendar, with a valid check digit built here: no person's number. */
const NO_DAY = `9002302${'38'}${luhnCheckDigit('900230238')}`
const AKTIEBOLAG = '559538-6219'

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
  const personalNumber = stored ?? typed ?? (signer.lookupOnFile === false ? null : await signerPersonalNumberOnFile(ctx.userId, ctx.companyId))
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
  { name: 'aktiebolag', settings: { org_number: AKTIEBOLAG, entity_type: 'aktiebolag' }, company: { org_number: AKTIEBOLAG, entity_type: 'aktiebolag' } },
  { name: 'number on the company row only', settings: { org_number: null }, company: { org_number: OWNER_TEN, entity_type: 'enskild_firma' } },
  { name: 'company row unreadable', settings: { org_number: OWNER_TEN }, company: null, companyError: true },
  { name: 'company row unreadable, form on settings', settings: { org_number: OWNER_TEN, entity_type: 'enskild_firma' }, company: null, companyError: true },
  { name: 'a samordningsnummer', settings: { org_number: COORDINATION }, company: { org_number: COORDINATION, entity_type: 'enskild_firma' } },
  { name: 'no day of the calendar', settings: { org_number: NO_DAY }, company: { org_number: NO_DAY, entity_type: 'enskild_firma' } },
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
    let ownersTypedCells = 0
    let outsideOwnersTyped = 0
    for (const variant of VARIANTS) {
      const made = gridCompany(variant)
      for (const cell of signerCells([null, PREPARER, OWNER])) {
        const before = await run(partyAsBefore, made, cell)
        const now = await run(buildPartyContext as unknown as typeof partyAsBefore, made, cell)
        const session = cell.lookupOnFile !== false
        const owners = cell.psuType === 'personal' && !cell.otherSignatory
        const decides = owners && cell.kept !== 'kept' && cell.typed !== '12345' && (cell.typed !== null || session)
        const differs = JSON.stringify(now.answer) !== JSON.stringify(before.answer)
        if (differs) changed += 1
        if (now.holderSigns) told += 1
        if (differs && !decides) note({ variant: variant.name, cell, before: before.answer, now: now.answer })
        if (JSON.stringify(now.read) !== JSON.stringify(before.read) && !decides) note({ variant: variant.name, cell, read: [before.read, now.read] })
        if (now.holderSigns && (!cell.requireSigner || !session || !owners || cell.typed === '12345')) note({ variant: variant.name, cell, holderSigns: true })
        // The owner's number typed is never the acting person's own, whatever the account context: exactly
        // where the typed ten digits are the company's, read as a person's number.
        const read = now.answer as { ok?: boolean; ctx?: { companyOrgNumber?: string } }
        const ownersTyped = read.ok === true && cell.typed === OWNER_TEN && read.ctx?.companyOrgNumber?.replace(/\D/g, '') === `${BIRTH}${SERIAL}`
        if (now.typedIsOwner !== ownersTyped) note({ variant: variant.name, cell, typedIsOwner: now.typedIsOwner })
        if (now.typedIsOwner) ownersTypedCells += 1
        if (now.typedIsOwner && !decides) outsideOwnersTyped += 1
      }
    }
    expect(outside).toEqual([])
    expect(changed).toBeGreaterThan(0)
    expect(told).toBeGreaterThan(0)
    // Corporate agreements, kept numbers and other signatories among them.
    expect(outsideOwnersTyped).toBeGreaterThan(0)
    expect(ownersTypedCells).toBeGreaterThan(outsideOwnersTyped)
  })

  describe('who the owner is: the number decides, as the connector service does', () => {
    it('is the owner whatever the legal-form rows say, when the number is a person\'s', async () => {
      mocks.onFile.mockResolvedValue(OWNER)
      for (const [settingsForm, companyForm] of [['enskild_firma', 'aktiebolag'], ['aktiebolag', 'enskild_firma'], [null, null], ['aktiebolag', 'aktiebolag']]) {
        const rows = company({ org_number: OWNER_TEN, entity_type: settingsForm }, { org_number: OWNER_TEN, entity_type: companyForm })
        expect(await buildPartyContext(rows.ctx, account('personal'), nothingTyped, { requireSigner: true })).toMatchObject({ ok: true, holderSigns: true, ctx: { signerPersonalNumber: OWNER } })
        expect(rows.db.tables()).not.toContain('companies')
      }
    })

    it.each([
      ['an aktiebolag', AKTIEBOLAG],
      ['a check digit that is wrong', `${BIRTH.slice(0, 4)}61-${SERIAL}`],
      ['no day of the calendar', NO_DAY],
    ])('refuses a signing up front for a company whose number is no person\'s: %s', async (_name, orgNumber) => {
      const refusal = { ok: false, outcome: { ok: false, code: 'PAYMENT_PRIVATE_ACCOUNT_OWNER_UNKNOWN' } }
      expect(await buildPartyContext(company({ org_number: orgNumber }, { org_number: orgNumber, entity_type: 'enskild_firma' }).ctx, account('personal'), nothingTyped, { requireSigner: true })).toEqual(refusal)
      expect(await buildPartyContext(company({ org_number: orgNumber }, { org_number: orgNumber, entity_type: 'enskild_firma' }).ctx, account('personal'), { ...nothingTyped, personalNumber: TYPED }, { requireSigner: true })).toEqual(refusal)
    })

    it('takes a samordningsnummer as a person\'s number', async () => {
      const coordination = company({ org_number: COORDINATION }, { org_number: COORDINATION, entity_type: 'enskild_firma' })
      const built = await buildPartyContext(coordination.ctx, account('personal'), { ...nothingTyped, personalNumber: `19${COORDINATION}` }, { requireSigner: true })
      expect(built).toMatchObject({ ok: true, typedIsOwner: true, ctx: { signerPersonalNumber: `19${COORDINATION.replace('-', '')}` } })
    })

    it('says in both languages why such a company cannot pay from a private agreement, and what works, pointing to no page', () => {
      const entry = getErrorEntry('PAYMENT_PRIVATE_ACCOUNT_OWNER_UNKNOWN')
      expect(entry).toMatchObject({ httpStatus: 400 })
      expect(entry?.message_sv).toContain('inget personnummer')
      expect(entry?.message_sv).toContain('företagskonto')
      expect(entry?.message_sv).not.toContain('Inställningar')
      expect(entry?.message_en).toContain('not a personal identity number')
      expect(entry?.message_en).toContain('business account')
      expect(entry?.message_en).not.toContain('Settings')
    })

    it('keeps the old order for a call that starts no signing, for a company whose number is no person\'s', async () => {
      const cancel = await buildPartyContext(company({ org_number: AKTIEBOLAG }, null).ctx, account('personal'), { personalNumber: null, ipAddress: null, userAgent: null }, { batchId: 'batch-1', unattended: true })
      expect(cancel).toMatchObject({ ok: true, ctx: { signerPersonalNumber: PREPARER } })
    })
  })

  describe('the twelve digits sent', () => {
    it('names the owner from the person\'s own number on file when it has the owner\'s ten digits, and the screen says so', async () => {
      mocks.onFile.mockResolvedValue(BORN_1912)
      const built = await buildPartyContext(soleTrader(tenAs('')).ctx, account('personal'), nothingTyped, { requireSigner: true })
      if (!built.ok) throw new Error('party not built')
      expect(built).toMatchObject({ holderSigns: true, typedIsOwner: false, ctx: { accountContext: 'private', signerPersonalNumber: BORN_1912 } })
      // The outside judge: the signer sent has the ten digits the company's number has.
      const sent = toConnectorParty(built.ctx)
      expect(paymentsPartySchema.safeParse(sent).success).toBe(true)
      expect(sent.signerPersonalNumber?.slice(-10)).toBe(sent.orgNumber)
    })

    it.each([
      ['twelve digits a living person can have', `19${BIRTH}-${SERIAL}`],
      ['twelve digits written together', OWNER],
      ['a century typo that still names a living person: an owner born 2012 stored with 19', tenAs('19')],
      ['a century typo that still names a living person: an owner born 1912 stored with 20', tenAs('20')],
      ['ten digits, an owner past 100 among them', tenAs('')],
      ['a century typo: a birth date after today', `20${BIRTH}-${SERIAL}`],
      ['a 16 prefix', `16${BIRTH}-${SERIAL}`],
      ['an 18 prefix', `18${BIRTH}-${SERIAL}`],
      ['a plus form', `${BIRTH}+${SERIAL}`],
    ])('else names nobody from the stored number, so a signing with nothing typed asks for the number: %s', async (_name, stored) => {
      for (const onFile of [PREPARER, null]) {
        mocks.onFile.mockResolvedValue(onFile)
        const asked = await buildPartyContext(soleTrader(stored).ctx, account('personal'), nothingTyped, { requireSigner: true })
        expect(asked).toEqual({ ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' } })
      }
    })

    it.each([
      ['an owner past 100 stored in ten digits', tenAs(''), BORN_1912, BORN_1912],
      ['a century typo in the stored number', `20${BIRTH}-${SERIAL}`, `19${BIRTH}-${SERIAL}`, OWNER],
      ['a 16 prefix', `16${BIRTH}-${SERIAL}`, OWNER, OWNER],
      ['an 18 prefix', `18${BIRTH}-${SERIAL}`, OWNER_TEN, OWNER],
      ['a plus form', `${BIRTH}+${SERIAL}`, OWNER, OWNER],
    ])('takes the owner\'s own typed number: %s', async (_name, stored, typed, sent) => {
      const built = await buildPartyContext(soleTrader(stored).ctx, account('personal'), { ...nothingTyped, personalNumber: typed }, { requireSigner: true })
      expect(built).toMatchObject({ ok: true, typedIsOwner: true, holderSigns: true, ctx: { signerPersonalNumber: sent } })
    })

    it('sends a typed number that states its century as typed, and one typed in ten digits with the century of the person\'s own number when it is the owner\'s, never the stored one\'s', async () => {
      // As typed: twelve digits, or a plus.
      const twelve = await buildPartyContext(soleTrader(tenAs('19')).ctx, account('personal'), { ...nothingTyped, personalNumber: BORN_2012 }, { requireSigner: true })
      expect(twelve).toMatchObject({ ok: true, ctx: { signerPersonalNumber: BORN_2012 } })
      const plus = await buildPartyContext(soleTrader(tenAs('')).ctx, account('personal'), { ...nothingTyped, personalNumber: tenAs('', '+') }, { requireSigner: true })
      expect(plus).toMatchObject({ ok: true, ctx: { signerPersonalNumber: BORN_1912 } })
      // A plus states the century even against a number on file with the same ten digits and another one.
      mocks.onFile.mockResolvedValue(BORN_2012)
      const plusOverOwn = await buildPartyContext(soleTrader(tenAs('')).ctx, account('personal'), { ...nothingTyped, personalNumber: tenAs('', '+') }, { requireSigner: true })
      expect(plusOverOwn).toMatchObject({ ok: true, ctx: { signerPersonalNumber: BORN_1912 } })
      mocks.onFile.mockResolvedValue(PREPARER)
      // Ten digits: the person's own number, else the reading the typed form carries. A stored
      // century is no reason: an owner born 2012 whose number is stored with 19 types it in ten digits.
      const stored = await buildPartyContext(soleTrader(tenAs('19')).ctx, account('personal'), { ...nothingTyped, personalNumber: tenAs('') }, { requireSigner: true })
      expect(stored).toMatchObject({ ok: true, ctx: { signerPersonalNumber: BORN_2012 } })
      mocks.onFile.mockResolvedValue(BORN_1912)
      const mine = await buildPartyContext(soleTrader(tenAs('')).ctx, account('personal'), { ...nothingTyped, personalNumber: tenAs('') }, { requireSigner: true })
      expect(mine).toMatchObject({ ok: true, ctx: { signerPersonalNumber: BORN_1912 } })
      mocks.onFile.mockResolvedValue(PREPARER)
      const guessed = await buildPartyContext(soleTrader(tenAs('')).ctx, account('personal'), { ...nothingTyped, personalNumber: tenAs('') }, { requireSigner: true })
      expect(guessed).toMatchObject({ ok: true, ctx: { signerPersonalNumber: BORN_2012 } })
    })

    it('refuses a typed number whose ten digits are someone else\'s, in a session and on the link', async () => {
      for (const lookupOnFile of [undefined, false]) {
        const refused = await buildPartyContext(soleTrader().ctx, account('personal'), { ...nothingTyped, personalNumber: TYPED, ...(lookupOnFile === false ? { lookupOnFile } : {}) }, { requireSigner: true })
        expect(refused).toEqual({ ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_NOT_ACCOUNT_HOLDER' } })
      }
      expect(mocks.onFile).not.toHaveBeenCalled()
    })

    it('takes the owner\'s number typed on the signing link, and says nothing there', async () => {
      const link = await buildPartyContext(soleTrader().ctx, account('personal'), { ...nothingTyped, personalNumber: OWNER, lookupOnFile: false }, { requireSigner: true })
      expect(link).toMatchObject({ ok: true, typedIsOwner: true, holderSigns: false, ctx: { signerPersonalNumber: OWNER } })
    })

    it('reads nothing on the signing link without a typed number, and refuses the signing for a number', async () => {
      const link = soleTrader(`19${BIRTH}-${SERIAL}`)
      expect(await buildPartyContext(link.ctx, account('personal'), { ...nothingTyped, lookupOnFile: false }, { requireSigner: true })).toEqual({
        ok: false,
        outcome: { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' },
      })
      expect(mocks.onFile).not.toHaveBeenCalled()
      expect(link.db.tables().filter((table) => table === 'company_settings')).toHaveLength(1)
    })

    it.each([
      ['ten digits, with someone else\'s number on file', OWNER_TEN, PREPARER, OWNER],
      ['ten digits, nothing on file', tenAs(''), null, BORN_2012],
      ['twelve digits a living person can have', tenAs('19'), PREPARER, BORN_1912],
      ['a plus a living person can have', tenAs('', '+'), PREPARER, BORN_1912],
      ['a stored century no living person has', `20${BIRTH}-${SERIAL}`, PREPARER, OWNER],
      ['the person\'s own number with the owner\'s ten digits before the stored one', tenAs('20'), BORN_1912, BORN_1912],
    ])('names the owner on a call that starts no signing, by the best twelve digits there are: %s', async (_name, stored, onFile, sent) => {
      mocks.onFile.mockResolvedValue(onFile)
      const calls: Options[] = [{ batchId: 'batch-1', unattended: true }, { batchId: 'batch-1' }, {}]
      for (const options of calls) {
        const call = await buildPartyContext(soleTrader(stored).ctx, account('personal'), { personalNumber: null, ipAddress: null, userAgent: null }, options)
        expect(call).toMatchObject({ ok: true, holderSigns: false, typedIsOwner: false, ctx: { signerPersonalNumber: sent } })
      }
    })

    it('names the owner by the usual reading when the stored number cannot be read a second time on a call that starts no signing, and a signing reads it not at all', async () => {
      const flaky = () => {
        const made = company({ org_number: tenAs('19') }, { org_number: tenAs('19'), entity_type: 'enskild_firma' })
        // The party's own read of the number answers; the owner's read of it, second, fails.
        made.db.setTable('company_settings', [{ data: { org_number: tenAs('19') } }, { error: { message: 'connection reset' } }])
        return made
      }
      const cancel = flaky()
      const cancelled = await buildPartyContext(cancel.ctx, account('personal'), { personalNumber: null, ipAddress: null, userAgent: null }, { batchId: 'batch-1', unattended: true })
      expect(cancelled).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: BORN_2012 } })
      expect(cancel.log.warn).toHaveBeenCalledTimes(1)
      const signing = flaky()
      expect(await buildPartyContext(signing.ctx, account('personal'), nothingTyped, { requireSigner: true })).toEqual({ ok: false, outcome: { ok: false, code: 'PAYMENT_SIGNER_PERSONAL_NUMBER_REQUIRED' } })
      expect(signing.db.tables().filter((table) => table === 'company_settings')).toHaveLength(1)
      expect(signing.log.warn).not.toHaveBeenCalled()
    })
  })

  it('lets another signatory sign as themselves, typed or on file, with nothing about the owner decided or refused', async () => {
    const second = soleTrader(AKTIEBOLAG)
    expect(await buildPartyContext(second.ctx, account('personal'), nothingTyped, { requireSigner: true, otherSignatory: true })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: PREPARER } })
    expect(await buildPartyContext(second.ctx, account('personal'), { ...nothingTyped, personalNumber: TYPED }, { requireSigner: true, otherSignatory: true })).toMatchObject({ ok: true, typedIsOwner: false, ctx: { signerPersonalNumber: TYPED } })
    expect(await buildPartyContext(second.ctx, account('personal'), { ...nothingTyped, personalNumber: TYPED }, { batchId: 'batch-1', otherSignatory: true })).toMatchObject({ ok: true, ctx: { signerPersonalNumber: TYPED } })
  })

  it('tells the screen on a signing reopened later, whose payments were kept with the owner\'s number, and only then', async () => {
    mocks.storedBatchPsu.mockResolvedValue(OWNER)
    expect(await buildPartyContext(soleTrader().ctx, account('personal'), nothingTyped, { requireSigner: true, batchId: 'batch-1' })).toMatchObject({ ok: true, storedPsu: true, holderSigns: true, ctx: { signerPersonalNumber: OWNER } })
    // A poll of the same signing says nothing.
    expect(await buildPartyContext(soleTrader().ctx, account('personal'), nothingTyped, { batchId: 'batch-1' })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: OWNER } })
    // Payments kept with another number: that number signs, and the screen is told nothing.
    mocks.storedBatchPsu.mockResolvedValue(KEPT)
    expect(await buildPartyContext(soleTrader().ctx, account('personal'), nothingTyped, { requireSigner: true, batchId: 'batch-1' })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: KEPT } })
  })

  it('never takes the owner\'s typed number for the acting person\'s own, whatever the order\'s account context', async () => {
    const typedOwner = { ...nothingTyped, personalNumber: OWNER_TEN }
    for (const psuType of ['personal', 'business', undefined] as const) {
      expect(await buildPartyContext(soleTrader().ctx, account(psuType), typedOwner, { requireSigner: true })).toMatchObject({ ok: true, typedIsOwner: true })
      expect(await buildPartyContext(soleTrader().ctx, account(psuType), typedOwner, { requireSigner: true, otherSignatory: true })).toMatchObject({ ok: true, typedIsOwner: true })
    }
    // A corporate agreement still signs with the number as typed.
    expect(await buildPartyContext(soleTrader().ctx, account('business'), typedOwner, { requireSigner: true })).toMatchObject({ ok: true, ctx: { accountContext: 'corporate', signerPersonalNumber: OWNER } })
    // Someone else's number typed is theirs, as before; and a company whose number is no person's has no owner's number.
    expect(await buildPartyContext(soleTrader().ctx, account('business'), { ...nothingTyped, personalNumber: TYPED }, { requireSigner: true })).toMatchObject({ ok: true, typedIsOwner: false })
    expect(await buildPartyContext(soleTrader(AKTIEBOLAG).ctx, account('business'), typedOwner, { requireSigner: true })).toMatchObject({ ok: true, typedIsOwner: false })
  })

  it('leaves a corporate agreement alone: the person\'s number, typed or on file, and nothing more read', async () => {
    const corporate = soleTrader()
    expect(ownerSignsAccount('corporate')).toBe(false)
    expect(await buildPartyContext(corporate.ctx, account('business'), nothingTyped, { requireSigner: true })).toMatchObject({ ok: true, holderSigns: false, ctx: { signerPersonalNumber: PREPARER } })
    expect(await buildPartyContext(corporate.ctx, account('business'), { ...nothingTyped, personalNumber: TYPED }, { requireSigner: true })).toMatchObject({ ok: true, typedIsOwner: false, ctx: { signerPersonalNumber: TYPED } })
    expect(corporate.db.tables().filter((table) => table === 'company_settings')).toHaveLength(2)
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

describe('the owner\'s number in the shared home', () => {
  it.each(SPELLINGS)('reads %s as the service does: its ten digits, when they are a person\'s', (stored) => {
    const key = orgNumberKey(stored)
    const person = stored !== `${BIRTH.slice(0, 4)}61-${SERIAL}`
    expect(accountOwnerKey(key)).toBe(person ? key : null)
  })

  it('reads no person in an aktiebolag, a wrong check digit, a day of no calendar, or nothing', () => {
    expect(accountOwnerKey(orgNumberKey(AKTIEBOLAG))).toBeNull()
    expect(accountOwnerKey(NO_DAY)).toBeNull()
    expect(accountOwnerKey(null)).toBeNull()
    expect(accountOwnerKey(orgNumberKey(COORDINATION))).toBe(orgNumberKey(COORDINATION))
  })

  it('is sure only of the person\'s own number with the owner\'s ten digits, never of a stored one', async () => {
    expect(await certainOwnerNumber(orgNumberKey(OWNER_TEN) as string, async () => OWNER)).toBe(OWNER)
    expect(await certainOwnerNumber(TEN, async () => BORN_1912)).toBe(BORN_1912)
    expect(await certainOwnerNumber(orgNumberKey(OWNER_TEN) as string, async () => PREPARER)).toBeNull()
    expect(await certainOwnerNumber(orgNumberKey(OWNER_TEN) as string, async () => null)).toBeNull()
  })

  const likelyFor = (stored: string, mine: string | null = null) =>
    likelyOwnerNumber(orgNumberKey(stored) as string, async () => mine, async () => stored, NOW)
  it.each([
    [`19${BIRTH}-${SERIAL}`, OWNER],
    [OWNER, OWNER],
    [tenAs('19'), BORN_1912],
    [tenAs('20'), BORN_2012],
    [tenAs('', '+'), BORN_1912],
    [OWNER_TEN, OWNER],
    [`${BIRTH}${SERIAL}`, OWNER],
    [`20${BIRTH}-${SERIAL}`, OWNER],
    [`${BIRTH}+${SERIAL}`, OWNER],
    [`16${BIRTH}-${SERIAL}`, OWNER],
    [`18${BIRTH}-${SERIAL}`, OWNER],
    [tenAs(''), BORN_2012],
  ])('names the owner stored as %s on a call that starts no signing: %s', async (stored, expected) => {
    expect(await likelyFor(stored)).toBe(expected)
  })

  it('names the owner by the person\'s own number with the owner\'s ten digits before anything stored, and reads the store only when it is not', async () => {
    const stored = vi.fn(async () => tenAs('20'))
    expect(await likelyOwnerNumber(TEN, async () => BORN_1912, stored, NOW)).toBe(BORN_1912)
    expect(stored).not.toHaveBeenCalled()
    expect(await likelyOwnerNumber(TEN, async () => PREPARER, stored, NOW)).toBe(BORN_2012)
    expect(stored).toHaveBeenCalledTimes(1)
  })

  it('takes a stored century a living person can have: born no more than 120 years ago, and not after today', async () => {
    const at = (date: string) => new Date(`${date}T12:00:00Z`)
    // Born 1912-12-12: still 119 on 2032-12-11, and 120 on 2032-12-12, when the usual reading is taken instead.
    expect(await likelyOwnerNumber(TEN, async () => null, async () => tenAs('19'), at('2032-12-11'))).toBe(BORN_1912)
    expect(await likelyOwnerNumber(TEN, async () => null, async () => tenAs('19'), at('2032-12-12'))).toBe(BORN_2012)
    // Born 2090-01-01 is after today, so the usual reading names 1990.
    expect(await likelyOwnerNumber(orgNumberKey(OWNER_TEN) as string, async () => null, async () => `20${BIRTH}-${SERIAL}`, at('2026-12-11'))).toBe(OWNER)
    expect(await likelyOwnerNumber(TEN, async () => null, async () => tenAs('20'), at('2012-12-12'))).toBe(BORN_2012)
  })
})
