import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { generateAgiDeclaration } from '@/lib/salary/agi/generate-declaration'
import { correctSalaryRun } from '@/lib/salary/correct-run'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import { removeEmployeeFromRun } from '@/lib/salary/run-employees'
import { seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

/**
 * A correction of a filed AGI period withdraws every individuppgift on file
 * that it no longer repeats, with a borttagsuppgift (FK205): "Om du vill ta
 * bort en tidigare inskickad individuppgift, utan att ersätta den med en ny
 * för samma period, måste du lämna en borttagsuppgift" (Teknisk beskrivning
 * 1.1.18.2, 9.2). Driven through the real doors on real Postgres: the
 * original run's declaration is generated and filed, correctSalaryRun drafts
 * the correction, the roster door takes a person off it (or the person is
 * left with nothing to report), and generateAgiDeclaration writes the
 * period's declaration again. supabase-js runs over the PostgREST shim.
 */

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: shim.rest!.fetch },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const serviceClient = await import('@/lib/supabase/service-client')
  return {
    ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
    createServiceClient: () => serviceClient.createServiceRoleClient('', ''),
    createClient: async () => {
      throw new Error('pg-real: no request scope (cookie session) in this test')
    },
  }
})

afterEach(() => {
  const unsupported = shim.rest?.unsupported.splice(0) ?? []
  expect(unsupported).toEqual([])
})

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

// Skatteverket's test personnummer (TEST_IDENTITIES); FK570 1 and 2.
const ANNA = '198406012388'
const BERTIL = '199001012385'

interface Books {
  userId: string
  companyId: string
  anna: string
  bertil: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

async function insertEmployee(
  companyId: string,
  userId: string,
  firstName: string,
  personnummer: string,
  specificationNumber: number,
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        monthly_salary, specification_number)
     VALUES ($1, $2, $3, $4, 'Testsson', $5, $6, '2026-01-01', 40000, $7)`,
    [id, companyId, userId, firstName, encryptPersonnummer(personnummer), personnummer.slice(-4), specificationNumber],
  )
  return id
}

/** An aktiebolag with a kontaktperson for the AGI and two employees. */
async function books(): Promise<Books> {
  const { userId, companyId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings
       (user_id, company_id, entity_type, company_name, org_number, tax_contact_name, tax_contact_phone, tax_contact_email)
     VALUES ($1, $2, 'aktiebolag', 'Testbolaget AB', '556677-8899', 'Lena Lön', '0701234567', 'lon@example.com')`,
    [userId, companyId],
  )
  const anna = await insertEmployee(companyId, userId, 'Anna', ANNA, 1)
  const bertil = await insertEmployee(companyId, userId, 'Bertil', BERTIL, 2)
  return { userId, companyId, anna, bertil, supabase: createServiceClientNoCookies() }
}

interface Pay {
  employeeId: string
  gross: number
  tax: number
  avgifter: number
}

/** A booked October run paid out 23 October: redovisningsperiod 202610. */
async function insertBookedRun(b: Books, pay: Pay[]): Promise<string> {
  const id = randomUUID()
  const sum = (pick: (p: Pay) => number) => pay.reduce((s, p) => s + pick(p), 0)
  await getPool().query(
    `INSERT INTO public.salary_runs
       (id, company_id, user_id, period_year, period_month, payment_date, status,
        total_gross, total_tax, total_net, total_avgifter, calculation_params)
     VALUES ($1, $2, $3, 2026, 10, '2026-10-23', 'booked', $4, $5, $6, $7, '{}'::jsonb)`,
    [id, b.companyId, b.userId, sum((p) => p.gross), sum((p) => p.tax), sum((p) => p.gross - p.tax), sum((p) => p.avgifter)],
  )
  for (const p of pay) {
    await getPool().query(
      `INSERT INTO public.salary_run_employees
         (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type,
          gross_salary, taxable_income, tax_withheld, net_salary, avgifter_rate, avgifter_amount, avgifter_basis,
          avgifter_category, calculation_breakdown)
       VALUES ($1, $2, $3, 100, $4, 'monthly', $4, $4, $5, $6, 0.3142, $7, $4, 'standard', '{}'::jsonb)`,
      [id, p.employeeId, b.companyId, p.gross, p.tax, p.gross - p.tax, p.avgifter],
    )
  }
  return id
}

