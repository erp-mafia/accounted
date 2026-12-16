/** The payment feed API's JSON as the client reads it (src/app/api/webshop-orders/payment-feeds/*). */

export type PaymentFeedKindJson = 'transactions' | 'payouts'

/** One value the connect form asks for, as Accounted Connect describes it. */
export interface PaymentFeedCredentialFieldJson {
  key: string
  labelSv: string
  secret: boolean
  multiline: boolean
  required: boolean
}

export interface PaymentFeedProviderJson {
  ref: string
  displayName: string
  feeds: PaymentFeedKindJson[]
  credentials: PaymentFeedCredentialFieldJson[]
  setupNoteSv: string | null
}

export interface PaymentFeedAccountJson {
  ref: string
  currency: string
  name: string | null
}

export interface PaymentFeedAccountSettingJson {
  ref: string
  cash_account_id: string | null
  sync_from: string | null
}

export interface PaymentFeedSettingsJson {
  accounts: PaymentFeedAccountSettingJson[]
  payouts_from: string | null
  /** The account payouts clear; null is the default one. */
  payouts_account: string | null
}

export interface PaymentFeedConnectionJson {
  id: string
  provider: string
  provider_name: string
  merchant_ref: string
  merchant_name: string | null
  feeds: PaymentFeedKindJson[]
  accounts: PaymentFeedAccountJson[]
  status: 'active' | 'reconnect_required' | 'disconnected'
  health: 'ok' | 'degraded' | 'action_required'
  health_code: string | null
  last_success_at: string | null
  ended_at: string | null
  resolved_settings: PaymentFeedSettingsJson
}

export interface PaymentFeedFetchResultJson {
  connectionId: string
  status: 'synced' | 'locked' | 'inactive' | 'failed'
  transactions: { imported: number }
  payouts: { stored: number }
  errorCode?: string
}
