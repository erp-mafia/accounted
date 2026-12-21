import { AsyncLocalStorage } from 'node:async_hooks'
import { globalSingleton } from '@/lib/global-singleton'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceRoleClient } from '@/lib/supabase/service-client'
import { createLogger } from '@/lib/logger'
import { isAiSwitchedOff } from '@/lib/legal/data-choices-store'
import { isUuid } from '@/lib/invariants/uuid'
import { readSandboxFlag } from '@/lib/sandbox/guard'
import type { AiService, AiTier, AiUsage } from './types'

const log = createLogger('ai-meter')

/**
 * Who made a model call and for what, so ai_usage_events can say what each
 * feature and company costs. Optional on every request: an unlabelled call is
 * still recorded (as 'unlabeled'), so the totals never miss one.
 */
export interface AiMeter {
  feature: string
  companyId?: string | null
}

// One scope per process, not per module copy (lib/global-singleton.ts): a
// route opens it through its copy of this module, and extension code, which
// lib/init loads from instrumentation.ts, reads it through another.
const scope = globalSingleton('aiMeterScope', () => new AsyncLocalStorage<AiMeter>())

/**
 * Label every model call made inside fn, for code that calls the model a few
 * layers down without knowing the company (the page reader, the party reader).
 * A label on the request itself wins.
 */
export function withAiMeter<T>(meter: AiMeter, fn: () => Promise<T>): Promise<T> {
  return scope.run(meter, fn)
}

export function currentAiMeter(): AiMeter | undefined {
  return scope.getStore()
}

export interface AiUsageRow {
  company_id: string | null
  feature: string
  tier: string | null
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
}

export function usageRow(requestMeter: AiMeter | undefined, tier: AiTier | undefined, model: string, usage: AiUsage): AiUsageRow {
  const meter = requestMeter ?? currentAiMeter()
  const n = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0)
  return {
    company_id: meter?.companyId ?? null,
    feature: meter?.feature || 'unlabeled',
    tier: tier ?? null,
    model,
    input_tokens: n(usage.inputTokens),
    output_tokens: n(usage.outputTokens),
    cache_read_tokens: n(usage.cacheReadInputTokens),
    cache_write_tokens: n(usage.cacheCreationInputTokens),
  }
}

let client: SupabaseClient | null | undefined
function meterClient(): SupabaseClient | null {
  if (client !== undefined) return client
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  client = url && key && process.env.NODE_ENV !== 'test' ? createServiceRoleClient(url, key) : null
  return client
}

/** Writes one row. Never throws: a meter that fails must not fail the call it measured. */
export async function recordAiUsage(row: AiUsageRow, supabase: SupabaseClient | null = meterClient()): Promise<void> {
  if (!supabase) return
  try {
    const { error } = await supabase.from('ai_usage_events').insert(row)
    if (error) log.warn('ai usage not recorded', { feature: row.feature, reason: error.message })
  } catch (err) {
    log.warn('ai usage not recorded', { feature: row.feature, reason: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Thrown instead of calling the model when the company switched AI off
 * (Inställningar → Datadelning och AI). Callers that already survive a failed
 * model call survive this one; a caller that wants to say "skipped" rather
 * than "failed" checks for it.
 */
export class AiSwitchedOffError extends Error {
  readonly code = 'AI_SWITCHED_OFF'
  constructor(readonly companyId: string) {
    super('AI is switched off for this company')
    this.name = 'AiSwitchedOffError'
  }
}

export function isAiSwitchedOffError(err: unknown): err is AiSwitchedOffError {
  return err instanceof AiSwitchedOffError || (err as { code?: unknown } | null)?.code === 'AI_SWITCHED_OFF'
}

/** The company a call is made for: the request's own label first, then the surrounding withAiMeter scope. */
function companyOf(requestMeter: AiMeter | undefined): string | null {
  return requestMeter?.companyId ?? currentAiMeter()?.companyId ?? null
}

async function readAiSwitch(companyId: string): Promise<boolean> {
  const supabase = meterClient()
  if (!supabase) return false
  return aiRefusedFor(supabase, companyId)
}

/**
 * Whether no model may be called for this company: it switched AI off, or it
 * is a sandbox (company_settings.is_sandbox), whose books are made up and
 * whose calls nobody pays for. The sandbox's own pages refuse before they get
 * here; this holds for every other door too, an agent's key and the crons
 * that read documents included. A sandbox flag that cannot be read refuses,
 * as an unread switch does.
 */
export async function aiRefusedFor(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  if (isUuid(companyId) && (await readSandboxFlag(supabase, companyId)) !== false) return true
  return isAiSwitchedOff(supabase, companyId)
}

/**
 * The service every caller gets, recording each call's tokens after it
 * returns. One place, so a new feature is metered the day it ships.
 *
 * The same place keeps the company's AI switch: a call labelled with a
 * company that switched AI off never reaches the model, whichever feature
 * made it, so a new feature cannot forget the switch any more than the meter.
 * The feature gates (hasCapability) still decide first; this is the backstop,
 * and the only gate where the paywall is bypassed (local development,
 * self-hosted). An unlabelled call has no company to check.
 */
export function withMetering(
  service: AiService,
  record: (row: AiUsageRow) => Promise<void> = (row) => recordAiUsage(row),
  switchedOff: (companyId: string) => Promise<boolean> = readAiSwitch,
): AiService {
  async function refuseIfSwitchedOff(meter: AiMeter | undefined): Promise<void> {
    const companyId = companyOf(meter)
    if (companyId && (await switchedOff(companyId))) throw new AiSwitchedOffError(companyId)
  }
  return {
    get provider() {
      return service.provider
    },
    get capabilities() {
      return service.capabilities
    },
    modelFor: (tier) => service.modelFor(tier),
    async generateText(req) {
      await refuseIfSwitchedOff(req.meter)
      const out = await service.generateText(req)
      await record(usageRow(req.meter, req.tier, out.model, out.usage))
      return out
    },
    async generateStructured(req) {
      await refuseIfSwitchedOff(req.meter)
      const out = await service.generateStructured(req)
      await record(usageRow(req.meter, req.tier, out.model, out.usage))
      return out
    },
    async extractFromDocument(req) {
      const companyId = companyOf(req.meter)
      if (companyId && (await switchedOff(companyId))) return { ok: false, skipped: 'ai_switched_off' }
      const out = await service.extractFromDocument(req)
      if (out.ok) await record(usageRow(req.meter, req.tier ?? 'extraction', out.model, out.usage))
      return out
    },
  }
}
