/**
 * A company's question list: the open questions first (the oldest first),
 * then those answered or closed in the last 90 days (the latest first). The
 * questions closed as settled in those days, on their own. And the open
 * questions of several companies as one list, for a door that serves a
 * person rather than one company.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { createLogger } from '@/lib/logger'
import { assertCompanyQuestionsOn, toQuestion, type QuestionRow } from './rows'
import { QUESTION_LIMITS, type CompanyQuestion, type QuestionStatus } from './types'

const log = createLogger('questions')

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const DAY_MS = 24 * 60 * 60 * 1000

export interface ListQuestionsOptions {
  /** Only questions with this status. */
  status?: QuestionStatus
  /** At most this many, counted over the whole list. Default 50, at most 200. */
  limit?: number
}

function limitOf(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)))
}

async function openQuestions(supabase: SupabaseClient, companyId: string, limit: number): Promise<CompanyQuestion[]> {
  const { data, error } = await supabase
    .from('company_questions')
    .select(
      'id, status, close_reason, close_note, close_evidence, question, why, options, evidence, actor_label, client, answer_option, answer_text, answered_at, answered_via, fact_id, created_at',
    )
    .eq('company_id', companyId)
    .eq('status', 'open')
    .order('created_at', { ascending: true })
    .limit(limit)
  if (error) throw dbError(error)
  return ((data ?? []) as QuestionRow[]).map(toQuestion)
}

async function endedQuestions(
  supabase: SupabaseClient,
  companyId: string,
  statuses: QuestionStatus[],
  limit: number,
): Promise<CompanyQuestion[]> {
  const since = new Date(Date.now() - QUESTION_LIMITS.recentDays * DAY_MS).toISOString()
  const { data, error } = await supabase
    .from('company_questions')
    .select(
      'id, status, close_reason, close_note, close_evidence, question, why, options, evidence, actor_label, client, answer_option, answer_text, answered_at, answered_via, fact_id, created_at',
    )
    .eq('company_id', companyId)
    .in('status', statuses)
    .gte('answered_at', since)
    .order('answered_at', { ascending: false })
    .limit(limit)
  if (error) throw dbError(error)
  return ((data ?? []) as QuestionRow[]).map(toQuestion)
}

/** The company's questions. Refuses when the list is not switched on; throws when a read fails. */
export async function listQuestions(
  supabase: SupabaseClient,
  companyId: string,
  options: ListQuestionsOptions = {},
): Promise<CompanyQuestion[]> {
  assertCompanyQuestionsOn(companyId)
  const limit = limitOf(options.limit)
  if (options.status === 'open') return openQuestions(supabase, companyId, limit)
  if (options.status) return endedQuestions(supabase, companyId, [options.status], limit)
  const open = await openQuestions(supabase, companyId, limit)
  if (open.length >= limit) return open
  const ended = await endedQuestions(supabase, companyId, ['answered', 'closed'], limit - open.length)
  return [...open, ...ended]
}

/** Where a page of questions starts: after the question with this created_at and id. */
export interface QuestionPageBoundary {
  createdAt: string
  id: string
}

export interface PageQuestionsOptions {
  /** Only questions with this status. */
  status?: QuestionStatus
  /** Questions on the page, 1 to MAX_LIMIT. */
  limit: number
  /** The last question of the previous page; null or absent for the first page. */
  after?: QuestionPageBoundary | null
}

export interface QuestionPage {
  questions: CompanyQuestion[]
  /** Whether more questions follow the last one on this page. */
  more: boolean
}

/**
 * The company's questions newest first (created_at, then id), a page at a
 * time: the open ones, and those answered or closed in the last 90 days, as
 * the rest of the list keeps them. Refuses when the list is not switched on;
 * throws when the read fails.
 */
