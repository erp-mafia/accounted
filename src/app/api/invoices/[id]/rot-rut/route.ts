import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { shownDeductionBuyers, withDeductionBuyers } from '@/lib/invoices/deduction-buyers-stored'
import { maskedDeductionPersonnummer } from '@/lib/invoices/deduction-personnummer'
import type { InvoiceItem } from '@/types'

/**
 * GET /api/invoices/[id]/rot-rut
 *
 * The display form of the invoice's ROT/RUT personnummer, `YYYYMMDD-XXXX`.
 * The browser holds the invoice row (via RLS) but only as ciphertext plus the
 * last four digits, and it must never hold the ciphertext AND a mask that
 * would complete the number. So the mask is computed here, server-side, from
 * the ciphertext, and the last four digits are not returned. Null when the
 * invoice carries no personnummer or the stored value cannot be decrypted.
 * When several buyers share the deduction, deduction_buyers has them the same
 * way: name, masked number, share and kronor. Null otherwise.
 *
 * Read-only, company members only (withRouteContext + the company_id filter).
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'invoice.rot_rut.read',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!z.string().uuid().safeParse(id).success) {
      return errorResponseFromCode('VALIDATION_ERROR', log, {
        requestId,
        details: { field: 'id', message: 'Invoice id must be a UUID.' },
      })
    }

    const { data: invoice, error } = await supabase
      .from('invoices')
      .select(
        'id, deduction_total, deduction_personnummer_encrypted, items:invoice_items(line_type, deduction_type, work_type, line_total, vat_amount, deduction_amount)',
      )
      .eq('id', id)
      .eq('company_id', companyId)
      .maybeSingle()

    if (error) {
      log.error('failed to load invoice for rot-rut read', error, { invoiceId: id })
      throw error
    }
    if (!invoice) {
      return errorResponseFromCode('INVOICE_NOT_FOUND', log, { requestId })
    }

    const shared = await withDeductionBuyers(supabase, companyId, invoice)
    return NextResponse.json(
      {
        data: {
          deduction_buyers: shownDeductionBuyers(shared, (invoice.items ?? []) as InvoiceItem[]),
          deduction_personnummer_masked: maskedDeductionPersonnummer(
            invoice as { deduction_personnummer_encrypted?: string | null },
          ),
        },
      },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  },
)
