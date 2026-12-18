import { notFound } from 'next/navigation'
import { getDashboardAuthContext, getDashboardCompanyId } from '../request-context'
import { QuestionList, type QuestionAsk } from '@/components/questions/QuestionList'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { isUuid } from '@/lib/invariants/uuid'
import { createLogger } from '@/lib/logger'
import { listQuestionPage, type AppQuestion } from '@/lib/questions/app-answer'
import { byraAskerOf } from '@/lib/questions/byra-asker'
import { evidenceLines } from '@/lib/questions/evidence-lines'
import { BYRA_QUESTION_ABOUT_KINDS } from '@/lib/questions/file'
import type { EvidenceRef } from '@/lib/questions/types'
import { createServiceClient } from '@/lib/supabase/server'

const log = createLogger('questions')

/** `?about=transaction:<id>` or `document:<id>`: the record a question from the accounting firm starts pinned to. */
function aboutRef(value: string | string[] | undefined): EvidenceRef | null {
  const raw = Array.isArray(value) ? value[0] : value
  const [kind, id] = (raw ?? '').split(':')
  if (!id || !isUuid(id) || !(BYRA_QUESTION_ABOUT_KINDS as readonly string[]).includes(kind)) return null
  return { kind: kind as EvidenceRef['kind'], id: id.toLowerCase() }
}

/**
 * /questions: the open questions put to the company, each with the records it
 * rests on and its answers, then the questions that were answered, each with
 * its answer, and those that were closed as settled, each with where its
 * answer is; an answered and a settled question with the staged operations
 * linked to it. 404 outside COMPANY_QUESTIONS_COMPANY_IDS. A list that could
 * not be read is handed to the page as null, which offers to read it again.
 *
 * A person at the company's accounting firm (byraAskerOf) also gets a way to
 * ask the company a question, pinned to the record `?about=` names when it is
 * one of the company's.
 */
export default async function QuestionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const companyId = await getDashboardCompanyId()
  if (!companyId || !isCompanyQuestionsEnabled(companyId)) notFound()
  const { supabase, user } = await getDashboardAuthContext()
  let initial: AppQuestion[] | null = null
  try {
    initial = await listQuestionPage(supabase, companyId)
  } catch (error) {
    log.warn('the question list could not be read', { companyId, error: error instanceof Error ? error.message : String(error) })
  }
  let ask: QuestionAsk | null = null
  if (user) {
    try {
      const asker = await byraAskerOf(createServiceClient(), companyId, user.id)
      if (asker) {
        const ref = aboutRef((await searchParams).about)
        const line = ref ? (await evidenceLines(supabase, companyId, [[ref]]))[0]?.[0] : undefined
        ask = { byraName: asker.byraName, about: line?.found ? line : null }
      }
    } catch (error) {
      log.warn('whether the reader may ask could not be read', { companyId, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return <QuestionList initial={initial} ask={ask} />
}
