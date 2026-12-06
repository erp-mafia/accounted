import { EmployeeInviteClient } from './employee-invite-client'

/**
 * /anstalld/inbjudan/<token>: the link in the employer's invite mail. The
 * middleware sends a visitor without a session to sign in or register first
 * (and back here); the signed-in person then accepts, which links their
 * account to the employee and nothing else, and lands on /anstalld.
 */
export const dynamic = 'force-dynamic'

export default async function EmployeeInvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  return <EmployeeInviteClient token={token} />
}
