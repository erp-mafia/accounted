'use client'

import { useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'

/**
 * The done screen's one question to a byrå's owner or admin who created a
 * company outside the byrå's own Nytt klientbolag path: is the company a
 * client of the byrå? createCompanyFromOnboarding decides who is asked
 * (byraForNewCompany in lib/company/byra-client-question.ts).
 *
 * Yes takes the company in through the client list's own route (POST
 * /api/clients/take-in, as Ta in befintligt bolag does): the creator owns the
 * company, so it moves into the client list at once. The question carries
 * the same consequence line and outcome as that move in the client list. No
 * changes nothing. The step's own action (`children`) takes the answers'
 * place once the question is answered; a yes that fails keeps the question,
 * with a line saying so.
 */
export default function ByraClientQuestion({
  companyId,
  companyName,
  byraName,
  children,
}: {
  companyId: string
  companyName: string
  byraName: string
  children: ReactNode
}) {
  const t = useTranslations('onboarding')
  const tClients = useTranslations('clients')
  const [answer, setAnswer] = useState<'open' | 'moving' | 'moved' | 'no'>('open')
  const [failed, setFailed] = useState(false)

  async function moveIn() {
    setAnswer('moving')
    setFailed(false)
    const res = await fetch('/api/clients/take-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company_id: companyId }),
    }).catch(() => {
      // A network failure is shown below as a move that did not land; nothing moved.
      return null
    })
    const body = res ? ((await res.json().catch(() => ({}))) as { data?: { moved?: boolean } }) : {}
    if (res?.ok && body.data?.moved) {
      setAnswer('moved')
      return
    }
    setFailed(true)
    setAnswer('open')
  }

  if (answer === 'no') return <>{children}</>
  if (answer === 'moved') {
    return (
      <>
        <p className="jny-ask">{tClients('take_in_moved', { company: companyName })}</p>
        {children}
      </>
    )
  }
  return (
    <>
      <p className="jny-ask">{t('journey_byra_client_question', { company: companyName, byra: byraName })}</p>
      <p className="jny-ask-note">{tClients('take_in_move_confirm')}</p>
      <div className="jny-qactions">
        <Button size="lg" variant="outline" disabled={answer === 'moving'} onClick={() => setAnswer('no')}>
          {t('journey_byra_client_no')}
        </Button>
        <Button size="lg" loading={answer === 'moving'} onClick={() => void moveIn()}>
          {t('journey_byra_client_yes')}
        </Button>
      </div>
      {failed && (
        <p className="jny-ask-failed" role="alert">
          {tClients('take_in_move_failed')}
        </p>
      )}
    </>
  )
}