export async function pageQuestions(supabase: SupabaseClient, companyId: string, options: PageQuestionsOptions): Promise<QuestionPage> {
  assertCompanyQuestionsOn(companyId)
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(options.limit)))
  const since = new Date(Date.now() - QUESTION_LIMITS.recentDays * DAY_MS).toISOString()
  let query = supabase
    .from('company_questions')
    .select(
      'id, status, close_reason, close_note, close_evidence, question, why, options, evidence, actor_label, client, answer_option, answer_text, answered_at, answered_via, fact_id, created_at',
    )
    .eq('company_id', companyId)
  if (options.status) query = query.eq('status', options.status)
  if (options.status && options.status !== 'open') query = query.gte('answered_at', since)
  // One or-filter holds both conditions that need one: an ended question
  // within the window, and the rows after the boundary.
  const conditions: string[] = []
  if (!options.status) conditions.push(`or(status.eq.open,answered_at.gte.${since})`)
  const after = options.after
  if (after) conditions.push(`or(created_at.lt.${after.createdAt},and(created_at.eq.${after.createdAt},id.lt.${after.id}))`)
  if (conditions.length > 0) query = query.or(`and(${conditions.join(',')})`)
  const { data, error } = await query.order('created_at', { ascending: false }).order('id', { ascending: false }).limit(limit + 1)
  if (error) throw dbError(error)
  const rows = (data ?? []) as QuestionRow[]
  return { questions: rows.slice(0, limit).map(toQuestion), more: rows.length > limit }
}

/**
 * The questions closed as settled in the last 90 days, the latest first, at
 * most `limit`. Refuses when the list is not switched on; throws when the
 * read fails.
 */
export async function listSettledQuestions(supabase: SupabaseClient, companyId: string, limit: number): Promise<CompanyQuestion[]> {
  assertCompanyQuestionsOn(companyId)
  const since = new Date(Date.now() - QUESTION_LIMITS.recentDays * DAY_MS).toISOString()
  const { data, error } = await supabase
    .from('company_questions')
    .select(
      'id, status, close_reason, close_note, close_evidence, question, why, options, evidence, actor_label, client, answer_option, answer_text, answered_at, answered_via, fact_id, created_at',
    )
    .eq('company_id', companyId)
    .eq('status', 'closed')
    .eq('close_reason', 'settled')
    .gte('answered_at', since)
    .order('answered_at', { ascending: false })
    .limit(limitOf(limit))
  if (error) throw dbError(error)
  // Only what was asked for is handed on, whatever the read answers.
  return ((data ?? []) as QuestionRow[]).map(toQuestion).filter((question) => question.status === 'closed' && question.close_reason === 'settled')
}

/**
 * The open questions an agent is handed when it opens the company: at most
 * the number a company may hold open. Best-effort: nothing when the list is
 * not switched on, and nothing (with a log line) when the read fails.
 */
export async function listOpenQuestionsForBriefing(supabase: SupabaseClient, companyId: string): Promise<CompanyQuestion[]> {
  if (!isCompanyQuestionsEnabled(companyId)) return []
  try {
    return await openQuestions(supabase, companyId, QUESTION_LIMITS.maxOpen)
  } catch (error) {
    log.warn('open questions could not be read', { companyId, error: error instanceof Error ? error.message : String(error) })
    return []
  }
}

/** An open question with the company whose list it is on. */
export interface OpenQuestionOfCompany {
  companyId: string
  question: CompanyQuestion
}

/** Company ids per `in` filter when the questions of several companies are read. */
const COMPANY_ID_CHUNK = 50

/**
 * The open questions of several companies as one list, the oldest first. A
 * company the list is not switched on for contributes none, and is not read.
 * Throws when a read fails.
 */
export async function listOpenQuestionsAcross(
  supabase: SupabaseClient,
  companyIds: readonly string[],
): Promise<OpenQuestionOfCompany[]> {
  const enabled = [...new Set(companyIds)].filter((companyId) => isCompanyQuestionsEnabled(companyId))
  const found: OpenQuestionOfCompany[] = []
  for (let at = 0; at < enabled.length; at += COMPANY_ID_CHUNK) {
    const chunk = enabled.slice(at, at + COMPANY_ID_CHUNK)
    const { data, error } = await supabase
      .from('company_questions')
      .select(
        'id, company_id, status, close_reason, close_note, close_evidence, question, why, options, evidence, actor_label, client, answer_option, answer_text, answered_at, answered_via, fact_id, created_at',
      )
      .in('company_id', chunk)
      .eq('status', 'open')
      .order('created_at', { ascending: true })
      .limit(chunk.length * QUESTION_LIMITS.maxOpen)
    if (error) throw dbError(error)
    for (const row of (data ?? []) as Array<QuestionRow & { company_id: string }>) {
      found.push({ companyId: row.company_id, question: toQuestion(row) })
    }
  }
  return found.sort((a, b) => new Date(a.question.created_at).getTime() - new Date(b.question.created_at).getTime())
}
