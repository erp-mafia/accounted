import { guardStore } from '@/lib/company/tab-guard'

/**
 * The code a route answers when the session's active company is no longer
 * the one the request was made in: a write from a tab that shows another
 * company (withRouteContext, the extension dispatcher), or an import the
 * database stopped part-way (lib/company/company-context-refusal.ts).
 */
export const ACTIVE_COMPANY_CHANGED = 'ACTIVE_COMPANY_CHANGED'

/**
 * Called with the error code of a refused answer. An import that stopped
 * part-way names this tab's own company in ACTIVE_COMPANY_HEADER, the one it
 * acted on, so the header alone does not move the tab guard: it is asked to
 * check the server, which raises its dialog as for any switch it learns of.
 */
export function noteActiveCompanyChanged(code: unknown): void {
  if (code === ACTIVE_COMPANY_CHANGED) guardStore.verifyActiveCompany?.()
}
