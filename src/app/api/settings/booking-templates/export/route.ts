import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { fileResponse } from '@/lib/api/file-response'

/**
 * GET /api/settings/booking-templates/export
 * Export company + team templates as JSON (excludes system templates).
 * Useful for sharing templates between unrelated companies.
 */
export const GET = withRouteContext(
  'booking_template.export',
  async (_request, ctx) => {
    const { supabase, companyId } = ctx

    const { data, error } = await supabase
      .from('booking_template_library')
      .select('name, description, category, entity_type, lines, amount_mode')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .eq('is_system', false)
      .order('category')
      .order('name')

    if (error) return NextResponse.json({ error: getUserErrorMessage(error) }, { status: 500 })

    return fileResponse(JSON.stringify({ version: 1, templates: data }, null, 2), { filename: 'bokforingsmallar.json', contentType: 'application/json' })
  },
)
