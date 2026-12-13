/**
 * A säte typed over the register's (lib/company/registered-office-warning.ts).
 *
 * `company_settings.registered_office` is filled from SCB's Säteskommun and
 * stays editable. The annual report prints what is stored, so a change of
 * the säte to another one than the register answers goes through and says
 * so, once, where the change is first shown: in a dry run's preview
 * (`register_notes`: a staged proposal on the MCP and v1 doors) and in the
 * answer of the settings page's save. It is a note, never a refusal, and
 * only for a real change: the settings page resends the stored säte on every
 * save. The register is asked best effort, so the note is kept out of what a
 * preview token pins and the commit of a previewed change asks nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { operationPreviewToken } from '@/lib/operations/preview-token'
import type { OperationWarning } from '@/lib/operations/types'
import { REGISTERED_OFFICE_LOOKUP_DEADLINE_MS, registeredOfficeUnlikeRegister } from '../registered-office'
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

afterEach(() => {
  vi.useRealTimers()
})

/**
 * One settings save through the service: the stored row is read, then (unless
 * a dry run) updated. `warnings` is what the save says about the register:
 * the answer's warnings, or a dry run's `register_notes`.
 */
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
      ? ((outcome.preview.register_notes as OperationWarning[] | undefined) ?? [])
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

  it('says it in the preview of a dry run, beside the warnings the preview token pins, and writes nothing', async () => {
    const { outcome, warnings, updates } = await save({ registered_office: 'Mölndal' }, { dryRun: true, via: 'api' })
    expect(outcome.ok && outcome.dryRun).toBe(true)
    expect(updates).toHaveLength(0)
    expect(warnings.map((w) => w.code)).toEqual([REGISTERED_OFFICE_DIFFERS_FROM_REGISTER])
    if (outcome.ok && outcome.dryRun) expect(outcome.preview.warnings).toEqual([])
  })

  it('leaves the key out of a dry run that has nothing to say', async () => {
    registerAnswers(null)
    const { outcome } = await save({ registered_office: 'Mölndal' }, { dryRun: true, via: 'api' })
    expect(outcome.ok && outcome.dryRun && 'register_notes' in outcome.preview).toBe(false)
  })

  it.each(['approval', 'api', 'auto_lock'] as const)(
    'never asks the register at a commit that is not the settings page\'s save (%s): the change was previewed',
    async (via) => {
      const { outcome, warnings, updates } = await save({ registered_office: 'Mölndal' }, { via })
      expect(outcome.ok).toBe(true)
      expect(updates).toHaveLength(1)
      expect(warnings).toEqual([])
      expect(scb.createScbClient).not.toHaveBeenCalled()
    },
  )

  it('waits for a register that never answers no longer than its deadline, then saves without a note', async () => {
    vi.useFakeTimers()
    scb.lookupByOrgNumber.mockReturnValue(new Promise(() => {}))
    let answered = false
    const pending = save({ registered_office: 'Mölndal' }).then((result) => {
      answered = true
      return result
    })
    await vi.advanceTimersByTimeAsync(REGISTERED_OFFICE_LOOKUP_DEADLINE_MS - 1)
    expect(answered).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const { outcome, warnings, updates } = await pending
    expect(outcome.ok).toBe(true)
    expect(updates).toHaveLength(1)
    expect(warnings).toEqual([])
    // One question for the save, not one per step of it.
    expect(scb.lookupByOrgNumber).toHaveBeenCalledTimes(1)
  })
})

describe('settings.update (v1 and gnubok_update_company_settings)', () => {
  const INPUT = { registered_office: 'Mölndal' }

  /** The operation as a door runs it: the service reads the caller's role itself. */
  async function runOperation(dryRun: boolean, context: { pendingOperationId?: string } = {}, input: Record<string, unknown> = INPUT) {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: STORED })
    enqueue({ data: { role: 'owner' } })
    if (!dryRun) enqueue({ data: { ...STORED, ...input } })
    enqueue(HAS_DEADLINES)
    return settingsUpdate.run(
      { supabase: supabase as never, companyId: COMPANY, userId: USER, log: createLogger('test'), ...context },
      input as never,
      { dryRun },
    )
  }

  /** The dry run's preview and the token every door pins it with (v1, v1 stage mode, MCP). */
  async function preview(input: Record<string, unknown> = INPUT) {
    const outcome = await runOperation(true, {}, input)
    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a dry run')
    return { preview: outcome.preview, token: operationPreviewToken(settingsUpdate, COMPANY, input, outcome.preview) }
  }

  it('shows the agent the note in the staged preview, with the register\'s säte as a field', async () => {
    const { preview: shown } = await preview()
    expect(shown.registered_office).toBe('Mölndal')
    expect(findRegisteredOfficeRegisterWarning(shown.register_notes)).toMatchObject({
      registered_office: 'Mölndal',
      register_registered_office: 'Göteborg',
    })
    // Not among the pinned warnings.
    expect(shown.warnings).toEqual([])
  })

  it('pins the same preview whatever the register answers: a note that comes or goes never makes a token stale', async () => {
    const answered = await preview()
    registerAnswers(null)
    const silent = await preview()
    scb.lookupByOrgNumber.mockRejectedValue(new Error('SCB svarade 500'))
    const failed = await preview()
    registerAnswers('Stockholm')
    const other = await preview()

    expect(answered.preview).toHaveProperty('register_notes')
    expect(silent.preview).not.toHaveProperty('register_notes')
    expect(failed.preview).not.toHaveProperty('register_notes')
    expect(other.preview).toHaveProperty('register_notes')
    // Dry run with an answer, commit without one, and the reverse: one token.
    expect(silent.token).toBe(answered.token)
    expect(failed.token).toBe(answered.token)
    expect(other.token).toBe(answered.token)
  })

  it('still pins what the commit writes: another säte is another token', async () => {
    const one = await preview()
    const another = await preview({ registered_office: 'Kungsbacka' })
    expect(another.token).not.toBe(one.token)
  })

  it.each([
    ['a direct commit', {}],
    ['the approval of a staged change', { pendingOperationId: 'op-1' }],
  ])('commits %s without asking the register, whatever it would answer', async (_name, context) => {
    for (const arrange of [
      () => registerAnswers('Göteborg'),
      () => registerAnswers(null),
      () => scb.lookupByOrgNumber.mockReturnValue(new Promise(() => {})),
    ]) {
      arrange()
      const outcome = await runOperation(false, context)
      expect(outcome.ok).toBe(true)
      if (outcome.ok && !outcome.dryRun) {
        expect(outcome.data.registered_office).toBe('Mölndal')
        expect(outcome.warnings).toBeUndefined()
      }
    }
    expect(scb.createScbClient).not.toHaveBeenCalled()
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
