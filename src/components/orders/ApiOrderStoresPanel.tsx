'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { CodeBracketSquareIcon } from '@/components/icons'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { CountryAccountRulesForm } from '@/components/orders/CountryAccountRulesForm'
import { PaymentMethodMappingForm } from '@/components/orders/PaymentMethodMappingForm'
import type { WebshopStore } from '@/lib/webshop-orders/stores'
import type { WebshopPlatform } from '@/types'

/** The platform of the rows a store's own system sends (PUT /api/v1/.../webshop-orders). */
const API_PLATFORM: WebshopPlatform = 'api'

/** Where a developer reads how to send orders. */
const API_REFERENCE_HREF = '/docs/api/reference/webshop-orders'

type LoadState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; stores: WebshopStore[] }

/**
 * The stores whose orders arrive over the API (the Import page's "Ordrar via
 * API" row), each with the two settings its orders book from: the account per
 * payment method and the accounts per country. Such a store has no connection
 * and so no connection panel; this is where its settings are reached, with
 * the same forms and the same save route as a Shopify or WooCommerce store's.
 * A store is listed once it has an order row: the store facet of the Orders
 * list, platform api.
 */
export default function ApiOrderStoresPanel() {
  const t = useTranslations('webshop_orders')
  const [state, setState] = useState<LoadState>({ status: 'loading' })

  const load = useCallback(async () => {
    setState({ status: 'loading' })
    try {
      const res = await fetch(`/api/webshop-orders?platform=${API_PLATFORM}&limit=1`)
      if (!res.ok) throw new Error(`list failed: ${res.status}`)
      const json = (await res.json()) as { stores?: WebshopStore[] }
      setState({ status: 'ready', stores: (json.stores ?? []).filter((store) => store.platform === API_PLATFORM) })
    } catch {
      setState({ status: 'failed' })
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  if (state.status === 'loading') {
    return (
      <Card>
        <CardContent>
          <LateReveal className="space-y-3">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-4 w-72" />
            <Skeleton className="h-10 w-40" />
          </LateReveal>
        </CardContent>
      </Card>
    )
  }

  if (state.status === 'failed') {
    return <LoadError title={t('load_failed_title')} onRetry={() => void load()} />
  }

  if (state.stores.length === 0) {
    return (
      <EmptyState
        icon={CodeBracketSquareIcon}
        title={t('api_stores_empty_title')}
        description={t('api_stores_empty_description')}
        actionLabel={t('api_stores_docs')}
        actionHref={API_REFERENCE_HREF}
      />
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {t('api_stores_title')}
          <HelpPopover className="shrink-0">{t('api_stores_help')}</HelpPopover>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        {state.stores.map((store) => (
          <div key={store.store_scope} className="space-y-4 rounded-lg p-4 bg-control shadow-raised">
            <div className="flex items-center gap-3">
              <CodeBracketSquareIcon className="h-5 w-5 text-muted-foreground" />
              <div className="min-w-0">
                <span className="text-sm font-medium" data-ph-mask="">
                  {store.store_label || store.store_scope}
                </span>
                <p className="mt-1 break-all text-sm text-muted-foreground" data-ph-mask="">
                  {t('api_stores_key', { key: store.store_scope })}
                </p>
              </div>
            </div>
            <PaymentMethodMappingForm platform={API_PLATFORM} storeScope={store.store_scope} />
            <CountryAccountRulesForm platform={API_PLATFORM} storeScope={store.store_scope} />
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
