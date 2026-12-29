import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { generateBankgiroPaymentBgLb } from '@/lib/salary/payment/bg-lb-generator'
import { generateSupplierPain001 } from '@/lib/payments/pain001-supplier'
import { paysThroughSwedbankIso2, resolveBatchDebtor, supplierPain001Debtor } from '@/lib/payments/batch-service'
import { NORDEA_AGREEMENT_ID_MISSING_SV, NORDEA_SIGNER_ID_MISSING_SV } from '@/lib/payments/nordea'
import { payingAccountMissingSv } from '@/lib/payments/paying-account'
import { ReportedOcrUnreadError, resolveSkattekontoOcr, SKATTEKONTO_BANKGIRO } from '@/lib/skatteverket/skattekonto-ocr'
import { parseEntityType } from '@/lib/company/entity-type'
import { bankFileIdOrg, readCompanyOrgNumber } from '@/lib/company/org-number'
import { orgNumberKey } from '@/lib/invariants/org-number'
import { validateBankgiroNumber } from '@/lib/bankgiro/luhn'
import { roundOre } from '@/lib/money'
import { fileResponse } from '@/lib/api/file-response'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { readAgiPaymentPeriodConflict } from '@/lib/deadlines/agi-payable-declaration'
import { getAgiPaymentDueDate } from '@/lib/tax/deadline-config'
import { nextBankDayIso, previousBankDayIso } from '@/lib/payments/bank-days'
import { todayIsoStockholm } from '@/lib/dates/iso'

/**
 * Generate the payment file for paying skatt + arbetsgivaravgifter for a
 * given AGI period to Skatteverket's Bankgiro 5050-1055 with the company's
 * Skattekontot OCR.
 *
 * Period format: "YYYY-MM" (e.g. "2026-04").
 * `?format=bg_lb` (default) yields a Bankgirot LB-fil; `?format=pain001`
 * yields ISO 20022 pain.001 XML through the supplier-payment generator,
 * whose Swedish giro dialect (BG payee + SCOR OCR) is exactly this payment.
 *
 * Per BFL: Generated payment file is räkenskapsinformation linked to the
 * salary journal entry. Subject to 7-year retention.
 *
 * requireWrite: this GET mutates state (stamps tax_payment_file_generated_at
 * on the AGI declaration), so it retains the non-viewer role gate the
 * hand-rolled version enforced.
 *
 * An unfiled declaration of a month in which another live run is also paid
 * out holds one run's totals: no file pays it (AGI_PAYMENT_PERIOD_CONFLICT,
 * crm#1768), and nothing is stamped.
 *
 * Nor is one given while the bank does not find a payment of the same amount to
 * the skattekonto and nobody has looked for it (isNotFoundAtBank in
 * lib/payments/orders/status.ts): the stamp is refused
 * (SAME_PAYMENT_NOT_FOUND_AT_BANK), since that money has probably left.
 */
