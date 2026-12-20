import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { WebshopStoreSettingsUpdateSchema } from '@/lib/api/schemas'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { prepareCountryRules } from '@/lib/webshop-orders/country-rule-settings'

/**
 * Per-store booking settings (webshop_store_settings): the payment-method ->
 * account mapping and, for Shopify, WooCommerce and api stores, the accounts
 * per destination country.
 * Both only shape the booking prefill and the bulk sweep; nothing here
 * auto-books. A payment method set to Bokförs inte här (mode 'not_booked')
 * also hides its open and its new orders, in the database with the write
 * itself (webshop_store_settings_follow_payment_methods).
 *
 * GET for one store (platform and store_scope) with
 * include=payment_methods also answers the payment methods its orders carry,
 * hidden orders included.
 */
export const GET = withRouteContext(
  'webshop_order.settings.read',
  async (request, { supabase, companyId, log, requestId }) => {
    const { searchParams } = new URL(request.url)
    const platform = searchParams.get('platform')
    const storeScope = searchParams.get('store_scope')

    let query = supabase
      .from('webshop_store_settings')
      .select('*')
      .eq('company_id', companyId)
    if (platform) query = query.eq('platform', platform)
    if (storeScope) query = query.eq('store_scope', storeScope)

    const { data, error } = await query
    if (error) {
      log.error('failed to read webshop store settings', error)
      return errorResponse(error, log, { requestId })
    }
    if (searchParams.get('include') !== 'payment_methods' || !platform || !storeScope) {
      return NextResponse.json({ data: data ?? [] })
    }

    const { data: methods, error: methodsError } = await supabase.rpc('webshop_store_payment_methods', {
      p_company_id: companyId,
      p_platform: platform,
      p_store_scope: storeScope,
    })
    if (methodsError) {
      log.error('failed to read the payment methods of a webshop store', methodsError)
      return errorResponse(methodsError, log, { requestId })
    }
    return NextResponse.json({ data: data ?? [], payment_methods: methods ?? [] })
  },
)

export const PUT = withRouteContext(
  'webshop_order.settings.update',
  async (request, { supabase, user, companyId, log, requestId }) => {
    const validation = await validateBody(request, WebshopStoreSettingsUpdateSchema)
    if (!validation.success) return validation.response
    const { platform, store_scope, payment_method_account_map, country_account_rules } =
      validation.data

    // Country rules are checked against the chart before anything is stored,
    // and the chart gets the preset accounts they name.
    if (country_account_rules !== undefined) {
      const prepared = await prepareCountryRules(
        supabase,
        companyId,
        user.id,
        platform,
        country_account_rules,
        log,
      )
      if (!prepared.ok) {
        if (prepared.kind === 'db_error') {
          log.error('failed to check webshop country rules', prepared.error as Error)
          return errorResponse(prepared.error, log, { requestId })
        }
        return errorResponseFromCode('WEBSHOP_COUNTRY_RULES_INVALID', log, {
          requestId,
          details: { problems: prepared.problems },
        })
      }
    }

    // Only the parts the request carries: the payment-method form and the
    // country form save independently and must not reset each other. A part
    // left undefined is dropped from the JSON body, so the upsert neither
    // inserts nor updates that column (the column default applies on insert).
    const { data, error } = await supabase
      .from('webshop_store_settings')
      .upsert(
        {
          company_id: companyId,
          user_id: user.id,
          platform,
          store_scope,
          payment_method_account_map,
          country_account_rules,
        },
        { onConflict: 'company_id,platform,store_scope' },
      )
      .select()
      .single()

    if (error) {
      log.error('failed to upsert webshop store settings', error)
      return errorResponse(error, log, { requestId })
    }
    return NextResponse.json({ data })
  },
  { requireWrite: true },
)
