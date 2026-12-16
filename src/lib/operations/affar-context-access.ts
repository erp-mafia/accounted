/**
 * Who reads one affär's context bundle (./affar-context-load.ts), and how
 * much: the one rule both doors follow, the MCP read gnubok_get_affar_context
 * (the customer's own AI) and the Inkorg's session route
 * (GET /api/inkorg/context, the person who opened the item).
 *
 *   - Each part another tool reads under its own scope is read only for a key
 *     that holds that scope (affarReadableFor). A signed-in member, who
 *     carries no key, reads every part but the refusals.
 *   - An inbox item of a company whose package leaves the inbox out
 *     (capabilitySurface hidden, as tools/list leaves out the inbox tools and
 *     the menu hides the Inkorg) is refused with PACKAGE_OFF; for a bank row
 *     of such a company the inbox's documents and the Inkorg's decision are
 *     left out (left_out part inbox).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { scopeSatisfied, type ApiKeyScope } from '@/lib/auth/scope-catalog'
import { codedRefusal } from '@/lib/errors/refusal'
import { createLogger } from '@/lib/logger'
import { capabilitySurface, loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { packageOffMessageEn } from '@/lib/modules/package-gate'
import { getPackage, packageForModule } from '@/lib/modules/packages'
import type { AffarAnchor, AffarContext } from './affar-context'
import { loadAffarContext, type AffarReadable } from './affar-context-load'

const log = createLogger('operations.affar-context-access')

/** What the key may read, part by part; no scopes (a member's own session) reads all but the refusals. */
export function affarReadableFor(keyScopes: readonly ApiKeyScope[] | null): AffarReadable {
  if (keyScopes === null) {
    return { inbox: true, company: true, periods: true, expenseClaims: true, payroll: true, facts: true, questions: true, supplierInvoices: true, customerInvoices: true, refusals: false }
  }
  return {
    inbox: true,
    company: scopeSatisfied(keyScopes, 'companies:read'),
    periods: scopeSatisfied(keyScopes, 'reports:read'),
    expenseClaims: scopeSatisfied(keyScopes, 'suppliers:read'),
    payroll: scopeSatisfied(keyScopes, 'payroll:read'),
    facts: scopeSatisfied(keyScopes, 'agent:read'),
    questions: scopeSatisfied(keyScopes, 'agent:read'),
    supplierInvoices: scopeSatisfied(keyScopes, 'suppliers:read'),
    customerInvoices: scopeSatisfied(keyScopes, 'invoices:read'),
    refusals: scopeSatisfied(keyScopes, 'pending_operations:read'),
  }
}

/**
 * Whether the company's package leaves the inbox out, as tools/list reads it
 * (capabilitySurface hidden). A failed read hides nothing, as tools/list
 * hides nothing then.
 */
async function inboxHidden(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  try {
    const capabilities = await loadCompanyCapabilities(supabase, companyId, { obligations: false })
    return !!capabilities && capabilitySurface(capabilities).hidden.includes('inbox')
  } catch (err) {
    log.warn('affär context: capabilities read failed; the inbox is read', { companyId, error: err instanceof Error ? err.message : String(err) })
    return false
  }
}

/** PACKAGE_OFF for an inbox item of a company whose package leaves the inbox out. */
function inboxOffRefusal(): Error {
  const packageId = packageForModule('inbox')
  const pkg = packageId ? getPackage(packageId) : undefined
  const message = pkg ? packageOffMessageEn(pkg.name, pkg.nameSv) : 'The inbox is not part of this company\'s packages.'
  return codedRefusal('PACKAGE_OFF', message, {
    description: message,
    ...(packageId ? { tool: 'gnubok_enable_package', args: { package_id: packageId } } : {}),
  })
}

/**
 * One affär's bundle as the caller may read it: `keyScopes` null for a
 * member's own session. Null when the anchor is not one of the company's
 * records; throws PACKAGE_OFF for an inbox item while the company's package
 * leaves the inbox out, and when the anchor itself cannot be read.
 */
export async function readAffarContext(
  supabase: SupabaseClient,
  companyId: string,
  anchor: AffarAnchor,
  keyScopes: readonly ApiKeyScope[] | null,
): Promise<AffarContext | null> {
  const inboxOff = await inboxHidden(supabase, companyId)
  if ('inboxItemId' in anchor && inboxOff) throw inboxOffRefusal()
  return loadAffarContext(supabase, companyId, anchor, { readable: { ...affarReadableFor(keyScopes), inbox: !inboxOff } })
}
