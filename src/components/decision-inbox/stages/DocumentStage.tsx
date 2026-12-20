'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { FocusStage, type FinePrintOpen } from '@/components/inkorg/FocusStage'
import { companionOf } from '@/lib/inkorg/items'
import { inboxItemHref } from '@/lib/inkorg/flag'
import type { StageContext } from '../stage-context'

/**
 * A document, opened exactly as Inkommande opens it (FocusStage): the
 * document on the left, the one question with its evidence, "Det här vet
 * vi", where it will be booked and the answers on the right, through the
 * focus view's own doors (useFocusActions: one click held for Ångra, the
 * voucher guard, Jag betalar i banken). Where Inkommande is still the
 * Underlag workspace for the company, the row leads there.
 */
export default function DocumentStage({ inboxItemId, ctx }: { inboxItemId: string; ctx: StageContext }) {
  const t = useTranslations('decision_inbox')
  const [finePrint, setFinePrint] = useState<FinePrintOpen>({ booking: false, fields: false })
  const item = ctx.items.get(inboxItemId)
  const focus = ctx.focusActions

  if (!ctx.documentsOnDesk || !item) {
    return (
      <div className="space-y-3">
        {!item && <p className="text-[13px] text-muted-foreground">{t('row_gone')}</p>}
        {/* Where Inkorg is the one inbox (the documents open here), Inkommande's address leads back here: no link. */}
        {!ctx.documentsOnDesk && (
          <Button asChild>
            <Link href={inboxItemHref(inboxItemId, ctx.documentsOnDesk)}>{t('open_in_incoming')}</Link>
          </Button>
        )}
      </div>
    )
  }

  return (
    <FocusStage
      item={item}
      companion={companionOf(item, ctx.read.toBook.inboxItems)}
      revision={focus.revision}
      finishing={focus.finishingId === item.id}
      finePrint={finePrint}
      onFinePrint={setFinePrint}
      onDone={(outcome) => focus.onDone(item, outcome)}
      startable={ctx.startable}
      ownerAccount={ctx.ownerAccount}
      paymentAccounts={ctx.paymentAccounts}
      onBack={ctx.close}
      onBook={(body, registersOnly) => focus.bookInOneClick(item, body, registersOnly)}
      canWrite={ctx.canWrite}
      openEditor={focus.editorRequest?.itemId === item.id ? focus.editorRequest.nonce : null}
    />
  )
}
