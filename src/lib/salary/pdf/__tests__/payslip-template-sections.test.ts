import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { PayslipPDF, type PayslipData } from '../payslip-template'
import { pdfTextStrings } from '@/tests/pdf-text'

// The template prints what the data holds: which optional sections a copy
// carries is decided by its audience in build-payslip-data (crm#202).

function payslip(over: Partial<PayslipData> = {}): PayslipData {
  return {
    companyName: 'Testbolaget AB',
    companyOrgNumber: '556677-8899',
    employeeName: 'Anna Andersson',
    personnummerMasked: '19850101-XXXX',
    employmentType: 'Anställd',
    periodYear: 2026,
    periodMonth: 8,
    paymentDate: '2026-08-25',
    lineItems: [{ description: 'Grundlon', quantity: 1, unitPrice: 35000, amount: 35000 }],
    grossSalary: 35000,
    taxWithheld: 8000,
    netSalary: 27000,
    taxReference: 'Tabell 33, kol 1',
    employerCost: {
      avgifterRate: 0.3142,
      avgifterAmount: 10997,
      vacationAccrual: 4200,
      vacationAccrualAvgifter: 1319.74,
      totalEmployerCost: 51516.74,
    },
    ytdGross: 210000,
    ytdTax: 48000,
    ytdNet: 162000,
    breakdownSteps: [{ label: 'Steg ett', formula: 'grundlon', output: 35000 }],
    ...over,
  }
}

const RENDER_TIMEOUT = 30_000

async function text(data: PayslipData): Promise<string> {
  return pdfTextStrings(await renderToBuffer(PayslipPDF({ data }))).join('\n')
}

describe('PayslipPDF optional sections', () => {
  it('prints the employer cost and the calculation steps when the data carries them', async () => {
    const out = await text(payslip())
    expect(out).toContain('Arbetsgivarkostnad')
    expect(out).toContain('51 516,74')
    expect(out).toContain('Steg ett')
  }, RENDER_TIMEOUT)

  it('leaves both sections out when the data omits them, and still prints the pay', async () => {
    const out = await text(payslip({ employerCost: null, breakdownSteps: undefined }))
    expect(out).not.toContain('Arbetsgivarkostnad')
    expect(out).not.toContain('51 516,74')
    expect(out).not.toContain('Steg ett')
    expect(out).toContain('27 000,00')
  }, RENDER_TIMEOUT)
})

describe('PayslipPDF förhöjt skatteavdrag', () => {
  it('prints the statutory tax and the requested extra as two rows', async () => {
    const out = await text(payslip({ taxWithheld: 8000, extraTaxWithheld: 3000 }))
    expect(out).toContain('Extra skatteavdrag')
    expect(out).toContain('-5 000,00')
    expect(out).toContain('-3 000,00')
    expect(out).not.toContain('-8 000,00')
  }, RENDER_TIMEOUT)

  it('prints one tax row when nothing extra was withheld', async () => {
    const out = await text(payslip({ taxWithheld: 8000, extraTaxWithheld: 0 }))
    expect(out).not.toContain('Extra skatteavdrag')
    expect(out).toContain('-8 000,00')
  }, RENDER_TIMEOUT)
})

describe('PayslipPDF semestersaldo', () => {
  const balance = { vacation_year_start: '2026-01-01', paid_days: 18, paid_days_off: 18, saved_days: 5, unpaid_days: 0 }

  it('prints the days left of each kind that applies', async () => {
    const out = await text(payslip({ vacationBalance: balance }))
    expect(out).toContain('Semester')
    expect(out).toContain('Betalda semesterdagar kvar')
    expect(out).toContain('Sparade semesterdagar')
    expect(out).not.toContain('Obetalda semesterdagar kvar')
  }, RENDER_TIMEOUT)

  it('prints a balance taken in advance with a sign the standard font has', async () => {
    const out = await text(payslip({ vacationBalance: { ...balance, paid_days: -2, paid_days_off: -2, saved_days: 0 } }))
    expect(out).toContain('-2')
    expect(out).not.toContain('−')
  }, RENDER_TIMEOUT)

  it('prints no block without a balance', async () => {
    const out = await text(payslip({ vacationBalance: null }))
    expect(out).not.toContain('Betalda semesterdagar kvar')
  }, RENDER_TIMEOUT)
})

describe('PayslipPDF company logo', () => {
  it('draws the logo in the header when the data carries one, and no image without it', async () => {
    const { default: sharp } = await import('sharp')
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer()
    const withLogo = await renderToBuffer(PayslipPDF({ data: payslip({ companyLogoUrl: `data:image/png;base64,${png.toString('base64')}` }) }))
    const without = await renderToBuffer(PayslipPDF({ data: payslip() }))

    expect(withLogo.toString('latin1')).toContain('/Subtype /Image')
    expect(without.toString('latin1')).not.toContain('/Subtype /Image')
    // The employer's name still prints beside the logo.
    expect(pdfTextStrings(withLogo).join('\n')).toContain('Testbolaget AB')
  }, RENDER_TIMEOUT)
})
