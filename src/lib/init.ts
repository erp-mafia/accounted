import { loadExtensions } from '@/lib/extensions/loader'
import { ensureCoreInitialized } from '@/lib/init-core'
import { registerConfiguredPeppolTransports } from '@/lib/invoices/transports'
import { registerConnectPaymentsProvider } from '@/lib/payments/initiation/connect'

/**
 * Ensure the system is initialized: the core half (lib/init-core.ts), then
 * the registries: the Peppol transports, the payments provider and every
 * enabled extension, each with event handlers joining the bus as one more
 * consumer.
 * Imported by one module in the app: instrumentation.ts registers the loader
 * that runs this (lib/initialized.ts). An event an extension reacts to and
 * every getter of a registry filled here wait for that load. Outside Next.js
 * the process registers the loader itself. `npm run check:guards`
 * (static-init-import) keeps every other import of this module, static or
 * dynamic, out of the app.
 * Idempotent: safe to call multiple times.
 */
export function ensureInitialized(): void {
  ensureCoreInitialized()
  // Peppol Access Point adapters are registered from the environment here;
  // every reader goes through the async getters, which load this init first.
  registerConfiguredPeppolTransports()
  // Bank payments reach the payment initiation provider only through Accounted
  // Connect, hosted and self-hosted alike: the adapter registers when this
  // installation has a connector key, and with none every payments door
  // answers unavailable.
  registerConnectPaymentsProvider()
  loadExtensions()
}
