/**
 * The mail that goes out when a person is invited to report expenses
 * (./expense-submitters.ts), and the answer the two routes that send it
 * give: whether it went, and the link, which the company shares itself when
 * it did not.
 */
import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { sendEmployeeLoginInviteMail } from '@/lib/email/send-employee-login-invite'
import type { IssuedLoginInvite } from '@/lib/salary/employee-logins'
import type { Logger } from '@/lib/logger'

export async function answerWithInviteMail(
  service: SupabaseClient,
  companyId: string,
  invite: IssuedLoginInvite,
  log: Logger,
): Promise<NextResponse> {
  // read-error-ignored: the invite is made and its link is answered once; the mail then says "Din förening".
  const { data: company } = await service.from('companies').select('name').eq('id', companyId).maybeSingle()
  const mail = await sendEmployeeLoginInviteMail({
    companyId,
    companyName: (company as { name: string | null } | null)?.name,
    email: invite.email,
    token: invite.token,
    expensesOnly: true,
    log,
  })
  return NextResponse.json({
    data: { email: invite.email, invite_url: mail.inviteUrl, email_sent: mail.emailSent },
  })
}
