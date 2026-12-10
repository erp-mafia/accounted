/**
 * The kontrolluppgifter a downloaded KU31 or KU20 file carried, and the
 * borttag every later file carries for each one that no longer holds. The
 * service client and the admin check are mocked; decryption is a stand-in
 * that reads "enc:<12 digits>".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: vi.fn() }))
vi.mock('@/lib/auth/bankid', () => ({
  decryptStoredPersonalNumber: vi.fn((stored: string) => {
    if (!stored.startsWith('enc:')) throw new Error('does not decrypt')
    return stored.slice(4)
  }),
}))

const { createServiceClient } = await import('@/lib/supabase/server')
const { requireCompanyAdmin } = await import('@/lib/operations/access')
const { loadKuWithdrawals, loadKuBorttag, recordKuFile, setKuWithdrawalNeverFiled } = await import('../ku-file-identifiers')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const HMAC = (c: string) => c.repeat(64)

function stored(id: string, hmac: string, spec: number, over: Record<string, unknown> = {}) {
  return {
    id,
    personnummer_encrypted: `enc:19800101123${spec}`,
    personnummer_hmac: hmac,
    personnummer_masked: `XXXXXXXX-123${spec}`,
    specification_number: String(spec),
    party_id: `party-${id}`,
    recipient_name: `Mottagare ${id}`,
    last_in_file_at: '2026-12-01T10:00:00.000Z',
    withdrawn_in_file_at: null,
    never_filed_at: null,
    ...over,
  }
}

let mock: ReturnType<typeof createTableMockSupabase>
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
const ctx = () => ({ supabase: {} as never, companyId: COMPANY, userId: USER, log: log as never }) as OperationContext

function setup(rows: unknown[] | { error: { code: string; message: string } }, parties: unknown[] = []) {
  mock = createTableMockSupabase({
    ku_file_identifiers: (chain) => {
      if (chain.some((c) => c.method === 'upsert' || c.method === 'update')) return { data: null }
      return Array.isArray(rows) ? { data: rows } : { data: null, error: rows.error }
    },
    party_person_private: { data: parties },
  })
  vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireCompanyAdmin).mockResolvedValue(null)
})

describe('loadKuWithdrawals', () => {
  it('lists what earlier files carried and the recipients no longer give: a recipient gone and a corrected personnummer', async () => {
    setup(
      [stored('a', HMAC('a'), 1), stored('b', HMAC('b'), 2), stored('c', HMAC('c'), 3)],
      [
        { party_id: 'party-a', personnummer_encrypted: 'enc:x', personnummer_hmac: HMAC('a'), personnummer_masked: 'XXXXXXXX-1231' },
        // Party c's personnummer was corrected: the same party and field 570, another FK215.
        { party_id: 'party-c', personnummer_encrypted: 'enc:y', personnummer_hmac: HMAC('d'), personnummer_masked: 'XXXXXXXX-9999' },
      ],
    )
    const out = await loadKuWithdrawals(COMPANY, 'KU31', 2026, [
      { party_id: 'party-a', specification_number: 1 },
      { party_id: 'party-c', specification_number: 3 },
    ])
    expect(out).toEqual([
      { id: 'b', specification_number: 2, identity: 'XXXXXXXX-1232', name: 'Mottagare b', party_id: 'party-b', last_in_file_at: '2026-12-01T10:00:00.000Z', withdrawn_in_file_at: null, never_filed: false },
      expect.objectContaining({ id: 'c', specification_number: 3, identity: 'XXXXXXXX-1233' }),
    ])
    // Masked only: a status answer never carries ciphertext.
    expect(JSON.stringify(out)).not.toContain('enc:')
    expect(mock.findCalls('ku_file_identifiers', 'eq')).toEqual([['company_id', COMPANY], ['form', 'KU31'], ['income_year', 2026]])
  })

  it('a kontrolluppgift carried again under the same field 570 is no withdrawal, and one said never filed is flagged', async () => {
    setup(
      [stored('a', HMAC('a'), 1), stored('b', HMAC('b'), 2, { never_filed_at: '2026-12-02T08:00:00.000Z' })],
      [{ party_id: 'party-a', personnummer_encrypted: 'enc:x', personnummer_hmac: HMAC('a'), personnummer_masked: 'XXXXXXXX-1231' }],
    )
    const out = await loadKuWithdrawals(COMPANY, 'KU20', 2026, [{ party_id: 'party-a', specification_number: 1 }])
    expect(out.map((w) => [w.id, w.never_filed])).toEqual([['b', true]])
  })

  it('the same person under another field 570 (a party made again) withdraws the old number', async () => {
    setup([stored('a', HMAC('a'), 1)], [{ party_id: 'party-new', personnummer_encrypted: 'enc:x', personnummer_hmac: HMAC('a'), personnummer_masked: 'XXXXXXXX-1231' }])
    const out = await loadKuWithdrawals(COMPANY, 'KU31', 2026, [{ party_id: 'party-new', specification_number: 4 }])
    expect(out.map((w) => w.id)).toEqual(['a'])
  })

  it('reads nothing before the migration (42P01 or PGRST205)', async () => {
    setup({ error: { code: 'PGRST205', message: 'Could not find the table' } })
    expect(await loadKuWithdrawals(COMPANY, 'KU31', 2026, [])).toEqual([])
    setup({ error: { code: '42P01', message: 'relation does not exist' } })
    expect(await loadKuWithdrawals(COMPANY, 'KU31', 2026, [])).toEqual([])
  })

  it('throws on any other read failure', async () => {
    setup({ error: { code: '57014', message: 'timeout' } })
    await expect(loadKuWithdrawals(COMPANY, 'KU31', 2026, [])).rejects.toThrow('ku_file_identifiers read failed')
  })
})

describe('loadKuBorttag', () => {
  it('decrypts each withdrawal for the file, the ones said never filed left out', async () => {
    setup([stored('b', HMAC('b'), 2), stored('c', HMAC('c'), 3, { never_filed_at: '2026-12-02T08:00:00.000Z' })])
    expect(await loadKuBorttag(COMPANY, 'KU31', 2026, [])).toEqual([{ id: 'b', identity: '198001011232', specification_number: 2 }])
  })

  it('answers null when a stored personnummer does not read', async () => {
    setup([stored('b', HMAC('b'), 2, { personnummer_encrypted: '\\xdeadbeef' })])
    expect(await loadKuBorttag(COMPANY, 'KU31', 2026, [])).toBeNull()
  })
})

describe('recordKuFile', () => {
  it('records each carried kontrolluppgift with the register\'s ciphertext and renews it, and stamps the borttag', async () => {
    setup([], [{ party_id: 'party-a', personnummer_encrypted: '\\xabc', personnummer_hmac: HMAC('a'), personnummer_masked: 'XXXXXXXX-1231' }])
    await recordKuFile(ctx(), 'KU31', 2026, [{ party_id: 'party-a', specification_number: 1, name: 'Anna Ek' }], ['b'], new Date('2027-01-10T09:30:00.000Z'))
    expect(mock.findCall('ku_file_identifiers', 'upsert')).toEqual([
      [
        {
          company_id: COMPANY,
          form: 'KU31',
          income_year: 2026,
          personnummer_encrypted: '\\xabc',
          personnummer_hmac: HMAC('a'),
          personnummer_masked: 'XXXXXXXX-1231',
          specification_number: 1,
          party_id: 'party-a',
          recipient_name: 'Anna Ek',
          last_in_file_at: '2027-01-10T09:30:00.000Z',
          withdrawn_in_file_at: null,
          never_filed_at: null,
          never_filed_by: null,
        },
      ],
      { onConflict: 'company_id,form,income_year,personnummer_hmac,specification_number' },
    ])
    expect(mock.findCall('ku_file_identifiers', 'update')).toEqual([{ withdrawn_in_file_at: '2027-01-10T09:30:00.000Z' }])
    expect(mock.findCall('ku_file_identifiers', 'in')).toEqual(['id', ['b']])
  })

  it('logs a failed write and never throws: the file is already made', async () => {
    mock = createTableMockSupabase({
      party_person_private: { data: [{ party_id: 'party-a', personnummer_encrypted: '\\xabc', personnummer_hmac: HMAC('a'), personnummer_masked: 'XXXXXXXX-1231' }] },
      ku_file_identifiers: { data: null, error: { code: '23514', message: 'check violated' } },
    })
    vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
    await expect(recordKuFile(ctx(), 'KU20', 2026, [{ party_id: 'party-a', specification_number: 1, name: 'Anna Ek' }], [])).resolves.toBeUndefined()
    expect(log.warn).toHaveBeenCalledWith('[bolaget] KU file made but its identifiers not recorded', expect.objectContaining({ form: 'KU20', year: 2026 }))
  })

  it('records nothing and stays quiet before the migration', async () => {
    mock = createTableMockSupabase({
      party_person_private: { data: [{ party_id: 'party-a', personnummer_encrypted: '\\xabc', personnummer_hmac: HMAC('a'), personnummer_masked: 'XXXXXXXX-1231' }] },
      ku_file_identifiers: { data: null, error: { code: 'PGRST205', message: 'Could not find the table' } },
    })
    vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
    await recordKuFile(ctx(), 'KU31', 2026, [{ party_id: 'party-a', specification_number: 1, name: 'Anna Ek' }], ['b'])
    expect(log.warn).not.toHaveBeenCalled()
  })
})

describe('setKuWithdrawalNeverFiled', () => {
  it('is for an owner or administrator only', async () => {
    setup([])
    vi.mocked(requireCompanyAdmin).mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN', messageSv: 'nej' })
    expect(await setKuWithdrawalNeverFiled(ctx(), 'b', true)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(mock.findCall('ku_file_identifiers', 'update')).toBeUndefined()
  })

  it('answers NOT_FOUND for a row of another company or none', async () => {
    setup([])
    mock = createTableMockSupabase({ ku_file_identifiers: { data: null } })
    vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
    expect(await setKuWithdrawalNeverFiled(ctx(), 'b', true)).toEqual({ ok: false, code: 'NOT_FOUND' })
    expect(mock.findCalls('ku_file_identifiers', 'eq')).toEqual([['id', 'b'], ['company_id', COMPANY]])
  })

  it('says never filed with who and when, and takes it back', async () => {
    mock = createTableMockSupabase({ ku_file_identifiers: { data: { id: 'b' } } })
    vi.mocked(createServiceClient).mockReturnValue(mock.supabase as never)
    expect(await setKuWithdrawalNeverFiled(ctx(), 'b', true)).toEqual({ ok: true, data: { id: 'b', never_filed: true } })
    expect(mock.findCall('ku_file_identifiers', 'update')).toEqual([{ never_filed_at: expect.any(String), never_filed_by: USER }])
    expect(await setKuWithdrawalNeverFiled(ctx(), 'b', false)).toEqual({ ok: true, data: { id: 'b', never_filed: false } })
    expect(mock.findCalls('ku_file_identifiers', 'update')[1]).toEqual([{ never_filed_at: null, never_filed_by: null }])
  })
})