export const GET = withRouteContext<{ params: Promise<{ period: string }> }>(
  'tax_payment.payment_file',
  async (request, { supabase, companyId, log, requestId }, { params }) => {
  const { period } = await params
  const periodMatch = /^(\d{4})-(\d{2})$/.exec(period)
  if (!periodMatch) {
    return NextResponse.json(
      { error: 'Ogiltig period. Använd YYYY-MM (t.ex. 2026-04).' },
      { status: 400 }
    )
  }
  const periodYear = parseInt(periodMatch[1], 10)
  const periodMonth = parseInt(periodMatch[2], 10)

  const format = new URL(request.url).searchParams.get('format') ?? 'bg_lb'
  if (format !== 'bg_lb' && format !== 'pain001') {
    return NextResponse.json(
      { error: 'Ogiltigt filformat. Använd bg_lb eller pain001.' },
      { status: 400 }
    )
  }

  // A failed read below is thrown (the wrapper answers it), never read as
  // "no AGI", "no company" or "no bankgiro".
  const { data: agi, error: agiError } = await supabase
    .from('agi_declarations')
    .select('id, status, salary_run_id, total_tax, total_avgifter')
    .eq('company_id', companyId)
    .eq('period_year', periodYear)
    .eq('period_month', periodMonth)
    .maybeSingle()
  if (agiError) throw agiError

  if (!agi) {
    return NextResponse.json(
      { error: `Ingen AGI för perioden ${period}. Skapa AGI först.` },
      { status: 404 }
    )
  }

  // One run's totals while another live run is paid out in the month: the
  // file would leave that run's skatt and avgifter unpaid. A failed read
  // refuses too (thrown: the wrapper answers it).
  const check = await readAgiPaymentPeriodConflict(supabase, companyId, {
    salary_run_id: agi.salary_run_id ?? null,
    status: agi.status,
    period_year: periodYear,
    period_month: periodMonth,
  })
  if (!check.ok) throw check.error
  if (check.conflict) {
    return errorResponseFromCode(check.conflict.code, log, {
      requestId,
      details: check.conflict.details,
      messageSv: check.conflict.messageSv,
      messageEn: check.conflict.messageEn,
    })
  }

  // Declarations generated since the whole-krona change store the declared
  // amounts (what Skatteverket computes from the underlag and draws): pay
  // exactly those. Legacy öre-bearing rows predate that storage; their
  // salary bookings credited 2731 with the öre, so keep paying öre-exact as
  // before: the öre lands as a small skattekonto överskott (the pre-existing
  // equilibrium) instead of stranding on 2731 with no counterpart.
  const declaredWholeKronor =
    Number.isInteger(agi.total_tax) && Number.isInteger(agi.total_avgifter)
  const totalAmount = declaredWholeKronor
    ? agi.total_tax + agi.total_avgifter
    : roundOre(agi.total_tax + agi.total_avgifter)
  if (totalAmount <= 0) {
    return NextResponse.json(
      { error: `Inget belopp att betala för perioden ${period}.` },
      { status: 400 }
    )
  }

  const { data: company, error: companyError } = await supabase
    .from('companies')
    .select('name, org_number, entity_type')
    .eq('id', companyId)
    .maybeSingle()
  if (companyError) throw companyError

  const orgNumber = company ? await readCompanyOrgNumber(supabase, companyId) : null
  // The skattekonto's OCR is made from the number: without one, the refusal
  // every Skatteverket door gives for it, with where it is filled in.
  if (!company || !orgNumber) return errorResponseFromCode('SKV_ORG_NUMBER_MISSING', log, { requestId })

  // The reference is the company's twelve-digit identity plus a Luhn check
  // digit (13 digits), not the ten-digit form: Skatteverket rejects the short
  // one. Skatteverket's own reported OCR wins when the skattekonto has been
  // synced; the derived value is the fallback. The form picks the prefix: a
  // personnummer keeps its century where an organisationsnummer takes "16",
  // and getting that wrong yields a Luhn-valid OCR for the wrong taxpayer.
  let ocr: string
  try {
    ocr = await resolveSkattekontoOcr(
      supabase,
      companyId,
      orgNumber,
      parseEntityType(company.entity_type),
    )
  } catch (err) {
    // The OCR Skatteverket reported could not be read: the wrapper answers it.
    if (err instanceof ReportedOcrUnreadError) throw err
    return NextResponse.json({ error: getErrorMessage(err) }, { status: 400 })
  }

  // The money leaves the bank the banking day before the period's due day
  // (getAgiPaymentDueDate), so it is booked on the skattekonto when the due
  // day comes: the day Betala via banken picks for the same payment
  // (lib/payments/orders/prepare-skattekonto.ts). A file made after that day
  // leaves on the first banking day from today. The file used to spell out
  // the 12th of every month itself: a Saturday or Sunday whenever the 12th
  // was one, and the due day itself, with no margin, in every other month.
  const { data: taxSettings, error: taxSettingsError } = await supabase
    .from('company_settings')
    .select('vat_registered, vat_taxable_base_over_40m')
    .eq('company_id', companyId)
    .maybeSingle()
  // Thrown, not read as "a small company": above 40 MSEK the due day differs
  // (the wrapper answers the failure).
  if (taxSettingsError) throw taxSettingsError
  const dueDate = getAgiPaymentDueDate(periodYear, periodMonth, {
    vat_registered: taxSettings?.vat_registered === true,
    vat_taxable_base_over_40m: taxSettings?.vat_taxable_base_over_40m === true,
  })
  if (!dueDate) {
    return NextResponse.json(
      { error: 'Ogiltig period. Använd YYYY-MM (t.ex. 2026-04).' },
      { status: 400 }
    )
  }
  const dayBeforeDue = previousBankDayIso(dueDate)
  const today = todayIsoStockholm()
  const paymentDate = dayBeforeDue < today ? nextBankDayIso(today) : dayBeforeDue

  let fileContent: Buffer
  let filename: string
  let contentType: string

  if (format === 'pain001') {
    // The paying company resolves exactly like a supplier payment batch:
    // the paying account (the primary bank account, the one salaries are
    // booked on: lib/payments/paying-account.ts) with its IBAN and BIC, plus
    // the org number, with the company bankgiro riding along so the BG payee
    // is debited BGNR-to-BGNR where the bank's MIG demands it (Swedbank
    // Validex rule 219).
    const debtorResolution = await resolveBatchDebtor(supabase, companyId)
    // A Swedbank company's file takes Swedbank's ISO 2.0 form, which pays to
    // bank accounts only, and Skatteverket is paid on its bankgiro: no file
    // Swedbank would accept, with or without the ids saved (crm#1156).
    if (paysThroughSwedbankIso2(debtorResolution)) {
      return NextResponse.json(
        {
          error:
            'Swedbanks ISO 2.0-avtal betalar bara till bankkonton, och Skatteverket tar bara emot betalningar på bankgiro. Betala skatten i internetbanken.',
        },
        { status: 400 },
      )
    }
    if (!debtorResolution.ok) {
      const { missing, account } = debtorResolution
      const message =
        (missing === 'iban' || missing === 'bic') && account
          ? payingAccountMissingSv(missing, account)
          : {
              iban: 'Företagets IBAN saknas. Fyll i det under Inställningar → Fakturor för att skapa betalfil (ISO 20022).',
              bic: 'Företagsbankens BIC saknas och kunde inte räknas fram. Fyll i BIC under Inställningar → Fakturor för att skapa betalfilen.',
              org_number: 'Organisationsnummer saknas för företaget.',
              swedbank_ids: 'Swedbank kräver ditt SignerID och avtals-id (Corporate Pay) i betalfilen. Fyll i dem under Inställningar → Källor → Betalningar via banken.',
              nordea_signer_id: NORDEA_SIGNER_ID_MISSING_SV,
              nordea_agreement_id: NORDEA_AGREEMENT_ID_MISSING_SV,
            }[missing]
      return NextResponse.json({ error: message }, { status: 400 })
    }
    const { debtor } = debtorResolution

    // Deterministic per period, like the salary pain.001 MsgId: re-downloads
    // reuse the id, so bank-side duplicate detection (keyed on MsgId) still
    // catches the same period being uploaded twice. Short enough (24) that
    // the generator's -P1 / -TX0001 suffixes never cut the period away: a
    // brand-prefixed id was 34 characters, so every month's EndToEndId came
    // out the same, and Swedbank refuses an EndToEndId repeated within 90
    // days (MIG 2.0 PmtId/EndToEndId).
    const messageId = `SKATT-${period}-${bankFileIdOrg(company.org_number, orgNumberKey(orgNumber))}`

    let xml: string
    try {
      xml = generateSupplierPain001(
        supplierPain001Debtor(debtor),
        [
          {
            payee: { type: 'bankgiro', bankgiro: SKATTEKONTO_BANKGIRO.replace(/\D/g, '') },
            payeeName: 'Skatteverket',
            // Skatteverket's seat; the MIG demands a creditor town (rule 222).
            payeeCity: 'Solna',
            amount: totalAmount,
            paymentDate,
            reference: { type: 'ocr', value: ocr },
          },
        ],
        { messageId, createdAt: new Date().toISOString() }
      )
    } catch (err) {
      return NextResponse.json({ error: getErrorMessage(err) }, { status: 400 })
    }

    fileContent = Buffer.from(xml, 'utf-8')
    filename = `pain001_skatt_${period}.xml`
    contentType = 'application/xml; charset=utf-8'
  } else {
    const { data: settings, error: settingsError } = await supabase
      .from('company_settings')
      .select('bankgiro')
      .eq('company_id', companyId)
      .maybeSingle()
    if (settingsError) throw settingsError

    if (!settings?.bankgiro) {
      return NextResponse.json(
        // Same wording as the salary LB route: the settings overview shows a
        // registry bankgiro that this route does not read.
        { error: 'Företagets bankgironummer är inte ifyllt. Fyll i det under Inställningar → Fakturor för att skapa betalfilen.' },
        { status: 400 }
      )
    }

    if (!validateBankgiroNumber(settings.bankgiro)) {
      return NextResponse.json(
        { error: 'Bankgironumret är ogiltigt (felaktig kontrollsiffra).' },
        { status: 400 }
      )
    }

    let result
    try {
      result = generateBankgiroPaymentBgLb(
        { name: company.name, senderBankgiro: settings.bankgiro },
        {
          receiverBankgiro: SKATTEKONTO_BANKGIRO,
          ocr,
          amount: totalAmount,
          receiverName: 'Skatteverket',
        },
        { paymentDate, periodLabel: period }
      )
    } catch (err) {
      return NextResponse.json({ error: getErrorMessage(err) }, { status: 400 })
    }

    fileContent = Buffer.from(result.content, 'latin1')
    filename = result.filename
    contentType = 'text/plain; charset=iso-8859-1'
  }

  // The database refuses the stamp of a file that may pay the tax twice, by the
  // amounts the declaration then has: they are to be the file's, and no file is
  // given without the stamp.
  const { data: stamped, error: stampError } = await supabase
    .from('agi_declarations')
    .update({
      tax_payment_file_generated_at: new Date().toISOString(),
      tax_payment_file_format: format,
    })
    .eq('id', agi.id)
    .eq('company_id', companyId)
    .eq('total_tax', agi.total_tax)
    .eq('total_avgifter', agi.total_avgifter)
    .select('id')
  if (stampError) throw stampError
  if (stamped?.length !== 1) {
    return errorResponseFromCode('AGI_GENERATION_CONFLICT', log, {
      requestId,
      messageSv: 'Arbetsgivardeklarationen för perioden ändrades medan betalfilen skapades. Ladda om och försök igen.',
      messageEn: 'The employer declaration for the period changed while the payment file was made. Reload and try again.',
    })
  }

  // Buffer is not assignable to BodyInit under the strict build tsconfig
  // (Buffer<ArrayBufferLike>); the repo convention is a Uint8Array view.
  return fileResponse(new Uint8Array(fileContent), { filename: filename, contentType: contentType })
  },
  { requireWrite: true },
)