const annaPay = (b: Books): Pay => ({ employeeId: b.anna, gross: 40000, tax: 12000, avgifter: 12568 })
const bertilPay = (b: Books): Pay => ({ employeeId: b.bertil, gross: 30000, tax: 7000, avgifter: 9426 })

async function generate(b: Books, salaryRunId: string) {
  const result = await generateAgiDeclaration({
    supabase: b.supabase,
    companyId: b.companyId,
    userId: b.userId,
    userEmail: null,
    salaryRunId,
    log,
    requestId: 'pg-real',
  })
  expect(result.ok, JSON.stringify(result)).toBe(true)
  if (!result.ok) throw new Error('unreachable')
  return result
}

/** What the submit chain leaves once Skatteverket has the declaration (flipRunDeclaration). */
async function markFiled(declarationId: string, salaryRunId: string): Promise<void> {
  await getPool().query(
    `UPDATE public.agi_declarations SET status = 'submitted', submitted_at = now() WHERE id = $1`,
    [declarationId],
  )
  await getPool().query(`UPDATE public.salary_runs SET agi_submitted_at = now() WHERE id = $1`, [salaryRunId])
}

async function correct(b: Books, runId: string): Promise<string> {
  const corrected = await correctSalaryRun(b.supabase, { companyId: b.companyId, userId: b.userId, runId })
  expect(corrected.ok, JSON.stringify(corrected)).toBe(true)
  if (!corrected.ok) throw new Error('unreachable')
  return corrected.correctionRun.id
}

/** The correction calculated again and approved: the steps between the roster and the declaration. */
async function approve(runId: string, totals: { gross: number; tax: number }): Promise<void> {
  await getPool().query(`UPDATE public.salary_run_employees SET calculation_breakdown = '{}'::jsonb WHERE salary_run_id = $1`, [runId])
  await getPool().query(
    `UPDATE public.salary_runs SET status = 'approved', calculation_params = '{}'::jsonb, total_gross = $2, total_tax = $3 WHERE id = $1`,
    [runId, totals.gross, totals.tax],
  )
}

function iuBlocks(xml: string): string[] {
  return xml.split('<gem:IU>').slice(1).map((block) => block.split('</gem:IU>')[0])
}

/** The XML names exactly these IUs: [personnummer, FK570, borttag]. */
function individuppgifter(xml: string): Array<[string, number, boolean]> {
  return iuBlocks(xml).map((iu) => [
    /faltkod="215">(\d{12})</.exec(iu)?.[1] ?? '',
    Number(/faltkod="570">(\d+)</.exec(iu)?.[1]),
    iu.includes('<gem:Borttag faltkod="205">1</gem:Borttag>'),
  ])
}

/** A borttagsuppgift carries its identity and FK205, nothing else (kontroll S_003). */
function expectBorttagOnly(xml: string, personnummer: string) {
  const borttag = iuBlocks(xml).find((iu) => iu.includes(personnummer) && iu.includes('faltkod="205"'))
  expect(borttag).toBeDefined()
  expect([...(borttag as string).matchAll(/faltkod="(\d+)"/g)].map(([, fk]) => fk)).toEqual(['201', '215', '006', '570', '205'])
}

async function storedDeclarations(companyId: string) {
  const { rows } = await getPool().query<{
    id: string
    status: string
    salary_run_id: string
    xml_content: string
    individuppgifter: unknown
  }>(
    `SELECT id::text AS id, status, salary_run_id::text AS salary_run_id, xml_content, individuppgifter
       FROM public.agi_declarations WHERE company_id = $1`,
    [companyId],
  )
  return rows
}

