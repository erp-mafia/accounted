import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { createServiceClient } from '@/lib/supabase/server'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import {
  getEmployeeLoginStatus,
  inviteEmployeeLogin,
  revokeEmployeeLogin,
} from '@/lib/salary/employee-logins'
import { sendEmployeeLoginInviteMail } from '@/lib/email/send-employee-login-invite'

type Params = { params: Promise<{ id: string }> }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The employee's own login for reporting absence, from the employee card.
 *
 * GET: where it stands (none, invited, expired, active), on the member's
 * session. POST: invite, or send a waiting invite again; the mail goes to
 * the employee's email and the link is also returned, so the employer can
 * share it when no mail goes out. DELETE: end the login or the invite.
 *
 * The writes run on the service client (employee_logins has no write policy
 * for anyone's session) after withRouteContext's write gate: owner, admin or
 * member of the active company; the employee is read with company_id first,
 * so a card of another company is a 404.
 */
export const GET = withRouteContext<Params>(
  'salary.employees.absence_login.get',
  async (_request, { supabase, companyId, log, requestId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return errorResponseFromCode('EMPLOYEE_NOT_FOUND', log, { requestId })

    const result = await getEmployeeLoginStatus(supabase, { companyId, employeeId: id })
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: result.data })
  },
)

export const POST = withRouteContext<Params>(
  'salary.employees.absence_login.invite',
  async (_request, { companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return errorResponseFromCode('EMPLOYEE_NOT_FOUND', log, { requestId })

    const service = createServiceClient()
    const invited = await inviteEmployeeLogin(service, { companyId, employeeId: id, invitedBy: user.id })
    if (!invited.ok) return errorResponseFromCode(invited.code, log, { requestId })

    // read-error-ignored: the invite is already stored; the company name only fills the mail's greeting, which has a fallback
    const { data: company } = await service.from('companies').select('name').eq('id', companyId).maybeSingle()
    const mail = await sendEmployeeLoginInviteMail({
      companyId,
      companyName: (company as { name: string | null } | null)?.name,
      email: invited.data.email,
      token: invited.data.token,
      log,
    })

    return NextResponse.json({
      data: {
        state: 'invited',
        email: invited.data.email,
        expires_at: invited.data.expiresAt,
        invite_url: mail.inviteUrl,
        email_sent: mail.emailSent,
      },
    })
  },
  { requireWrite: true },
)

export const DELETE = withRouteContext<Params>(
  'salary.employees.absence_login.revoke',
  async (_request, { companyId, user, log, requestId }, { params }) => {
    const { id } = await params
    if (!UUID_RE.test(id)) return errorResponseFromCode('EMPLOYEE_NOT_FOUND', log, { requestId })

    const result = await revokeEmployeeLogin(createServiceClient(), {
      companyId,
      employeeId: id,
      revokedBy: user.id,
    })
    if (!result.ok) return errorResponseFromCode(result.code, log, { requestId })
    return NextResponse.json({ data: { state: 'none' } })
  },
  { requireWrite: true },
)
