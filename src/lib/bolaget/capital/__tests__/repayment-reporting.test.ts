/**
 * A minskning av aktiekapitalet för återbetalning is reported to Skatteverket
 * (KU31 without indragning, KU32 with it) and counts on K10, none of which
 * Accounted makes yet (OWNER-08): the warning says which, with Skatteverket's
 * own sentence, and the year's registered repayments are read for the KU31
 * status and the K10 underlag.
 */
import { describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import { loadRegisteredRepayments, registeredRepaymentSv, repaymentReportingWarning } from '../repayment-reporting'

const COMPANY = '00000000-0000-4000-8000-00000000c001'

describe('repaymentReportingWarning', () => {
  it('without indragning: utdelning on KU31, in Skatteverket\'s words', () => {
    const w = repaymentReportingWarning(0)
    expect(w.code).toBe('CAPITAL_REPAYMENT_NOT_REPORTED')
    expect(w.message_sv).toContain(
      'Skatteverket: "Utdelning inkluderar även utbetalning till aktieägarna vid minskning av aktiekapitalet, den bundna överkursfonden eller reservfonden, om minskningen genomförs utan indragning av aktier."',
    )
    expect(w.message_sv).toContain('Den hör alltså till KU31 och till ägarnas K10, men Accounted tar ännu inte med den där: lämna den själv.')
    expect(w.message_sv).not.toContain('KU32')
    expect(w.message_en).toContain('KU31')
  })

  it('with indragning: an inlösen on KU32, and the gain treated as utdelning (IL 57:2)', () => {
    const w = repaymentReportingWarning(100)
    expect(w.message_sv).toContain('"Till avyttring räknas även inlösen av delägarrätter och fordringsrätter."')
    expect(w.message_sv).toContain('"I stället är det den som betalar ut inlösenbeloppet som ska lämna kontrolluppgift."')
    expect(w.message_sv).toContain('KU32 för varje fysisk person')
    expect(w.message_sv).toContain('57 kap. 2 § IL')
    expect(w.message_en).toContain('KU32')
  })
})

describe('loadRegisteredRepayments', () => {
  function ctxWith(answer: unknown) {
    const mock = createTableMockSupabase({ capital_changes: answer as never })
    return { mock, ctx: { supabase: mock.supabase as never, companyId: COMPANY, userId: 'u', log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never } as OperationContext }
  }

  it('reads the registered minskningar för återbetalning of the calendar year', async () => {
    const { ctx } = ctxWith((chain: Array<{ method: string; args: unknown[] }>) => {
      const filters = chain.filter((c) => ['eq', 'gte', 'lte'].includes(c.method)).map((c) => [c.method, ...c.args])
      expect(filters).toEqual([
        ['eq', 'company_id', COMPANY],
        ['eq', 'kind', 'minskning'],
        ['eq', 'purpose', 'aterbetalning'],
        ['eq', 'status', 'registered'],
        ['gte', 'registered_on', '2026-01-01'],
        ['lte', 'registered_on', '2026-12-31'],
      ])
      return { data: [{ id: 'cc-1', registered_on: '2026-09-15', share_count: '0', share_capital_amount: '250000.00' }] }
    })
    expect(await loadRegisteredRepayments(ctx, 2026)).toEqual([{ capital_change_id: 'cc-1', registered_on: '2026-09-15', share_count: 0, share_capital_amount: 250_000 }])
  })

  it('reads none as an empty list', async () => {
    expect(await loadRegisteredRepayments(ctxWith({ data: null }).ctx, 2026)).toEqual([])
  })

  it('names the day and the amount in one sentence', () => {
    expect(registeredRepaymentSv({ capital_change_id: 'cc-1', registered_on: '2026-09-15', share_count: 0, share_capital_amount: 250_000 })).toMatch(
      /^Bolaget registrerade 2026-09-15 en minskning av aktiekapitalet för återbetalning med 250 000 kr\. Återbetalning utan indragning av aktier är utdelning\./,
    )
  })
})
