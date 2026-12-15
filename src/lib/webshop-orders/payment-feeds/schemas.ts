import { z } from 'zod'
import { paymentFeedSettingsPatchSchema } from './settings'

/** Request contracts of the dashboard's payment feed routes. */

/**
 * The connect form's values, by the provider's credential field key. The
 * shape is the contract's (paymentFeedConnectRequestSchema): a key the
 * contract would refuse is a 400 here, before anything leaves the ledger.
 * Values are passed on to Connect as typed: never trimmed, logged or stored.
 */
export const PaymentFeedConnectBodySchema = z.object({
  provider: z.string().trim().min(1).max(64),
  credentials: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.string().min(1).max(8_192)),
})

export const PaymentFeedSettingsBodySchema = z.object({ settings: paymentFeedSettingsPatchSchema })

export const PaymentFeedFetchBodySchema = z.object({
  connection_id: z.string().uuid().optional(),
})
