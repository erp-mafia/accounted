/**
 * A säte typed over the register's (lib/company/registered-office-warning.ts).
 *
 * `company_settings.registered_office` is filled from SCB's Säteskommun and
 * stays editable. The annual report prints what is stored, so a settings save
 * that changes the säte to another one than the register answers goes through
 * and says so, on every door: the settings page, v1 and the MCP tool
 * (settings.update). It is a note, never a refusal, and only for a real
 * change: the settings page resends the stored säte on every save.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const scb = vi.hoisted(() => ({
  configured: true,
  lookupByOrgNumber: vi.fn(),
  createScbClient: vi.fn(),
}))

vi.mock('@/lib/parties/scb/config', () => ({
  isScbConfigured: () => scb.configured,
  scbConfigFromEnv: () => ({ baseUrl: 'https://scb.test', pfx: Buffer.from(''), passphrase: 'x', timeoutMs: 20_000 }),
}))
vi.mock('@/lib/parties/scb/client', () => ({ createScbClient: scb.createScbClient }))

import { eventBus } from '@/lib/events/bus'
import { createLogger } from '@/lib/logger'
import { settingsUpdate } from '@/lib/operations/company-settings'
import type { OperationWarning } from '@/lib/operations/types'
import { registeredOfficeUnlikeRegister } from '../registered-office'
import {
  REGISTERED_OFFICE_DIFFERS_FROM_REGISTER,
  findRegisteredOfficeRegisterWarning,
  registeredOfficeRegisterWarning,
  sameRegisteredOffice,
} from '../registered-office-warning'
import { updateCompanySettings, type UpdateCompanySettingsOptions } from '../settings-service'

const COMPANY = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-0000000000aa'
/** An aktiebolag whose säte was filled from the register when it was created. */
const STORED = {
  id: 'cs-1',
  company_id: COMPANY,
  entity_type: 'aktiebolag',
  company_name: 'Exempelbolaget AB',
  org_number: '5560125790',
  registered_office: 'Göteborg' as string | null,
  reminder_days_level_1: 15,
  reminder_days_level_2: 30,
  reminder_days_level_3: 45,
}
const HAS_DEADLINES = { data: null, count: 5 }