describe('AGI correction of a filed period: an individuppgift on file it no longer repeats is withdrawn (TB 1.1.18.2, 9.2)', () => {
  it('withdraws the IU of a person the roster door takes off the correction run, and keeps withdrawing it', async () => {
    const b = await books()
    const original = await insertBookedRun(b, [annaPay(b), bertilPay(b)])
    const filed = await generate(b, original)
    expect(individuppgifter(filed.xml)).toEqual([
      [ANNA, 1, false],
      [BERTIL, 2, false],
    ])
    await markFiled(filed.agiDeclarationId, original)

    const correctionId = await correct(b, original)
    const removed = await removeEmployeeFromRun(b.supabase, {
      companyId: b.companyId,
      salaryRunId: correctionId,
      employeeId: b.bertil,
    })
    expect(removed.ok, JSON.stringify(removed)).toBe(true)
    await approve(correctionId, { gross: 40000, tax: 12000 })

    const correction = await generate(b, correctionId)
    expect(individuppgifter(correction.xml)).toEqual([
      [ANNA, 1, false],
      [BERTIL, 2, true],
    ])
    expectBorttagOnly(correction.xml, BERTIL)
    // The HU sums what stays on file.
    expect(correction.xml).toContain('<gem:SummaSkatteavdr faltkod="497">12000</gem:SummaSkatteavdr>')

    // The correction took the period's row over; its snapshot says what is on
    // file without naming anyone.
    const [row] = await storedDeclarations(b.companyId)
    expect(row).toMatchObject({
      id: filed.agiDeclarationId,
      status: 'generated',
      salary_run_id: correctionId,
      xml_content: correction.xml,
    })
    expect(row.individuppgifter).toEqual([
      expect.objectContaining({ specificationNumber: 1, removed: false, onFile: true }),
      { specificationNumber: 2, grossSalary: 0, taxWithheld: 0, avgifterBasis: 0, removed: true, onFile: true },
    ])
    expect(JSON.stringify(row.individuppgifter)).not.toContain(BERTIL)

    // Generated again from its own unfiled row: the borttag stays.
    const again = await generate(b, correctionId)
    expect(again.agiDeclarationId).toBe(filed.agiDeclarationId)
    expect(individuppgifter(again.xml)).toEqual([
      [ANNA, 1, false],
      [BERTIL, 2, true],
    ])
  })

  it('withdraws the IU of a person the correction leaves with nothing to report', async () => {
    const b = await books()
    const original = await insertBookedRun(b, [annaPay(b), bertilPay(b)])
    const filed = await generate(b, original)
    await markFiled(filed.agiDeclarationId, original)

    const correctionId = await correct(b, original)
    await getPool().query(
      `UPDATE public.salary_run_employees
          SET monthly_salary = 0, gross_salary = 0, taxable_income = 0, tax_withheld = 0, net_salary = 0,
              avgifter_amount = 0, avgifter_basis = 0
        WHERE salary_run_id = $1 AND employee_id = $2`,
      [correctionId, b.bertil],
    )
    await approve(correctionId, { gross: 40000, tax: 12000 })

    const correction = await generate(b, correctionId)
    expect(individuppgifter(correction.xml)).toEqual([
      [ANNA, 1, false],
      [BERTIL, 2, true],
    ])
    expectBorttagOnly(correction.xml, BERTIL)
  })

  it('withdraws nothing when the period was never filed: Skatteverket has no IU to take back', async () => {
    const b = await books()
    const original = await insertBookedRun(b, [annaPay(b), bertilPay(b)])
    await generate(b, original)

    const correctionId = await correct(b, original)
    const removed = await removeEmployeeFromRun(b.supabase, {
      companyId: b.companyId,
      salaryRunId: correctionId,
      employeeId: b.bertil,
    })
    expect(removed.ok, JSON.stringify(removed)).toBe(true)
    await approve(correctionId, { gross: 40000, tax: 12000 })

    const correction = await generate(b, correctionId)
    expect(individuppgifter(correction.xml)).toEqual([[ANNA, 1, false]])
    const [row] = await storedDeclarations(b.companyId)
    expect(row.individuppgifter).toEqual([expect.not.objectContaining({ onFile: true })])
  })
})
