import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { checkAgentRateLimit, agentRateLimitResponseBody } from '@/lib/rate-limits/agent'
import { guardSandbox } from '@/lib/sandbox/guard'
import { requireCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { getAiStatus } from '@/lib/ai'
import { loadReads, readIsFresh, readTransaction, storeRead } from '@/lib/agent/categorize/read'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { parseEntityType } from '@/lib/company/entity-type'
import type { Transaction } from '@/types'

/**
 * POST /api/agent/categorize: a provider-agnostic booking proposal for one
 * transaction - the auto-booking cascade end to end (Tier 1 retrieval → Tier 2
 * selector), minus the write.
 *
 * It gathers the deterministic candidate accounts (counterparty templates,
 * rules, history) with NO model call, then has the model SELECT among them
 * (self-consistency sampled). The answer is one AssistantRead, the same row
 * transaction_assistant_reads stores and the transactions list hands to the
 * review, so there is one shape end to end. A fresh stored read answers at
 * once. It never posts anything.
 *
 * Runs on any configured backend (Bedrock or a local model), so it is gated on
 * `configured`, not `assistantAvailable` - same as /api/agent/ask.
 */

const Schema = z.object({
  transaction_id: z.string().uuid(),
  company_id: z.string().uuid().optional(),
  /** Extracted receipt/invoice text, if the caller already has it. */
  underlag: z.string().max(24_000).optional(),
  /**
   * A document attached in the review dialog before the booking exists. It
   * is not on the transaction row yet, so the read is made with it directly
   * (company-scoped in gatherUnderlag) and never stored: the stored read is
   * keyed on the row's own document_id.
   */
  document_id: z.string().uuid().optional(),
  /** Self-consistency samples (default 3). */
  samples: z.number().int().min(1).max(5).optional(),
})

// withRouteContext enforces auth (MFA on hosted) and resolves the active
// company; the body may still name another company the caller belongs to.
export const POST = withRouteContext(
  'agent.categorize',
  async (request, { user, supabase, companyId: activeCompanyId, log }) => {
    const rate = await checkAgentRateLimit(supabase, user.id)
    if (!rate.ok) return NextResponse.json(agentRateLimitResponseBody(rate), { status: 429 })

    let body: unknown
    try {
      body = await request.json()
    } catch {
      // A body that cannot be read as JSON is the caller's error: answered as a 400.
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    }
    const parsed = Schema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: 'Ogiltig förfrågan.', type: 'validation_error' }, { status: 400 })
    }

    const companyId = parsed.data.company_id ?? activeCompanyId

    // The wrapper already guarantees membership of the active company; an
    // explicit company_id override must be verified the same way.
    if (companyId !== activeCompanyId) {
      const { data: membership } = await supabase
        .from('company_members')
        .select('user_id')
        .eq('company_id', companyId)
        .eq('user_id', user.id)
        .maybeSingle()
      if (!membership) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const blocked = await guardSandbox(supabase, companyId)
    if (blocked) return blocked

    const capBlocked = await requireCapability(supabase, companyId, CAPABILITY.ai)
    if (capBlocked) return capBlocked

    if (!getAiStatus().configured) {
      return NextResponse.json(
        { error: 'Assistenten är inte inställd i den här installationen.', code: 'ai_unconfigured' },
        { status: 503 },
      )
    }

    const { data: tx } = await supabase
      .from('transactions')
      // The whole row, as the transactions page reads it: the proposals the
      // read reasons over take more of it than this route does.
      .select('*')
      .eq('id', parsed.data.transaction_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (!tx) return NextResponse.json({ error: 'Transaktionen hittades inte.' }, { status: 404 })

    const [{ data: company }, { data: settings }] = await Promise.all([
      supabase.from('companies').select('entity_type').eq('id', companyId).maybeSingle(),
      supabase.from('company_settings').select('vat_registered').eq('company_id', companyId).maybeSingle(),
    ])

    try {
      const transaction = tx as Transaction
      const entityType = parseEntityType(company?.entity_type)
      const vatRegistered = settings?.vat_registered ?? false

      // The read made before anyone opened the row (the ten-minute cron, or
      // an earlier open) answers at once while it is fresh; a caller who
      // brings its own underlag, a document, or a sample count wants a new one.
      const attachedDocumentId = parsed.data.document_id
      if (parsed.data.underlag == null && parsed.data.samples == null && !attachedDocumentId) {
        const stored = await loadReads(supabase, companyId, [transaction.id]).catch(() => new Map())
        const read = stored.get(transaction.id)
        if (read && readIsFresh(read, transaction)) return NextResponse.json({ data: read })
      }

      const { read } = await readTransaction(supabase, companyId, transaction, {
        entityType,
        vatRegistered,
        underlag: parsed.data.underlag,
        documentId: attachedDocumentId,
        samples: parsed.data.samples,
      })
      // Keep it for the list and the next open. Best effort: a failed
      // store never costs the caller the answer. A read made with a
      // dialog-attached document is not stored: the row does not carry
      // that document yet, so the list would treat it as stale at once.
      if (!attachedDocumentId) {
        await storeRead(supabase, companyId, read).catch((err) => log.warn('categorize read not stored', { transactionId: tx.id, err }))
      }
      return NextResponse.json({ data: read })
    } catch (err) {
      // The underlag and candidate reads and the model call have no catch of
      // their own: without this line the 500 leaves nothing to find it by.
      log.error('categorize read failed', err as Error, { transactionId: tx.id })
      return NextResponse.json({ error: getUserErrorMessage(err) }, { status: 500 })
    }
  },
)
