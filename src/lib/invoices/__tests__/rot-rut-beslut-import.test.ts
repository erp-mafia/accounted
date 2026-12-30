import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import { importRotRutBeslutFile, type RotRutBeslutFile } from '../rot-rut-beslut-import'
import { readBeslutFile } from '../rot-rut-beslut-file'
import type { SupabaseClient } from '@supabase/supabase-js'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const db = supabase as unknown as SupabaseClient

const REQUEST_ID = '22222222-2222-4222-8222-222222222222'
// Skatteverket official example personnummer (synthetic).
const PNR = '193610058590'
const PNR2 = '193204029064'

const ORG_SETTINGS = { data: { org_number: '878000-3656' } }

function makeRequestRow(overrides: Record<string, unknown> = {}) {
  return {
    id: REQUEST_ID,
    name: 'ROT 2026-07-02',
    status: 'submitted',
    requested_total: 3000,
    decided_total: null,
    decided_at: null,
    skv_referensnummer: null,
    ...overrides,
  }
}

function makeItemRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1',
    invoice_id: 'inv-1',
    requested_amount: 3000,
    invoice: {
      invoice_number: '96458',
      deduction_personnummer_encrypted: encryptPersonnummer(PNR),
    },
    ...overrides,
  }
}

function makeFile(overrides: Partial<RotRutBeslutFile> = {}): RotRutBeslutFile {
  return {
    version: '1',
    utforare: '168780003656',
    beslut: [
      {
        namn: 'ROT 2026-07-02',
        referensnummer: '20260000185-01',
        arenden: [{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 2000 }],
      },
    ],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('importRotRutBeslutFile', () => {
  it('rejects a file whose utforare is another company', async () => {
    enqueue({ data: { org_number: '556123-4567' } })

    const result = await importRotRutBeslutFile(db, 'company-1', makeFile())

    expect(result).toEqual({ ok: false, code: 'ROT_RUT_BESLUT_WRONG_COMPANY' })
  })

  it('records the beslut on a name-matched request (fakturanummer match)', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc

    const result = await importRotRutBeslutFile(db, 'company-1', makeFile())

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.imported).toBe(1)
    expect(result.results[0]).toMatchObject({
      status: 'imported',
      request_id: REQUEST_ID,
      decided_total: 2000,
      items_updated: 1,
      rejected: false,
    })
    expect(result.results[0].next).toContain(`/api/rot-rut/payout-requests/${REQUEST_ID}/settle`)
    // All writes go through the atomic RPC: items + header in one transaction.
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
    expect(supabase.rpc).toHaveBeenCalledWith('apply_rot_rut_beslut', {
      p_request_id: REQUEST_ID,
      p_items: [{ item_id: 'item-1', decided_amount: 2000 }],
      p_decided_total: 2000,
      p_skv_referensnummer: '20260000185-01',
      p_new_status: 'submitted',
    })
  })

  it('adds up the ärenden of one grön teknik invoice (one per installation type) on its one item', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow({ name: 'GT 2026-11-23', requested_total: 17500 })] })
    enqueue({ data: [makeItemRow({ requested_amount: 17500 })] })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc

    const result = await importRotRutBeslutFile(
      db,
      'company-1',
      makeFile({
        beslut: [
          {
            namn: 'GT 2026-11-23',
            referensnummer: '20260000300-01',
            arenden: [
              { personnummer: PNR, fakturanummer: '96458', godkantBelopp: 7500 },
              { personnummer: PNR, fakturanummer: '96458', godkantBelopp: 10000 },
            ],
          },
        ],
      }),
    )

    expect(result.ok && result.results[0]).toMatchObject({ status: 'imported', decided_total: 17500, items_updated: 1 })
    expect(supabase.rpc).toHaveBeenCalledWith('apply_rot_rut_beslut', expect.objectContaining({
      p_items: [{ item_id: 'item-1', decided_amount: 17500 }],
      p_decided_total: 17500,
    }))
  })

  describe('an invoice two buyers share', () => {
    const buyer = (number: string) => ({
      id: `id-${number}`,
      name: 'Köpare',
      personnummer_encrypted: encryptPersonnummer(number),
      personnummer_last4: number.slice(-4),
      share_bp: null,
    })
    const shared = makeItemRow({
      invoice: { invoice_number: '96458', deduction_personnummer_encrypted: null, deduction_buyers: [buyer(PNR), buyer(PNR2)] },
    })
    const beslutFor = (arenden: Array<{ personnummer: string; fakturanummer: string | null; godkantBelopp: number }>) =>
      importRotRutBeslutFile(db, 'company-1', makeFile({
        beslut: [{ namn: 'ROT 2026-07-02', referensnummer: '20260000185-01', arenden }],
      } as Partial<RotRutBeslutFile>))
    const setUp = () => {
      enqueue(ORG_SETTINGS)
      enqueue({ data: [makeRequestRow()] })
      enqueue({ data: [shared] })
      enqueue({ data: null }) // apply_rot_rut_beslut rpc
    }

    it.each([['with', '96458'], ['without', null]])('adds up one ärende per buyer %s fakturanummer', async (_with, fakturanummer) => {
      setUp()
      const result = await beslutFor([
        { personnummer: PNR, fakturanummer, godkantBelopp: 1500 },
        { personnummer: PNR2, fakturanummer, godkantBelopp: 1000 },
      ])
      expect(result.ok && result.results[0]).toMatchObject({ status: 'imported', decided_total: 2500, items_updated: 1 })
      expect(supabase.rpc).toHaveBeenCalledWith('apply_rot_rut_beslut', expect.objectContaining({
        p_items: [{ item_id: 'item-1', decided_amount: 2500 }],
      }))
    })

    it('records nothing when the beslut leaves a buyer out, and says whose', async () => {
      setUp()
      const result = await beslutFor([{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 1500 }])
      expect(result.ok && result.results[0].status).toBe('error')
      expect(JSON.stringify(result)).toContain(`...${PNR2.slice(-4)}`)
      expect(supabase.rpc).not.toHaveBeenCalled()
    })

    it('records nothing for a person who is not one of the buyers', async () => {
      setUp()
      const result = await beslutFor([
        { personnummer: PNR, fakturanummer: '96458', godkantBelopp: 1500 },
        { personnummer: '199001012385', fakturanummer: '96458', godkantBelopp: 1000 },
      ])
      expect(result.ok && result.results[0].status).toBe('error')
      expect(supabase.rpc).not.toHaveBeenCalled()
    })

    it('imports as before while the column is not in the database yet', async () => {
      enqueue(ORG_SETTINGS)
      enqueue({ data: [makeRequestRow()] })
      enqueue({ data: null, error: { code: '42703', message: 'column invoices_1.deduction_buyers does not exist' } })
      enqueue({ data: [makeItemRow()] })
      enqueue({ data: null })
      const result = await beslutFor([{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 2000 }])
      expect(result.ok && result.results[0].status).toBe('imported')
    })
  })

  it('matches the 20-character FakturaNr the file sent for a longer invoice number', async () => {
    const longNumber = 'PROJ-2026-SOLAR-000123'
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow({ name: 'GT 2026-11-23', requested_total: 17500 })] })
    enqueue({
      data: [
        makeItemRow({
          requested_amount: 17500,
          invoice: { invoice_number: longNumber, deduction_personnummer_encrypted: encryptPersonnummer(PNR) },
        }),
      ],
    })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc

    const sent = longNumber.slice(0, 20)
    const result = await importRotRutBeslutFile(
      db,
      'company-1',
      makeFile({
        beslut: [
          {
            namn: 'GT 2026-11-23',
            referensnummer: '20260000301-01',
            arenden: [
              { personnummer: PNR, fakturanummer: sent, godkantBelopp: 7500 },
              { personnummer: PNR, fakturanummer: sent, godkantBelopp: 10000 },
            ],
          },
        ],
      }),
    )

    expect(result.ok && result.results[0]).toMatchObject({ status: 'imported', decided_total: 17500, items_updated: 1 })
  })

  it('never lets two ärenden without fakturanummer take the same item by personnummer', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] })

    const result = await importRotRutBeslutFile(
      db,
      'company-1',
      makeFile({
        beslut: [
          {
            namn: 'ROT 2026-07-02',
            referensnummer: '20260000185-01',
            arenden: [
              { personnummer: PNR, godkantBelopp: 1000 },
              { personnummer: PNR, godkantBelopp: 1000 },
            ],
          },
        ],
      }),
    )

    expect(result.ok && result.results[0]).toMatchObject({ status: 'error' })
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('matches by personnummer when fakturanummer is absent', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc

    const file = makeFile()
    file.beslut[0].arenden = [{ personnummer: PNR, godkantBelopp: 1500 }]
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.results[0]).toMatchObject({ status: 'imported', decided_total: 1500 })
  })

  it('flags a 0-kr beslut as rejected (avslag)', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc

    const file = makeFile()
    file.beslut[0].arenden = [{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 0 }]
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.results[0]).toMatchObject({
      status: 'imported',
      decided_total: 0,
      rejected: true,
    })
    expect(result.results[0].next).toBeUndefined()
    expect(supabase.rpc).toHaveBeenCalledWith(
      'apply_rot_rut_beslut',
      expect.objectContaining({ p_new_status: 'rejected' }),
    )
  })

  describe('an ärende the same file approves under another referensnummer', () => {
    // Skatteverket's published example export
    // (skattered/begaran/V1/Rot_och_Rut_-_Beslut_878000-3656_-_2026-08-25_kl_104453.json):
    // its two beslut on invoices 96458 and 9265412, verbatim and in the
    // export's order (its two other beslut, on other buyers, are left out).
    // The invoices are approved at 2000 kr each under 20260000185-01 and
    // listed at 0 kr each under 20260000185 (the schema: "Referensnummer på
    // begäran eller utbetalningsreferens").
    const SKV_EXAMPLE_EXPORT: RotRutBeslutFile = {
      version: '1',
      utforare: '168780003656',
      beslut: [
        {
          namn: 'Min inskickade begäran',
          referensnummer: '20260000185-01',
          arenden: [
            { personnummer: '193610058590', fakturanummer: '96458', godkantBelopp: 2000 },
            { personnummer: '193204029064', fakturanummer: '9265412', godkantBelopp: 2000 },
          ],
        },
        {
          namn: 'Jobb för Johansson',
          referensnummer: '20260000185',
          arenden: [
            { personnummer: '193610058590', fakturanummer: '96458', godkantBelopp: 0 },
            { personnummer: '193204029064', fakturanummer: '9265412', godkantBelopp: 0 },
          ],
        },
      ],
    }
    const BOTH_ITEMS = [
      makeItemRow({ requested_amount: 2000 }),
      makeItemRow({
        id: 'item-2',
        invoice_id: 'inv-2',
        requested_amount: 2000,
        invoice: { invoice_number: '9265412', deduction_personnummer_encrypted: encryptPersonnummer(PNR2) },
      }),
    ]

    it("never rejects a request on Skatteverket's example export, whose 0-kr beslut names invoices it approves", async () => {
      expect(readBeslutFile(JSON.stringify(SKV_EXAMPLE_EXPORT))).toEqual(SKV_EXAMPLE_EXPORT)
      // A begäran name holds 16 characters (NamnPaBegaran), so the request
      // holding the two invoices carries the 0-kr beslut's name cut to 16.
      const file = {
        ...SKV_EXAMPLE_EXPORT,
        beslut: SKV_EXAMPLE_EXPORT.beslut.map((b) => ({ ...b, namn: b.namn.slice(0, 16) })),
      }
      enqueue(ORG_SETTINGS)
      enqueue({ data: [makeRequestRow({ name: 'Jobb för Johanss', requested_total: 4000 })] })
      enqueue({ data: BOTH_ITEMS })
      enqueue({ data: null }) // apply_rot_rut_beslut rpc

      const result = await importRotRutBeslutFile(db, 'company-1', file)

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.imported).toBe(0)
      expect(result.results[1]).toMatchObject({ status: 'error', referensnummer: '20260000185' })
      expect(result.results[1].error).toContain('20260000185-01')
      // Rejected, its invoices could be requested again and the reclaim
      // would bill the buyers for kronor the same file approves.
      expect(supabase.rpc).not.toHaveBeenCalled()
    })

    it('records the approval, not an avslag, when the 0-kr beslut comes first under the same name', async () => {
      enqueue(ORG_SETTINGS)
      enqueue({ data: [makeRequestRow({ name: 'ROT 2026-08-25', requested_total: 4000 })] })
      enqueue({ data: BOTH_ITEMS })
      enqueue({ data: null }) // apply_rot_rut_beslut rpc

      const [approved, zero] = SKV_EXAMPLE_EXPORT.beslut
      const result = await importRotRutBeslutFile(
        db,
        'company-1',
        makeFile({ beslut: [{ ...zero, namn: 'ROT 2026-08-25' }, { ...approved, namn: 'ROT 2026-08-25' }] }),
      )

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.results[0]).toMatchObject({ status: 'error', referensnummer: '20260000185' })
      expect(result.results[1]).toMatchObject({
        status: 'imported',
        request_id: REQUEST_ID,
        decided_total: 4000,
        rejected: false,
      })
      expect(supabase.rpc).toHaveBeenCalledTimes(1)
      expect(supabase.rpc).toHaveBeenCalledWith('apply_rot_rut_beslut', {
        p_request_id: REQUEST_ID,
        p_items: [
          { item_id: 'item-1', decided_amount: 2000 },
          { item_id: 'item-2', decided_amount: 2000 },
        ],
        p_decided_total: 4000,
        p_skv_referensnummer: '20260000185-01',
        p_new_status: 'submitted',
      })
    })

    it('still records an avslag beside an approval of other invoices in the file', async () => {
      enqueue(ORG_SETTINGS)
      enqueue({ data: [makeRequestRow({ name: 'ROT 2026-08-25', requested_total: 2000 })] })
      enqueue({ data: [makeItemRow({ requested_amount: 2000 })] })
      enqueue({ data: null }) // apply_rot_rut_beslut rpc

      const result = await importRotRutBeslutFile(
        db,
        'company-1',
        makeFile({
          beslut: [
            {
              namn: 'Annan begäran',
              referensnummer: '20260000186-01',
              arenden: [{ personnummer: PNR2, fakturanummer: '9265412', godkantBelopp: 800 }],
            },
            {
              namn: 'ROT 2026-08-25',
              referensnummer: '20260000188',
              arenden: [{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 0 }],
            },
          ],
        }),
      )

      expect(result.ok && result.results[1]).toMatchObject({ status: 'imported', decided_total: 0, rejected: true })
      expect(supabase.rpc).toHaveBeenCalledWith(
        'apply_rot_rut_beslut',
        expect.objectContaining({ p_skv_referensnummer: '20260000188', p_new_status: 'rejected' }),
      )
    })

    it('reads 0 kr beside an approval of the same invoice within one beslut as a partial approval', async () => {
      // One grön teknik invoice, two installation types: one approved, one refused.
      enqueue(ORG_SETTINGS)
      enqueue({ data: [makeRequestRow({ name: 'GT 2026-11-23', requested_total: 17500 })] })
      enqueue({ data: [makeItemRow({ requested_amount: 17500 })] })
      enqueue({ data: null }) // apply_rot_rut_beslut rpc

      const result = await importRotRutBeslutFile(
        db,
        'company-1',
        makeFile({
          beslut: [
            {
              namn: 'GT 2026-11-23',
              referensnummer: '20260000302-01',
              arenden: [
                { personnummer: PNR, fakturanummer: '96458', godkantBelopp: 7500 },
                { personnummer: PNR, fakturanummer: '96458', godkantBelopp: 0 },
              ],
            },
          ],
        }),
      )

      expect(result.ok && result.results[0]).toMatchObject({ status: 'imported', decided_total: 7500, rejected: false })
    })

    it('reads that partial approval the same way when the file repeats its beslut', async () => {
      enqueue(ORG_SETTINGS)
      enqueue({ data: [makeRequestRow({ name: 'GT 2026-11-23', requested_total: 17500 })] })
      enqueue({ data: [makeItemRow({ requested_amount: 17500 })] })
      enqueue({ data: null }) // apply_rot_rut_beslut rpc

      const partial = {
        namn: 'GT 2026-11-23',
        referensnummer: '20260000302-01',
        arenden: [
          { personnummer: PNR, fakturanummer: '96458', godkantBelopp: 7500 },
          { personnummer: PNR, fakturanummer: '96458', godkantBelopp: 0 },
        ],
      }
      const result = await importRotRutBeslutFile(db, 'company-1', makeFile({ beslut: [partial, { ...partial }] }))

      expect(result.ok && result.results[0]).toMatchObject({ status: 'imported', decided_total: 7500 })
      expect(result.ok && result.results[1]).toMatchObject({ status: 'already_imported', request_id: REQUEST_ID })
    })

    it('reports an avslag already recorded as already imported, beside an approval of a later begäran', async () => {
      // The invoice was refused in one begäran and approved when requested
      // again; the export holds both, and the avslag was imported before.
      const LATER_ID = '33333333-3333-4333-8333-333333333333'
      enqueue(ORG_SETTINGS)
      enqueue({
        data: [
          makeRequestRow({
            status: 'rejected',
            skv_referensnummer: '20260000190',
            decided_at: '2026-08-01T00:00:00Z',
            decided_total: 0,
          }),
          makeRequestRow({ id: LATER_ID, name: 'ROT 2026-09-01' }),
        ],
      })
      enqueue({ data: [makeItemRow({ id: 'item-later' })] }) // items of the later request
      enqueue({ data: null }) // apply_rot_rut_beslut rpc

      const result = await importRotRutBeslutFile(
        db,
        'company-1',
        makeFile({
          beslut: [
            {
              namn: 'ROT 2026-07-02',
              referensnummer: '20260000190',
              arenden: [{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 0 }],
            },
            {
              namn: 'ROT 2026-09-01',
              referensnummer: '20260000191-01',
              arenden: [{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 2000 }],
            },
          ],
        }),
      )

      expect(result.ok && result.results[0]).toMatchObject({ status: 'already_imported', request_id: REQUEST_ID })
      expect(result.ok && result.results[1]).toMatchObject({ status: 'imported', request_id: LATER_ID, decided_total: 2000 })
    })

    it('never rejects by personnummer an ärende without fakturanummer whose buyer the file approves', async () => {
      enqueue(ORG_SETTINGS)
      enqueue({ data: [makeRequestRow()] })
      enqueue({ data: [makeItemRow()] })
      enqueue({ data: null }) // apply_rot_rut_beslut rpc

      const [approved] = SKV_EXAMPLE_EXPORT.beslut
      const result = await importRotRutBeslutFile(
        db,
        'company-1',
        makeFile({
          beslut: [
            approved,
            {
              namn: 'ROT 2026-07-02',
              referensnummer: '20260000192',
              arenden: [{ personnummer: PNR, fakturanummer: '', godkantBelopp: 0 }],
            },
          ],
        }),
      )

      expect(result.ok && result.results[1]).toMatchObject({ status: 'error', referensnummer: '20260000192' })
      expect(supabase.rpc).not.toHaveBeenCalled()
    })
  })

  it('is idempotent: a request with the same referensnummer already decided reports already_imported', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({
      data: [
        makeRequestRow({
          skv_referensnummer: '20260000185-01',
          decided_at: '2026-07-10T00:00:00Z',
          decided_total: 2000,
        }),
      ],
    })

    const result = await importRotRutBeslutFile(db, 'company-1', makeFile())

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.already_imported).toBe(1)
    expect(result.results[0]).toMatchObject({ status: 'already_imported', request_id: REQUEST_ID })
  })

  it('errors on ambiguous names instead of guessing', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow(), makeRequestRow({ id: 'other-request' })] })
    // The same buyer in both requests, and an ärende without fakturanummer:
    // the ärenden fit either request.
    enqueue({ data: [makeItemRow()] })
    enqueue({ data: [makeItemRow({ id: 'item-2', invoice_id: 'inv-2', invoice: { invoice_number: '777', deduction_personnummer_encrypted: encryptPersonnummer(PNR) } })] })

    const file = makeFile()
    file.beslut[0].arenden = [{ personnummer: PNR, godkantBelopp: 1500 }]
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.errors).toBe(1)
    expect(result.results[0].status).toBe('error')
    expect(result.results[0].error).toContain('entydigt')
  })

  it('tells two requests with the same name apart by the invoices their ärenden name', async () => {
    // Two files made the same day without a name share the default name.
    const OTHER_ID = '33333333-3333-4333-8333-333333333333'
    enqueue(ORG_SETTINGS)
    enqueue({
      data: [
        makeRequestRow({ name: 'ROT 2026-11-24' }),
        makeRequestRow({ id: OTHER_ID, name: 'ROT 2026-11-24' }),
      ],
    })
    // First beslut: both candidates' items are read, only the second holds 9265412.
    enqueue({ data: [makeItemRow()] })
    enqueue({
      data: [
        makeItemRow({
          id: 'item-2',
          invoice_id: 'inv-2',
          invoice: { invoice_number: '9265412', deduction_personnummer_encrypted: encryptPersonnummer(PNR2) },
        }),
      ],
    })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc, first beslut
    // Second beslut: the other request is decided, so only the first is left.
    enqueue({ data: [makeItemRow()] })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc, second beslut

    const result = await importRotRutBeslutFile(
      db,
      'company-1',
      makeFile({
        beslut: [
          {
            namn: 'ROT 2026-11-24',
            referensnummer: '20260000186-01',
            arenden: [{ personnummer: PNR2, fakturanummer: '9265412', godkantBelopp: 800 }],
          },
          {
            namn: 'ROT 2026-11-24',
            referensnummer: '20260000185-01',
            arenden: [{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 2000 }],
          },
        ],
      }),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.imported).toBe(2)
    expect(result.results[0]).toMatchObject({ status: 'imported', request_id: OTHER_ID, decided_total: 800 })
    expect(result.results[1]).toMatchObject({ status: 'imported', request_id: REQUEST_ID, decided_total: 2000 })
    expect(supabase.rpc).toHaveBeenNthCalledWith(1, 'apply_rot_rut_beslut', expect.objectContaining({
      p_request_id: OTHER_ID,
      p_items: [{ item_id: 'item-2', decided_amount: 800 }],
    }))
    expect(supabase.rpc).toHaveBeenNthCalledWith(2, 'apply_rot_rut_beslut', expect.objectContaining({
      p_request_id: REQUEST_ID,
      p_items: [{ item_id: 'item-1', decided_amount: 2000 }],
    }))
  })

  it('never lets the same buyer in another request of the name take the beslut by personnummer', async () => {
    // One buyer with an invoice in each request: by number only the first fits.
    const OTHER_ID = '33333333-3333-4333-8333-333333333333'
    enqueue(ORG_SETTINGS)
    enqueue({
      data: [
        makeRequestRow({ name: 'ROT 2026-11-24' }),
        makeRequestRow({ id: OTHER_ID, name: 'ROT 2026-11-24' }),
      ],
    })
    enqueue({ data: [makeItemRow()] })
    enqueue({
      data: [
        makeItemRow({
          id: 'item-2',
          invoice_id: 'inv-2',
          invoice: { invoice_number: '777', deduction_personnummer_encrypted: encryptPersonnummer(PNR) },
        }),
      ],
    })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc

    const file = makeFile()
    file.beslut[0].namn = 'ROT 2026-11-24'
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok && result.results[0]).toMatchObject({ status: 'imported', request_id: REQUEST_ID, decided_total: 2000 })
    expect(supabase.rpc).toHaveBeenCalledWith('apply_rot_rut_beslut', expect.objectContaining({
      p_request_id: REQUEST_ID,
      p_items: [{ item_id: 'item-1', decided_amount: 2000 }],
    }))
  })

  it('applies nothing when no request of the name holds the invoices in the beslut', async () => {
    const OTHER_ID = '33333333-3333-4333-8333-333333333333'
    enqueue(ORG_SETTINGS)
    enqueue({
      data: [
        makeRequestRow({ name: 'ROT 2026-11-24' }),
        makeRequestRow({ id: OTHER_ID, name: 'ROT 2026-11-24' }),
      ],
    })
    // Both hold the buyer, neither holds invoice 96458.
    enqueue({ data: [makeItemRow({ invoice: { invoice_number: '555', deduction_personnummer_encrypted: encryptPersonnummer(PNR) } })] })
    enqueue({ data: [makeItemRow({ id: 'item-2', invoice_id: 'inv-2', invoice: { invoice_number: '777', deduction_personnummer_encrypted: encryptPersonnummer(PNR) } })] })

    const file = makeFile()
    file.beslut[0].namn = 'ROT 2026-11-24'
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok && result.results[0]).toMatchObject({ status: 'error' })
    expect(result.ok && result.results[0].error).toContain('ingen av dem har fakturorna')
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('records nothing for a beslut without ärenden, and imports the rest of the file', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] }) // items for the second beslut
    enqueue({ data: null }) // apply_rot_rut_beslut rpc for the second beslut

    const file = makeFile()
    // An empty beslut under the request's own name must not read as an avslag.
    file.beslut.unshift({ namn: 'ROT 2026-07-02', referensnummer: '20260000184', arenden: [] })
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.results[0]).toMatchObject({ status: 'error' })
    expect(result.results[0].error).toContain('inga ärenden')
    expect(result.results[1]).toMatchObject({ status: 'imported', request_id: REQUEST_ID, decided_total: 2000, rejected: false })
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
    expect(supabase.rpc).toHaveBeenCalledWith('apply_rot_rut_beslut', expect.objectContaining({
      p_skv_referensnummer: '20260000185-01',
      p_new_status: 'submitted',
    }))
  })

  it('errors when no active request carries the name', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow({ name: 'Annat namn' })] })

    const result = await importRotRutBeslutFile(db, 'company-1', makeFile())

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.results[0]).toMatchObject({ status: 'error' })
    expect(result.results[0].error).toContain('Ingen aktiv begäran')
  })

  it('applies nothing when an ärende matches no item (all-or-nothing)', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] })

    const file = makeFile()
    file.beslut[0].arenden = [
      { personnummer: PNR, fakturanummer: '96458', godkantBelopp: 2000 },
      // Second ärende matches nothing in the single-item request.
      { personnummer: PNR2, fakturanummer: '9265412', godkantBelopp: 2000 },
    ]
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.results[0].status).toBe('error')
    // Only the three reads happened: settings, requests, items. No writes.
    expect((supabase.from as ReturnType<typeof vi.fn>).mock.calls.length).toBe(3)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('maps an RPC failure to an error outcome (nothing partially applied)', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] })
    enqueue({ error: { message: 'apply_rot_rut_beslut: item item-1 not found on request' } })

    const result = await importRotRutBeslutFile(db, 'company-1', makeFile())

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.errors).toBe(1)
    expect(result.results[0]).toMatchObject({
      status: 'error',
      request_id: REQUEST_ID,
      // Shown as it is on the page: the database's words are for the log.
      error: 'Kunde inte registrera beslutet.',
    })
  })

  it('does not re-decide a request when a later beslut shares the name but not the referensnummer', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] }) // items for the first beslut
    enqueue({ data: null }) // apply_rot_rut_beslut rpc for the first beslut

    const file = makeFile()
    file.beslut.push({
      namn: 'ROT 2026-07-02',
      referensnummer: '20260000186-01',
      arenden: [{ personnummer: PNR, fakturanummer: '96458', godkantBelopp: 3000 }],
    })
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.imported).toBe(1)
    expect(result.errors).toBe(1)
    expect(result.results[0]).toMatchObject({ status: 'imported', decided_total: 2000 })
    // The second beslut must NOT silently overwrite the first decision: the
    // in-memory request is now decided, so name matching finds nothing.
    expect(result.results[1]).toMatchObject({ status: 'error' })
    expect(result.results[1].error).toContain('Ingen aktiv begäran')
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
  })

  it('reports already_imported when the same referensnummer repeats within one file', async () => {
    enqueue(ORG_SETTINGS)
    enqueue({ data: [makeRequestRow()] })
    enqueue({ data: [makeItemRow()] })
    enqueue({ data: null }) // apply_rot_rut_beslut rpc for the first beslut

    const file = makeFile()
    file.beslut.push({ ...file.beslut[0] })
    const result = await importRotRutBeslutFile(db, 'company-1', file)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.imported).toBe(1)
    expect(result.already_imported).toBe(1)
    expect(result.results[1]).toMatchObject({
      status: 'already_imported',
      request_id: REQUEST_ID,
    })
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
  })
})
