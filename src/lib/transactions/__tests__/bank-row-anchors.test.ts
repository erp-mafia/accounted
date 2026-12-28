import { describe, expect, it } from 'vitest'
import { createGatewaySupabase } from '@/tests/gateway-supabase'
import { POSTGREST_MAX_ROWS } from '@/tests/helpers'
import { MAX_BANK_ROW_VOUCHER_LINKS } from '@/lib/reconciliation/limits'
import { readBankRowAnchors, type BankRowAnchorVia } from '../bank-row-anchors'

const COMPANY = 'company-1'
const anchor = (transaction_id: string, journal_entry_id: string, via: BankRowAnchorVia = 'link', company_id = COMPANY) => ({
  company_id,
  transaction_id,
  journal_entry_id,
  via,
})
const entryNo = (n: number) => `je-${String(n).padStart(5, '0')}`

describe('readBankRowAnchors', () => {
  it('names every verifikat of a full split, and the rows asked for beside it', async () => {
    const { supabase, unmodelled } = createGatewaySupabase({
      bank_row_anchors: [
        ...Array.from({ length: MAX_BANK_ROW_VOUCHER_LINKS }, (_, i) => anchor('tx-split', entryNo(i))),
        anchor('tx-other', 'je-other', 'pointer'),
        anchor('tx-split', 'je-foreign', 'link', 'company-2'),
      ],
    })

    const { data, error } = await readBankRowAnchors(supabase, COMPANY, ['tx-split', 'tx-other'])

    expect(error).toBeNull()
    const of = (id: string) => data.filter((row) => row.transaction_id === id).map((row) => row.journal_entry_id)
    expect(of('tx-split')).toEqual(Array.from({ length: MAX_BANK_ROW_VOUCHER_LINKS }, (_, i) => entryNo(i)))
    expect(of('tx-other')).toEqual(['je-other'])
    expect(unmodelled).toEqual([])
  })

  it('reads only the anchors asked for, and a long id list in slices the gateway takes', async () => {
    const ids = Array.from({ length: 450 }, () => crypto.randomUUID())
    const { supabase, unmodelled } = createGatewaySupabase({
      bank_row_anchors: ids.flatMap((id) => [anchor(id, 'je-1', 'payment'), anchor(id, 'je-2', 'link')]),
    })

    const { data, error } = await readBankRowAnchors(supabase, COMPANY, ids, { via: ['pointer', 'link'] })

    expect(error).toBeNull()
    expect(data).toHaveLength(ids.length)
    expect(new Set(data.map((row) => row.via))).toEqual(new Set(['link']))
    expect(unmodelled).toEqual([])
  })

  it('answers a failed page as an error with no rows, never as the rows read so far', async () => {
    const { supabase } = createGatewaySupabase(
      { bank_row_anchors: Array.from({ length: POSTGREST_MAX_ROWS + 1 }, (_, i) => anchor('tx-split', entryNo(i))) },
      { refuse: (_request, index) => index === 1 },
    )

    const { data, error } = await readBankRowAnchors(supabase, COMPANY, ['tx-split'])

    expect(data).toEqual([])
    expect(error).toMatchObject({ code: '57014' })
  })
})