/** SCB answers this municipality as the company's Säteskommun; null means it has no row. */
function registerAnswers(municipality: string | null) {
  scb.lookupByOrgNumber.mockResolvedValue(
    municipality
      ? { found: true, facts: [{ field: 'seat', value: { municipality } }] }
      : { found: false, facts: [] },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  scb.configured = true
  scb.createScbClient.mockReturnValue({ lookupByOrgNumber: scb.lookupByOrgNumber })
  registerAnswers('Göteborg')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

/** One settings save through the service: the stored row is read, then (unless a dry run) updated. */
async function save(
  body: Record<string, unknown>,
  options: Partial<UpdateCompanySettingsOptions> = {},
  stored: Record<string, unknown> = STORED,
) {
  const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
  enqueue({ data: stored })
  if (!options.dryRun) enqueue({ data: { ...stored, ...body } }) // update ... returning
  enqueue(HAS_DEADLINES)
  const outcome = await updateCompanySettings(
    { supabase: supabase as never, companyId: COMPANY, userId: USER, log: createLogger('test') },
    body,
    { adminVerified: true, via: 'app', findReopenedFiledVatPeriods: async () => [], ...options },
  )
  const warnings: OperationWarning[] = !outcome.ok
    ? []
    : outcome.dryRun
      ? ((outcome.preview.warnings as OperationWarning[] | undefined) ?? [])
      : (outcome.warnings ?? [])
  return { outcome, warnings, updates: findCalls('company_settings', 'update') }
}

describe('sameRegisteredOffice', () => {
  it('reads past letter case and spacing, and nothing else', () => {
    expect(sameRegisteredOffice('Göteborg', '  GÖTEBORG ')).toBe(true)
    expect(sameRegisteredOffice('Upplands  Väsby', 'upplands väsby')).toBe(true)
    expect(sameRegisteredOffice('Göteborg', 'Mölndal')).toBe(false)
    expect(sameRegisteredOffice('Goteborg', 'Göteborg')).toBe(false)
    expect(sameRegisteredOffice(null, '  ')).toBe(true)
    expect(sameRegisteredOffice(null, 'Göteborg')).toBe(false)
  })
})

describe('registeredOfficeUnlikeRegister', () => {
  it("answers the register's säte only when it is another one", async () => {
    await expect(registeredOfficeUnlikeRegister('5560125790', 'Mölndal')).resolves.toBe('Göteborg')
    await expect(registeredOfficeUnlikeRegister('5560125790', ' göteborg ')).resolves.toBeNull()
  })

  it('asks nothing about a blank säte, and answers null when the register has no answer', async () => {
    await expect(registeredOfficeUnlikeRegister('5560125790', '  ')).resolves.toBeNull()
    expect(scb.createScbClient).not.toHaveBeenCalled()
    registerAnswers(null)
    await expect(registeredOfficeUnlikeRegister('5560125790', 'Mölndal')).resolves.toBeNull()
  })
})

describe('a settings save that changes the säte', () => {
  it('stores a säte that differs from the register and says what the register answers', async () => {
    const { outcome, warnings, updates } = await save({ registered_office: 'Mölndal' })
    // Never a refusal: the row is written with what was typed.
    expect(outcome.ok).toBe(true)
    expect(updates).toHaveLength(1)
    expect(updates[0][0]).toMatchObject({ registered_office: 'Mölndal' })
    expect(warnings).toEqual([
      {
        code: REGISTERED_OFFICE_DIFFERS_FROM_REGISTER,
        message_sv:
          'Registret (SCB) anger säte Göteborg, inte Mölndal. Årsredovisningen ska ange det säte som är registrerat hos Bolagsverket: kontrollera bolagsordningen.',
        message_en:
          'The register (SCB) gives the registered office (säte) as Göteborg, not Mölndal. The annual report must state the seat registered with Bolagsverket, so check the bolagsordning (articles of association).',
        registered_office: 'Mölndal',
        register_registered_office: 'Göteborg',
      },
    ])
    expect(scb.lookupByOrgNumber).toHaveBeenCalledWith('5560125790')
  })

  it('says nothing when the typed säte is the register\'s in another case or spacing', async () => {
    const { outcome, warnings } = await save({ registered_office: 'göteborg' }, {}, { ...STORED, registered_office: 'Mölndal' })
    expect(outcome.ok).toBe(true)
    expect(warnings).toEqual([])
  })

  it('does not ask the register when the save resends the stored säte (every save of the page does)', async () => {
    registerAnswers('Stockholm')
    const { outcome, warnings } = await save({ registered_office: 'Göteborg', company_name: 'Exempelbolaget AB' })
    expect(outcome.ok).toBe(true)
    expect(warnings).toEqual([])
    expect(scb.createScbClient).not.toHaveBeenCalled()
  })

  it('does not ask when the save clears the säte or leaves it out', async () => {
    expect((await save({ registered_office: null })).warnings).toEqual([])
    expect((await save({ company_name: 'Exempelbolaget AB' })).warnings).toEqual([])
    expect(scb.createScbClient).not.toHaveBeenCalled()
  })

  it.each([
    ['the register has no row for the company', () => registerAnswers(null)],
    ['the lookup fails', () => scb.lookupByOrgNumber.mockRejectedValue(new Error('SCB svarade 500'))],
    ['no register is configured on the installation', () => { scb.configured = false }],
  ])('saves without a warning when %s', async (_name, arrange) => {
    arrange()
    const { outcome, warnings, updates } = await save({ registered_office: 'Mölndal' })
    expect(outcome.ok).toBe(true)
    expect(updates).toHaveLength(1)
    expect(warnings).toEqual([])
  })

  it('never asks about a sole trader: the org number is a personnummer and there is no säte in the register', async () => {
    const soleTrader = { ...STORED, entity_type: 'enskild_firma', org_number: '8501011234', registered_office: null }
    const { outcome, warnings } = await save({ registered_office: 'Mölndal' }, {}, soleTrader)
    expect(outcome.ok).toBe(true)
    expect(warnings).toEqual([])
    expect(scb.createScbClient).not.toHaveBeenCalled()
  })

  it('says it in the preview of a dry run, and writes nothing', async () => {
    const { outcome, warnings, updates } = await save({ registered_office: 'Mölndal' }, { dryRun: true })
    expect(outcome.ok && outcome.dryRun).toBe(true)
    expect(updates).toHaveLength(0)
    expect(warnings.map((w) => w.code)).toEqual([REGISTERED_OFFICE_DIFFERS_FROM_REGISTER])
  })
})

describe('settings.update (v1 and gnubok_update_company_settings)', () => {
  /** The operation as a door runs it: the service reads the caller's role itself. */
  async function runOperation(dryRun: boolean) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: STORED })
    enqueue({ data: { role: 'owner' } })
    if (!dryRun) enqueue({ data: { ...STORED, registered_office: 'Mölndal' } })
    enqueue(HAS_DEADLINES)
    return settingsUpdate.run(
      { supabase: supabase as never, companyId: COMPANY, userId: USER, log: createLogger('test') },
      { registered_office: 'Mölndal' } as never,
      { dryRun },
    )
  }

  it('shows the agent the warning in the staged preview, with the register\'s säte as a field', async () => {
    const outcome = await runOperation(true)
    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (outcome.ok && outcome.dryRun) {
      expect(outcome.preview.registered_office).toBe('Mölndal')
      expect(findRegisteredOfficeRegisterWarning(outcome.preview.warnings)).toMatchObject({
        registered_office: 'Mölndal',
        register_registered_office: 'Göteborg',
      })
    }
  })

  it('answers it again when the change is committed', async () => {
    const outcome = await runOperation(false)
    expect(outcome.ok).toBe(true)
    if (outcome.ok && !outcome.dryRun) {
      expect(outcome.data.registered_office).toBe('Mölndal')
      expect(outcome.warnings?.map((w) => w.code)).toEqual([REGISTERED_OFFICE_DIFFERS_FROM_REGISTER])
    }
  })
})

describe('findRegisteredOfficeRegisterWarning', () => {
  it('finds the warning among the others a save answers, and only a whole one', () => {
    const warning = registeredOfficeRegisterWarning('Mölndal', 'Göteborg')
    const other = { code: 'DIMENSION_CODES_IMPORTED', message_sv: 'x', message_en: 'x' }
    expect(findRegisteredOfficeRegisterWarning([other, warning])).toEqual(warning)
    expect(findRegisteredOfficeRegisterWarning([other])).toBeNull()
    expect(findRegisteredOfficeRegisterWarning(undefined)).toBeNull()
    expect(findRegisteredOfficeRegisterWarning([{ code: REGISTERED_OFFICE_DIFFERS_FROM_REGISTER }])).toBeNull()
  })
})
